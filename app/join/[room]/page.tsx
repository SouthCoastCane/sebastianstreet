"use client";

import { useParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RealtimeSession } from "@/lib/realtimeClient";
import LiveChat from "@/components/LiveChat";
import { GuestBackground, type BgMode } from "@/lib/guestBackground";

const WS_BASE = process.env.NEXT_PUBLIC_CHAT_WS_URL || "";
type AV = "both" | "video" | "audio" | "neither";
type Participant = { id: string; name: string; role: string; sessionId?: string; hasVideo: boolean; hasAudio: boolean };
type View = "everyone" | "me";

// A remote participant's live video/audio tile. Keeps its own <video> in sync
// with the (live) MediaStream it's given. Reports its element up (so a user tap
// can unlock audio on mobile) and flags when autoplay-with-sound is blocked.
function RemoteTile({ stream, label, muted, onEl }: { stream: MediaStream; label: string; muted: boolean; onEl?: (el: HTMLVideoElement | null) => void }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const v = ref.current;
    if (!v) return;
    v.srcObject = stream;
    onEl?.(v);
    v.play?.().catch(() => {}); // starts muted, so this reliably plays on mobile
    return () => onEl?.(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream]);
  return (
    <div className="green-tile">
      <video ref={ref} autoPlay playsInline muted={muted} />
      <span className="green-self-tag">{label}</span>
    </div>
  );
}

