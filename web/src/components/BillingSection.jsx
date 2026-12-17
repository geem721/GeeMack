import { useCallback, useEffect, useState } from "react";
import { getBillingStatus, startCheckout, openBillingPortal } from "../api/billing.js";
import "./BillingSection.css";

// Display prices (USD, before tax). Keep in sync with the Stripe prices -- Stripe is the
// source of truth at checkout; these are only what the cards show.
const PLAN_INFO = {
  starter: { name: "Starter", month: 24.99, year: 249.9 },
  professional: { name: "Professional", month: 59.99, year: 599.9 },
  enterprise: { name: "Enterprise", month: 149.99, year: 1499.9 },
};
const TOPUP_PRICE = { translations: 5.99, docPages: 3.99, videoMin: 7.99, domesticMin: 10.99, intlMin: 14.99 };
const LABELS = {
  translations: "Translations",
  docPages: "Document pages",
  videoMin: "Video & meeting minutes",
  domesticMin: "US & Canada phone minutes",
  intlMin: "International phone minutes",
};
const lower = (k) => (k === "domesticMin" ? "US & Canada phone minutes" : LABELS[k].toLowerCase());
const ORDER = ["translations", "docPages", "videoMin", "domesticMin", "intlMin"];
const money = (n) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function BillingSection({ variant } = {}) {
  const gate = variant === "gate"; // PlanGate: plan picker only, no title/usage
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [billingInterval, setBillingInterval] = useState("month");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      setStatus(await getBillingStatus());
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    load();
    // Stripe sends people back to /?billing=success|cancelled|portal -- show a note, then clean the URL.
    const params = new URLSearchParams(window.location.search);
    const result = params.get("billing");
    if (!result) return;
    if (result === "success") setNotice("Payment received. Your plan and allowances update within a few seconds.");
    else if (result === "cancelled") setNotice("Checkout cancelled. Nothing was charged.");
    else if (result === "portal") setNotice("Back from billing. Any changes can take a few seconds to show here.");
    params.delete("billing");
    const q = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (q ? `?${q}` : "") + window.location.hash);
    if (result === "success" || result === "portal") {
      const t = setTimeout(load, 4000); // webhook may land a moment after the redirect
      return () => clearTimeout(t);
    }
  }, [load]);

  const go = async (key, fn) => {
    setBusy(key);
    setError("");
    try {
      await fn(); // redirects away on success
    } catch (e) {
      setError(e.message);
      setBusy("");
    }
  };

  if (!status) {
    return (
      <div className="quick-settings">
        {!gate && <div className="settings-title">Plan &amp; Billing</div>}
        {error ? <div className="bill-error">{error}</div> : <div className="bill-muted">Loading…</div>}
      </div>
    );
  }

  const hasPaid = !!(status.plan && status.hasCustomer);
  const planLabel = status.plan
    ? PLAN_INFO[status.plan]?.name || status.plan
    : status.effectivePlan === "starter"
      ? "Starter (free during beta)"
      : "No plan";
  const showTopups = status.billingEnabled && (status.plan || !status.requirePlan);

  return (
    <div className={"quick-settings bill" + (gate ? " bill-gate" : "")}>
      {!gate && <div className="settings-title">Plan &amp; Billing</div>}
      {notice && <div className="bill-notice">{notice}</div>}
      {error && <div className="bill-error">{error}</div>}

      {!gate && (
        <>
        <div className="bill-current">
        <span>Current plan:</span> <strong>{planLabel}</strong>
        {status.exempt && <span className="bill-tag">Owner account, no limits</span>}
      </div>

      <div className="bill-usage">
        {ORDER.map((k) => {
          const lim = status.allowances?.[k] || 0;
          const used = status.used?.[k] || 0;
          const pct = lim ? Math.min(100, Math.round((used / lim) * 100)) : 0;
          return (
            <div className="bill-usage-row" key={k}>
              <div className="bill-usage-top">
                <span>{LABELS[k]}</span>
                <span className="bill-muted">{lim ? `${used.toLocaleString()} / ${lim.toLocaleString()}` : "Not included"}</span>
              </div>
              {lim > 0 && (
                <div className="bill-bar">
                  <div className={`bill-bar-fill${pct >= 90 ? " warn" : ""}`} style={{ width: `${pct}%` }} />
                </div>
              )}
            </div>
          );
        })}
        <div className="bill-muted bill-small">Allowances reset at the start of each month.</div>
      </div>
        </>
      )}

      {!status.billingEnabled ? (
        <div className="bill-muted">Billing isn't available yet.</div>
      ) : hasPaid ? (
        <>
          <button className="bill-btn bill-btn-primary" disabled={!!busy} onClick={() => go("portal", openBillingPortal)}>
            {busy === "portal" ? "Opening…" : "Manage billing"}
          </button>
          <div className="bill-muted bill-small">Change plan, switch monthly/yearly, update your card, or cancel.</div>
        </>
      ) : (
        <>
          {!gate && <div className="bill-subtitle">Choose a plan</div>}
          <div className="bill-toggle">
            <button className={billingInterval === "month" ? "active" : ""} onClick={() => setBillingInterval("month")}>Monthly</button>
            <button className={billingInterval === "year" ? "active" : ""} onClick={() => setBillingInterval("year")}>
              Yearly <span className="bill-save">2 months free</span>
            </button>
          </div>
          <div className="bill-plans">
            {Object.keys(PLAN_INFO).map((k) => {
              const info = PLAN_INFO[k];
              const a = status.plans?.[k] || {};
              const avail = status.planAvailable?.[k]?.[billingInterval];
              return (
                <div className="bill-plan" key={k}>
                  <div className="bill-plan-name">{info.name}</div>
                  <div className="bill-plan-price">
                    {money(info[billingInterval])}<span>/{billingInterval === "month" ? "mo" : "yr"}</span>
                  </div>
                  <ul>
                    {ORDER.map((f) => (
                      <li key={f}>{a[f] ? `${a[f].toLocaleString()} ${lower(f)}` : `No ${lower(f)}`}</li>
                    ))}
                  </ul>
                  <button
                    className="bill-btn bill-btn-primary"
                    disabled={!avail || !!busy}
                    onClick={() => go(`plan-${k}`, () => startCheckout("plan", k, billingInterval))}
                  >
                    {busy === `plan-${k}` ? "Opening checkout…" : `Choose ${info.name}`}
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}

      {showTopups && (
        <>
          <div className="bill-subtitle">Top-ups</div>
          <div className="bill-muted bill-small bill-tight">One-time purchase, added to this month's allowance. Unused top-ups don't carry over.</div>
          <div className="bill-topups">
            {ORDER.map((k) => {
              const t = status.topups?.[k];
              if (!t) return null;
              return (
                <button
                  key={k}
                  className="bill-btn"
                  disabled={!t.available || !!busy}
                  onClick={() => go(`topup-${k}`, () => startCheckout("topup", k))}
                >
                  <span>+{t.amount.toLocaleString()} {lower(k)}</span>
                  <strong>{busy === `topup-${k}` ? "…" : money(TOPUP_PRICE[k])}</strong>
                </button>
              );
            })}
          </div>
        </>
      )}

      {status.billingEnabled && <div className="bill-muted bill-small">Prices in USD. Sales tax is added at checkout where it applies.</div>}
    </div>
  );
}
