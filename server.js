import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import deepgramSdk from '@deepgram/sdk';
const { createClient, LiveTranscriptionEvents } = deepgramSdk;
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import twilio from 'twilio';
import Stripe from 'stripe';
import nodemailer from 'nodemailer';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

// --- Native app access -------------------------------------------------------------
// The Android and iOS apps serve their pages from these fixed local origins, so their
// API calls are cross-origin. Only these two are allowed; sign-in still uses the Bearer
// token (no cookies), so this does not let anyone skip authentication.
const NATIVE_APP_ORIGINS = new Set(['https://localhost', 'capacitor://localhost']);
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (!NATIVE_APP_ORIGINS.has(origin)) return next();
  res.set('Access-Control-Allow-Origin', origin);
  res.set('Vary', 'Origin');
  if (req.method !== 'OPTIONS') return next();
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE');
  res.set('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Content-Type, Authorization');
  res.set('Access-Control-Max-Age', '600');
  res.sendStatus(204);
});

// --- Stripe client + webhook -----------------------------------------------------
// TEST MODE ONLY until EIN -> bank -> Stripe business verification is fully done (see
// PROJECT_LOG.md, 2026-10-26 entries). STRIPE_SECRET_KEY must stay a sk_test_... key
// until that chain is complete; switching to a live key happens together with removing
// ACCESS_ALLOWLIST_EMAILS, as one deliberate step, never separately.
// Defensive on purpose: unset until the Stripe account exists, and this must not crash
// the whole app (talkbridge is a live PM2 process for real allowlisted users) just
// because billing isn't wired up yet.
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;

// Must be registered before the global express.json() below, with its own raw-body
// parser -- Stripe's signature check needs the exact raw bytes, which express.json()
// would otherwise already have consumed and parsed by the time any route handler ran.
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured yet.' });
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('[billing] webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }
  try {
    await handleStripeEvent(event);
  } catch (err) {
    console.error('[billing] webhook handling failed:', event.type, err.message);
    // Still 200 -- Stripe retries on non-2xx, and a bug in our own handling shouldn't
    // make Stripe hammer the endpoint. Errors are logged above to catch manually.
  }
  res.json({ received: true });
});

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
const mailTransporter = process.env.SMTP_USER && process.env.SMTP_APP_PASSWORD
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_APP_PASSWORD,
      },
    })
  : null;

// --- Firebase ID token verification (no Admin SDK / service-account key needed) ---
// Verifies the JWT Firebase Auth issues against Google's public keys. Used to identify
// the calling user for /api/translate's monthly fair-use cap, without pulling in
// firebase-admin (which needs a service-account key -- the same kind of GCP key-creation
// operation blocked by this org's iam.disableServiceAccountKeyCreation policy).
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID;
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com')
);
// --- Access gate (temporary, until billing/LLC is in place) ---
// Two independent checks: (1) Firebase's own email_verified claim must be true --
// previously only enforced client-side in AuthGate.jsx, never checked server-side,
// so an unverified account's ID token still passed every API route; (2) an explicit
// allowlist of approved emails, since email verification alone doesn't limit WHO can
// sign up, just whether they bothered to click the link. Remove the allowlist check
// (not the email_verified one) once billing is live and signup should be open.
const ACCESS_ALLOWLIST = new Set(
  (process.env.ACCESS_ALLOWLIST_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);
const ADMIN_NOTIFY_PHONE = process.env.ADMIN_NOTIFY_PHONE;
const ADMIN_NOTIFY_EMAIL = process.env.ADMIN_NOTIFY_EMAIL || process.env.SMTP_USER;
const blockedNotifyCooldown = new Map(); // email -> last-notified timestamp (ms)
const BLOCKED_NOTIFY_COOLDOWN_MS = 60 * 60 * 1000; // 1 hour

async function notifyBlockedAttempt(email, uid) {
  if (!email) return;
  const last = blockedNotifyCooldown.get(email) || 0;
  if (Date.now() - last < BLOCKED_NOTIFY_COOLDOWN_MS) return;
  blockedNotifyCooldown.set(email, Date.now());
  const message = `TalkBridge: blocked login attempt from ${email} (uid=${uid}) -- not on the access allowlist.`;
  if (ADMIN_NOTIFY_PHONE) {
    try {
      await twilioClient.messages.create({
        to: ADMIN_NOTIFY_PHONE,
        from: process.env.TWILIO_PHONE_NUMBER,
        body: message,
      });
    } catch (err) {
      console.error('[auth] failed to send blocked-attempt SMS:', err.message);
    }
  }
  if (mailTransporter && ADMIN_NOTIFY_EMAIL) {
    try {
      await mailTransporter.sendMail({
        from: process.env.SMTP_USER,
        to: ADMIN_NOTIFY_EMAIL,
        subject: 'TalkBridge: blocked login attempt',
        text: message,
      });
      console.log(`[auth] sent blocked-attempt email to ${ADMIN_NOTIFY_EMAIL}`);
    } catch (err) {
      console.error('[auth] failed to send blocked-attempt email:', err.message);
    }
  }
}

// Detailed version used by /api/access-status so the frontend can show *why* it's
// blocked (unverified vs. not-allowlisted) instead of a generic error. Every other
// route still calls verifyFirebaseToken() below, unchanged in behavior.
async function verifyFirebaseTokenDetailed(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return { uid: null, email: null, approved: false, reason: 'no-token' };
  try {
    const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
    });
    const email = (payload.email || '').toLowerCase();
    if (!payload.email_verified) {
      console.warn(`[auth] rejected unverified email uid=${payload.sub} email=${payload.email}`);
      return { uid: payload.sub, email, approved: false, reason: 'unverified' };
    }
    if (ACCESS_ALLOWLIST.size > 0 && !ACCESS_ALLOWLIST.has(email)) {
      console.warn(`[auth] rejected non-allowlisted email=${email} uid=${payload.sub}`);
      notifyBlockedAttempt(payload.email, payload.sub); // fire-and-forget
      return { uid: payload.sub, email, approved: false, reason: 'not-allowlisted' };
    }
    return { uid: payload.sub, email, approved: true, reason: null };
  } catch (err) {
    console.warn('[auth] Firebase ID token rejected:', err.message);
    return { uid: null, email: null, approved: false, reason: 'invalid-token' };
  }
}

async function verifyFirebaseToken(req) {
  const result = await verifyFirebaseTokenDetailed(req);
  return result.approved ? result.uid : null; // Firebase uid, or null
}

// Lets the frontend show one clean "not approved" screen instead of scattered
// per-feature API errors. Read-only status check, not a security boundary itself --
// verifyFirebaseToken() above still gates every real route independently.
app.get('/api/access-status', async (req, res) => {
  const result = await verifyFirebaseTokenDetailed(req);
  res.json({ approved: result.approved, reason: result.reason });
});

// --- Monthly translation fair-use cap (574 msgs/user/month) ---
// Usage counted in Firebase RTDB at usage/{uid}/{yyyy-mm}/count via RTDB's built-in
// atomic server-side increment (.sv increment) over plain REST + a database secret --
// same no-Admin-SDK reasoning as above.
const FIREBASE_DB_URL = process.env.FIREBASE_DB_URL;
const APP_BASE_URL = process.env.APP_BASE_URL || 'https://app.talk-bridge.org';
const APP_WS_BASE = APP_BASE_URL.replace(/^http/, 'ws');
const FIREBASE_DB_SECRET = process.env.FIREBASE_DB_SECRET;
// Oct 26 2026: per-plan allowances replace the flat 574 cap (see PLANS below).
const TRANSLATION_UNIT_CHARS = 1000;      // 1 translation = up to 1,000 characters (~150 words)
const DOC_PAGE_CHARS = 3000;              // 1 document page = 3,000 characters (~500 words)
const MAX_TRANSLATE_REQUEST_CHARS = 5000; // hard ceiling per request (Documents splits into pages)
const MAX_DOCUMENT_REQUEST_CHARS = 6000;
function currentMonthKey() {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
async function getMonthlyTranslateUsage(uid, field = 'count') {
  const url = `${FIREBASE_DB_URL}/usage/${uid}/${currentMonthKey()}/${field}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url);
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[translate-cap] usage read failed:', res.status, JSON.stringify(val));
      return 0; // fail open -- a read error shouldn't block a real user
    }
    return typeof val === 'number' ? val : 0;
  } catch (err) {
    console.error('[translate-cap] usage read failed:', err.message);
    return 0;
  }
}
async function incrementMonthlyTranslateUsage(uid, amount = 1, field = 'count') {
  const url = `${FIREBASE_DB_URL}/usage/${uid}/${currentMonthKey()}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: { '.sv': { increment: amount } } }),
    });
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[translate-cap] increment failed:', res.status, JSON.stringify(val));
    }
  } catch (err) {
    console.error('[translate-cap] increment failed:', err.message);
  }
}

