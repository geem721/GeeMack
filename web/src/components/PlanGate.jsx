import { useCallback, useEffect, useState } from "react";
import { getBillingStatus } from "../api/billing.js";
import BillingSection from "./BillingSection.jsx";
import "./PlanGate.css";

// Launch gate: with BILLING_REQUIRE_PLAN on, a signed-in user with no paid plan (and not
// owner-exempt) sees a plan picker instead of the app. The server enforces 0 allowances
// regardless, so if the status check fails we let them through rather than lock out a
// paying customer on a transient error. ?plangate=preview shows the screen to any account
// (client-only, for checking the layout without flipping the server switch).
const needsPlan = (s) => !!(s && s.requirePlan && s.effectivePlan === "none" && !s.exempt);
const SUPPORT_EMAIL = ["geem721", "gmail.com"].join("@");

export default function PlanGate({ user, signOutUser, children }) {
  // Read before BillingSection's effect strips ?billing= from the URL.
  const [returnedFromCheckout] = useState(
    () => new URLSearchParams(window.location.search).get("billing") === "success"
  );
  const [preview] = useState(() => new URLSearchParams(window.location.search).get("plangate") === "preview");
  const [status, setStatus] = useState(null);
  const [checked, setChecked] = useState(false);
  const [slow, setSlow] = useState(false);

  const check = useCallback(async () => {
    try {
      const s = await getBillingStatus();
      setStatus(s);
      return s;
    } catch (e) {
      console.warn("[plangate] status check failed, server still enforces allowances:", e.message);
      setStatus(null);
      return null;
    } finally {
      setChecked(true);
    }
  }, []);

  useEffect(() => {
    check();
  }, [check, user?.uid]);

  const gated = preview || needsPlan(status);

  // The Stripe webhook can land a few seconds after the redirect back: poll until the plan shows up.
  useEffect(() => {
    if (preview || !gated || !returnedFromCheckout) return;
    let tries = 0;
    const id = setInterval(async () => {
      tries += 1;
      const s = await check();
      if (!needsPlan(s)) clearInterval(id);
      else if (tries >= 20) {
        clearInterval(id);
        setSlow(true);
      }
    }, 2000);
    return () => clearInterval(id);
  }, [preview, gated, returnedFromCheckout, check]);

  if (!checked) return <div className="plangate-loading">Loading…</div>;
  if (!gated) return children;

  return (
    <div className="plangate">
      <header className="plangate-header">
        <span className="app-title">TalkBridge</span>
        <span className="plangate-email">{user.email}</span>
        <button className="btn btn-secondary" onClick={signOutUser}>
          Sign Out
        </button>
      </header>
      <div className="plangate-body">
        <h1>Choose a plan to get started</h1>
        <p className="plangate-lead">
          Every plan includes every feature. Plans differ only in monthly allowances, and you can change or cancel anytime.
        </p>
        {preview && <div className="plangate-note">Preview mode: this is what accounts without a plan see at launch.</div>}
        {slow && (
          <div className="plangate-note">
            Your payment went through but your plan is still activating. Refresh this page in a minute. If it still
            doesn't show, email {SUPPORT_EMAIL}.
          </div>
        )}
        <BillingSection variant="gate" />
        <p className="plangate-links">
          <a href="https://talk-bridge.org/#pricing" target="_blank" rel="noreferrer">Compare plans</a>
          {" · "}
          <a href="https://talk-bridge.org/terms/" target="_blank" rel="noreferrer">Terms</a>
          {" · "}
          <a href="https://talk-bridge.org/privacy/" target="_blank" rel="noreferrer">Privacy</a>
        </p>
      </div>
    </div>
  );
}
