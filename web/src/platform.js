// Where the app talks to. In a browser everything stays relative to the page, as before.
// Inside the Android/iOS app the page is served from https://localhost, so API calls,
// WebSockets and shared links need the real site address.
import { Capacitor } from "@capacitor/core";

export const isNative = Capacitor.isNativePlatform();

export const SITE_ORIGIN = isNative ? "https://app.talk-bridge.org" : window.location.origin;
export const WS_ORIGIN = SITE_ORIGIN.replace(/^http/, "ws");

export function apiFetch(path, options) {
  return fetch(isNative ? SITE_ORIGIN + path : path, options);
}

// Address of the app page itself, used to build invite links.
export function pageUrl() {
  return isNative ? `${SITE_ORIGIN}/` : `${window.location.origin}${window.location.pathname}`;
}
