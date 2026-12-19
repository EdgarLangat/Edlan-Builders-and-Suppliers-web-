# EDLAN BUILDERS AND SUPPLIERS LIMITED — Admin login setup

Website stays on GitHub. The password-code service runs on Cloudflare (free). Emails go out through Resend.
The site's data (Firebase) and uploads (Cloudinary) are untouched, so everything works as before.

## 1. Resend (branded email)
1. resend.com → sign up → **Domains → Add Domain** → `edlanbuildersandsuppliers.co.ke`.
2. Add the DNS records Resend shows (at the place your domain's DNS is managed). Wait until it says **Verified**.
3. **API Keys → Create** (Sending access) → copy the key (starts `re_`).
Sender used: `admin@edlanbuildersandsuppliers.co.ke` (any address on the verified domain works).

## 2. Firebase service account (lets the Worker create/reset the admin password)
1. console.firebase.google.com → your project → ⚙ **Project settings → Service accounts → Generate new private key**.
2. A `.json` file downloads. Keep it private — never put it on GitHub.
3. **Authentication → Settings → User actions** → turn **off** "Enable create (sign-up)" so strangers cannot self-register. (The Worker is unaffected.)

## 3. Cloudflare Worker (deploys itself from GitHub)
1. dash.cloudflare.com → **Storage & Databases → KV → Create namespace** `edlan-auth-kv` → copy its **ID**.
2. In GitHub, open `worker/wrangler.toml` → replace `PASTE_KV_NAMESPACE_ID` with that ID → Commit.
3. **Workers & Pages → Create → Import a repository (Connect to Git)** → authorise GitHub → pick this repo.
4. Set: Worker name `edlan-auth` · **Root directory `worker`** · Build command (leave empty) · Deploy command `npx wrangler deploy` · Production branch `main`. Save and Deploy.
5. Worker → **Settings → Variables and Secrets → Add** these three as **Secret**:
   | Name | Value |
   |---|---|
   | `RESEND_API_KEY` | the `re_...` key |
   | `FIREBASE_SERVICE_ACCOUNT` | open the downloaded .json, copy **everything**, paste |
   | `ADMIN_EMAILS` | admin email(s), comma separated |
   (`FROM_EMAIL` and `ALLOWED_ORIGINS` already come from `wrangler.toml`; edit them there if needed.)
6. Copy the Worker URL (`https://edlan-auth.<name>.workers.dev`, shown on the Worker's page).
From now on, every GitHub commit that touches `worker/` redeploys the Worker automatically.

## 4. Connect the website
GitHub → `admin.html` → find `const AUTH_API =` → replace the URL with your Worker URL → Commit.

## 5. First use
Open `/admin.html` → **Create admin account** → enter the email in `ADMIN_EMAILS` → code arrives → type code + choose password.
If an admin already existed in Firebase, use **Forgot password?** instead (same flow).

## Files changed / added
Changed: `index.html about.html services.html work.html contact.html admin.html README.md`
Replaced images: `images/logo.png`, `images/logo-trimmed.png`
Added: `images/logo-festive.png`, `worker/` (Cloudflare deploys it from the repo; it holds no secrets), `SETUP.md`

## Festive logo
Shown in the home hero until 30/12/2026 (Nairobi time); from that day the normal logo shows automatically. No action needed.

## Limits (free plans)
Resend 100 emails/day · Cloudflare Workers 100,000 requests/day · KV 1,000 writes/day. Far above what admin login needs.
