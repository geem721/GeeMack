// Recordings are private to the account that made them, so every request is signed in.
import { SITE_ORIGIN, apiFetch } from "../platform.js";
import { auth } from "../firebase.js";

export async function signedInHeaders(contentType = "application/json") {
  const idToken = await auth.currentUser.getIdToken();
  return { "Content-Type": contentType, Authorization: `Bearer ${idToken}` };
}

// kind: "video" (video calls and meetings) or "call" (phone calls).
// Resolves to a private download address that works for a few minutes.
export async function getRecordingLink(kind, room) {
  const res = await apiFetch("/api/recordings/link", {
    method: "POST",
    headers: await signedInHeaders(),
    body: JSON.stringify({ kind, room }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) throw new Error(data.error || "Could not get the recording");
  return new URL(data.url, SITE_ORIGIN).href;
}

export async function downloadRecording(kind, room, showToast) {
  try {
    window.location.assign(await getRecordingLink(kind, room));
  } catch (e) {
    showToast(e.message, 4000);
  }
}
