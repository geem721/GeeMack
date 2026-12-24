// Private room codes, shared by Group Chat and Video Call. The server creates every code
// (POST /api/private-rooms). "v-" codes are video calls and "g-" codes are group chats.
// This replaced the fixed shared rooms (general, support, ...), which put strangers together.
import { apiFetch, pageUrl } from "./platform.js";
import { auth } from "./firebase.js";

const CODE = /\b([vg])-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/i;
const PREFIX = { video: "v", chat: "g" };

// Accepts a bare code, a full invite link, or pasted text containing either.
export function findRoomCode(kind, text) {
  const m = String(text || "").match(CODE);
  return m && m[1].toLowerCase() === PREFIX[kind] ? m[0].toLowerCase() : "";
}

export function inviteUrl(kind, room) {
  const base = pageUrl();
  return kind === "video" ? `${base}?tab=videocall&room=${room}` : `${base}?room=${room}`;
}

async function request(path, options = {}) {
  const idToken = await auth.currentUser.getIdToken();
  const res = await apiFetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

export async function createPrivateRoom(kind) {
  return (await request("/api/private-rooms", { method: "POST", body: JSON.stringify({ kind }) })).id;
}

export async function checkPrivateRoom(room) {
  return (await request(`/api/private-rooms/${room}`)).id;
}
