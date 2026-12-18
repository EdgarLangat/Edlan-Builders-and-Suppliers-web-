/**
 * EDLAN BUILDERS AND SUPPLIERS LIMITED — admin auth worker (Cloudflare Workers)
 *
 * Endpoints
 *   POST /auth/request  { email }                 -> emails a 6-digit code (Resend)
 *   POST /auth/confirm  { email, code, password } -> checks the code, then creates the
 *                                                    admin account or resets its password
 *
 * Needs (see SETUP.md):
 *   KV binding : AUTH_KV
 *   Secrets    : RESEND_API_KEY, FIREBASE_SERVICE_ACCOUNT
 *   Variables  : ADMIN_EMAILS, FROM_EMAIL, ALLOWED_ORIGINS, (optional) LOGO_URL
 */

const CODE_TTL = 600;        // code valid for 10 minutes
const COOLDOWN = 60;         // 1 code per minute per email
const MAX_PER_HOUR = 5;      // max codes per hour per email
const MAX_ATTEMPTS = 5;      // wrong guesses before the code is burned
const enc = new TextEncoder();

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    try {
      if (req.method === 'POST' && url.pathname === '/auth/request') return json(await requestCode(req, env), 200, cors);
      if (req.method === 'POST' && url.pathname === '/auth/confirm') return json(await confirmCode(req, env), 200, cors);
      if (req.method === 'GET' && url.pathname === '/') return json({ ok: true, service: 'edlan-auth' }, 200, cors);
      return json({ ok: false, error: 'Not found' }, 404, cors);
    } catch (e) {
      if (e instanceof HttpError) return json({ ok: false, error: e.message }, e.status, cors);
      console.error('Unhandled', e && e.stack || e);
      return json({ ok: false, error: 'Something went wrong. Please try again.' }, 500, cors);
    }
  },
};

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

/* ---------------------------------------------------------------- helpers */
function corsHeaders(req, env) {
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const origin = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : (allowed[0] || ''),
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
function json(body, status, cors) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
}
async function readBody(req) {
  try { return await req.json(); } catch { throw new HttpError(400, 'Invalid request.'); }
}
function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 254) throw new HttpError(400, 'Enter a valid email address.');
  return e;
}
function isAdminEmail(env, email) {
  return (env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean).includes(email);
}
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function newCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, '0');
}
const hashCode = (env, email, code) => sha256Hex(`${env.RESEND_API_KEY}:${email}:${code}`);

/* ---------------------------------------------------------------- step 1: send code */
async function requestCode(req, env) {
  const { email: raw } = await readBody(req);
  const email = cleanEmail(raw);
  const generic = { ok: true, message: 'If this email is authorised, a code has been sent.' };

  if (!isAdminEmail(env, email)) return generic;               // never reveal who is allowed
  if (await env.AUTH_KV.get(`cool:${email}`)) return generic;  // 1 per minute

  const count = parseInt((await env.AUTH_KV.get(`cnt:${email}`)) || '0', 10);
  if (count >= MAX_PER_HOUR) throw new HttpError(429, 'Too many codes requested. Try again in an hour.');

  const code = newCode();
  await env.AUTH_KV.put(`code:${email}`, JSON.stringify({ h: await hashCode(env, email, code), a: 0, exp: Date.now() + CODE_TTL * 1000 }), { expirationTtl: CODE_TTL });
  await env.AUTH_KV.put(`cool:${email}`, '1', { expirationTtl: COOLDOWN });
  await env.AUTH_KV.put(`cnt:${email}`, String(count + 1), { expirationTtl: 3600 });

  await sendCodeEmail(env, email, code);
  return generic;
}

