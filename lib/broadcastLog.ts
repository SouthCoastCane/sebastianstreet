// Broadcast diagnostics logger. Records a timestamped trail of what happens
// during a live session - connection state, periodic WebRTC stats (bitrate,
// packet loss, RTT, quality limits, fps/resolution), JS memory, visibility
// changes, and any errors - so a crash/drop can be diagnosed after the fact.
//
// Everything is kept in memory + mirrored to localStorage (survives a reload or
// crash). The studio also flushes it to the server (/api/diag) so the report is
// reviewable remotely in the admin Diagnostics page.

export type DiagLevel = "info" | "warn" | "error";
export type DiagEntry = { t: number; lvl: DiagLevel; ev: string; data?: Record<string, unknown> };
export type DiagSession = { sessionId: string; startedAt: number; endedAt?: number; reason?: string; entries: DiagEntry[] };

const MAX_ENTRIES = 1000;
const LS_CURRENT = "ss-diag-current";
const LS_HISTORY = "ss-diag-history";
const HISTORY_KEEP = 8;

class BroadcastLog {
  private entries: DiagEntry[] = [];
  sessionId = "";
  private startedAt = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private pc: RTCPeerConnection | null = null;
  private guestPc: RTCPeerConnection | null = null; // the guest-SFU pull connection
  private prevBytes = 0;
  private prevTs = 0;
  private prevDecoded = 0;
  private prevDecTs = 0;
  private boundGlobal = false;

  active(): boolean { return !!this.sessionId; }

  start(meta: Record<string, unknown> = {}) {
    this.startedAt = Date.now();
    this.sessionId = new Date(this.startedAt).toISOString();
    this.entries = [];
    this.prevBytes = 0; this.prevTs = 0;
    this.add("info", "session-start", { ...meta, ua: typeof navigator !== "undefined" ? navigator.userAgent : "" });
    this.bindGlobal();
    this.persist();
  }

  add(lvl: DiagLevel, ev: string, data?: Record<string, unknown>) {
    if (!this.sessionId) return;
    this.entries.push({ t: Date.now(), lvl, ev, data });
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    this.persist();
  }

  private persist() {
    try { localStorage.setItem(LS_CURRENT, JSON.stringify({ sessionId: this.sessionId, startedAt: this.startedAt, entries: this.entries })); } catch {}
  }

  private bindGlobal() {
    if (this.boundGlobal || typeof window === "undefined") return;
    this.boundGlobal = true;
    window.addEventListener("error", (e) => this.add("error", "window-error", { message: String(e.message || ""), src: String(e.filename || ""), line: e.lineno }));
    window.addEventListener("unhandledrejection", (e: PromiseRejectionEvent) => this.add("error", "unhandled-rejection", { reason: String((e.reason && (e.reason.message || e.reason)) || "") }));
    document.addEventListener("visibilitychange", () => this.add(document.visibilityState === "hidden" ? "warn" : "info", "visibility", { state: document.visibilityState }));
    window.addEventListener("online", () => this.add("info", "network", { online: true }));
    window.addEventListener("offline", () => this.add("error", "network", { online: false }));
  }

  // Watch a peer connection (the WHIP publish) - log state transitions + sample
  // its stats every few seconds.
  attachPc(pc: RTCPeerConnection, label = "whip") {
    this.pc = pc;
    pc.addEventListener("connectionstatechange", () =>
      this.add(pc.connectionState === "failed" || pc.connectionState === "disconnected" ? "error" : "info", "pc-state", { label, state: pc.connectionState }));
    pc.addEventListener("iceconnectionstatechange", () =>
      this.add(pc.iceConnectionState === "failed" ? "error" : "info", "ice-state", { label, state: pc.iceConnectionState }));
    this.startStats();
  }

  // Watch the guest-SFU connection too, so the report shows how many guest feeds
  // the host is decoding and whether decode is dropping frames (the load that
  // scales with headcount and overwhelms the host at 4-5 screens).
  attachGuestPc(pc: RTCPeerConnection) {
    this.guestPc = pc;
    this.prevDecoded = 0; this.prevDecTs = 0;
  }

