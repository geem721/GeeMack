import { apiFetch } from "../platform.js";
import { useState } from "react";
import { EmailAuthProvider, reauthenticateWithCredential, signOut } from "firebase/auth";
import { auth } from "../firebase.js";
import "./DeleteAccountSection.css";

// Settings > Delete account. Required by Google Play and Apple for apps with sign-up.
// Re-confirms the password (Firebase needs a recent sign-in to delete a login), then
// POST /api/account/delete cancels billing, deletes the login, and wipes the user's data.
export default function DeleteAccountSection() {
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = password.length > 0 && confirmText === "DELETE" && !busy;

  const reset = () => {
    setOpen(false);
    setPassword("");
    setConfirmText("");
    setError("");
  };

  const doDelete = async () => {
    const user = auth.currentUser;
    if (!user) return;
    setBusy(true);
    setError("");
    try {
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
    } catch (e) {
      setBusy(false);
      if (e.code === "auth/wrong-password" || e.code === "auth/invalid-credential") setError("That password isn't right.");
      else if (e.code === "auth/too-many-requests") setError("Too many attempts. Wait a few minutes and try again.");
      else setError(`Couldn't confirm your password (${e.code || e.message}).`);
      return;
    }
    try {
      const token = await user.getIdToken(true);
      const res = await apiFetch("/api/account/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ confirm: "DELETE" }),
      });
      let data = {};
      try { data = await res.json(); } catch { /* non-JSON */ }
      if (!res.ok || !data.ok) throw new Error(data.error || `Request failed (${res.status})`);
    } catch (e) {
      setBusy(false);
      setError(e.message);
      return;
    }
    try { localStorage.clear(); } catch { /* storage unavailable */ }
    try { await signOut(auth); } catch { /* login already gone */ }
    window.alert("Your TalkBridge account has been deleted.");
    window.location.replace("/");
  };

  return (
    <div className="quick-settings delacct">
      <div className="settings-title">Delete account</div>
      {!open ? (
        <>
          <div className="delacct-muted">Permanently delete your TalkBridge account and its data.</div>
          <button type="button" className="delacct-btn" onClick={() => setOpen(true)}>
            Delete my account…
          </button>
        </>
      ) : (
        <>
          <div className="delacct-warn">
            <strong>This can't be undone.</strong> Deleting your account:
            <ul>
              <li>Cancels any subscription immediately, with no refund for the rest of the billing period</li>
              <li>Deletes your login, plan, usage, contacts, saved whiteboard templates, and the meetings you hosted, including their notes</li>
              <li>Clears translation history and settings saved on this device</li>
            </ul>
            Payment and invoice records are kept by our payment processor as required for tax purposes.
          </div>
          <label>
            Password
            <input type="password" autoComplete="current-password" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <label>
            Type DELETE to confirm
            <input type="text" autoComplete="off" value={confirmText} disabled={busy} onChange={(e) => setConfirmText(e.target.value)} />
          </label>
          {error && <div className="delacct-error">{error}</div>}
          <div className="delacct-actions">
            <button type="button" className="delacct-cancel" disabled={busy} onClick={reset}>
              Cancel
            </button>
            <button type="button" className="delacct-btn delacct-btn-solid" disabled={!ready} onClick={doDelete}>
              {busy ? "Deleting…" : "Permanently delete"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