// Sept 24: caption translations are billed as video/meeting minutes, not against the monthly
// translation cap. A uid counts as "in a call" for 2 min after its last LiveKit token or 30s
// heartbeat (in-memory; after a server restart it re-arms on the next heartbeat).
const inCallUntil = new Map();
function markInCall(uid) { inCallUntil.set(uid, Date.now() + 2 * 60 * 1000); }
function isInCall(uid) { const t = inCallUntil.get(uid); return !!t && t > Date.now(); }
async function incrementMonthlyCaptionCount(uid) {
  const url = `${FIREBASE_DB_URL}/usage/${uid}/${currentMonthKey()}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ captionCount: { '.sv': { increment: 1 } } }),
    });
  } catch (err) {
    console.error('[caption-count] increment failed:', err.message);
  }
}

// Sept 24: owner/tester accounts bypass monthly caps (usage is still counted for cost tracking).
// List in .env as OWNER_EXEMPT_EMAILS=a@x.com,b@y.com. Only ever called AFTER verifyFirebaseToken(req)
// succeeded on this same request, so decoding the already-verified token's payload is safe.
function isOwnerExempt(req) {
  try {
    const list = (process.env.OWNER_EXEMPT_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!list.length) return false;
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return !!payload.email && list.includes(String(payload.email).toLowerCase());
  } catch (e) {
    return false;
  }
}

app.post('/api/translate', async (req, res) => {
  const { text, srcLang, tgtLang, purpose } = req.body;
  if (!text) return res.status(400).json({ error: 'No text provided' });

  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required to translate.' });
  if (typeof text !== 'string') return res.status(400).json({ error: 'Text must be a string.' });
  const isCaption = purpose === 'caption' && text.length <= 500 && isInCall(uid);
  const isDocument = purpose === 'document';
  const maxChars = isDocument ? MAX_DOCUMENT_REQUEST_CHARS : MAX_TRANSLATE_REQUEST_CHARS;
  if (text.length > maxChars) {
    return res.status(413).json({ error: isDocument
      ? 'This part of the document is too long to translate in one piece.'
      : `That's too much text for one translation (limit ${MAX_TRANSLATE_REQUEST_CHARS.toLocaleString()} characters). Use the Documents tab for longer text.` });
  }
  // Translations: 1 per 1,000 characters. Documents: 1 page per 3,000 characters.
  const usageField = isDocument ? 'docPages' : 'count';
  const usageUnits = Math.max(1, Math.ceil(text.length / (isDocument ? DOC_PAGE_CHARS : TRANSLATION_UNIT_CHARS)));
  if (!isCaption && !isOwnerExempt(req)) {
    const allowKey = isDocument ? 'docPages' : 'translations';
    const [used, allow] = await Promise.all([getMonthlyTranslateUsage(uid, usageField), getAllowances(uid)]);
    if (used >= allow[allowKey]) {
      return res.status(429).json({ error: limitMessage(allowKey, allow[allowKey]) });
    }
  }

  const LANG_NAMES = {
    auto:'Auto-Detected', en:'English', es:'Spanish', fr:'French', de:'German',
    it:'Italian', pt:'Portuguese', zh:'Chinese', ja:'Japanese', ko:'Korean',
    ar:'Arabic', ru:'Russian', hi:'Hindi', sw:'Swahili', nl:'Dutch',
    pl:'Polish', tr:'Turkish', vi:'Vietnamese', th:'Thai', uk:'Ukrainian',
    id:'Indonesian', fa:'Persian', bn:'Bengali', el:'Greek', sv:'Swedish',
    cs:'Czech', ur:'Urdu', he:'Hebrew', ro:'Romanian', hu:'Hungarian'
  };

  const srcName = LANG_NAMES[srcLang] || srcLang;
  const tgtName = LANG_NAMES[tgtLang] || tgtLang;
  const autoDetect = srcLang === 'auto';

  const systemPrompt = autoDetect
    ? `You are a professional translator with auto language detection. Detect the source language of the given text and translate it to ${tgtName}. The translation must contain ONLY the translated text: never add notes, explanations, disclaimers, or commentary, even if the input is fragmented, garbled, or has transcription errors. In that case, translate it as faithfully as possible without remarking on it. Call the provide_translation tool with the result.`
    : `You are a professional translator. Translate the given text from ${srcName} to ${tgtName}. The translation must contain ONLY the translated text: never add notes, explanations, disclaimers, or commentary, even if the input is fragmented, garbled, or has transcription errors. In that case, translate it as faithfully as possible without remarking on it. Call the provide_translation tool with the result.`;

  // Structured output via tool-use, not hand-written JSON in free text. The earlier
  // version asked the model to "respond ONLY in this exact JSON format" as plain text,
  // then JSON.parse'd it with a fallback that dumped the raw text on failure. That broke
  // in real use whenever a translation naturally contained a quotation mark (e.g.
  // quoting a UI element name like "Documents") — the model doesn't reliably escape an
  // internal `"` as `\"` in hand-written JSON, one unescaped quote breaks JSON.parse, and
  // the raw near-JSON blob ends up displayed as the "translation" in the UI. Confirmed
  // live across MD/ODT/PPTX/RTF in both Chinese and German — same root cause every time.
  // Tool-use sidesteps the whole class of bug: the API parses/validates the arguments
  // itself and hands back a real object, so there's no free-text JSON for an unescaped
  // quote (or stray prose before/after the JSON) to break.
  const TRANSLATE_TOOL = {
    name: 'provide_translation',
    description: 'Provide the translation result for the given text.',
    input_schema: {
      type: 'object',
      properties: {
        detected: { type: 'string', description: 'ISO 639-1 code of the detected/source language' },
        detectedName: { type: 'string', description: 'Full English name of the detected/source language' },
        translation: { type: 'string', description: 'The translated text, in the target language' }
      },
      required: ['detected', 'detectedName', 'translation']
    }
  };

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        // 4096 gives real headroom for a ~3000-char document chunk in any target
        // language without being an unbounded blank check (see prior session's fix for
        // the truncation bug this was originally raised to 4096 for).
        max_tokens: 4096,
        system: systemPrompt,
        tools: [TRANSLATE_TOOL],
        tool_choice: { type: 'tool', name: 'provide_translation' },
        messages: [{ role: 'user', content: text }]
      })
    });

    const data = await response.json();
    if (data.error) return res.status(500).json({ error: data.error.message });

    const toolUse = data.content?.find(b => b.type === 'tool_use' && b.name === 'provide_translation');
    if (toolUse?.input?.translation !== undefined) {
      (isCaption ? incrementMonthlyCaptionCount(uid) : incrementMonthlyTranslateUsage(uid, usageUnits, usageField));
      return res.status(200).json(toolUse.input);
    }

    // Shouldn't normally happen with tool_choice forcing the tool call, but keep a
    // safety net rather than a hard 500 if the API ever returns a plain text block
    // instead (e.g. a refusal).
    const raw = data.content?.find(b => b.type === 'text')?.text || '';
    (isCaption ? incrementMonthlyCaptionCount(uid) : incrementMonthlyTranslateUsage(uid, usageUnits, usageField));
    return res.status(200).json({
      detected: srcLang,
      detectedName: srcName,
      translation: raw || '[No translation returned]'
    });
  } catch (err) {
    console.error('Translate error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// =====================================================================================
// =====================================================================================
// PLANS -- Oct 26 2026, from TalkBridge_Plans_Model_v2.xlsx (fixed allowances, no credits).
// Every allowance is usable together; each plan clears 1.5x its combined worst-case cost
// after a 15% app-store fee. Plan name lives at billing/{uid}/plan (server/billing-written
// only); top-ups at billing/{uid}/topups/{yyyy-mm}/{key}, added on top for that month.
// No plan on file = starter during beta; = zero allowances once BILLING_REQUIRE_PLAN=true.
// Never unlimited.
// =====================================================================================
const PLANS = {
  starter:      { translations: 400,  docPages: 25,  videoMin: 250,  domesticMin: 15, intlMin: 0 },
  professional: { translations: 1000, docPages: 75,  videoMin: 500,  domesticMin: 30, intlMin: 5 },
  enterprise:   { translations: 2500, docPages: 200, videoMin: 1500, domesticMin: 60, intlMin: 10 },
};
const ALLOWANCE_LABELS = {
  translations: 'translations',
  docPages: 'document pages',
  videoMin: 'video call & meeting minutes',
  domesticMin: 'US & Canada phone minutes',
  intlMin: 'international phone minutes',
};
async function getBillingRecord(uid) {
  try {
    const res = await fetch(`${FIREBASE_DB_URL}/billing/${uid}.json?auth=${FIREBASE_DB_SECRET}`);
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[plans] billing read failed:', res.status, JSON.stringify(val));
      return null;
    }
    return val && typeof val === 'object' ? val : null;
  } catch (err) {
    console.error('[plans] billing read failed:', err.message);
    return null;
  }
}
async function getAllowances(uid) {
  const rec = await getBillingRecord(uid);
  const planName = rec && PLANS[rec.plan] ? rec.plan : (BILLING_REQUIRE_PLAN ? 'none' : 'starter');
  const topups = (rec && rec.topups && rec.topups[currentMonthKey()]) || {};
  const out = { plan: planName };
  for (const key of Object.keys(PLANS.starter)) {
    const extra = Number(topups[key]);
    out[key] = (PLANS[planName] ? PLANS[planName][key] : 0) + (Number.isFinite(extra) && extra > 0 ? extra : 0);
  }
  return out;
}

// --- Stripe billing: checkout + webhook -> billing/{uid}/plan and .../topups -------
// Price IDs come from env so nothing Stripe-specific is hardcoded; any unset price
// just makes that one plan/top-up unavailable (checkout route 400s on it), never crashes.
// Each plan has a monthly and a yearly price (yearly = 10x monthly).
const STRIPE_PLAN_PRICES = {
  starter:      { month: process.env.STRIPE_PRICE_STARTER_MONTHLY,    year: process.env.STRIPE_PRICE_STARTER_YEARLY },
  professional: { month: process.env.STRIPE_PRICE_PRO_MONTHLY,        year: process.env.STRIPE_PRICE_PRO_YEARLY },
  enterprise:   { month: process.env.STRIPE_PRICE_ENTERPRISE_MONTHLY, year: process.env.STRIPE_PRICE_ENTERPRISE_YEARLY },
};
// Dec 11 2026: BILLING_REQUIRE_PLAN=true (flip it together with removing
// ACCESS_ALLOWLIST_EMAILS at launch) = an account with no paid plan gets zero allowances
// and must subscribe. Unset = beta behavior: no plan on file is treated as starter.
const BILLING_REQUIRE_PLAN = process.env.BILLING_REQUIRE_PLAN === 'true';
// amount added per top-up purchase, matching TalkBridge_Plans_Model_v2.xlsx Top-Ups tab
const TOPUP_PRICES = {
  translations: { priceId: process.env.STRIPE_PRICE_TOPUP_TRANSLATIONS, amount: 250 },
  docPages:     { priceId: process.env.STRIPE_PRICE_TOPUP_DOCUMENTS,     amount: 50  },
  videoMin:     { priceId: process.env.STRIPE_PRICE_TOPUP_VIDEO,     amount: 250 },
  domesticMin:  { priceId: process.env.STRIPE_PRICE_TOPUP_PHONE_US,  amount: 30  },
  intlMin:      { priceId: process.env.STRIPE_PRICE_TOPUP_PHONE_INTL,      amount: 15  },
};
// reverse lookups: Stripe price ID -> our plan/topup key, built once at startup
const PRICE_TO_PLAN = Object.fromEntries(
  Object.entries(STRIPE_PLAN_PRICES).flatMap(([k, p]) => [p.month, p.year].filter(Boolean).map((id) => [id, k]))
);

async function firebaseAdminGet(path) {
  const res = await fetch(`${FIREBASE_DB_URL}/${path}.json?auth=${FIREBASE_DB_SECRET}`);
  const val = await res.json();
  if (!res.ok) throw new Error(`firebase GET ${path} failed: ${res.status} ${JSON.stringify(val)}`);
  return val;
}
async function firebaseAdminPut(path, value) {
  const res = await fetch(`${FIREBASE_DB_URL}/${path}.json?auth=${FIREBASE_DB_SECRET}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
  });
  const val = await res.json();
  if (!res.ok) throw new Error(`firebase PUT ${path} failed: ${res.status} ${JSON.stringify(val)}`);
  return val;
}

app.post('/api/billing/create-checkout-session', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured yet.' });
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const { type, key, interval } = req.body || {};
  try {
    const billing = (await firebaseAdminGet(`billing/${uid}`)) || {};
    const customerOpt = billing.stripeCustomerId ? { customer: billing.stripeCustomerId } : {};
    if (type === 'plan') {
      const prices = STRIPE_PLAN_PRICES[key];
      const priceId = prices && prices[interval === 'year' ? 'year' : 'month'];
      if (!priceId) return res.status(400).json({ error: 'Unknown or unavailable plan.' });
      if (billing.plan && billing.stripeSubscriptionId) return res.status(409).json({ error: 'You already have a plan. Use Manage billing to change or cancel it.' });
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        ...customerOpt,
        client_reference_id: uid,
        metadata: { uid, type: 'plan', planKey: key },
        subscription_data: { metadata: { uid, planKey: key } },
        success_url: `${APP_BASE_URL}/?billing=success`,
        cancel_url: `${APP_BASE_URL}/?billing=cancelled`,
      });
      return res.json({ url: session.url });
    }
    if (type === 'topup') {
      const cfg = TOPUP_PRICES[key];
      if (!cfg || !cfg.priceId) return res.status(400).json({ error: 'Unknown or unavailable top-up.' });
      if (BILLING_REQUIRE_PLAN && !billing.plan) return res.status(403).json({ error: "Choose a plan first. Top-ups add to your plan's monthly allowance." });
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        line_items: [{ price: cfg.priceId, quantity: 1 }],
        ...customerOpt,
        client_reference_id: uid,
        metadata: { uid, type: 'topup', topupKey: key },
        success_url: `${APP_BASE_URL}/?billing=success`,
        cancel_url: `${APP_BASE_URL}/?billing=cancelled`,
      });
      return res.json({ url: session.url });
    }
    return res.status(400).json({ error: 'type must be "plan" or "topup".' });
  } catch (err) {
    console.error('[billing] create-checkout-session failed:', err.message);
    return res.status(500).json({ error: 'Could not start checkout.' });
  }
});

// Billing status for the Settings > Plan & Billing section: plan, allowances, this
// month's usage per allowance (video/phone seconds shown as minutes), and the catalog.
app.get('/api/billing/status', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  try {
    const [allow, transUsed, docUsed, videoSec, domSec, intlSec, billing] = await Promise.all([
      getAllowances(uid),
      getMonthlyTranslateUsage(uid, 'count'),
      getMonthlyTranslateUsage(uid, 'docPages'),
      getMonthlyVideoUsageSec(uid),
      getMonthlyPhoneUsageSec(uid, 'domestic'),
      getMonthlyPhoneUsageSec(uid, 'international'),
      firebaseAdminGet(`billing/${uid}`).catch(() => null),
    ]);
    const { plan: effectivePlan, ...allowances } = allow;
    res.json({
      billingEnabled: !!stripe,
      requirePlan: BILLING_REQUIRE_PLAN,
      plan: (billing && billing.plan) || null,
      effectivePlan,
      hasCustomer: !!(billing && billing.stripeCustomerId),
      exempt: isOwnerExempt(req),
      month: currentMonthKey(),
      allowances,
      used: {
        translations: transUsed,
        docPages: docUsed,
        videoMin: Math.round(videoSec / 60),
        domesticMin: Math.round(domSec / 60),
        intlMin: Math.round(intlSec / 60),
      },
      plans: PLANS,
      planAvailable: Object.fromEntries(Object.entries(STRIPE_PLAN_PRICES).map(([k, p]) => [k, { month: !!p.month, year: !!p.year }])),
      topups: Object.fromEntries(Object.entries(TOPUP_PRICES).map(([k, v]) => [k, { amount: v.amount, available: !!v.priceId }])),
    });
  } catch (err) {
    console.error('[billing] status failed:', err.message);
    res.status(500).json({ error: 'Could not load billing status.' });
  }
});

// --- Account deletion (Google Play + Apple both require in-app account deletion) ------
// Order matters: (1) require a sign-in within the last 5 minutes, (2) cancel any live
// Stripe subscription, (3) delete the Firebase Auth login, (4) wipe the user's data.
// Anything failing before step 3 aborts with nothing removed. Stripe customer + invoice
// records are kept (tax records); the privacy policy says so. Owner accounts are refused
// so a stray click can't remove an owner login.
const FIREBASE_WEB_API_KEY = process.env.FIREBASE_WEB_API_KEY || 'AIzaSyDDkUS5iEoFD9oI9_KH7KzcBqADrVWStQ4'; // public web key, same as web/src/firebase.js
const LIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused']);
const OWNER_EMAILS_FOR_DELETE = new Set(
  (process.env.OWNER_EXEMPT_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean)
);
app.post('/api/account/delete', async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Sign in required.' });
  if (!req.body || req.body.confirm !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm.' });

  let payload;
  try {
    ({ payload } = await jwtVerify(token, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
    }));
  } catch (err) {
    return res.status(401).json({ error: 'Sign in required.' });
  }
  const uid = payload.sub;
  const email = (payload.email || '').toLowerCase();
  if (OWNER_EMAILS_FOR_DELETE.has(email)) {
    console.warn(`[account] refused delete for owner account ${email}`);
    return res.status(403).json({ error: 'Owner accounts cannot be deleted from the app.' });
  }
  const authAgeSec = Math.floor(Date.now() / 1000) - Number(payload.auth_time || 0);
  if (!payload.auth_time || authAgeSec > 300) {
    return res.status(401).json({ error: 'Please confirm your password again, then retry.', reauth: true });
  }
  console.log(`[account] delete requested uid=${uid} email=${email}`);

  // 1) Stop billing first, so a deleted account can never keep being charged.
  try {
    const billing = await firebaseAdminGet(`billing/${uid}`);
    const customerId = billing && billing.stripeCustomerId;
    if (customerId) {
      if (!stripe) throw new Error('Stripe is not configured but the user has a Stripe customer');
      const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
      for (const sub of subs.data) {
        if (LIVE_SUB_STATUSES.has(sub.status)) {
          await stripe.subscriptions.cancel(sub.id);
          console.log(`[account] uid=${uid} cancelled subscription ${sub.id}`);
        }
      }
    }
  } catch (err) {
    console.error(`[account] uid=${uid} subscription cancel failed, aborting:`, err.message);
    return res.status(502).json({ error: 'Could not cancel your subscription, so nothing was deleted. Please try again or contact support.' });
  }

  // 2) Delete the login (Identity Toolkit REST; no Admin SDK needed).
  try {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${FIREBASE_WEB_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      const code = (body && body.error && body.error.message) || `HTTP ${r.status}`;
      console.error(`[account] uid=${uid} login delete failed: ${code}`);
      if (code.includes('CREDENTIAL_TOO_OLD') || code.includes('TOKEN_EXPIRED')) {
        return res.status(401).json({ error: 'Please confirm your password again, then retry.', reauth: true });
      }
      return res.status(502).json({ error: 'Could not delete your login. Any subscription was cancelled, but nothing else was removed. Please try again.' });
    }
  } catch (err) {
    console.error(`[account] uid=${uid} login delete error:`, err.message);
    return res.status(502).json({ error: 'Could not delete your login. Any subscription was cancelled, but nothing else was removed. Please try again.' });
  }

  // 3) Wipe data. Each path is wiped on its own; failures are logged for manual cleanup.
  const failed = [];
  const wipe = async (path) => {
    try {
      await firebaseAdminPut(path, null);
    } catch (err) {
      failed.push(path);
      console.error(`[account] uid=${uid} wipe ${path} failed:`, err.message);
    }
  };
  let meetingIds = [];
  try {
    const idx = await firebaseAdminGet(`userMeetings/${uid}`);
    meetingIds = idx ? Object.keys(idx).filter((id) => /^[A-Za-z0-9_-]+$/.test(id)) : [];
  } catch (err) {
    failed.push(`userMeetings/${uid} (read)`);
  }
  for (const id of meetingIds) {
    await wipe(`meetings/${id}`);
    await wipe(`chats/${id}`);
  }
  for (const root of ['users', 'billing', 'usage', 'contacts', 'presence', 'userMeetings']) {
    await wipe(`${root}/${uid}`);
  }
  if (failed.length) console.error(`[account] uid=${uid} email=${email} MANUAL CLEANUP NEEDED: ${failed.join(', ')}`);
  console.log(`[account] deleted uid=${uid} email=${email} hostedMeetings=${meetingIds.length} wipeFailures=${failed.length}`);
  return res.json({ ok: true });
});

// Customer portal: subscriber can switch plan/interval, update card, or cancel.
// Plan changes come back through customer.subscription.updated (PRICE_TO_PLAN).
app.post('/api/billing/portal', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Billing not configured yet.' });
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  try {
    const customerId = await firebaseAdminGet(`billing/${uid}/stripeCustomerId`);
    if (!customerId) return res.status(400).json({ error: 'No billing account yet. Choose a plan first.' });
    const session = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: `${APP_BASE_URL}/?billing=portal` });
    return res.json({ url: session.url });
  } catch (err) {
    console.error('[billing] portal session failed:', err.message);
    return res.status(500).json({ error: 'Could not open billing.' });
  }
});

async function handleStripeEvent(event) {
  switch (event.type) {
    case 'checkout.session.completed': {
      const session = event.data.object;
      const uid = session.metadata && session.metadata.uid;
      if (!uid) { console.error('[billing] checkout.session.completed with no uid in metadata, session', session.id); return; }
      if (session.metadata.type === 'plan') {
        const planKey = session.metadata.planKey;
        if (!PLANS[planKey]) { console.error('[billing] unknown planKey on session', session.id, planKey); return; }
        await firebaseAdminPut(`billing/${uid}/plan`, planKey);
        await firebaseAdminPut(`billing/${uid}/stripeCustomerId`, session.customer);
        await firebaseAdminPut(`billing/${uid}/stripeSubscriptionId`, session.subscription);
        console.log(`[billing] uid=${uid} plan -> ${planKey}`);
      } else if (session.metadata.type === 'topup') {
        const topupKey = session.metadata.topupKey;
        const cfg = TOPUP_PRICES[topupKey];
        if (!cfg) { console.error('[billing] unknown topupKey on session', session.id, topupKey); return; }
        const monthKey = currentMonthKey();
        const existing = await firebaseAdminGet(`billing/${uid}/topups/${monthKey}/${topupKey}`);
        const newTotal = (Number.isFinite(existing) ? existing : 0) + cfg.amount;
        await firebaseAdminPut(`billing/${uid}/topups/${monthKey}/${topupKey}`, newTotal);
        console.log(`[billing] uid=${uid} topup ${topupKey} -> ${newTotal} (this month)`);
      }
      break;
    }
    case 'customer.subscription.updated': {
      const sub = event.data.object;
      const uid = sub.metadata && sub.metadata.uid;
      if (!uid) return;
      // Portal "pause" keeps status 'active' but sets pause_collection -- treat it as no plan
      // until resumed (resume clears pause_collection and this branch restores the plan).
      if ((sub.status === 'active' || sub.status === 'trialing') && !sub.pause_collection) {
        const priceId = sub.items && sub.items.data[0] && sub.items.data[0].price && sub.items.data[0].price.id;
        const planKey = PRICE_TO_PLAN[priceId];
        if (planKey) {
          await firebaseAdminPut(`billing/${uid}/plan`, planKey);
          console.log(`[billing] uid=${uid} plan updated -> ${planKey}`);
        }
      } else if (sub.pause_collection || ['canceled', 'unpaid', 'incomplete_expired', 'paused'].includes(sub.status)) {
        await firebaseAdminPut(`billing/${uid}/plan`, null);
        console.log(`[billing] uid=${uid} subscription ${sub.pause_collection ? 'paused' : sub.status} -> plan cleared (no plan)`);
      }
      break;
    }
    case 'customer.subscription.deleted': {
      const sub = event.data.object;
      const uid = sub.metadata && sub.metadata.uid;
      if (!uid) return;
      await firebaseAdminPut(`billing/${uid}/plan`, null);
      console.log(`[billing] uid=${uid} subscription deleted -> plan cleared (no plan)`);
      break;
    }
    default:
      // Unhandled event types are fine to ignore -- Stripe sends many we don't act on.
      break;
  }
}

function limitMessage(key, limit) {
  const label = ALLOWANCE_LABELS[key];
  if (!limit) return `Your account doesn't include ${label} right now. Choose or upgrade a plan to use this.`;
  return `You've used all ${limit.toLocaleString()} ${label} for this month. Add a top-up or upgrade your plan to keep going, or wait for your allowance to reset at the start of next month.`;
}
// Hard per-call safety net independent of the monthly cap -- caps any single call at
// 90 minutes so one forgotten/stuck-open call can't itself blow past a user's whole
// monthly allotment before the after-the-fact usage increment (below) ever runs.
// Twilio hangs the call up itself when this is hit.
const CALL_HARD_TIME_LIMIT_SEC = 90 * 60;

// CallSid -> { uid, route, leg } for calls placed via /api/call/bridge, used by
// /api/call/status to attribute Twilio's own reported CallDuration back to a user once
// the call actually completes (source of truth for phone minutes -- not client-reported).
const callUsageMeta = new Map();

// NANP (North American Numbering Plan, +1) covers US + Canada -- the only "domestic"
// countries in V1 scope. Everything else in scope (+44 UK, +49 Germany, +33 France,
// +81 Japan) is "international" for cap purposes.
function isNanpNumber(e164) {
  return typeof e164 === 'string' && e164.startsWith('+1');
}

async function getMonthlyPhoneUsageSec(uid, route) {
  const field = route === 'domestic' ? 'domesticSec' : 'internationalSec';
  const url = `${FIREBASE_DB_URL}/usage/phone/${currentMonthKey()}/${uid}/${field}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url);
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[phone-cap] usage read failed:', res.status, JSON.stringify(val));
      return 0; // fail open -- a read error shouldn't block a real user
    }
    return typeof val === 'number' ? val : 0;
  } catch (err) {
    console.error('[phone-cap] usage read failed:', err.message);
    return 0;
  }
}
async function incrementMonthlyPhoneUsageSec(uid, route, seconds) {
  if (!seconds || seconds <= 0) return;
  const field = route === 'domestic' ? 'domesticSec' : 'internationalSec';
  const url = `${FIREBASE_DB_URL}/usage/phone/${currentMonthKey()}/${uid}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: { '.sv': { increment: seconds } } }),
    });
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[phone-cap] increment failed:', res.status, JSON.stringify(val));
    }
  } catch (err) {
    console.error('[phone-cap] increment failed:', err.message);
  }
}

