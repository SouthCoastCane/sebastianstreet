"use client";

import { useCallback, useEffect, useState } from "react";
import { getIdToken } from "@/lib/firebase";

type Entry = { t: number; lvl: "info" | "warn" | "error"; ev: string; data?: Record<string, any> };
type Session = { sessionId: string; startedAt: number; updatedAt?: number; durationSec?: number; reason?: string; errorCount?: number; entries: Entry[] };

function fmtTime(ms: number) { return new Date(ms).toLocaleString(); }
function fmtDur(s?: number) { if (!s) return "-"; const m = Math.floor(s / 60), ss = s % 60; return `${m}m ${ss}s`; }

// Turn a session's raw entries into a plain-English summary + key numbers.
function summarize(s: Session) {
  const stats = s.entries.filter((e) => e.ev === "stats" && e.data);
  const kbps = stats.map((e) => Number(e.data!.kbps)).filter((n) => n > 0);
  const rtt = stats.map((e) => Number(e.data!.rttMs)).filter((n) => !isNaN(n));
  const heap = stats.map((e) => Number(e.data!.heapMB)).filter((n) => !isNaN(n));
  const limits = stats.map((e) => e.data!.limit).filter(Boolean) as string[];
  const errors = s.entries.filter((e) => e.lvl === "error");
  const hidden = s.entries.some((e) => e.ev === "visibility" && e.data?.state === "hidden");
  const lastErr = errors[errors.length - 1];
  const min = (a: number[]) => (a.length ? Math.min(...a) : null);
  const max = (a: number[]) => (a.length ? Math.max(...a) : null);
  const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null);
  const limitCounts: Record<string, number> = {};
  limits.forEach((l) => { limitCounts[l] = (limitCounts[l] || 0) + 1; });
  // Best-guess likely cause.
  let verdict = "Looks healthy.";
  if (errors.some((e) => e.ev === "whip-connection" || e.ev === "ice-state")) verdict = "Connection to the server dropped (bandwidth or network).";
  if (limitCounts.bandwidth) verdict = "The upload bandwidth couldn't keep up (lower the quality).";
  else if (limitCounts.cpu) verdict = "The computer couldn't encode fast enough (CPU) - lower the quality or close other apps.";
  if (hidden) verdict += " The studio tab was hidden/backgrounded at some point.";
  if (heap.length && max(heap)! > 1500) verdict += " Memory use was very high.";
  return {
    minKbps: min(kbps), avgKbps: avg(kbps), maxRtt: max(rtt), peakHeap: max(heap),
    limitCounts, errorCount: errors.length, hidden, lastErr, verdict,
  };
}

export default function AdminDiagnostics() {
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setErr("");
    try {
      const token = await getIdToken();
      const res = await fetch("/api/diag", { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" });
      const d = await res.json();
      setSessions(Array.isArray(d.sessions) ? d.sessions : []);
    } catch { setErr("Could not load diagnostics."); setSessions([]); }
  }, []);

  useEffect(() => { load(); }, [load]);

  function download(s: Session) {
    const blob = new Blob([JSON.stringify(s, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `stream-diagnostics-${s.sessionId.replace(/[^0-9]/g, "").slice(0, 14)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <>
      <div className="admin-topbar">
        <div>
          <h1>Diagnostics</h1>
          <div className="sub">What happened on each broadcast - use this to see why a stream dropped.</div>
        </div>
        <div className="admin-actions">
          <button className="btn btn-ghost btn-sm" type="button" onClick={load}>Refresh</button>
        </div>
      </div>

      {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}
      {sessions === null && <p className="muted">Loading...</p>}
      {sessions?.length === 0 && (
        <div className="panel"><p className="muted" style={{ fontSize: 14 }}>No broadcasts recorded yet. Go live once and a report will appear here.</p></div>
      )}

      {sessions?.map((s) => {
        const sum = summarize(s);
        const open = openId === s.sessionId;
        return (
          <div className="panel" key={s.sessionId} style={{ marginBottom: 14 }}>
            <div className="mod-row" style={{ alignItems: "flex-start" }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                  <h3 style={{ margin: 0 }}>{fmtTime(s.startedAt)}</h3>
                  <span className={`pill ${sum.errorCount ? "" : "published"}`} style={sum.errorCount ? { background: "color-mix(in srgb,var(--live) 16%,transparent)", color: "var(--live)" } : undefined}>
                    {sum.errorCount ? `${sum.errorCount} error${sum.errorCount > 1 ? "s" : ""}` : "clean"}
                  </span>
                  <span className="dest-meta">ran {fmtDur(s.durationSec)}{s.reason ? ` · ended: ${s.reason}` : ""}</span>
                </div>
                <p style={{ margin: "8px 0 0", fontSize: 13.5, color: "var(--cream)" }}><strong>Likely cause:</strong> {sum.verdict}</p>
              </div>
              <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => download(s)}>Download</button>
                <button className="btn btn-ghost btn-sm" type="button" onClick={() => setOpenId(open ? null : s.sessionId)}>{open ? "Hide log" : "View log"}</button>
              </div>
            </div>

            <div className="stat-grid" style={{ marginTop: 14 }}>
              <div className="g"><b>{sum.avgKbps ?? "-"}</b><span>avg kbps{sum.minKbps != null ? ` (low ${sum.minKbps})` : ""}</span></div>
              <div className="g"><b>{sum.maxRtt ?? "-"}</b><span>max latency (ms)</span></div>
              <div className="g"><b>{sum.peakHeap ?? "-"}</b><span>peak memory (MB)</span></div>
              <div className="g"><b>{Object.keys(sum.limitCounts).length ? Object.entries(sum.limitCounts).map(([k, v]) => `${k}:${v}`).join(" ") : "none"}</b><span>quality limits</span></div>
            </div>

            {open && (
              <div style={{ marginTop: 14, maxHeight: 420, overflowY: "auto", border: "1px solid var(--line)", borderRadius: 10, padding: 10, fontFamily: "ui-monospace,Menlo,Consolas,monospace", fontSize: 12 }}>
                {s.entries.map((e, i) => {
                  const off = Math.round((e.t - s.startedAt) / 1000);
                  const color = e.lvl === "error" ? "var(--live)" : e.lvl === "warn" ? "var(--amber)" : "var(--mute)";
                  return (
                    <div key={i} style={{ display: "flex", gap: 8, padding: "2px 0", whiteSpace: "pre-wrap" }}>
                      <span style={{ color: "var(--text-dim)", flexShrink: 0, width: 54, textAlign: "right" }}>+{off}s</span>
                      <span style={{ color, flexShrink: 0, width: 130 }}>{e.ev}</span>
                      <span style={{ color: "var(--cream)", minWidth: 0, wordBreak: "break-word" }}>{e.data ? JSON.stringify(e.data) : ""}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}