/* ---------------------------------------------------------------- step 2: verify + set password */
async function confirmCode(req, env) {
  const body = await readBody(req);
  const email = cleanEmail(body.email);
  const code = String(body.code || '').replace(/\s/g, '');
  const password = String(body.password || '');

  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'Enter the 6-digit code from your email.');
  if (password.length < 8 || password.length > 128) throw new HttpError(400, 'Password must be at least 8 characters.');

  const bad = new HttpError(400, 'That code is incorrect or has expired.');
  if (!isAdminEmail(env, email)) throw bad;

  const key = `code:${email}`;
  const rec = JSON.parse((await env.AUTH_KV.get(key)) || 'null');
  if (!rec || rec.exp < Date.now()) throw bad;
  if (rec.a >= MAX_ATTEMPTS) { await env.AUTH_KV.delete(key); throw new HttpError(429, 'Too many wrong attempts. Request a new code.'); }

  if (!safeEqual(rec.h, await hashCode(env, email, code))) {
    rec.a += 1;
    await env.AUTH_KV.put(key, JSON.stringify(rec), { expirationTtl: Math.max(60, Math.ceil((rec.exp - Date.now()) / 1000)) });
    throw bad;
  }
  await env.AUTH_KV.delete(key);                 // single use

  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const token = await googleToken(sa);
  const base = `https://identitytoolkit.googleapis.com/v1/projects/${sa.project_id}`;
  const call = async (path, payload) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('Identity Toolkit', path, JSON.stringify(d)); throw new HttpError(502, 'Could not save the password. Please try again.'); }
    return d;
  };

  const found = await call('/accounts:lookup', { email: [email] });
  if (found.users && found.users.length) {
    await call('/accounts:update', { localId: found.users[0].localId, password, emailVerified: true });
    return { ok: true, created: false };
  }
  await call('/accounts', { email, password, emailVerified: true });
  return { ok: true, created: true };
}

/* ---------------------------------------------------------------- Google service-account token */
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function googleToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64u(enc.encode(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claim}`));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${head}.${claim}.${b64u(sig)}`,
  });
  const d = await r.json();
  if (!d.access_token) { console.error('Google token error', JSON.stringify(d)); throw new HttpError(502, 'Auth service is not configured correctly.'); }
  return d.access_token;
}

/* ---------------------------------------------------------------- Resend branded email */
async function sendCodeEmail(env, to, code) {
  const logo = env.LOGO_URL || 'https://edlanbuildersandsuppliers.co.ke/images/logo.png';
  const spaced = code.split('').join('&nbsp;');
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f1ede1;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1ede1;padding:24px 12px;">
<tr><td align="center">
  <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Segoe UI,Arial,sans-serif;">
    <tr><td align="center" style="padding:26px 24px 14px;background:#ffffff;">
      <img src="${logo}" alt="EDLAN Builders and Suppliers Limited" width="190" style="display:block;border:0;height:auto;max-width:190px;">
    </td></tr>
    <tr><td style="background:#1b2a6e;padding:14px 24px;text-align:center;color:#f0d675;font-size:13px;letter-spacing:.12em;text-transform:uppercase;font-weight:600;">Admin verification code</td></tr>
    <tr><td style="padding:28px 28px 8px;color:#171a20;font-size:15px;line-height:1.6;">
      <p style="margin:0 0 14px;">Hello,</p>
      <p style="margin:0 0 20px;">Use this code to create or reset your admin password. It expires in <strong>10 minutes</strong>.</p>
      <div style="text-align:center;margin:0 0 22px;">
        <span style="display:inline-block;background:#f8e9ad;border:2px dashed #d99a2b;border-radius:10px;padding:14px 26px;font-family:Consolas,Menlo,monospace;font-size:34px;font-weight:700;letter-spacing:.18em;color:#1b2a6e;">${spaced}</span>
      </div>
      <p style="margin:0 0 6px;color:#4a4e57;font-size:13px;">If you did not ask for this, ignore this email — your password will not change. Never share this code with anyone.</p>
    </td></tr>
    <tr><td style="padding:18px 28px 26px;border-top:1px solid #eee;text-align:center;color:#6b7080;font-size:12px;line-height:1.6;">
      <strong style="color:#1b2a6e;">EDLAN BUILDERS AND SUPPLIERS LIMITED</strong><br>
      <em>Building together our future</em><br>
      P.O Box 16045 – 20100, Nakuru, Kenya
    </td></tr>
  </table>
</td></tr></table></body></html>`;
  const text = `EDLAN BUILDERS AND SUPPLIERS LIMITED\n\nYour admin verification code is ${code}\nIt expires in 10 minutes. If you did not request it, ignore this email.`;

  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.FROM_EMAIL, to: [to], subject: `${code} is your EDLAN admin verification code`, html, text }),
  });
  if (!r.ok) { console.error('Resend', r.status, await r.text()); throw new HttpError(502, 'Could not send the email. Please try again shortly.'); }
}
