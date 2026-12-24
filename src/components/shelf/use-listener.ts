"use client";

// The shelf tablet's ear: is a record playing, and which one?
//
// The microphone is only measured on the tablet, four times a second; audio
// leaves it only as a ~10-second clip, and only when there is sustained
// sound, and only as often as it takes:
//   - sound after a quiet spell (a record put on, a side turned over) →
//     name it, once the needle has settled;
//   - named → check again every 8 minutes (a new track, or a record swapped
//     without a pause);
//   - not named → again after 20 s, 1 min, 5 min, 15 min, then hourly while
//     the sound goes on (talk, the TV, something not on the shelf).
// Each clip goes to the Pi (/api/shelf/TOKEN/listen), which asks AudD.
import { useCallback, useEffect, useRef, useState } from "react";

export type ListenStatus =
  | "off"
  | "ask"          // needs someone to allow the microphone
  | "blocked"      // the microphone was refused
  | "unsupported"  // no microphone, or no way to record it
  | "paused"       // allowed, but the browser wants a tap before it will listen
  | "listening"
  | "naming";      // a clip is being recorded and named

export interface HeardRecord {
  id: number;
  position: string | null;
  /** Where in the song the clip began (s). */
  timecode: number | null;
  /** When the clip began (ms). */
  at: number;
}

