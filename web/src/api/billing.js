// Billing API client for Settings > Plan & Billing. Same Bearer-token pattern as
// api/translate.js; checkout and portal both redirect the browser to Stripe.
import { apiFetch, isNative } from "../platform.js";
import { auth } from "../firebase.js";

async function authedFetch(path, opts = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error("You must be signed in.");
  const token = await user.getIdToken();
  const res = await apiFetch(path, {
    ...opts,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON response */ }
  if (!res.ok || data.error) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export function getBillingStatus() {
  return authedFetch("/api/billing/status");
}

export async function startCheckout(type, key, interval) {
  if (isNative) throw new Error("Plan changes aren't available in this version of the app yet.");
  const data = await authedFetch("/api/billing/create-checkout-session", {
    method: "POST",
    body: JSON.stringify({ type, key, interval }),
  });
  window.location.href = data.url;
}

export async function openBillingPortal() {
  if (isNative) throw new Error("Plan changes aren't available in this version of the app yet.");
  const data = await authedFetch("/api/billing/portal", { method: "POST" });
  window.location.href = data.url;
}