async function getMonthlyVideoUsageSec(uid) {
  const url = `${FIREBASE_DB_URL}/usage/video/${currentMonthKey()}/${uid}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url);
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[video-cap] usage read failed:', res.status, JSON.stringify(val));
      return 0;
    }
    return typeof val === 'number' ? val : 0;
  } catch (err) {
    console.error('[video-cap] usage read failed:', err.message);
    return 0;
  }
}
async function incrementMonthlyVideoUsageSec(uid, seconds) {
  if (!seconds || seconds <= 0) return;
  const url = `${FIREBASE_DB_URL}/usage/video/${currentMonthKey()}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [uid]: { '.sv': { increment: seconds } } }),
    });
    const val = await res.json();
    if (!res.ok || (val && typeof val === 'object' && val.error)) {
      console.error('[video-cap] increment failed:', res.status, JSON.stringify(val));
    }
  } catch (err) {
    console.error('[video-cap] increment failed:', err.message);
  }
}

// --- Private rooms (Video Call + Group Chat) ---
// Every call and chat gets its own unguessable code. "v-" = video call, "g-" = group chat.
// Only the kind and creation time are stored, so there is no personal data to clean up.
const PRIVATE_ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const PRIVATE_ROOM_RE = /^[vg]-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;
const LEGACY_SHARED_ROOMS = new Set(['general', 'support', 'travel', 'business', 'casual']);
function secureIndex(n) {
  return globalThis.crypto.getRandomValues(new Uint32Array(1))[0] % n;
}
function generatePrivateRoomId(kind) {
  const part = () => Array.from({ length: 4 }, () =>
    PRIVATE_ROOM_ALPHABET[secureIndex(PRIVATE_ROOM_ALPHABET.length)]
  ).join('');
  return `${kind === 'video' ? 'v' : 'g'}-${part()}-${part()}-${part()}`;
}
async function getPrivateRoom(roomId) {
  if (typeof roomId !== 'string' || !PRIVATE_ROOM_RE.test(roomId)) return null;
  const r = await fetch(`${FIREBASE_DB_URL}/privateRooms/${roomId}.json?auth=${FIREBASE_DB_SECRET}`);
  const val = await r.json();
  if (!r.ok) throw new Error('Could not check that code. Please try again.');
  return val;
}
app.post('/api/private-rooms', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const kind = (req.body || {}).kind;
  if (kind !== 'video' && kind !== 'chat') return res.status(400).json({ error: 'Invalid room type' });
  try {
    const id = generatePrivateRoomId(kind);
    const r = await fetch(`${FIREBASE_DB_URL}/privateRooms/${id}.json?auth=${FIREBASE_DB_SECRET}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, createdAt: Date.now() }),
    });
    if (!r.ok) throw new Error(`Firebase write failed (${r.status})`);
    return res.json({ id });
  } catch (err) {
    console.error('[private-rooms] create failed:', err.message);
    return res.status(500).json({ error: 'Could not create a private room. Please try again.' });
  }
});
app.get('/api/private-rooms/:id', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  try {
    const room = await getPrivateRoom(req.params.id);
    if (!room) return res.status(404).json({ error: 'That code was not found. Check it and try again.' });
    return res.json({ id: req.params.id, kind: room.kind });
  } catch (err) {
    console.error('[private-rooms] lookup failed:', err.message);
    return res.status(500).json({ error: 'Could not check that code. Please try again.' });
  }
});

app.post('/api/livekit-token', async (req, res) => {
  const { roomName } = req.body || {};
  // Identity comes from the verified sign-in, never from the request body.
  const { uid, email, approved } = await verifyFirebaseTokenDetailed(req);
  if (!uid || !approved || !email) return res.status(401).json({ error: 'Sign in required for Video Call.' });
  try {
    const privateRoom = await getPrivateRoom(roomName);
    if (!privateRoom || privateRoom.kind !== 'video') {
      return res.status(404).json({ error: 'That call was not found. Refresh TalkBridge, then check the code or start a new call.' });
    }
  } catch (err) {
    console.error('[private-rooms] lookup failed:', err.message);
    return res.status(500).json({ error: 'Could not check that call. Please try again.' });
  }
  const videoUsageSec = await getMonthlyVideoUsageSec(uid);
  const videoAllow = await getAllowances(uid);
  if (videoUsageSec >= videoAllow.videoMin * 60 && !isOwnerExempt(req)) {
    return res.status(429).json({ error: limitMessage('videoMin', videoAllow.videoMin) });
  }
  markInCall(uid);
  try {
    const at = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      { identity: email }
    );
    at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
    const token = await at.toJwt();
    return res.json({ token, url: process.env.LIVEKIT_URL });
  } catch (err) {
    console.error('LiveKit token error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// --- Meetings (business video meetings, multi-party) ---
// Separate from the casual named-room Video Call (`ROOMS`, shared with Group Chat).
// A meeting is a private, host-created room with its own short shareable ID, stored in
// Firebase RTDB the same way usage/translate-cap data is (REST + secret, no Admin SDK --
// same reasoning as verifyFirebaseToken above). The LiveKit room name IS the meeting ID,
// so no separate mapping is needed. Every participant must be a signed-in TalkBridge
// user (Greg's call, Sept 14 -- consistent with every other feature requiring login and
// with usage caps being per-account); there is no guest-join path.
const roomService = new RoomServiceClient(
  process.env.LIVEKIT_URL.replace('wss://', 'https://'),
  process.env.LIVEKIT_API_KEY,
  process.env.LIVEKIT_API_SECRET
);
// Google Meet-style short code: lowercase letters only, no ambiguous i/l/o, grouped
// 3-4-3 for easy reading aloud in a business context (e.g. "xtb-fmqr-jkd").
const MEETING_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz';
function generateMeetingId() {
  const part = (n) => Array.from({ length: n }, () =>
    MEETING_ID_ALPHABET[secureIndex(MEETING_ID_ALPHABET.length)]
  ).join('');
  return `${part(3)}-${part(4)}-${part(3)}`;
}
async function getMeeting(meetingId) {
  const url = `${FIREBASE_DB_URL}/meetings/${meetingId}.json?auth=${FIREBASE_DB_SECRET}`;
  const res = await fetch(url);
  const val = await res.json();
  if (!res.ok || (val && typeof val === 'object' && val.error)) {
    console.error('[meetings] read failed:', res.status, JSON.stringify(val));
    return null;
  }
  return val; // null if the meetingId doesn't exist
}
async function writeMeeting(meetingId, data) {
  const url = `${FIREBASE_DB_URL}/meetings/${meetingId}.json?auth=${FIREBASE_DB_SECRET}`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const val = await res.json();
  if (!res.ok || (val && typeof val === 'object' && val.error)) {
    console.error('[meetings] write failed:', res.status, JSON.stringify(val));
    throw new Error('Failed to save meeting');
  }
}
async function patchMeeting(meetingId, patch) {
  const url = `${FIREBASE_DB_URL}/meetings/${meetingId}.json?auth=${FIREBASE_DB_SECRET}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const val = await res.json();
  if (!res.ok || (val && typeof val === 'object' && val.error)) {
    console.error('[meetings] patch failed:', res.status, JSON.stringify(val));
    throw new Error('Failed to update meeting');
  }
}
async function indexMeetingForUser(uid, meetingId) {
  const url = `${FIREBASE_DB_URL}/userMeetings/${uid}/${meetingId}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(true),
    });
  } catch (err) {
    console.error('[meetings] failed to index meeting for user:', err.message);
  }
}
async function getMeetingCaptions(meetingId) {
  const url = `${FIREBASE_DB_URL}/chats/${meetingId}/captions.json?auth=${FIREBASE_DB_SECRET}`;
  const res = await fetch(url);
  const val = await res.json();
  if (!res.ok || !val) return [];
  return Object.values(val).sort((a, b) => (a.ts || 0) - (b.ts || 0));
}

// --- Meeting notes (AI Companion-style post-meeting summary) ---
// Reuses the raw-transcript-in, forced-tool-use-out pattern translateForCall() uses
// below. Fed the full multi-speaker, multi-language caption log in order; Claude reads
// every language natively and writes the notes in English, so no separate translation
// pass is needed. Triggered fire-and-forget from POST /api/meetings/:id/end so a slow
// or failed notes call never blocks the host's "end meeting" action.
const MEETING_NOTES_TOOL = {
  name: 'provide_meeting_notes',
  description: 'Provide structured notes summarizing a meeting transcript.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'A 2-4 sentence overview of what the meeting covered.' },
      key_points: { type: 'array', items: { type: 'string' }, description: 'Main discussion points, one per item.' },
      decisions: { type: 'array', items: { type: 'string' }, description: 'Decisions that were made. Empty array if none were made.' },
      action_items: { type: 'array', items: { type: 'string' }, description: 'Action items, naming who is responsible if that was mentioned. Empty array if none.' },
    },
    required: ['summary', 'key_points', 'decisions', 'action_items'],
  },
};
// Sept 24: forced tool-use sometimes returns array fields as a JSON-encoded string (or a bulleted
// string), which crashed the notes email with "key_points.forEach is not a function". Normalize every
// list field to a clean string[] before anything downstream touches it.
function toStringList(v) {
  const stripTags = (s) => String(s).replace(/<\/?[a-z_]+>/gi, '').replace(/^\s*[-*\u2022]\s*/, '').trim();
  const clean = (arr) => arr.map(stripTags).filter((s) => s && s !== '[]');
  if (Array.isArray(v)) return clean(v);
  if (typeof v === 'string') {
    let t = v.trim();
    if (!t) return [];
    // The model sometimes leaks the rest of the tool call into one field (seen Sept 24:
    // "<item>..</item>...</key_points><decisions>[]</decisions>...</provide_meeting_notes>").
    t = t.replace(/<(decisions|action_items|summary)>[\s\S]*?<\/\1>/gi, '')
         .replace(/<\/(key_points|provide_meeting_notes)>[\s\S]*$/i, '');
    const items = [...t.matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
    if (items.length) return clean(items);
    if (t.startsWith('[')) {
      try { const parsed = JSON.parse(t); if (Array.isArray(parsed)) return clean(parsed); } catch (e) { /* fall through */ }
    }
    return clean(t.split(/\n+/));
  }
  if (v && typeof v === 'object') return clean(Object.values(v));
  return [];
}
function extractSection(v, tag) {
  if (typeof v !== 'string') return undefined;
  const m = v.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? m[1] : undefined;
}
async function generateMeetingNotes(captions) {
  if (!captions.length) return null;
  const transcript = captions.map((c) => `${c.from}: ${c.text}`).join('\n');
  const systemPrompt = 'You are an assistant that writes concise, accurate meeting notes from a raw multi-speaker transcript. The transcript may mix multiple languages -- understand all of them, but write your notes in English. Do not invent anything that was not actually discussed. If there were no clear decisions or action items, return empty arrays for those fields rather than guessing. Call the provide_meeting_notes tool with your result.';
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 2048,
      system: systemPrompt,
      tools: [MEETING_NOTES_TOOL],
      tool_choice: { type: 'tool', name: 'provide_meeting_notes' },
      messages: [{ role: 'user', content: transcript }],
    }),
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  const toolUse = data.content?.find((b) => b.type === 'tool_use' && b.name === 'provide_meeting_notes');
  if (toolUse?.input) {
    const n = toolUse.input;
    return {
      ...n,
      summary: typeof n.summary === 'string' ? n.summary : String(n.summary ?? ''),
      key_points: toStringList(n.key_points),
      decisions: toStringList(n.decisions).length ? toStringList(n.decisions) : toStringList(extractSection(n.key_points, 'decisions')),
      action_items: toStringList(n.action_items).length ? toStringList(n.action_items) : toStringList(extractSection(n.key_points, 'action_items')),
    };
  }
  throw new Error('No notes returned');
}
async function emailMeetingNotes(toEmail, meetingTitle, notes) {
  if (!mailTransporter || !toEmail) return;
  const lines = [notes.summary, ''];
  if (notes.key_points?.length) {
    lines.push('Key points:');
    notes.key_points.forEach((p) => lines.push(`- ${p}`));
    lines.push('');
  }
  if (notes.decisions?.length) {
    lines.push('Decisions:');
    notes.decisions.forEach((p) => lines.push(`- ${p}`));
    lines.push('');
  }
  if (notes.action_items?.length) {
    lines.push('Action items:');
    notes.action_items.forEach((p) => lines.push(`- ${p}`));
    lines.push('');
  }
  if (notes.polls?.length) {
    lines.push('Polls:');
    notes.polls.forEach((poll) => {
      lines.push(`- ${poll.question} (${poll.total} vote${poll.total === 1 ? '' : 's'})`);
      poll.options.forEach((o) => {
        const pct = poll.total ? Math.round((o.votes / poll.total) * 100) : 0;
        lines.push(`    ${o.text}: ${o.votes} (${pct}%)`);
      });
    });
    lines.push('');
  }
  try {
    await mailTransporter.sendMail({
      from: process.env.SMTP_USER,
      to: toEmail,
      subject: `TalkBridge meeting notes: ${meetingTitle}`,
      text: lines.join('\n'),
    });
    console.log(`[meetings] sent notes email to ${toEmail}`);
  } catch (err) {
    console.error('[meetings] failed to send notes email:', err.message);
  }
}
// Polls for meeting notes: read polls + pollVotes over REST and tally server-side
// (plain counting, no AI). Votes are stored per-uid; only counts leave this function.
async function getMeetingPolls(meetingId) {
  try {
    const base = `${FIREBASE_DB_URL}/chats/${meetingId}`;
    const [pRes, vRes] = await Promise.all([
      fetch(`${base}/polls.json?auth=${FIREBASE_DB_SECRET}`),
      fetch(`${base}/pollVotes.json?auth=${FIREBASE_DB_SECRET}`),
    ]);
    const polls = pRes.ok ? (await pRes.json()) || {} : {};
    const votes = vRes.ok ? (await vRes.json()) || {} : {};
    return Object.entries(polls)
      .map(([id, poll]) => {
        const options = Array.isArray(poll.options) ? poll.options : [];
        const counts = options.map(() => 0);
        Object.values(votes[id] || {}).forEach((i) => { if (counts[i] !== undefined) counts[i] += 1; });
        return {
          question: poll.question || '',
          createdAt: poll.createdAt || 0,
          total: counts.reduce((a, b) => a + b, 0),
          options: options.map((text, i) => ({ text, votes: counts[i] })),
        };
      })
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(({ createdAt, ...rest }) => rest);
  } catch (err) {
    console.error('[meetings] failed to read polls:', err.message);
    return [];
  }
}
async function generateAndDeliverMeetingNotes(meetingId, meeting) {
  const [captions, polls] = await Promise.all([getMeetingCaptions(meetingId), getMeetingPolls(meetingId)]);
  if (!captions.length && !polls.length) return;
  // Minimum-transcript guard: below this, skip the Claude call (no cost) and save a
  // clear "not enough conversation" note instead of the model's meta-commentary.
  // Counts characters, not words, so CJK/Thai (no spaces) aren't misjudged as short.
  const transcriptChars = captions.reduce((n, c) => n + String(c.text || '').trim().length, 0);
  let notes;
  if (captions.length < 3 || transcriptChars < 100) {
    console.log(`[meetings] transcript too short for notes (lines=${captions.length}, chars=${transcriptChars}) meeting=${meetingId}`);
    notes = {
      summary: polls.length
        ? 'Not enough conversation was captured to generate a written summary for this meeting. Poll results are included below.'
        : 'Not enough conversation was captured to generate notes for this meeting. Notes are built from live captions, so participants need to speak with their mic on for a transcript to be recorded.',
      key_points: [], decisions: [], action_items: [], insufficient: true,
    };
  } else {
    notes = await generateMeetingNotes(captions);
  }
  if (!notes) return;
  if (polls.length) notes.polls = polls;
  await patchMeeting(meetingId, { notes });
  await emailMeetingNotes(meeting.hostName, meeting.title, notes);
}

app.post('/api/meetings/create', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required to create a meeting.' });
  markInCall(uid); // Sept 24: host counts as in-call from creation (caption billing)
  const { title, hostName, scheduledFor } = req.body || {};
  const meetingId = generateMeetingId();
  try {
    const meetingData = {
      hostUid: uid,
      hostName: hostName || uid,
      title: title || 'TalkBridge Meeting',
      createdAt: Date.now(),
      status: 'active',
    };
    if (scheduledFor && Number.isFinite(scheduledFor) && scheduledFor > Date.now()) {
      meetingData.scheduledFor = scheduledFor;
    }
    await writeMeeting(meetingId, meetingData);
    await indexMeetingForUser(uid, meetingId);
    return res.json({
      meetingId,
      joinLink: `https://${req.get('host')}/?tab=meetings&meeting=${meetingId}`,
      scheduledFor: meetingData.scheduledFor || null,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/meetings', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  try {
    const idxUrl = `${FIREBASE_DB_URL}/userMeetings/${uid}.json?auth=${FIREBASE_DB_SECRET}`;
    const idxRes = await fetch(idxUrl);
    const idx = await idxRes.json();
    const meetingIds = idx ? Object.keys(idx) : [];
    const meetings = await Promise.all(meetingIds.map((id) => getMeeting(id)));
    const list = meetings
      .map((m, i) => (m ? { id: meetingIds[i], title: m.title, createdAt: m.createdAt, endedAt: m.endedAt || null, status: m.status, notes: m.notes || null } : null))
      .filter((m) => m && m.status === 'ended')
      .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
    return res.json({ meetings: list });
  } catch (err) {
    console.error('Meeting list error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.get('/api/meetings/:id', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const meeting = await getMeeting(req.params.id);
  if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });
  if (meeting.status === 'ended') return res.status(410).json({ error: 'This meeting has ended.' });
  return res.json({ title: meeting.title, hostName: meeting.hostName, isHost: meeting.hostUid === uid, scheduledFor: meeting.scheduledFor || null });
});