const TICK_MS = 250;
const CLIP_MS = 10_000;
const SETTLE_MS = 4_000;            // sound this long before a first try: past the needle drop
const GAP_MS = 6_000;               // the quiet between two tracks is still "playing"
const NEW_SOUND_AFTER_MS = 15_000;  // quiet this long, then sound: a new side or record
const RECHECK_MS = 8 * 60_000;
// Nothing named: the TV, talk, a loud fan — less and less often while it goes on.
const MISS_RETRY_MS = [20_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
// Sound this far above the room's quiet is something playing (a record put on
// in a quiet room, however softly)…
const ABOVE_QUIET_DB = 12;
// …and so is anything this loud, even if it was already playing when the
// tablet started listening, so that it is all the "quiet" it has heard. A
// quiet room is about -65 dBFS, a fan about -55.
const PLAYING_DB = -50;
const ERROR_RETRY_MS = 2 * 60_000;
const LIMIT_RETRY_MS = 15 * 60_000;
/** Quiet this long: nothing is playing any more. */
export const QUIET_DONE_MS = 3 * 60_000;

type Live = { stream: MediaStream; ctx: AudioContext; analyser: AnalyserNode };

export function useListener({
  token, enabled, onHeard, onMiss, onQuiet,
}: {
  token: string;
  enabled: boolean;
  onHeard: (r: HeardRecord) => void;
  /** Named nothing on the shelf; `heardSomething` = it named a song, just not one of these records. */
  onMiss: (heardSomething: boolean) => void;
  onQuiet: () => void;
}): { status: ListenStatus; allow: () => void } {
  const [status, setStatus] = useState<ListenStatus>("off");
  const statusNow = useRef(status);
  statusNow.current = status;
  const live = useRef<Live | null>(null);
  const calls = useRef({ onHeard, onMiss, onQuiet });
  calls.current = { onHeard, onMiss, onQuiet };

  const stop = useCallback(() => {
    live.current?.stream.getTracks().forEach((t) => t.stop());
    live.current?.ctx.close().catch(() => {});
    live.current = null;
  }, []);

  const start = useCallback(async (fromTap: boolean) => {
    const l = live.current;
    if (l) {
      if (l.ctx.state !== "running") await l.ctx.resume().catch(() => {});
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return setStatus("unsupported");
    try {
      // Raw sound: the call-audio clean-up fights music.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AC();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      // Through a silent gain to the output, or some browsers never run it.
      const mute = ctx.createGain();
      mute.gain.value = 0;
      ctx.createMediaStreamSource(stream).connect(analyser);
      analyser.connect(mute);
      mute.connect(ctx.destination);
      live.current = { stream, ctx, analyser };
      ctx.onstatechange = () => setStatus((s) => (ctx.state === "running" ? (s === "naming" ? s : "listening") : "paused"));
      stream.getAudioTracks()[0]?.addEventListener("ended", () => { stop(); setStatus("off"); });
      if (ctx.state !== "running") await ctx.resume().catch(() => {});
      setStatus(ctx.state === "running" ? "listening" : "paused");
    } catch (e) {
      const name = (e as DOMException)?.name;
      setStatus(name === "NotAllowedError" || name === "SecurityError" ? (fromTap ? "blocked" : "ask") : "unsupported");
    }
  }, [stop]);

  // Start when switched on — straight away if the microphone is already
  // allowed, else wait for someone to tap "Allow".
  useEffect(() => {
    if (!enabled) { stop(); setStatus("off"); return; }
    let cancelled = false;
    (async () => {
      let state: PermissionState | "unknown" = "unknown";
      try { state = (await navigator.permissions.query({ name: "microphone" as PermissionName })).state; } catch {}
      if (cancelled) return;
      if (state === "denied") setStatus("blocked");
      else if (state === "prompt") setStatus("ask");
      else start(false);
    })();
    // Any tap wakes a paused ear. Capture: the slideshow stops its tap.
    const onTap = () => {
      const l = live.current;
      if (l && l.ctx.state !== "running") l.ctx.resume().catch(() => {});
    };
    window.addEventListener("pointerdown", onTap, { capture: true });
    return () => {
      cancelled = true;
      window.removeEventListener("pointerdown", onTap, { capture: true });
      stop();
    };
  }, [enabled, start, stop]);

  // The ear itself.
  useEffect(() => {
    if (!enabled) return;
    const s = {
      began: Date.now(), floor: NaN, recent: [] as number[], lastLoud: 0, soundSince: 0,
      fresh: true, nextTry: 0, misses: 0, busy: false, quietSaid: false, retryStart: Date.now(),
    };
    const buf = new Float32Array(2048);

    const name = async (l: Live) => {
      s.busy = true;
      setStatus("naming");
      const at = Date.now();
      try {
        const clip = await record(l.stream, CLIP_MS);
        const form = new FormData();
        form.set("clip", clip, "clip");
        const res = await fetch(`/api/shelf/${token}/listen`, { method: "POST", body: form });
        if (!res.ok) {
          s.nextTry = Date.now() + (res.status === 429 ? LIMIT_RETRY_MS : ERROR_RETRY_MS);
          return;
        }
        const b = (await res.json()) as { heard: unknown; match: Omit<HeardRecord, "at"> | null };
        if (b.match) {
          s.misses = 0;
          s.nextTry = Date.now() + RECHECK_MS;
          calls.current.onHeard({ ...b.match, at });
        } else {
          s.nextTry = Date.now() + MISS_RETRY_MS[Math.min(s.misses, MISS_RETRY_MS.length - 1)];
          s.misses++;
          calls.current.onMiss(!!b.heard);
        }
      } catch {
        s.nextTry = Date.now() + ERROR_RETRY_MS;
      } finally {
        s.busy = false;
        setStatus(live.current?.ctx.state === "running" ? "listening" : live.current ? "paused" : "off");
      }
    };

    const tick = () => {
      const t = Date.now();
      const l = live.current;
      if (!l) {
        // Lost the microphone (unplugged, the app was put away): try again now and then.
        if (statusNow.current === "off" && t - s.retryStart > 60_000) { s.retryStart = t; start(false); }
        return;
      }
      if (l.ctx.state !== "running") return;
      l.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
      s.recent.push(db);
      if (s.recent.length > 4) s.recent.shift();
      const level = s.recent.reduce((a, b) => a + b, 0) / s.recent.length; // the last second

      // The room's quiet: drops straight to anything quieter, and creeps up
      // (a fan, the heating) only while nothing is playing.
      if (Number.isNaN(s.floor) || level < s.floor) s.floor = level;
      const loud = level > Math.max(s.floor + ABOVE_QUIET_DB, -65) || level > PLAYING_DB;
      if (!loud) s.floor += 0.02;

      if (loud) {
        if (!s.soundSince) s.soundSince = t;
        s.lastLoud = t;
        s.quietSaid = false;
      } else if (s.soundSince && t - s.lastLoud > GAP_MS) {
        s.soundSince = 0;
      }
      const quietFor = t - (s.lastLoud || s.began);
      if (quietFor > NEW_SOUND_AFTER_MS) { s.fresh = true; s.misses = 0; }
      if (quietFor > QUIET_DONE_MS && !s.quietSaid) { s.quietSaid = true; calls.current.onQuiet(); }

      if (s.busy || !s.soundSince || t - s.soundSince < SETTLE_MS) return;
      if (s.fresh || t >= s.nextTry) {
        s.fresh = false;
        name(l);
      }
    };
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [enabled, token, start]);

  return { status, allow: useCallback(() => { start(true); }, [start]) };
}

/** A few seconds of the microphone, compressed: WebM/Opus where the browser
 *  can, MP4/AAC on an iPad. */
function record(stream: MediaStream, ms: number): Promise<Blob> {
  const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported?.(t));
  const rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 64_000 } : undefined);
  const chunks: Blob[] = [];
  return new Promise((resolve, reject) => {
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => {
      const t = (rec.mimeType || type || "audio/webm").split(";")[0];
      resolve(new Blob(chunks, { type: t.startsWith("audio/") ? t : "audio/webm" }));
    };
    rec.onerror = () => reject(new Error("Couldn't record"));
    rec.start();
    setTimeout(() => { if (rec.state !== "inactive") rec.stop(); }, ms);
  });
}
