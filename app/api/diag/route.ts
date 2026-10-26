import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/requireAdmin";
import { getAdminDb, adminConfigured } from "@/lib/firebaseAdmin";

export const dynamic = "force-dynamic";

// Broadcast diagnostics. The studio POSTs a session's event log here (every ~20s
// while live + a final flush on stop/crash); the admin Diagnostics page GETs the
// recent sessions. Stored one doc per session (overwritten on each flush).

function docId(sessionId: string): string {
  return (sessionId || "s").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 120) || "s";
}

export async function POST(request: Request) {
  if (!(await requireAdmin(request))) return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  if (!adminConfigured) return NextResponse.json({ saved: false, demo: true });
  let body: any;
  try { body = await request.json(); } catch { return NextResponse.json({ error: "Invalid request." }, { status: 400 }); }

  const sessionId = String(body?.sessionId || "").slice(0, 60);
  if (!sessionId) return NextResponse.json({ error: "Missing sessionId." }, { status: 400 });
  const startedAt = Number(body?.startedAt) || Date.now();
  const rawEntries = Array.isArray(body?.entries) ? body.entries : [];
  // Keep the doc well under Firestore's 1MB limit: cap count + sanitize shape.
  const entries = rawEntries.slice(-600).map((e: any) => ({
    t: Number(e?.t) || 0,
    lvl: ["info", "warn", "error"].includes(e?.lvl) ? e.lvl : "info",
    ev: String(e?.ev || "").slice(0, 60),
    data: e?.data && typeof e.data === "object" ? JSON.parse(JSON.stringify(e.data)) : undefined,
  }));
  const errors = entries.filter((e: any) => e.lvl === "error").length;
  const last = entries[entries.length - 1];

  try {
    const db = getAdminDb();
    if (!db) throw new Error("no db");
    await db.collection("diagnostics").doc(docId(sessionId)).set({
      sessionId,
      startedAt,
      updatedAt: Date.now(),
      reason: last?.ev === "session-end" ? (last?.data?.reason ?? "") : "",
      durationSec: Math.round((Date.now() - startedAt) / 1000),
      errorCount: errors,
      entries,
    }, { merge: true });
    return NextResponse.json({ saved: true });
  } catch {
    return NextResponse.json({ error: "Save failed." }, { status: 500 });
  }
}

export async function GET(request: Request) {
  if (!(await requireAdmin(request))) return NextResponse.json({ error: "Not authorized." }, { status: 401 });
  if (!adminConfigured) return NextResponse.json({ sessions: [] });
  try {
    const db = getAdminDb();
    if (!db) throw new Error("no db");
    const snap = await db.collection("diagnostics").orderBy("startedAt", "desc").limit(20).get();
    const sessions = snap.docs.map((d) => d.data());
    return NextResponse.json({ sessions });
  } catch {
    return NextResponse.json({ sessions: [] });
  }
}