app.post('/api/meetings/:id/token', async (req, res) => {
  // Identity comes from the verified sign-in, never from the request body.
  const { uid, email, approved } = await verifyFirebaseTokenDetailed(req);
  if (!uid || !approved || !email) return res.status(401).json({ error: 'Sign in required.' });
  const meetingId = req.params.id;
  const meeting = await getMeeting(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });
  if (meeting.status === 'ended') return res.status(410).json({ error: 'This meeting has ended.' });
  const videoUsageSec = await getMonthlyVideoUsageSec(uid);
  const videoAllow = await getAllowances(uid);
  if (videoUsageSec >= videoAllow.videoMin * 60 && !isOwnerExempt(req)) {
    return res.status(429).json({ error: limitMessage('videoMin', videoAllow.videoMin) });
  }
  markInCall(uid);
  try {
    const at = new AccessToken(
      process.env.LIVEKIT_API_KEY,
      process.env.LIVEKIT_API_SECRET,
      { identity: email }
    );
    at.addGrant({ roomJoin: true, room: meetingId, canPublish: true, canSubscribe: true });
    const token = await at.toJwt();
    return res.json({ token, url: process.env.LIVEKIT_URL, isHost: meeting.hostUid === uid });
  } catch (err) {
    console.error('Meeting token error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/meetings/:id/kick', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const { participantIdentity } = req.body || {};
  if (!participantIdentity) return res.status(400).json({ error: 'participantIdentity is required' });
  const meetingId = req.params.id;
  const meeting = await getMeeting(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });
  if (meeting.hostUid !== uid) return res.status(403).json({ error: 'Only the host can remove participants.' });
  try {
    await roomService.removeParticipant(meetingId, participantIdentity);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Meeting kick error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/meetings/:id/mute', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const { participantIdentity, muted } = req.body || {};
  if (!participantIdentity) return res.status(400).json({ error: 'participantIdentity is required' });
  const meetingId = req.params.id;
  const meeting = await getMeeting(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });
  if (meeting.hostUid !== uid) return res.status(403).json({ error: 'Only the host can mute participants.' });
  try {
    const participant = await roomService.getParticipant(meetingId, participantIdentity);
    // TrackType comes back as a numeric protobuf enum in some SDK versions and a string
    // in others -- check both rather than importing the enum and risking a bad import.
    const audioTrack = (participant.tracks || []).find(
      (t) => t.type === 0 || String(t.type).toUpperCase() === 'AUDIO'
    );
    if (!audioTrack) return res.status(404).json({ error: 'That participant has no microphone track to mute.' });
    const shouldMute = muted !== false;
    await roomService.mutePublishedTrack(meetingId, participantIdentity, audioTrack.sid, shouldMute);
    return res.json({ ok: true, muted: shouldMute });
  } catch (err) {
    console.error('Meeting mute error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/meetings/:id/end', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const meetingId = req.params.id;
  const meeting = await getMeeting(meetingId);
  if (!meeting) return res.status(404).json({ error: 'Meeting not found.' });
  if (meeting.hostUid !== uid) return res.status(403).json({ error: 'Only the host can end the meeting.' });
  try {
    await roomService.deleteRoom(meetingId).catch(() => {});
    await patchMeeting(meetingId, { status: 'ended', endedAt: Date.now() });
    generateAndDeliverMeetingNotes(meetingId, meeting).catch((err) => {
      console.error('[meetings] notes generation failed:', err.message);
    });
    return res.json({ ok: true });
  } catch (err) {
    console.error('Meeting end error:', err);
    return res.status(500).json({ error: err.message });
  }
});

// --- Video call usage heartbeat -- client pings this every 30s while in an active
// video call; server ticks the caller's monthly video-minute usage by the same amount
// and tells the client to leave if the monthly cap is now exceeded. This is the
// enforcement point for a call already in progress (the check above only blocks a NEW
// call from starting); duration is measured server-side from these pings rather than
// trusted from the client, so a client can under-report (lose tracking) but not
// over-claim free minutes.
const VIDEO_HEARTBEAT_SEC = 30;
app.post('/api/videocall/heartbeat', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  await incrementMonthlyVideoUsageSec(uid, VIDEO_HEARTBEAT_SEC);
  markInCall(uid);
  const usageSec = await getMonthlyVideoUsageSec(uid);
  const hbAllow = await getAllowances(uid);
  if (usageSec >= hbAllow.videoMin * 60 && !isOwnerExempt(req)) {
    return res.status(200).json({ ok: false, error: limitMessage('videoMin', hbAllow.videoMin) });
  }
  return res.status(200).json({ ok: true });
});

// --- Outbound phone call (Twilio Voice) ---
app.post('/api/call/start', async (req, res) => {
  const { to, targetLang } = req.body;
  if (!to) return res.status(400).json({ error: 'Destination phone number (to) is required' });
  try {
    const call = await twilioClient.calls.create({
      to,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `${APP_BASE_URL}/api/call/twiml?targetLang=${encodeURIComponent(targetLang || 'es')}`,
      statusCallback: `${APP_BASE_URL}/api/call/status`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed']
    });
    return res.json({ sid: call.sid, status: call.status });
  } catch (err) {
    console.error('Call start error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/call/twiml', (req, res) => {
  const targetLang = req.query.targetLang || 'es';
  const twiml = new twilio.twiml.VoiceResponse();
  twiml.say({ voice: 'Polly.Joanna' }, 'This is a test call from Talk Bridge. The translation pipeline will connect here soon.');
  res.type('text/xml');
  res.send(twiml.toString());
});

const FAILED_CALL_STATUSES = new Set(['no-answer', 'busy', 'failed', 'canceled']);
app.post('/api/call/status', (req, res) => {
  const status = req.body?.CallStatus;
  const sid = req.body?.CallSid;
  const duration = req.body?.CallDuration; // seconds -- Twilio only sends this on 'completed'
  console.log('Call status update:', status, sid, duration ? `duration=${duration}s` : '');
  if (FAILED_CALL_STATUSES.has(status) && roomBySid.has(sid)) {
    const room = roomBySid.get(sid);
    roomBySid.delete(sid);
    cleanupFailedRecording(room);
  }
  if (callUsageMeta.has(sid)) {
    const meta = callUsageMeta.get(sid);
    if (status === 'completed' || FAILED_CALL_STATUSES.has(status)) {
      callUsageMeta.delete(sid);
      if (meta.leg === 'A' && status === 'completed' && duration) {
        incrementMonthlyPhoneUsageSec(meta.uid, meta.route, parseInt(duration, 10) || 0);
      }
    }
  }
  if ((status === 'completed' || FAILED_CALL_STATUSES.has(status)) && callPairBySid.has(sid)) {
    callPairBySid.delete(sid);
  }
  res.sendStatus(200);
});

// --- Shared hangup helper for both the Twilio-AMD path and the transcript-based
// fallback below. Looks the callSid up in callPairBySid and, if still tracked (not
// already ended/cleaned up), ends both legs of the room via the Twilio REST API.
async function hangUpCallPair(sid, reasonLabel) {
  const pair = callPairBySid.get(sid);
  if (!pair) return false;
  console.log(`[amd] ${reasonLabel} on room=${pair.room} leg=${pair.leg} -- hanging up both legs`);
  callPairBySid.delete(sid);
  callPairBySid.delete(pair.otherSid);
  try {
    await twilioClient.calls(sid).update({ status: 'completed' });
  } catch (err) {
    console.error(`[amd] failed to hang up ${sid}:`, err.message);
  }
  try {
    await twilioClient.calls(pair.otherSid).update({ status: 'completed' });
  } catch (err) {
    console.error(`[amd] failed to hang up ${pair.otherSid}:`, err.message);
  }
  return true;
}

// --- Transcript-based voicemail/IVR fallback. Twilio's audio-level machineDetection
// (below) doesn't catch everything -- confirmed live on 2026-09-17: a carrier "mailbox
// is full, press 5 for an SMS notification" announcement was reported AnsweredBy=human
// by Twilio and the pipeline kept transcribing/translating it. This is a second,
// content-based layer: any utterance whose TEXT matches common voicemail/IVR phrasing
// triggers the same hangUpCallPair() path, independent of what Twilio's AMD decided.
// Deliberately conservative phrasing (whole phrases, not single words) to minimize the
// chance of a real conversation tripping it.
const VOICEMAIL_PATTERNS = [
  /at the tone/i,
  /record(ing)? your message/i,
  /leave (a|your) message/i,
  /mail\s?box/i,
  /voice\s?mail/i,
  /press (the )?pound/i,
  /press (one|two|three|four|five|six|seven|eight|nine|\d+) (to|for)/i,
  /sms notification/i,
  /can'?t take your call/i,
  /not available (right now|at this time)/i,
  /after the (beep|tone)/i,
  /to review.{0,20}re[- ]?record/i
];
function isLikelyVoicemailText(text) {
  return VOICEMAIL_PATTERNS.some((re) => re.test(text));
}

// --- Answering Machine Detection callback (async, from machineDetection+asyncAmd on
// the /api/call/bridge legs). Twilio posts here once it's determined whether a human
// or a machine (voicemail/IVR) picked up, without blocking the TwiML/stream connect --
// so real human-to-human calls start exactly as before, and this only acts when it
// detects a non-human pickup. AnsweredBy values: human, machine_start,
// machine_end_beep, machine_end_silence, machine_end_other, fax, unknown. Anything
// other than 'human' or 'unknown' hangs up BOTH legs of the room immediately -- this is
// the first layer; the transcript-based fallback above is the second, for cases this
// misses.
app.post('/api/call/amd-callback', async (req, res) => {
  const sid = req.body?.CallSid;
  const answeredBy = req.body?.AnsweredBy;
  console.log(`[amd] CallSid=${sid} AnsweredBy=${answeredBy}`);
  res.sendStatus(200);
  if (!answeredBy || answeredBy === 'human' || answeredBy === 'unknown') return;
  await hangUpCallPair(sid, `non-human pickup detected (${answeredBy})`);
});

// --- Two-leg conference bridge (live interpreted call) ---
app.post('/api/call/bridge', async (req, res) => {
  const { partyA, partyB, langA, langB, record } = req.body;
  if (!partyA || !partyB) {
    return res.status(400).json({ error: 'partyA and partyB phone numbers are required' });
  }
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required to place a call.' });

  // Domestic = both legs in the US/Canada NANP (+1); International = either leg
  // outside it (UK/Germany/France/Japan -- the rest of V1 scope). Matches the cost
  // model's own "both legs domestic" vs "worst-case route" assumption.
  const route = (isNanpNumber(partyA) && isNanpNumber(partyB)) ? 'domestic' : 'international';
  const phoneKey = route === 'domestic' ? 'domesticMin' : 'intlMin';
  const phoneAllow = await getAllowances(uid);
  const capSec = phoneAllow[phoneKey] * 60;
  const usageSec = await getMonthlyPhoneUsageSec(uid, route);
  const phoneOwnerExempt = isOwnerExempt(req);
  if (usageSec + 60 > capSec && !phoneOwnerExempt) {
    return res.status(429).json({ error: limitMessage(phoneKey, phoneAllow[phoneKey]) });
  }
  // A call can never run past the allowance: Twilio hangs up at what's left (90 min max).
  const callTimeLimitSec = phoneOwnerExempt ? CALL_HARD_TIME_LIMIT_SEC : Math.min(CALL_HARD_TIME_LIMIT_SEC, capSec - usageSec);

  const room = `talkbridge-${globalThis.crypto.randomUUID()}`; // unguessable
  const recordFlag = record ? '1' : '0';
  try {
    const callA = await twilioClient.calls.create({
      to: partyA,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `${APP_BASE_URL}/api/call/stream-twiml?room=${encodeURIComponent(room)}&leg=A&lang=${encodeURIComponent(langA || 'en')}&record=${recordFlag}`,
      statusCallback: `${APP_BASE_URL}/api/call/status`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      timeLimit: callTimeLimitSec,
      machineDetection: 'Enable',
      asyncAmd: true,
      asyncAmdStatusCallback: `${APP_BASE_URL}/api/call/amd-callback`,
      asyncAmdStatusCallbackMethod: 'POST'
    });
    const callB = await twilioClient.calls.create({
      to: partyB,
      from: process.env.TWILIO_PHONE_NUMBER,
      url: `${APP_BASE_URL}/api/call/stream-twiml?room=${encodeURIComponent(room)}&leg=B&lang=${encodeURIComponent(langB || 'es')}&record=${recordFlag}`,
      statusCallback: `${APP_BASE_URL}/api/call/status`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
      timeLimit: callTimeLimitSec,
      machineDetection: 'Enable',
      asyncAmd: true,
      asyncAmdStatusCallback: `${APP_BASE_URL}/api/call/amd-callback`,
      asyncAmdStatusCallbackMethod: 'POST'
    });
    // Tracked regardless of recording -- this is what lets /api/call/status attribute
    // Twilio's own reported CallDuration back to the right user + route for the
    // monthly cap. Only leg A's completion increments usage (both legs run
    // concurrently, so counting both would double the minutes); leg B is tracked only
    // so its entry gets cleaned up too. Unrelated to (and unchanged from) the
    // recording no-answer cleanup below, which still keys off roomBySid.
    callUsageMeta.set(callA.sid, { uid, route, leg: 'A' });
    callUsageMeta.set(callB.sid, { uid, route, leg: 'B' });
    callPairBySid.set(callA.sid, { room, otherSid: callB.sid, leg: 'A' });
    callPairBySid.set(callB.sid, { room, otherSid: callA.sid, leg: 'B' });
    if (record) {
      saveRecordingOwner(room, uid);
      roomBySid.set(callA.sid, room);
      roomBySid.set(callB.sid, room);
    }
    return res.json({ room, callASid: callA.sid, callBSid: callB.sid });
  } catch (err) {
    console.error('Bridge call error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/call/hangup', async (req, res) => {
  const { callASid, callBSid } = req.body;
  if (!callASid && !callBSid) {
    return res.status(400).json({ error: 'callASid or callBSid required' });
  }
  const results = {};
  try {
    if (callASid) {
      await twilioClient.calls(callASid).update({ status: 'completed' });
      results.callA = 'completed';
    }
    if (callBSid) {
      await twilioClient.calls(callBSid).update({ status: 'completed' });
      results.callB = 'completed';
    }
    return res.json({ success: true, ...results });
  } catch (err) {
    console.error('Hangup error:', err);
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/call/conference-twiml', (req, res) => {
  const room = req.query.room || 'talkbridge-default';
  const twiml = new twilio.twiml.VoiceResponse();
  const dial = twiml.dial();
  dial.conference(room);
  res.type('text/xml');
  res.send(twiml.toString());
});

app.post('/api/call/stream-twiml', (req, res) => {
  const room = req.query.room || 'talkbridge-default';
  const leg = req.query.leg || 'A';
  const lang = req.query.lang || 'en';
  const record = req.query.record === '1';
  const twiml = new twilio.twiml.VoiceResponse();
  if (record) {
    twiml.say('This call may be recorded for quality and translation purposes.');
  }
  const connect = twiml.connect();
  const stream = connect.stream({ url: `${APP_WS_BASE}/ws/call-audio` });
  stream.parameter({ name: 'room', value: room });
  stream.parameter({ name: 'leg', value: leg });
  stream.parameter({ name: 'lang', value: lang });
  stream.parameter({ name: 'record', value: record ? '1' : '0' });
  stream.parameter({ name: 'callSid', value: req.body?.CallSid || '' });
  res.type('text/xml');
  res.send(twiml.toString());
});
// --- Call recording download ---
// Recordings are private to the account that made them. A small "<name>.owner" file next to
// each recording holds that account's uid (removed by the same 30-day cleanup). The app asks
// for a link while signed in and gets a random address that works for 5 minutes.
const RECORDING_LINK_MS = 5 * 60 * 1000;
const recordingLinks = new Map(); // ticket -> { filePath, downloadName, expires }
function saveRecordingOwner(name, uid) {
  fs.writeFileSync(path.join(RECORDINGS_DIR, `${name}.owner`), String(uid));
}
function ownsRecording(name, uid) {
  try {
    return fs.readFileSync(path.join(RECORDINGS_DIR, `${name}.owner`), 'utf8') === uid;
  } catch (e) {
    return false;
  }
}
app.post('/api/recordings/link', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required.' });
  const { kind, room } = req.body || {};
  if ((kind !== 'video' && kind !== 'call') || typeof room !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(room)) {
    return res.status(400).json({ error: 'Invalid recording request' });
  }
  try {
    let file = null;
    if (kind === 'call') {
      if (ownsRecording(room, uid) && fs.existsSync(path.join(RECORDINGS_DIR, `${room}.wav`))) file = `${room}.wav`;
    } else {
      file = fs.readdirSync(RECORDINGS_DIR)
        .filter((f) => f.startsWith(`videocall-${room}-`) && f.endsWith('.webm') && ownsRecording(f.slice(0, -5), uid))
        .sort()
        .pop() || null;
    }
    if (!file) return res.status(404).json({ error: 'No recording found. It may still be processing, so try again in a moment.' });
    const now = Date.now();
    for (const [key, link] of recordingLinks) if (link.expires < now) recordingLinks.delete(key);
    const ticket = globalThis.crypto.randomUUID();
    recordingLinks.set(ticket, {
      filePath: path.join(RECORDINGS_DIR, file),
      downloadName: kind === 'call' ? `talkbridge-${file.replace(/^talkbridge-/, 'call-')}` : `talkbridge-${file}`,
      expires: now + RECORDING_LINK_MS,
    });
    return res.json({ url: `/api/recordings/download/${ticket}` });
  } catch (err) {
    console.error('[recording] link failed:', err.message);
    return res.status(500).json({ error: 'Could not prepare the recording. Please try again.' });
  }
});
app.get('/api/recordings/download/:ticket', (req, res) => {
  const link = recordingLinks.get(req.params.ticket);
  if (!link || link.expires < Date.now()) {
    return res.status(404).send('This download link has expired. Go back to TalkBridge and tap Download again.');
  }
  res.download(link.filePath, link.downloadName);
});
app.get('/api/call/recording/:room', (req, res) => {
  res.status(410).json({ error: 'Refresh TalkBridge to download this recording.' });
});
// --- Video call recording (chunked upload from the browser's canvas+WebAudio
// compositor - see VideoCall.jsx). Uploaded in ~5s chunks as the call happens rather
// than one file at the end, so a crashed tab or dropped connection only loses the last
// few seconds. LiveKit's self-hosted Egress was considered and rejected for this: it
// needs Redis wired into the live production LiveKit server and only supports
// S3/Azure/GCS output, not a local file on Apollo1 (confirmed against LiveKit's own
// docs, Sept 6 session) - a plain chunked upload avoids both problems entirely. ---
app.post('/api/videocall/recording/start', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  if (!uid) return res.status(401).json({ error: 'Sign in required to record.' });
  const { room } = req.body || {};
  if (typeof room !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(room)) {
    return res.status(400).json({ error: 'Invalid room id' });
  }
  const recordingId = `videocall-${room}-${Date.now()}`;
  const tmpPath = path.join(RECORDINGS_DIR, `${recordingId}.webm.part`);
  try {
    saveRecordingOwner(recordingId, uid);
  } catch (err) {
    console.error('[videocall-recording] could not save owner:', err.message);
    return res.status(500).json({ error: 'Could not start the recording. Please try again.' });
  }
  const stream = fs.createWriteStream(tmpPath);
  videoRecordingSessions.set(recordingId, { stream, room, uid, tmpPath, lastActivity: Date.now() });
  console.log(`[videocall-recording] started ${recordingId}`);
  res.json({ recordingId });
});
app.post('/api/videocall/recording/:id/chunk', express.raw({ type: '*/*', limit: '25mb' }), async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  const session = videoRecordingSessions.get(req.params.id);
  if (!uid || (session && session.uid !== uid)) return res.status(403).json({ error: 'Not your recording' });
  if (!session) return res.status(404).json({ error: 'No such recording session (it may have already been stopped or timed out)' });
  session.lastActivity = Date.now();
  session.stream.write(req.body, (err) => {
    if (err) {
      console.error(`[videocall-recording] write failed for ${req.params.id}:`, err);
      return res.status(500).json({ error: 'Write failed' });
    }
    res.sendStatus(200);
  });
});
app.post('/api/videocall/recording/:id/stop', async (req, res) => {
  const uid = await verifyFirebaseToken(req);
  const session = videoRecordingSessions.get(req.params.id);
  if (!uid || (session && session.uid !== uid)) return res.status(403).json({ error: 'Not your recording' });
  if (!session) return res.status(404).json({ error: 'No such recording session' });
  finalizeVideoRecordingSession(req.params.id, session);
  res.json({ ok: true });
});
app.get('/api/videocall/recording/:room', (req, res) => {
  res.status(410).json({ error: 'Refresh TalkBridge to download this recording.' });
});

// --- Real-time captioning: /ws/transcribe ---
const deepgram = createClient(process.env.DEEPGRAM_API_KEY);

const DEEPGRAM_LANG_MAP = {
  auto: 'multi', zh: 'zh', sw: 'sw', ur: 'ur'
};

function toDeepgramLang(code) {
  return DEEPGRAM_LANG_MAP[code] || code || 'en';
}

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
const callWss = new WebSocketServer({ noServer: true });
const captionWss = new WebSocketServer({ noServer: true });
const captionSubscribers = new Map(); // room -> Set of ws
const callLegs = new Map(); // room -> { A: ws, B: ws }
const RECORDINGS_DIR = path.join(__dirname, 'recordings');
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
// Retention: recordings (phone .wav, video call .webm) and any orphaned in-progress
// .webm.part files (a video recording whose browser tab crashed/closed before calling
// the /stop endpoint) are auto-deleted on a schedule so Apollo1's disk doesn't fill up
// as call volume grows. Orphaned .part files get a much shorter grace period since they
// can never be completed - unlike a finished recording someone might come back for.
const RECORDING_RETENTION_DAYS = 30;
const ORPHAN_PART_RETENTION_MS = 24 * 60 * 60 * 1000; // 1 day
function cleanupOldRecordings() {
  fs.readdir(RECORDINGS_DIR, (err, files) => {
    if (err) return console.error('[recording] cleanup readdir failed:', err);
    const now = Date.now();
    files.forEach((file) => {
      const filePath = path.join(RECORDINGS_DIR, file);
      fs.stat(filePath, (statErr, stats) => {
        if (statErr) return;
        const maxAge = file.endsWith('.part')
          ? ORPHAN_PART_RETENTION_MS
          : RECORDING_RETENTION_DAYS * 24 * 60 * 60 * 1000;
        if (now - stats.mtimeMs > maxAge) {
          fs.unlink(filePath, (unlinkErr) => {
            if (!unlinkErr) console.log(`[recording] deleted old file (retention): ${file}`);
          });
        }
      });
    });
  });
}
cleanupOldRecordings();
setInterval(cleanupOldRecordings, 24 * 60 * 60 * 1000);

// Retention: Group Chat message history (chats/{room}/messages in Firebase RTDB) grows
// forever otherwise -- the client's limitToLast(50) only bounds what's displayed, not
// what's stored. Same daily-sweep shape as cleanupOldRecordings() above, but hits the
// RTDB REST API (database secret, not Admin SDK) instead of the filesystem. 180 days,
// not 30: unlike call recordings, chat text is cheap to keep and people expect to be
// able to scroll back further.
const CHAT_RETENTION_DAYS = 180;
async function cleanupOldChatMessages() {
  if (!FIREBASE_DB_URL || !FIREBASE_DB_SECRET) return;
  try {
    const roomsRes = await fetch(`${FIREBASE_DB_URL}/chats.json?shallow=true&auth=${FIREBASE_DB_SECRET}`);
    const rooms = await roomsRes.json();
    if (!roomsRes.ok || (rooms && typeof rooms === 'object' && rooms.error)) {
      console.error('[chat-retention] room list read failed:', roomsRes.status, JSON.stringify(rooms));
      return;
    }
    if (!rooms) return;
    const cutoff = Date.now() - CHAT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const room of Object.keys(rooms)) {
      const msgsUrl = `${FIREBASE_DB_URL}/chats/${room}/messages.json?orderBy="timestamp"&endAt=${cutoff}&auth=${FIREBASE_DB_SECRET}`;
      const msgsRes = await fetch(msgsUrl);
      const oldMsgs = await msgsRes.json();
      if (!msgsRes.ok || (oldMsgs && typeof oldMsgs === 'object' && oldMsgs.error)) {
        console.error(`[chat-retention] message read failed for #${room}:`, msgsRes.status, JSON.stringify(oldMsgs));
        continue;
      }
      if (!oldMsgs) continue;
      const ids = Object.keys(oldMsgs);
      if (ids.length === 0) continue;
      const deletePatch = Object.fromEntries(ids.map((id) => [id, null]));
      const delRes = await fetch(`${FIREBASE_DB_URL}/chats/${room}/messages.json?auth=${FIREBASE_DB_SECRET}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(deletePatch),
      });
      if (!delRes.ok) {
        console.error(`[chat-retention] delete failed for #${room}:`, delRes.status);
        continue;
      }
      console.log(`[chat-retention] deleted ${ids.length} old message(s) from #${room}`);
    }
  } catch (err) {
    console.error('[chat-retention] cleanup failed:', err.message);
  }
}
cleanupOldChatMessages();
setInterval(cleanupOldChatMessages, 24 * 60 * 60 * 1000);

// Retention: Video Call captions are only needed while the call is running, so they are
// deleted once a call has been quiet for 24 hours. Meeting captions are not touched: they
// feed the meeting notes and are kept with the host's account.
const CALL_CAPTION_RETENTION_MS = 24 * 60 * 60 * 1000;
async function cleanupVideoCallCaptions() {
  if (!FIREBASE_DB_URL || !FIREBASE_DB_SECRET) return;
  try {
    const roomsRes = await fetch(`${FIREBASE_DB_URL}/chats.json?shallow=true&auth=${FIREBASE_DB_SECRET}`);
    const rooms = await roomsRes.json();
    if (!roomsRes.ok) throw new Error(`room list read failed (${roomsRes.status})`);
    for (const room of Object.keys(rooms || {})) {
      if (!LEGACY_SHARED_ROOMS.has(room) && !(PRIVATE_ROOM_RE.test(room) && room.startsWith('v-'))) continue;
      const base = `${FIREBASE_DB_URL}/chats/${room}/captions.json`;
      const lastRes = await fetch(`${base}?orderBy="$key"&limitToLast=1&auth=${FIREBASE_DB_SECRET}`);
      const last = await lastRes.json();
      if (!lastRes.ok) {
        console.error(`[caption-retention] read failed for ${room}:`, lastRes.status);
        continue;
      }
      const newest = last && Object.values(last)[0];
      if (!newest || Date.now() - (newest.ts || 0) < CALL_CAPTION_RETENTION_MS) continue;
      const delRes = await fetch(`${base}?auth=${FIREBASE_DB_SECRET}`, { method: 'DELETE' });
      if (delRes.ok) console.log(`[caption-retention] deleted captions for video call ${room}`);
      else console.error(`[caption-retention] delete failed for ${room}:`, delRes.status);
    }
  } catch (err) {
    console.error('[caption-retention] cleanup failed:', err.message);
  }
}
cleanupVideoCallCaptions();
setInterval(cleanupVideoCallCaptions, 60 * 60 * 1000);
// In-memory video call recording sessions (chunked upload in progress) - see the
// /api/videocall/recording/* routes below. A session with no chunk activity for 5
// minutes is assumed abandoned (crashed/closed tab that never called /stop) and is
// auto-finalized so it doesn't leak an open file handle or sit in this Map forever.
const videoRecordingSessions = new Map(); // recordingId -> { stream, room, tmpPath, lastActivity }
function finalizeVideoRecordingSession(recordingId, session) {
  videoRecordingSessions.delete(recordingId);
  session.stream.end(() => {
    const finalPath = session.tmpPath.replace(/\.part$/, '');
    fs.stat(session.tmpPath, (err, stats) => {
      if (err) return;
      if (stats.size === 0) {
        fs.unlink(session.tmpPath, () => {});
        return;
      }
      fs.rename(session.tmpPath, finalPath, (renameErr) => {
        if (!renameErr) console.log(`[videocall-recording] finalized ${finalPath}`);
      });
    });
  });
}
setInterval(() => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [id, session] of videoRecordingSessions.entries()) {
    if (session.lastActivity < cutoff) {
      console.log(`[videocall-recording] auto-finalizing abandoned session ${id} (no activity for 5min)`);
      finalizeVideoRecordingSession(id, session);
    }
  }
}, 60 * 1000);
const recordingRooms = new Map(); // room -> { A: {path, done}, B: {path, done} }
const roomBySid = new Map(); // callSid -> room (only tracked when recording is on, for no-answer cleanup)
const callPairBySid = new Map(); // callSid -> { room, otherSid, leg } -- tracked for every bridge call, used by the AMD callback to hang up both legs if either hits voicemail
function cleanupFailedRecording(room) {
  if (!recordingRooms.has(room)) return;
  recordingRooms.delete(room);
  ['A', 'B'].forEach((leg) => {
    const p = path.join(RECORDINGS_DIR, `${room}-${leg}.raw`);
    fs.unlink(p, () => {}); // ignore errors - the leg that never answered has no file
  });
  console.log(`[recording] cleaned up incomplete recording for room=${room} (call did not complete)`);
}
function maybeMixRecording(room) {
  const info = recordingRooms.get(room);
  if (!info || !info.A || !info.B || !info.A.done || !info.B.done) return;
  recordingRooms.delete(room);
  const outPath = path.join(RECORDINGS_DIR, `${room}.wav`);
  const ff = spawn('ffmpeg', [
    '-f', 'mulaw', '-ar', '8000', '-i', info.A.path,
    '-f', 'mulaw', '-ar', '8000', '-i', info.B.path,
    '-filter_complex', '[0:a][1:a]amerge=inputs=2',
    '-ac', '2',
    outPath
  ]);
  ff.stderr.on('data', (d) => console.log(`[recording] ffmpeg[${room}]: ${d}`));
  ff.on('close', (code) => {
    if (code === 0) {
      console.log(`[recording] saved ${outPath}`);
      fs.unlink(info.A.path, () => {});
      fs.unlink(info.B.path, () => {});
    } else {
      console.error(`[recording] ffmpeg failed for room=${room} code=${code}`);
    }
  });
}
const CALL_LANG_NAMES = {
  auto:'Auto-Detected', en:'English', es:'Spanish', fr:'French', de:'German',
  it:'Italian', pt:'Portuguese', zh:'Chinese', ja:'Japanese', ko:'Korean',
  ar:'Arabic', ru:'Russian', hi:'Hindi', sw:'Swahili', nl:'Dutch',
  pl:'Polish', tr:'Turkish', vi:'Vietnamese', th:'Thai', uk:'Ukrainian',
  id:'Indonesian', fa:'Persian', bn:'Bengali', el:'Greek', sv:'Swedish',
  cs:'Czech', ur:'Urdu', he:'Hebrew', ro:'Romanian', hu:'Hungarian'
};

async function translateForCall(text, srcLang, tgtLang) {
  const srcName = CALL_LANG_NAMES[srcLang] || srcLang;
  const tgtName = CALL_LANG_NAMES[tgtLang] || tgtLang;
  const systemPrompt = `You are a professional live interpreter on a phone call. Translate the given spoken text from ${srcName} to ${tgtName}. Keep it natural and conversational, not formal document style. The translation must contain ONLY the translated text: never add notes, explanations, disclaimers, or commentary, even if the input is fragmented, garbled, or has transcription errors. In that case, translate it as faithfully as possible without remarking on it. Call the provide_translation tool with the result.`;
  const TRANSLATE_TOOL = {
    name: 'provide_translation',
    description: 'Provide the translation result for the given text.',
    input_schema: {
      type: 'object',
      properties: {
        translation: { type: 'string', description: 'The translated text, in the target language' }
      },
      required: ['translation']
    }
  };
  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: 1024,
      system: systemPrompt,
      tools: [TRANSLATE_TOOL],
      tool_choice: { type: 'tool', name: 'provide_translation' },
      messages: [{ role: 'user', content: text }]
    })
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message);
  const toolUse = data.content?.find(b => b.type === 'tool_use' && b.name === 'provide_translation');
  if (toolUse?.input?.translation !== undefined) {
    return toolUse.input.translation;
  }
  throw new Error('No translation returned');
}