  private startStats() {
    this.stopStats();
    this.statsTimer = setInterval(() => { this.sampleStats().catch(() => {}); }, 5000);
  }
  stopStats() { if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; } }

  private async sampleStats() {
    const pc = this.pc;
    if (!pc || pc.connectionState === "closed") return;
    const out: Record<string, unknown> = {};
    try {
      const stats = await pc.getStats();
      let vid: any = null, pair: any = null;
      stats.forEach((r: any) => {
        if (r.type === "outbound-rtp" && r.kind === "video") vid = r;
        if (r.type === "candidate-pair" && (r.nominated || r.state === "succeeded")) pair = r;
      });
      if (vid) {
        const now = vid.timestamp || Date.now();
        if (this.prevTs && now > this.prevTs) out.kbps = Math.round(((vid.bytesSent - this.prevBytes) * 8) / (now - this.prevTs));
        this.prevBytes = vid.bytesSent; this.prevTs = now;
        out.fps = Math.round(vid.framesPerSecond || 0);
        if (vid.frameWidth) out.res = `${vid.frameWidth}x${vid.frameHeight}`;
        out.lost = vid.packetsLost;
        out.nack = vid.nackCount;
        if (vid.qualityLimitationReason && vid.qualityLimitationReason !== "none") out.limit = vid.qualityLimitationReason;
      }
      if (pair?.currentRoundTripTime != null) out.rttMs = Math.round(pair.currentRoundTripTime * 1000);
    } catch {}
    // Incoming guest feeds: how many we're decoding, total decode fps, dropped
    // frames (the overload signal), and the largest incoming resolution.
    const gpc = this.guestPc;
    if (gpc && gpc.connectionState !== "closed") {
      try {
        const gs = await gpc.getStats();
        let screens = 0, framesDecoded = 0, dropped = 0, maxW = 0, maxH = 0;
        gs.forEach((r: any) => {
          if (r.type === "inbound-rtp" && r.kind === "video") {
            screens++;
            framesDecoded += r.framesDecoded || 0;
            dropped += r.framesDropped || 0;
            if (r.frameWidth) { maxW = Math.max(maxW, r.frameWidth); maxH = Math.max(maxH, r.frameHeight); }
          }
        });
        out.screens = screens;
        const nowG = Date.now();
        if (this.prevDecTs && nowG > this.prevDecTs) out.decFps = Math.round(((framesDecoded - this.prevDecoded) * 1000) / (nowG - this.prevDecTs));
        this.prevDecoded = framesDecoded; this.prevDecTs = nowG;
        if (dropped) out.inDrop = dropped;
        if (maxW) out.inRes = `${maxW}x${maxH}`;
      } catch {}
    }
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    if (mem) out.heapMB = Math.round(mem.usedJSHeapSize / 1048576);
    // Flag likely-bad conditions so they stand out in the report.
    const bad = (out.limit && out.limit !== "none") || (typeof out.rttMs === "number" && out.rttMs > 600) || (typeof out.inDrop === "number" && out.inDrop > 60);
    this.add(bad ? "warn" : "info", "stats", out);
  }

  end(reason: string): DiagSession {
    this.add("info", "session-end", { reason, durationSec: Math.round((Date.now() - this.startedAt) / 1000) });
    this.stopStats();
    this.pc = null;
    this.guestPc = null;
    const session: DiagSession = { sessionId: this.sessionId, startedAt: this.startedAt, endedAt: Date.now(), reason, entries: this.entries.slice() };
    try {
      const hist: DiagSession[] = JSON.parse(localStorage.getItem(LS_HISTORY) || "[]");
      hist.unshift(session);
      localStorage.setItem(LS_HISTORY, JSON.stringify(hist.slice(0, HISTORY_KEEP)));
      localStorage.removeItem(LS_CURRENT);
    } catch {}
    this.sessionId = "";
    return session;
  }

  // Current session as a server-flushable payload (entries capped for size).
  snapshot(): DiagSession {
    return { sessionId: this.sessionId, startedAt: this.startedAt, entries: this.entries.slice(-500) };
  }

  history(): DiagSession[] {
    try { return JSON.parse(localStorage.getItem(LS_HISTORY) || "[]"); } catch { return []; }
  }
}

export const blog = new BroadcastLog();
