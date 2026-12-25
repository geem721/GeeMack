// Streams the call's microphone to the server for captions, and keeps it running.
// Phones drop the connection when you leave the app (to send an invite, say), and LiveKit
// can swap the microphone track when you come back. Either one used to end your captions
// for the rest of the call. This checks every few seconds and starts again when needed.
// It listens to the call's own track rather than opening the mic twice, so muting the call
// mutes the captions too.
import { WS_ORIGIN } from "./platform.js";

const CHECK_MS = 3000;

export function openCaptionStream({ getTrack, lang, onText }) {
  let stopped = false;
  let ws = null;
  let recorder = null;
  let track = null;

  function close() {
    const oldRecorder = recorder;
    const oldWs = ws;
    recorder = ws = track = null;
    if (oldRecorder && oldRecorder.state !== "inactive") oldRecorder.stop();
    if (oldWs) oldWs.close();
  }

  function open() {
    const mic = getTrack();
    if (!mic || mic.readyState !== "live") return; // no mic right now; the next check tries again
    const socket = new WebSocket(`${WS_ORIGIN}/ws/transcribe?lang=${lang}`);
    ws = socket;
    track = mic;
    let sending = Promise.resolve(); // keeps audio chunks in order
    socket.onopen = () => {
      if (ws !== socket) return;
      try {
        recorder = new MediaRecorder(new MediaStream([mic]), { mimeType: "audio/webm;codecs=opus" });
      } catch (err) {
        console.error("[caption] this device can't record caption audio:", err);
        stop();
        return;
      }
      recorder.ondataavailable = (e) => {
        if (e.data.size === 0) return;
        sending = sending
          .then(() => e.data.arrayBuffer())
          .then((buf) => { if (socket.readyState === WebSocket.OPEN) socket.send(buf); })
          .catch(() => {});
      };
      recorder.start(250);
    };
    socket.onmessage = (event) => {
      if (stopped) return;
      const data = JSON.parse(event.data);
      if (data.type === "transcript" && data.text) onText(data.text);
    };
    socket.onerror = (e) => console.error("Caption WS error:", e);
  }

  function isHealthy() {
    if (!ws) return false;
    if (ws.readyState === WebSocket.CONNECTING) return true;
    return (
      ws.readyState === WebSocket.OPEN &&
      recorder?.state === "recording" &&
      track.readyState === "live" &&
      track === getTrack()
    );
  }

  function check() {
    if (stopped || isHealthy()) return;
    console.log("[caption] restarting mic captions");
    close();
    open();
  }

  function onVisible() {
    if (document.visibilityState === "visible") check();
  }

  function stop() {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
    close();
  }

  const timer = setInterval(check, CHECK_MS);
  document.addEventListener("visibilitychange", onVisible);
  open();
  return { stop };
}