const TTS_VOICE_MODELS = {
  en: 'aura-2-thalia-en',
  es: 'aura-2-celeste-es',
  fr: 'aura-2-agathe-fr',
  de: 'aura-2-julius-de',
  it: 'aura-2-melia-it',
  nl: 'aura-2-beatrix-nl',
  ja: 'aura-2-fujin-ja'
};

const ELEVENLABS_VOICE_ID = '21m00Tcm4TlvDq8ikWAM';
const ELEVENLABS_TTS_LANGUAGES = new Set([
  'pt', 'zh', 'ko', 'ar', 'ru', 'hi', 'pl', 'tr', 'vi', 'uk', 'id', 'el', 'sv', 'cs', 'ro', 'hu'
]);

// Google Cloud TTS (Chirp3-HD) covers the languages ElevenLabs/Deepgram don't.
// Confirmed via a live voices.list API call (not docs) on 2026-09-05 -- Persian (fa-IR)
// returned zero voices and is intentionally NOT included; dropped from phone-feature
// scope for now rather than adding a 4th vendor for one language.
const GOOGLE_TTS_VOICE_MODELS = {
  th: { languageCode: 'th-TH', name: 'th-TH-Chirp3-HD-Achernar' },
  bn: { languageCode: 'bn-IN', name: 'bn-IN-Chirp3-HD-Achernar' },
  ur: { languageCode: 'ur-IN', name: 'ur-IN-Chirp3-HD-Achernar' },
  he: { languageCode: 'he-IL', name: 'he-IL-Chirp3-HD-Achernar' }
};