export default function GuestJoinPage() {
  const params = useParams<{ room: string }>();
  const room = `rt-${params.room}`;

  const [name, setName] = useState("");
  const [av, setAv] = useState<AV>("both");
  const [joined, setJoined] = useState(false);
  const [status, setStatus] = useState("");
  const [roster, setRoster] = useState<Participant[]>([]);
  // What the guest is looking at: the whole show (everyone) or just themselves.
  const [view, setView] = useState<View>("everyone");
  // Remote participants we're showing (host + other guests), by SFU session id.
  const [remotes, setRemotes] = useState<{ sid: string; name: string }[]>([]);
  // Local mic/camera controls (what the guest is publishing).
  const [hasMic, setHasMic] = useState(false);
  const [hasCam, setHasCam] = useState(false);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [sharing, setSharing] = useState(false);
  // Guest-side background (blur / virtual background), processed on this device.
  const [bgMode, setBgMode] = useState<BgMode>("off");
  const [bgReady, setBgReady] = useState(false);
  // Mobile browsers autoplay remote video MUTED; sound needs a user gesture.
  // Remote tiles start muted (so video always plays); a prominent button
  // unmutes + replays every remote tile on tap.
  const [soundOn, setSoundOn] = useState(false);
  const soundOnRef = useRef(false);
  const remoteEls = useRef<Set<HTMLVideoElement>>(new Set());
  function unmuteEl(v: HTMLVideoElement) {
    v.muted = false;
    // Re-attach the stream so mobile browsers pick up audio tracks that arrived
    // AFTER the element mounted (the host's mic often connects a moment later).
    try { const s = v.srcObject; v.srcObject = null; v.srcObject = s; } catch {}
    v.play?.().catch(() => {});
  }
  function enableSound() {
    soundOnRef.current = true;
    setSoundOn(true);
    remoteEls.current.forEach(unmuteEl);
  }

  const localVideo = useRef<HTMLVideoElement | null>(null);
  const localStream = useRef<MediaStream | null>(null);
  const screenStream = useRef<MediaStream | null>(null);
  const remoteStreams = useRef<Map<string, MediaStream>>(new Map());
  const nameBySession = useRef<Map<string, string>>(new Map());
  const expectVideo = useRef<Set<string>>(new Set()); // sids the roster says should have video
  const repullTries = useRef<Map<string, number>>(new Map()); // cap self-heal re-pulls per sid
  const bg = useRef<GuestBackground | null>(null);
  const bgInput = useRef<HTMLInputElement | null>(null);
  const rtc = useRef<RealtimeSession | null>(null);
  const ws = useRef<WebSocket | null>(null);
  const meId = useRef<string>("");
  const subscribed = useRef<Set<string>>(new Set());

  async function join(nameArg?: string, avArg?: AV) {
    setStatus("Joining...");
    meId.current = crypto.randomUUID();
    const useName = (nameArg ?? name).trim();
    const useAv = avArg ?? av;
    const wantVideo = useAv === "both" || useAv === "video";
    const wantAudio = useAv === "both" || useAv === "audio";

    try {
      if (wantVideo || wantAudio) {
        // Cap the guest camera at 360p/24fps. Guests appear in small grid tiles,
        // but an uncapped webcam sends 720p+; the host must DECODE every guest
        // feed on top of compositing + encoding the 1080p program, so 4-5 full-res
        // guests overwhelm the host's GPU/renderer and crash the broadcast. A low
        // capture res cuts that decode load several-fold with no visible loss.
        const video = wantVideo
          ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24, max: 30 } }
          : false;
        const stream = await navigator.mediaDevices.getUserMedia({ video, audio: wantAudio });
        localStream.current = stream;
        setHasMic(stream.getAudioTracks().length > 0);
        setHasCam(stream.getVideoTracks().length > 0);
        // If they have a camera, route it through the background processor so
        // blur / virtual background can be applied on their own device.
        if (stream.getVideoTracks().length > 0) {
          const proc = new GuestBackground((r) => setBgReady(r));
          await proc.start(stream);
          bg.current = proc;
        }
      }
    } catch {
      setStatus("Camera/mic permission denied. You can still join with them off.");
    }

    let sessionId: string | undefined;
    try {
      // Separate each remote by SFU session id so we can show everyone, not
      // just merge them into one stream.
      const session = new RealtimeSession((sid, track) => {
        let ms = remoteStreams.current.get(sid);
        if (!ms) { ms = new MediaStream(); remoteStreams.current.set(sid, ms); }
        ms.addTrack(track);
        setRemotes((prev) => (prev.some((r) => r.sid === sid) ? [...prev] : [...prev, { sid, name: nameBySession.current.get(sid) || "Guest" }]));
      });
      rtc.current = session;
      // With background OFF, publish the RAW camera track (not the canvas) so the
      // feed keeps running at full framerate even when the tab is minimized. The
      // processing canvas (blur/virtual bg) is only used when a background is on.
      const publishStream = (bgMode !== "off" && bg.current) ? bg.current.stream() : localStream.current;
      if (publishStream) {
        await session.publish(publishStream);
        sessionId = session.sessionId; // set by publish (Cloudflare creates the session there)
      }
    } catch {
      // Realtime not configured / no media - still join the room roster.
    }

    const participant: Participant = {
      id: meId.current, name: useName || "Guest", role: "guest",
      sessionId, hasVideo: wantVideo, hasAudio: wantAudio,
    };
    // Remember the session so a page refresh re-joins seamlessly (a refresh
    // shouldn't drop the guest out of the show).
    try { sessionStorage.setItem("ssjoin-" + room, JSON.stringify({ name: useName, av: useAv })); } catch {}
    if (useName && name !== useName) setName(useName);
    if (useAv !== av) setAv(useAv);

    if (WS_BASE) {
      const sock = new WebSocket(`${WS_BASE}/room/${room}/ws`);
      ws.current = sock;
      sock.onopen = () => sock.send(JSON.stringify({ type: "studio", action: "join", participant }));
      sock.onmessage = (e) => {
        let d: any; try { d = JSON.parse(e.data); } catch { return; }
        if (d.type === "studio" && d.action === "roster") {
          setRoster(d.participants);
          const ownSid = rtc.current?.sessionId;
          const present = new Set((d.participants as Participant[]).map((p) => p.sessionId).filter(Boolean) as string[]);
          // Pull EVERYONE else in the room (host + other guests) we don't have yet.
          (d.participants as Participant[]).forEach((p) => {
            const sid = p.sessionId;
            if (!sid || sid === ownSid) return;
            if (p.hasVideo) expectVideo.current.add(sid); else expectVideo.current.delete(sid);
            if (subscribed.current.has(sid) || !rtc.current) return;
            subscribed.current.add(sid);
            nameBySession.current.set(sid, p.name + (p.role === "host" ? " (host)" : ""));
            rtc.current.pull(sid, ["video", "audio"]).catch(() => subscribed.current.delete(sid));
          });
          // Prune anyone who left or refreshed, so their stale/ghost tile is
          // removed instead of lingering (or duplicating on reconnect).
          subscribed.current.forEach((sid) => {
            if (!present.has(sid)) {
              subscribed.current.delete(sid);
              try { remoteStreams.current.get(sid)?.getTracks().forEach((t) => t.stop()); } catch {}
              remoteStreams.current.delete(sid);
              nameBySession.current.delete(sid);
            }
          });
          setRemotes((prev) => prev.filter((r) => present.has(r.sid)).map((r) => ({ ...r, name: nameBySession.current.get(r.sid) || r.name })));
        }
      };
    }

    setJoined(true);
    setStatus("You're in. The host can see you and will bring you on air.");
  }

  useEffect(() => {
    // Closing the tab or navigating away: announce the leave so we don't linger
    // as a ghost in the roster. (On a refresh the next load re-joins from
    // sessionStorage, so this is safe.)
    const bye = () => {
      try { ws.current?.send(JSON.stringify({ type: "studio", action: "leave" })); } catch {}
      try { ws.current?.close(); } catch {}
    };
    window.addEventListener("pagehide", bye);
    return () => {
      window.removeEventListener("pagehide", bye);
      ws.current?.close();
      rtc.current?.close();
      localStream.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Auto-rejoin after a page refresh: if this browser had joined this room, come
  // back in with the same name/settings instead of dropping to the join screen.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem("ssjoin-" + room);
      if (saved) { const s = JSON.parse(saved); join(s.name, s.av); }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Self-heal the show feed + surface the exact track state. If someone who
  // should have video (the host) isn't delivering live frames, re-pull them;
  // and publish a plain-English status so the guest sees "reconnecting" and we
  // can see WHY (no track / muted / ended) from a screenshot.
  const [feedStatus, setFeedStatus] = useState("");
  useEffect(() => {
    if (!joined) return;
    const tick = () => {
      const sess = rtc.current;
      if (!sess) return;
      const notes: string[] = [];
      for (const sid of expectVideo.current) {
        if (sid === sess.sessionId) continue;
        const name = nameBySession.current.get(sid) || "host";
        const ms = remoteStreams.current.get(sid);
        const vt = ms?.getVideoTracks()[0];
        const at = ms?.getAudioTracks()[0];
        const st = (t?: MediaStreamTrack) => (!t ? "none" : t.readyState !== "live" ? t.readyState : t.muted ? "muted" : "live");
        const flowing = vt && vt.readyState === "live" && !vt.muted;
        if (flowing) { repullTries.current.delete(sid); continue; }
        notes.push(`${name}: video ${st(vt)} · audio ${st(at)}`);
        const tries = repullTries.current.get(sid) || 0;
        if (tries < 8) { repullTries.current.set(sid, tries + 1); sess.pull(sid, ["video", "audio"]).catch(() => {}); }
      }
      setFeedStatus(notes.length ? `Reconnecting to the show… (${notes.join("; ")})` : "");
    };
    tick();
    const id = setInterval(tick, 3000);
    return () => clearInterval(id);
  }, [joined]);

  // (Re)attach the local preview whenever the joined view mounts or the guest
  // switches views (the <video> element remounts on a view change).
  useEffect(() => {
    if (!joined) return;
    const preview = sharing && screenStream.current
      ? screenStream.current
      : (bg.current ? bg.current.stream() : localStream.current);
    if (localVideo.current && preview) { localVideo.current.srcObject = preview; localVideo.current.play?.().catch(() => {}); }
  }, [joined, view, sharing]);

  // Leave the show: tear down the connection and return to the join screen.
  function leave() {
    try { sessionStorage.removeItem("ssjoin-" + room); } catch {} // don't auto-rejoin after an intentional leave
    // Tell the room we're leaving BEFORE closing, so the host/other guests drop
    // us from the roster immediately instead of waiting on a disconnect that the
    // hibernating Durable Object may not notice for a while (ghost participant).
    try { ws.current?.send(JSON.stringify({ type: "studio", action: "leave" })); } catch {}
    try { ws.current?.close(); } catch {}
    try { rtc.current?.close(); } catch {}
    try { bg.current?.stop(); } catch {}
    bg.current = null;
    localStream.current?.getTracks().forEach((t) => t.stop());
    localStream.current = null;
    screenStream.current?.getTracks().forEach((t) => t.stop());
    screenStream.current = null;
    setSharing(false);
    remoteStreams.current = new Map();
    nameBySession.current = new Map();
    subscribed.current = new Set();
    setRemotes([]);
    setRoster([]);
    setView("everyone");
    setBgMode("off");
    setBgReady(false);
    setJoined(false);
    setStatus("");
  }

  // Guest background controls (processed on-device).
  // Swap the PUBLISHED video track so what the host (and thus the website +
  // YouTube) sees matches the guest's choice: raw camera when off (survives a
  // minimized tab), the processed canvas when a background is on. Without this
  // the background would only show in the guest's own local preview.
  function publishForBg(m: BgMode) {
    const sender = videoSender();
    if (!sender || sharing) return;
    const track = m === "off"
      ? localStream.current?.getVideoTracks()[0]
      : bg.current?.stream().getVideoTracks()[0];
    if (track) sender.replaceTrack(track).catch(() => {});
  }
  function pickBgMode(m: BgMode) {
    setBgMode(m);
    bg.current?.setMode(m);
    publishForBg(m);
  }
  function pickBgImage(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]; e.target.value = "";
    if (!file || !bg.current) return;
    const reader = new FileReader();
    reader.onload = () => {
      bg.current!.setImage(String(reader.result || ""));
      bg.current!.setMode("image");
      setBgMode("image");
      publishForBg("image"); // push the processed canvas to the program feed
    };
    reader.readAsDataURL(file);
  }

  // Toggle the local mic / camera by enabling/disabling the published track.
  function toggleMic() {
    const track = localStream.current?.getAudioTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setMicOn(track.enabled);
  }
  function toggleCam() {
    const track = localStream.current?.getVideoTracks()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    setCamOn(track.enabled);
  }

  // Share the guest's screen: swap the published video track for the screen
  // capture (no renegotiation needed - replaceTrack keeps the same sender).
  function videoSender() {
    return rtc.current?.pc.getSenders().find((s) => s.track && s.track.kind === "video") || null;
  }
  async function shareScreen() {
    const sender = videoSender();
    if (!sender) { setStatus("Turn your camera on before sharing your screen."); return; }
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false } as MediaStreamConstraints);
      const track = s.getVideoTracks()[0];
      if (!track) return;
      screenStream.current = s;
      await sender.replaceTrack(track);
      if (localVideo.current) { localVideo.current.srcObject = s; localVideo.current.play?.().catch(() => {}); }
      track.onended = () => { stopScreen(); }; // user hit the browser's "Stop sharing"
      setSharing(true);
    } catch { /* user cancelled the picker */ }
  }
  async function stopScreen() {
    screenStream.current?.getTracks().forEach((t) => t.stop());
    screenStream.current = null;
    const camTrack = (bgMode !== "off" && bg.current ? bg.current.stream() : localStream.current)?.getVideoTracks()[0] || null;
    await videoSender()?.replaceTrack(camTrack);
    setSharing(false);
  }

  if (!joined) {
    return (
      <div className="signin-wrap">
        <div className="signin-card" style={{ maxWidth: 460 }}>
          <h2 className="anton" style={{ fontSize: "2rem", textAlign: "center" }}>Join the show</h2>
          <p className="st">You&apos;ve been invited onto the show. Pick how you want to come in.</p>
          <div className="form-field"><label>Your name</label><input type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" /></div>
          <div className="form-field">
            <label>Camera &amp; mic</label>
            <div className="filters" style={{ marginBottom: 0 }}>
              {(["both", "video", "audio", "neither"] as AV[]).map((opt) => (
                <button key={opt} type="button" className={`filter-btn${av === opt ? " active" : ""}`} onClick={() => setAv(opt)}>
                  {opt === "both" ? "Video + audio" : opt === "video" ? "Video only" : opt === "audio" ? "Audio only" : "Neither"}
                </button>
              ))}
            </div>
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} onClick={() => join()}>Join the show</button>
          {status && <p className="form-note">{status}</p>}
        </div>
      </div>
    );
  }

  const selfTile = (
    <div className="green-tile">
      {hasCam ? (
        <>
          <video ref={localVideo} autoPlay playsInline muted style={{ display: camOn ? "block" : "none" }} />
          {!camOn && <div className="green-self-off">Camera off</div>}
        </>
      ) : (
        <div className="green-self-off">Camera off</div>
      )}
      <span className="green-self-tag">You</span>
    </div>
  );

  return (
    <div className="wrap" style={{ paddingTop: 40, paddingBottom: 60 }}>
      <div className="green-head">
        <div>
          <span className="eyebrow">Green room</span>
          <h1 className="anton" style={{ fontSize: "clamp(28px,5vw,48px)", marginBottom: 4 }}>You&apos;re in the show</h1>
        </div>
        <button className="btn btn-ghost" type="button" onClick={leave}>Leave the show</button>
      </div>

      <div className="livegrid">
        <div>
          {/* Guest view toggle: watch the whole show, or just yourself. */}
          <div className="filters" style={{ marginBottom: 12 }}>
            <button type="button" className={`filter-btn${view === "everyone" ? " active" : ""}`} onClick={() => setView("everyone")}>See everyone</button>
            <button type="button" className={`filter-btn${view === "me" ? " active" : ""}`} onClick={() => setView("me")}>Just me</button>
          </div>

          <div className="green-stage">
            {view === "me" ? (
              // Just me: your own camera fills the stage.
              <>
                {hasCam && camOn ? (
                  <video ref={localVideo} autoPlay playsInline muted className="green-host" />
                ) : (
                  <div className="green-wait">Your camera is off</div>
                )}
                <span className="green-self-tag" style={{ left: 12, right: "auto" }}>You</span>
              </>
            ) : (
              // Everyone: a grid of all participants (host + guests) plus you.
              <div
                className="green-grid"
                style={{
                  position: "absolute", inset: 0, display: "grid", gap: 8, padding: 8,
                  gridTemplateColumns: `repeat(auto-fit, minmax(min(100%, 200px), 1fr))`,
                  alignContent: "center",
                }}
              >
                {remotes.map((r) => (
                  <RemoteTile
                    key={r.sid}
                    stream={remoteStreams.current.get(r.sid) as MediaStream}
                    label={r.name}
                    muted={!soundOn}
                    onEl={(el) => { if (el) { remoteEls.current.add(el); if (soundOnRef.current) unmuteEl(el); } }}
                  />
                ))}
                {selfTile}
                {remotes.length === 0 && (
                  <div className="green-wait" style={{ gridColumn: "1 / -1" }}>Waiting for the host and other guests...</div>
                )}
              </div>
            )}

            {!soundOn && remotes.length > 0 && (
              <button type="button" className="green-sound-unlock" onClick={enableSound}>
                Tap to turn on sound
              </button>
            )}

            {(hasMic || hasCam) && (
              <div className="green-controls">
                {hasMic && <button type="button" className={`green-ctrl${micOn ? "" : " off"}`} onClick={toggleMic}>{micOn ? "Mute" : "Unmute"}</button>}
                {hasCam && <button type="button" className={`green-ctrl${camOn ? "" : " off"}`} onClick={toggleCam}>{camOn ? "Camera off" : "Camera on"}</button>}
                {hasCam && <button type="button" className={`green-ctrl${sharing ? " off" : ""}`} onClick={sharing ? stopScreen : shareScreen}>{sharing ? "Stop sharing" : "Share screen"}</button>}
              </div>
            )}
          </div>

          <p className="form-ok" style={{ marginTop: 16 }}>{status}</p>
          {feedStatus && <p className="form-note" style={{ marginTop: 6, color: "var(--amber)" }}>{feedStatus}</p>}

          {hasCam && (
            <div className="panel" style={{ marginTop: 20 }}>
              <div className="mod-row" style={{ alignItems: "center", marginBottom: 10 }}>
                <div>
                  <h3 style={{ margin: 0 }}>Background</h3>
                  <div className="panel-sub" style={{ marginBottom: 0 }}>
                    Runs on your device - everyone in the show sees it.{bgMode !== "off" && !bgReady ? " Loading the AI model..." : ""}
                  </div>
                </div>
              </div>
              <div className="filters" style={{ marginBottom: 0 }}>
                <button type="button" className={`filter-btn${bgMode === "off" ? " active" : ""}`} onClick={() => pickBgMode("off")}>Off</button>
                <button type="button" className={`filter-btn${bgMode === "blur" ? " active" : ""}`} onClick={() => pickBgMode("blur")}>Blur</button>
                <button type="button" className={`filter-btn${bgMode === "image" ? " active" : ""}`} onClick={() => bgInput.current?.click()}>Virtual background</button>
              </div>
              <input ref={bgInput} type="file" accept="image/*" hidden onChange={pickBgImage} />
            </div>
          )}

          <div className="panel" style={{ marginTop: 20 }}>
            <h3>In the room</h3>
            {roster.map((p) => (
              <div className="dest-row" key={p.id}>
                <div><div className="dest-name">{p.name}{p.role === "host" ? " (host)" : ""}</div>
                  <div className="dest-meta">{p.hasVideo ? "video" : "no video"} · {p.hasAudio ? "audio" : "muted"}</div></div>
              </div>
            ))}
          </div>
        </div>

        <LiveChat asGuest={name.trim() || "Guest"} />
      </div>
    </div>
  );
}
