"use client";

// Someone walking up to the shelf in the night: the front camera, a few tiny
// frames a second, compared on the tablet. No picture is kept or sent
// anywhere — only "something moved". Runs only while the screen is dark.
import { useEffect, useRef, useState } from "react";

export type CameraStatus = "off" | "ask" | "watching" | "blocked" | "unsupported";

const W = 32;
const H = 24;
const EVERY_MS = 400;
const SETTLE_MS = 2500;   // the camera's exposure finds its feet
const PIXEL_DIFF = 24;    // of 255
const SHARE = 0.06;       // of the picture changing twice running: someone moving
const BIG_SHARE = 0.3;    // or this much at once: a light coming on

export async function permissionOf(name: "camera" | "microphone"): Promise<PermissionState | "unknown"> {
  try {
    return (await navigator.permissions.query({ name: name as PermissionName })).state;
  } catch {
    return "unknown";
  }
}

/** Ask for the camera now (from a tap), so the dark screen needn't. */
export async function allowCamera(): Promise<boolean> {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
    s.getTracks().forEach((t) => t.stop());
    return true;
  } catch {
    return false;
  }
}

export function useMotion(active: boolean, onMotion: () => void): CameraStatus {
  const [status, setStatus] = useState<CameraStatus>("off");
  const call = useRef(onMotion);
  call.current = onMotion;

  useEffect(() => {
    if (!active) return;
    let stream: MediaStream | null = null;
    let video: HTMLVideoElement | null = null;
    let timer = 0;
    let stopped = false;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) return setStatus("unsupported");
      // Never put a permission prompt on a dark screen nobody is looking at.
      const state = await permissionOf("camera");
      if (stopped) return;
      if (state === "prompt") return setStatus("ask");
      if (state === "denied") return setStatus("blocked");
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 160 }, height: { ideal: 120 }, frameRate: { ideal: 5, max: 10 } },
          audio: false,
        });
      } catch (e) {
        return setStatus((e as DOMException)?.name === "NotAllowedError" ? "blocked" : "unsupported");
      }
      if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
      // Safari only plays a camera into a video that's in the page.
      video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      video.srcObject = stream;
      Object.assign(video.style, { position: "fixed", left: "0", top: "0", width: "1px", height: "1px", opacity: "0", pointerEvents: "none" });
      document.body.appendChild(video);
      await video.play().catch(() => {});
      setStatus("watching");

      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const g = canvas.getContext("2d", { willReadFrequently: true });
      const began = Date.now();
      let prev: Uint8Array | null = null;
      let hits = 0;
      let quietUntil = 0;
      timer = window.setInterval(() => {
        if (!g || !video || video.readyState < 2) return;
        g.drawImage(video, 0, 0, W, H);
        const px = g.getImageData(0, 0, W, H).data;
        const gray = new Uint8Array(W * H);
        for (let i = 0; i < gray.length; i++) gray[i] = (px[i * 4] * 3 + px[i * 4 + 1] * 6 + px[i * 4 + 2]) / 10;
        if (prev && Date.now() - began > SETTLE_MS) {
          let changed = 0;
          for (let i = 0; i < gray.length; i++) if (Math.abs(gray[i] - prev[i]) > PIXEL_DIFF) changed++;
          hits = changed > gray.length * SHARE ? hits + 1 : 0;
          if ((hits >= 2 || changed > gray.length * BIG_SHARE) && Date.now() > quietUntil) {
            hits = 0;
            quietUntil = Date.now() + 5000;
            call.current();
          }
        }
        prev = gray;
      }, EVERY_MS);
    })();
    return () => {
      stopped = true;
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
      video?.remove();
      setStatus("off");
    };
  }, [active]);

  return status;
}