async function speakViaGoogleCloud(text, legInfo, pipelineStart = Date.now()) {
  const voice = GOOGLE_TTS_VOICE_MODELS[legInfo.lang];
  if (!voice) return;
  const startTime = Date.now();
  try {
    const response = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${process.env.GOOGLE_TTS_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode: voice.languageCode, name: voice.name },
        audioConfig: { audioEncoding: 'MULAW', sampleRateHertz: 8000 }
      })
    });
    if (!response.ok) {
      const errBody = await response.text();
      console.error(`[call-audio] TTS(google) http error status=${response.status} body=${errBody}`);
      return;
    }
    const data = await response.json();
    const audioBuffer = Buffer.from(data.audioContent, 'base64');
    if (legInfo.ws.readyState !== legInfo.ws.OPEN) {
      console.log(`[call-audio] TTS(google) skipping send, target leg websocket closed (lang=${legInfo.lang})`);
      return;
    }
    legInfo.ws.send(JSON.stringify({
      event: 'media',
      streamSid: legInfo.streamSid,
      media: { payload: audioBuffer.toString('base64') }
    }));
    const totalTime = Date.now() - startTime;
    console.log(`[call-audio] TTS(google) complete: ${audioBuffer.length} bytes, total=${totalTime}ms, pipeline-total=${Date.now() - pipelineStart}ms (lang=${legInfo.lang})`);
  } catch (err) {
    console.error(`[call-audio] TTS(google) exception message=${err?.message}`, err);
  }
}

async function speakToLeg(text, legInfo, pipelineStart = Date.now()) {
  if (!legInfo || !legInfo.ws || !legInfo.streamSid || !text) return;
  if (legInfo.ws.readyState !== legInfo.ws.OPEN) {
    console.log(`[call-audio] skipping TTS send, target leg websocket not open (lang=${legInfo.lang})`);
    return;
  }
  if (TTS_VOICE_MODELS[legInfo.lang]) {
    return speakViaDeepgram(text, legInfo, pipelineStart);
  }
  if (ELEVENLABS_TTS_LANGUAGES.has(legInfo.lang)) {
    return speakViaElevenLabs(text, legInfo, pipelineStart);
  }
  if (GOOGLE_TTS_VOICE_MODELS[legInfo.lang]) {
    return speakViaGoogleCloud(text, legInfo, pipelineStart);
  }
  console.log(`[call-audio] no TTS voice available for lang=${legInfo.lang}, skipping speak-back`);
}

async function speakViaDeepgram(text, legInfo, pipelineStart = Date.now()) {
  const model = TTS_VOICE_MODELS[legInfo.lang];
  const ttsUrl = `wss://api.deepgram.com/v1/speak?model=${model}&encoding=mulaw&sample_rate=8000&container=none`;
  const startTime = Date.now();
  let firstChunkTime = null;
  let totalBytes = 0;
  let chunkCount = 0;

  const ttsWs = new WebSocket(ttsUrl, {
    headers: { Authorization: `Token ${process.env.DEEPGRAM_API_KEY}` }
  });

  ttsWs.on('open', () => {
    ttsWs.send(JSON.stringify({ type: 'Speak', text }));
    ttsWs.send(JSON.stringify({ type: 'Flush' }));
  });

  ttsWs.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!firstChunkTime) {
        firstChunkTime = Date.now();
        console.log(`[call-audio] TTS(deepgram) first audio chunk after ${firstChunkTime - startTime}ms, pipeline-total=${firstChunkTime - pipelineStart}ms (lang=${legInfo.lang})`);
      }
      totalBytes += data.length;
      chunkCount += 1;
      if (legInfo.ws.readyState === legInfo.ws.OPEN) {
        legInfo.ws.send(JSON.stringify({
          event: 'media',
          streamSid: legInfo.streamSid,
          media: { payload: data.toString('base64') }
        }));
      }
    } else {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch (e) {
        return;
      }
      if (msg.type === 'Flushed') {
        const totalMs = Date.now() - startTime;
        console.log(`[call-audio] TTS(deepgram) complete: ${totalBytes} bytes in ${chunkCount} chunks, total=${totalMs}ms, first-chunk=${firstChunkTime ? firstChunkTime - startTime : 'n/a'}ms (lang=${legInfo.lang})`);
        ttsWs.send(JSON.stringify({ type: 'Close' }));
      } else if (msg.type === 'Warning') {
        console.error(`[call-audio] TTS(deepgram) warning: ${JSON.stringify(msg)}`);
      }
    }
  });

  ttsWs.on('error', (err) => {
    console.error(`[call-audio] TTS(deepgram) websocket error message=${err?.message}`, err);
  });

  ttsWs.on('close', () => {});
}

// =====================================================================================
// ElevenLabs shared monthly credit pool tracking -- Sept 8 2026. Auto Top Up is
// confirmed OFF, so the real risk isn't overage cost, it's the pool silently pausing
// mid-month (no more ElevenLabs-routed TTS for ANY user until next month) with no
// warning. This is a single shared counter across every user (not a per-user cap),
// sized from TalkBridge_Cost_Cap_Model.xlsx (ElevenLabs Pool sheet): 30,000
// characters/month at 1 credit/char worst case, alert at 70% (21,000 chars). Only
// speakViaElevenLabs() ever sends text to ElevenLabs -- Video Call captions are
// text-only, no TTS -- so this one hook point covers all real usage.
const ELEVENLABS_POOL_CHARS = 30000;
const ELEVENLABS_ALERT_THRESHOLD = 0.7;
let elevenLabsAlertFiredForMonth = null; // yyyy-mm once the alert has fired, so it only logs once per month

async function incrementElevenLabsPoolUsage(chars) {
  if (!chars || chars <= 0) return;
  const key = currentMonthKey();
  const url = `${FIREBASE_DB_URL}/usage/_aggregate/elevenlabs/${key}.json?auth=${FIREBASE_DB_SECRET}`;
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chars: { '.sv': { increment: chars } } }),
    });
    const val = await res.json();
    if (!res.ok || (val && val.error)) {
      console.error('[elevenlabs-pool] increment failed:', res.status, JSON.stringify(val));
      return;
    }
    const newTotal = typeof val?.chars === 'number' ? val.chars : null;
    if (newTotal === null) return;
    const thresholdChars = ELEVENLABS_POOL_CHARS * ELEVENLABS_ALERT_THRESHOLD;
    if (newTotal >= ELEVENLABS_POOL_CHARS) {
      console.error(`[elevenlabs-pool] POOL LIKELY EXHAUSTED: ${newTotal}/${ELEVENLABS_POOL_CHARS} characters used this month -- ElevenLabs TTS may already be failing for all users until next month.`);
    } else if (newTotal >= thresholdChars && elevenLabsAlertFiredForMonth !== key) {
      elevenLabsAlertFiredForMonth = key;
      console.error(`[elevenlabs-pool] ALERT: ${newTotal}/${ELEVENLABS_POOL_CHARS} characters used this month (${Math.round((newTotal / ELEVENLABS_POOL_CHARS) * 100)}%) -- the shared ElevenLabs pool may pause before month-end (Auto Top Up is off). Check the ElevenLabs dashboard / consider upgrading the plan.`);
    }
  } catch (err) {
    console.error('[elevenlabs-pool] increment failed:', err.message);
  }
}

async function speakViaElevenLabs(text, legInfo, pipelineStart = Date.now()) {
  incrementElevenLabsPoolUsage(text.length); // fire-and-forget -- shared pool tracking, doesn't block the TTS call
  const startTime = Date.now();
  let firstChunkTime = null;
  let totalBytes = 0;
  let chunkCount = 0;
  const wsUrl = `wss://api.elevenlabs.io/v1/text-to-speech/${ELEVENLABS_VOICE_ID}/stream-input?model_id=eleven_flash_v2_5&language_code=${legInfo.lang}&output_format=ulaw_8000`;

  const ttsWs = new WebSocket(wsUrl);

  ttsWs.on('unexpected-response', (req, res) => {
    let body = '';
    res.on('data', (chunk) => { body += chunk; });
    res.on('end', () => {
      console.error(`[call-audio] TTS(elevenlabs) handshake rejected status=${res.statusCode} body=${body}`);
    });
  });

  ttsWs.on('open', () => {
    console.log(`[call-audio] TTS(elevenlabs) connection opened (lang=${legInfo.lang})`);
    ttsWs.send(JSON.stringify({
      text: ' ',
      voice_settings: { stability: 0.5, similarity_boost: 0.8, speed: 1 },
      xi_api_key: process.env.ELEVENLABS_API_KEY
    }));
    ttsWs.send(JSON.stringify({ text: `${text} ` }));
    ttsWs.send(JSON.stringify({ text: '' }));
  });

  ttsWs.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch (e) {
      return;
    }
    if (msg.audio) {
      if (!firstChunkTime) {
        firstChunkTime = Date.now();
        console.log(`[call-audio] TTS(elevenlabs) first audio chunk after ${firstChunkTime - startTime}ms, pipeline-total=${firstChunkTime - pipelineStart}ms (lang=${legInfo.lang})`);
      }
      totalBytes += Buffer.from(msg.audio, 'base64').length;
      chunkCount += 1;
      if (legInfo.ws.readyState === legInfo.ws.OPEN) {
        legInfo.ws.send(JSON.stringify({
          event: 'media',
          streamSid: legInfo.streamSid,
          media: { payload: msg.audio }
        }));
      }
    }
    if (msg.isFinal || msg.is_final) {
      const totalMs = Date.now() - startTime;
      console.log(`[call-audio] TTS(elevenlabs) complete: ${totalBytes} bytes in ${chunkCount} chunks, total=${totalMs}ms, first-chunk=${firstChunkTime ? firstChunkTime - startTime : 'n/a'}ms (lang=${legInfo.lang})`);
      ttsWs.close();
    }
  });

  ttsWs.on('error', (err) => {
    console.error(`[call-audio] TTS(elevenlabs) websocket error message=${err?.message}`, err);
  });

  ttsWs.on('close', (code, reason) => {
    console.log(`[call-audio] TTS(elevenlabs) closed code=${code} reason=${reason?.toString()}`);
  });
}

callWss.on('connection', (ws) => {
  let room = null;
  let leg = null;
  let bytesReceived = 0;
  let msgCount = 0;
  let streamSid = null;
  let dgConnection = null;
  let transcriptBuffer = '';
  let recordStream = null;
  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch (e) {
      console.error('[call-audio] failed to parse message:', e.message);
      return;
    }
    if (data.event === 'connected') {
      console.log('[call-audio] connected event received');
    } else if (data.event === 'start') {
      streamSid = data.start.streamSid;
      const params = data.start.customParameters || {};
      room = params.room || 'unknown-room';
      leg = params.leg || 'unknown-leg';
      const lang = params.lang || 'en';
      const record = params.record === '1';
      const callSid = params.callSid || null;
      if (!callLegs.has(room)) callLegs.set(room, {});
      callLegs.get(room)[leg] = { ws, lang, streamSid };
      console.log(`[call-audio] stream started room=${room} leg=${leg} lang=${lang} streamSid=${streamSid} record=${record}`);
      if (record) {
        if (!recordingRooms.has(room)) recordingRooms.set(room, {});
        const recPath = path.join(RECORDINGS_DIR, `${room}-${leg}.raw`);
        recordStream = fs.createWriteStream(recPath);
        recordingRooms.get(room)[leg] = { path: recPath, done: false };
      }
      dgConnection = deepgram.listen.live({
        model: 'nova-3',
        language: lang,
        smart_format: true,
        interim_results: true,
        endpointing: 300,
        utterance_end_ms: 1000,
        encoding: 'mulaw',
        sample_rate: 8000
      });
      dgConnection.on(LiveTranscriptionEvents.Open, () => {
        console.log(`[call-audio][room=${room} leg=${leg}] Deepgram connection opened`);
      });
      dgConnection.on(LiveTranscriptionEvents.Transcript, (dgData) => {
        const transcript = dgData?.channel?.alternatives?.[0]?.transcript;
        if (transcript && dgData.is_final) {
          transcriptBuffer = transcriptBuffer ? `${transcriptBuffer} ${transcript}` : transcript;
          console.log(`[call-audio][room=${room} leg=${leg}] segment: "${transcript}" (buffer: "${transcriptBuffer}")`);
        }
      });
      dgConnection.on(LiveTranscriptionEvents.UtteranceEnd, () => {
        const fullText = transcriptBuffer.trim();
        transcriptBuffer = '';
        if (!fullText) return;
        if (callSid && isLikelyVoicemailText(fullText)) {
          console.log(`[call-audio][room=${room} leg=${leg}] transcript matched voicemail/IVR pattern, hanging up: "${fullText}"`);
          hangUpCallPair(callSid, 'voicemail/IVR phrasing detected in transcript');
          return;
        }
        const pipelineStart = Date.now();
        console.log(`[call-audio][room=${room} leg=${leg}] utterance complete: "${fullText}"`);
        const otherLeg = leg === 'A' ? 'B' : 'A';
        const otherInfo = callLegs.get(room)?.[otherLeg];
        if (otherInfo && otherInfo.ws.readyState === otherInfo.ws.OPEN) {
          translateForCall(fullText, lang, otherInfo.lang)
            .then((translated) => {
              console.log(`[call-audio][room=${room} leg=${leg}->${otherLeg}] translated: "${translated}" (translate=${Date.now() - pipelineStart}ms)`);
              speakToLeg(translated, otherInfo, pipelineStart);
              if (otherLeg === 'A') {
                const subs = captionSubscribers.get(room);
                if (subs) {
                  const payload = JSON.stringify({ type: 'caption', text: translated });
                  subs.forEach((subWs) => {
                    if (subWs.readyState === subWs.OPEN) subWs.send(payload);
                  });
                }
              }
            })
            .catch((err) => {
              console.error(`[call-audio][room=${room} leg=${leg}] translation error:`, err.message);
            });
        } else if (otherInfo) {
          console.log(`[call-audio][room=${room} leg=${leg}] other leg disconnected, skipping translation`);
        } else {
          console.log(`[call-audio][room=${room} leg=${leg}] other leg not connected yet, skipping translation`);
        }
      });
      dgConnection.on(LiveTranscriptionEvents.Error, (err) => {
        console.error(`[call-audio][room=${room} leg=${leg}] Deepgram error: message=${err?.message} type=${err?.type}`, err?.error || err);
      });
      dgConnection.on(LiveTranscriptionEvents.Close, () => {
        console.log(`[call-audio][room=${room} leg=${leg}] Deepgram connection closed`);
      });
    } else if (data.event === 'media') {
      const audioBuffer = Buffer.from(data.media.payload, 'base64');
      bytesReceived += audioBuffer.length;
      msgCount += 1;
      if (dgConnection) {
        dgConnection.send(audioBuffer);
      }
      if (recordStream) {
        recordStream.write(audioBuffer);
      }
      if (msgCount % 100 === 0) {
        console.log(`[call-audio][room=${room} leg=${leg}] audio received so far: ${bytesReceived} bytes in ${msgCount} messages`);
      }
    } else if (data.event === 'stop') {
      console.log(`[call-audio] stream stopped room=${room} leg=${leg}, total bytes=${bytesReceived}, messages=${msgCount}`);
      if (dgConnection) {
        dgConnection.finish();
        dgConnection = null;
      }
      if (recordStream) {
        const rs = recordStream;
        const finishedRoom = room;
        const finishedLeg = leg;
        recordStream = null;
        rs.end(() => {
          const info = recordingRooms.get(finishedRoom);
          if (info && info[finishedLeg]) info[finishedLeg].done = true;
          maybeMixRecording(finishedRoom);
        });
      }
      if (room && callLegs.has(room)) {
        delete callLegs.get(room)[leg];
        if (Object.keys(callLegs.get(room)).length === 0) callLegs.delete(room);
      }
    }
  });
  ws.on('close', () => {
    console.log(`[call-audio] websocket closed room=${room} leg=${leg}`);
    if (dgConnection) {
      dgConnection.finish();
      dgConnection = null;
    }
    if (recordStream) {
      const rs = recordStream;
      const finishedRoom = room;
      const finishedLeg = leg;
      recordStream = null;
      rs.end(() => {
        const info = recordingRooms.get(finishedRoom);
        if (info && info[finishedLeg]) info[finishedLeg].done = true;
        maybeMixRecording(finishedRoom);
      });
    }
    if (room && callLegs.has(room)) {
      delete callLegs.get(room)[leg];
      if (Object.keys(callLegs.get(room)).length === 0) callLegs.delete(room);
    }
  });
});

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, `http://${req.headers.host}`);
  if (pathname === '/ws/call-audio') {
    callWss.handleUpgrade(req, socket, head, (ws) => {
      callWss.emit('connection', ws, req);
    });
    return;
  }
  if (pathname === '/ws/call-captions') {
    captionWss.handleUpgrade(req, socket, head, (ws) => {
      captionWss.emit('connection', ws, req);
    });
    return;
  }
  if (pathname === '/ws/transcribe') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

captionWss.on('connection', (ws, req) => {
  const { searchParams } = new URL(req.url, `http://${req.headers.host}`);
  const room = searchParams.get('room');
  if (!room) { ws.close(); return; }
  if (!captionSubscribers.has(room)) captionSubscribers.set(room, new Set());
  captionSubscribers.get(room).add(ws);
  console.log(`[call-captions] subscriber joined room=${room}, total=${captionSubscribers.get(room).size}`);
  ws.on('close', () => {
    const subs = captionSubscribers.get(room);
    if (subs) {
      subs.delete(ws);
      if (subs.size === 0) captionSubscribers.delete(room);
    }
  });
});

wss.on('connection', (ws, req) => {
  const { searchParams } = new URL(req.url, `http://${req.headers.host}`);
  const lang = toDeepgramLang(searchParams.get('lang'));
  const wantInterim = searchParams.get('interim') === '1'; // Translate tab: live text + silence detection

  const connId = Math.random().toString(36).slice(2, 8);
  let bytesReceived = 0;
  let msgCount = 0;
  const userAgent = req.headers['user-agent'] || 'unknown';
  console.log(`[transcribe][${connId}] client connected, lang=${lang}, ua=${userAgent}`);

  // Sept 24: resilient Deepgram session. Phone (Android Edge) captions died mid-meeting because
  // Deepgram closed cleanly after 65 msgs and was never reopened while the phone kept sending audio.
  // Fixes: (1) never forward empty frames (an empty send = CloseStream to Deepgram), (2) KeepAlive
  // every 5s so short mic pauses don't hit the 10s idle timeout, (3) auto-reopen Deepgram while the
  // client is still connected, replaying the first WebM chunk (container header) so it can decode.
  let clientOpen = true;
  let headerChunk = null;
  let reconnects = 0;
  let emptyFrames = 0;
  let dgConnection = null;
  let finalizeRequested = false; // Translate tab asks for a flush on stop so the last phrase isn't lost

  function openDeepgram() {
    const attemptTime = Date.now();
    console.log(`[transcribe][${connId}] calling deepgram.listen.live() now${reconnects ? ` (reconnect #${reconnects})` : ''}`);
    const conn = deepgram.listen.live({
      model: 'nova-3',
      language: lang,
      smart_format: true,
      interim_results: wantInterim,
      encoding: 'opus',
      container: 'webm'
    });
    dgConnection = conn;

    let opened = false;
    const openWatchdog = setTimeout(() => {
      if (!opened) console.warn(`[transcribe][${connId}] WARNING: Deepgram Open event has NOT fired after 8000ms`);
    }, 8000);

    conn.on(LiveTranscriptionEvents.Open, () => {
      opened = true;
      clearTimeout(openWatchdog);
      console.log(`[transcribe][${connId}] Deepgram connection opened (took ${Date.now() - attemptTime}ms)`);
      if (reconnects > 0 && headerChunk) {
        try { conn.send(headerChunk); console.log(`[transcribe][${connId}] replayed WebM header chunk after reconnect`); } catch (e) { /* ignore */ }
      }
    });

    conn.on(LiveTranscriptionEvents.Transcript, (data) => {
      const transcript = data?.channel?.alternatives?.[0]?.transcript;
      if (data.is_final) console.log(`[transcribe][${connId}] transcript event, final=${data.is_final}, text="${transcript}"`);
      if (wantInterim && transcript && transcript.trim() && !data.is_final && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'interim', text: transcript.trim() }));
      }
      if (transcript && transcript.trim() && data.is_final) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'transcript', text: transcript.trim() }));
        }
      }
      if (data.from_finalize && finalizeRequested && ws.readyState === ws.OPEN) {
        console.log(`[transcribe][${connId}] finalize flush complete`);
        ws.send(JSON.stringify({ type: 'finalized' }));
      }
    });

    conn.on(LiveTranscriptionEvents.Error, (err) => {
      console.error(`[transcribe][${connId}] Deepgram error:`, err);
    });

    conn.on(LiveTranscriptionEvents.Close, (event) => {
      clearTimeout(openWatchdog);
      console.log(`[transcribe][${connId}] Deepgram connection closed, bytesReceived=${bytesReceived}, msgCount=${msgCount}, code=${event?.code}, reason=${event?.reason}, wasClean=${event?.wasClean}`);
      if (conn !== dgConnection) return; // already superseded
      if (clientOpen && reconnects < 20) {
        reconnects += 1;
        console.log(`[transcribe][${connId}] client still connected - reopening Deepgram (#${reconnects})`);
        setTimeout(() => { if (clientOpen) openDeepgram(); }, 500);
      }
    });
  }
  openDeepgram();

  const keepAliveTimer = setInterval(() => {
    try {
      if (dgConnection && dgConnection.getReadyState() === 1) {
        if (typeof dgConnection.keepAlive === 'function') dgConnection.keepAlive();
        else dgConnection.send(JSON.stringify({ type: 'KeepAlive' }));
      }
    } catch (e) { /* ignore */ }
  }, 5000);

  ws.on('message', (data, isBinary) => {
    // Text frames are control messages; audio from every client is binary.
    if (isBinary === false) {
      let msg = null;
      try { msg = JSON.parse(data.toString()); } catch (e) { /* ignore */ }
      if (msg && msg.type === 'finalize') {
        finalizeRequested = true;
        console.log(`[transcribe][${connId}] client requested finalize`);
        try {
          if (dgConnection && dgConnection.getReadyState() === 1) {
            if (typeof dgConnection.finalize === 'function') dgConnection.finalize();
            else dgConnection.send(JSON.stringify({ type: 'Finalize' }));
          } else if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'finalized' }));
          }
        } catch (e) { /* client has a 4s fallback */ }
      }
      return;
    }
    const len = data.length || data.byteLength || 0;
    if (len === 0) {
      emptyFrames += 1;
      if (emptyFrames <= 3) console.log(`[transcribe][${connId}] skipped empty audio frame #${emptyFrames} (would have closed Deepgram)`);
      return;
    }
    bytesReceived += len;
    msgCount += 1;
    if (!headerChunk) headerChunk = data;
    if (msgCount % 20 === 0) {
      console.log(`[transcribe][${connId}] audio received so far: ${bytesReceived} bytes in ${msgCount} messages`);
    }
    if (dgConnection && dgConnection.getReadyState() === 1 /* OPEN */) {
      dgConnection.send(data);
    }
  });

  ws.on('close', () => {
    clientOpen = false;
    clearInterval(keepAliveTimer);
    console.log(`[transcribe][${connId}] client disconnected (reconnects=${reconnects}, emptyFrames=${emptyFrames})`);
    try { dgConnection && dgConnection.finish(); } catch (e) { /* already closed */ }
  });

  ws.on('error', (err) => {
    console.error('[transcribe] client ws error:', err);
  });
});

const PORT = 3000;
server.listen(PORT, () => console.log(`TalkBridge server running on port ${PORT}`));
