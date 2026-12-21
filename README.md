<p align="center">
  <img src="media/mailflow-logo.png" width="200" alt="MailFlow Logo">
</p>

<p align="center">
  A self-hosted, unified webmail client. Connect multiple IMAP/SMTP accounts and manage them all in one clean interface.
</p>

<p align="center">
  <a href="#installation">Quick Start</a> ·
  <a href="#email-provider-setup">Setup Guide</a> ·
  <a href="#supporters">Support MailFlow</a> ·
  <a href="https://mailflow.sh/#roadmap">Roadmap</a>
</p>

## Licensing

Licensing and paid options:

- **[AGPL-3.0](LICENSE)**: free for everyone, individuals and businesses, to self-host. If you modify MailFlow and let others use it over a network, you must publish your changes under the same license.
- **Business License**: $100 per instance per year, plus tax. MailFlow is free for everyone under the AGPL, including businesses. If you use it in a business, we ask you to buy a yearly license to support development. It isn't legally required or enforced. [Buy one here](https://mailflow.sh/#pricing), or sponsor at $40/month on [GitHub Sponsors](https://github.com/sponsors/maathimself), which includes one.
- **[Private modifications license](LICENSE-COMMERCIAL)** (commercial license): $500 per installation, one-time, plus tax. Only for a business that wants to modify MailFlow and run it without publishing its changes; most businesses don't need it. [Purchase here](https://mailflow.sh/#pricing).
- **Hosting providers and MSPs**: partner plans for offering MailFlow to your customers: a revenue share for hosting platforms, or MSP plans: Starter at $500 per year for 5 client instances, and Partner at $1,200 per year for 20 (plus tax). Partners are listed on mailflow.sh and get an email before each security release with its date and severity; the fix itself is public to everyone at the same time. [Details](https://mailflow.sh/#pricing), or get in touch at contact@mailflow.sh.
- **Business support**: from $600 per year, plus tax, for teams that rely on MailFlow, with help setting up, priority answers and a say in the roadmap. Includes a business license. Get in touch at contact@mailflow.sh.

**Personal self-hosting is free and always will be.**

If you contribute code, please read the [Contributor License Agreement](CLA.md). By submitting a pull request you agree to its terms.


## Features

- **Unified inbox** — all accounts merged in one view, sorted by date
- **Sender imagery** — real manual/CardDAV contact photos take priority, with optional domain favicons proxied and cached through Twenty Icons and deterministic initials as the offline fallback; disable sender favicons under Appearance to prevent lookups for your user
- **Email categorization** — inbox tabs (Primary, Newsletters, Promotions, Automated, Social) sort incoming mail by type using header detection and sender heuristics; off by default, turn it on under Settings → Categories; AI reclassify button for misclassifications
- **Unsubscribe** — one-click unsubscribe button appears in the message pane for detected newsletters; sends the request or opens the unsubscribe URL automatically
- **Conversation threads** — messages grouped into reply chains with inline sent replies
- **Rich text compose** — WYSIWYG editor with font family, size, color, highlight, tables, emoji, links, attachments, image resize handles, and Excel table paste
- **Attachments** — send and receive file attachments across all accounts
- **Multiple layouts** — classic, compact, wide reader, vertical split, and more
- **Multiple themes** — dark, light, and several color schemes; custom CSS field for per-user style overrides
- **Multi-language UI** — English, French, Spanish, Italian, German, Russian, Simplified Chinese, Polish, Czech, Brazilian Portuguese, and Korean
- **Full-text search** — across all connected accounts simultaneously
- **Real-time notifications** — WebSocket-powered new-mail toasts and web push notifications
- **PWA** — installable as a desktop or mobile app with push notification support
- **Command palette** — Cmd+K / Ctrl+K quick-access for actions and navigation
- **Keyboard shortcuts** — full shortcut set, fully customizable per user
- **Smart contact autocomplete** — learns from sent mail to rank suggestions
- **Reply / Forward / Compose** — correct per-account SMTP routing; font family groups, email priority
- **Folder navigation** — expand any account to browse folders
- **Folder-structure sync** — folders created or renamed in other clients appear automatically, on a configurable interval or on demand
- **Star, archive, delete, mark read/unread** — synced back to IMAP
- **Mark-as-read behavior** — choose immediate (on open), after a configurable delay in seconds, or manual (button only) per-user preference
- **Inbox rules** — move, archive, trash, mark read, star, forward, categorize, label or notify, based on sender, recipient, subject, body, headers, attachments or read status
- **Block list** — automatically move mail from blocked senders to trash before inbox rules run
- **Server filters (Sieve)**: view, edit, check, activate, rename and delete the Sieve scripts on your mail server over ManageSieve, for IMAP servers that offer it (Dovecot, Stalwart and others); they run on the server even when MailFlow is closed. See [Server filters](#server-filters-sieve)
- **Spam reporting and filtering** — mark messages as spam or not spam from the context menu, toolbar, or bulk actions; each report trains a per-user spam filter that can check new mail automatically (Settings → Antispam, turned on per account)
- **Snooze** — snooze messages until a chosen time, up to a year ahead; they come back unread to the folder they came from
- **AI assistant** — use an OpenAI-compatible API provider or a ChatGPT Codex subscription; summarize a message, write and improve drafts, reply with AI, and run your own saved AI actions; admins choose which users may use it
- **Password recovery** — recover your account via a recovery email address configured in profile settings
- **User management** — admin panel, invite-only registration, invite emails
- **Two-factor authentication** — TOTP (any authenticator app), email OTP fallback, persistent device trust; admin-configurable enforcement policy
- **SSO / OIDC** — single sign-on via any OpenID Connect provider; group claims from the IdP can be mapped to the MailFlow admin role, with optional RP-initiated (end-session) logout to sign out of the provider too
- **Microsoft 365 / OAuth2** — work accounts via Azure App Registration; personal Outlook.com via device code flow
- **Todoist integration** — create tasks directly from emails; tasks include a deep link back to the original message
- **CardDAV** — expose your MailFlow contacts as a CardDAV address book for sync with phone and desktop contact apps; contact photos sync and appear as sender avatars in the message list
- **GTD workflow** — optional Getting-Things-Done rail: label threads Todo / Watch / Delegated / Someday / Reference (each backed by a real IMAP folder) with the t / w / d keys; opt in per account, see below

---

## GTD (Getting Things Done)

An optional Getting-Things-Done workflow, off by default and enabled per account
under Settings → Categories → GTD. When on, a rail beside the message list
groups threads into five states, each backed by a real IMAP folder — so the labels
are just server-side folders that sync to every mail client and survive MailFlow
itself:

- **Todo** / **Someday** — things you need to act on; the label clears itself once your latest non-draft reply is sent.
- **Watch** / **Delegated** — things you're waiting on; kept until you remove the label or mark the thread done.
- **Reference** — kept until you remove the label or mark the thread done.

Label the selected thread from the keyboard — **t** for Todo, **w** for Watch,
**d** for Delegated, **v** for Reference, **b** for Someday, and **Shift+E** for Done
(all remappable in the keyboard-shortcut settings) — or from the context menu. Each state's folder name is
configurable per account. Applying a GTD state preserves every member in the target before removing the
thread's old GTD copies. Inbox and ordinary labels remain intact. A state switch
ends pending Undo windows; an initial classification still offers Undo when supported. Accounts
with GTD off behave exactly as before.

---

## Screenshots

<table>
  <tr>
    <td align="center"><img src="media/mailflow-ss-default.png" alt="Default dark theme"><br><sub>Default dark theme</sub></td>
    <td align="center"><img src="media/mailflow-ss-light.png" alt="Light theme"><br><sub>Light theme</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="media/mailflow-ss-catppuccin.png" alt="Catppuccin theme"><br><sub>Catppuccin theme</sub></td>
    <td align="center"><img src="media/mailflow-ss-gruvbox.png" alt="Gruvbox theme"><br><sub>Gruvbox theme</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="media/mailflow-ss-compose.png" alt="Compose window"><br><sub>Compose window</sub></td>
    <td align="center"><img src="media/mailflow-ss-collapsed-sidebar.png" alt="Collapsed sidebar"><br><sub>Collapsed sidebar</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="media/mailflow-ss-accounts.png" alt="Account management"><br><sub>Account management</sub></td>
    <td align="center"><img src="media/mailflow-ss-accounts-expanded.png" alt="Folder navigation"><br><sub>Folder navigation</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="media/mailflow-ss-layout.png" alt="Layout options"><br><sub>Layout options</sub></td>
    <td align="center"><img src="media/mailflow-ss-appearance.png" alt="Appearance settings"><br><sub>Appearance settings</sub></td>
  </tr>
</table>

---

## Installation

There are three ways to run MailFlow on your own server. The pre-built image method is recommended for most users.

Don't want to run a server? MailFlow is also available as managed hosting on [PikaPods](https://www.pikapods.com/apps/mailflow), which runs and updates it for you.

[![Run on PikaPods](https://www.pikapods.com/static/run-button.svg)](https://www.pikapods.com/apps/mailflow)

---

## Option A — Pre-built images (recommended)

No cloning or building required. Docker pulls the pre-built images directly from GHCR.

### Prerequisites

- A server with Docker and Docker Compose installed

### 1. Download the compose file and default config

```bash
curl -o docker-compose.yml https://raw.githubusercontent.com/maathimself/mailflow/main/docker-compose.ghcr.yml
curl -o .env               https://raw.githubusercontent.com/maathimself/mailflow/main/.env.example
```

### 2. Configure environment

Edit `.env` — the required fields are:

| Variable | Description |
|---|---|
| `APP_URL` | Full URL, e.g. `https://mail.example.com` |
| `SESSION_SECRET` | `openssl rand -hex 32` |
| `DB_PASSWORD` | `openssl rand -hex 16` |
| `ENCRYPTION_KEY` | `openssl rand -hex 32` |

### 3. Start

```bash
docker compose up -d
```

MailFlow will be available on port 443 (HTTPS, self-signed certificate) and port 80 (HTTP).

**Ports are configurable in `.env`:**

| Variable | Default | Description |
|---|---|---|
| `APP_PORT` | `443` | HTTPS port |
| `APP_HTTP_PORT` | `80` | HTTP port |
| `TLS_MODE` | `self-signed` | `letsencrypt` or `off` (see below) |

**Optional — automatic HTTPS via Let's Encrypt:** set `TLS_MODE=letsencrypt`, `DOMAIN` and (optionally) `ACME_EMAIL` in `.env`, then run `docker compose up -d` again. MailFlow gets a certificate for `DOMAIN` and renews it automatically. Requires a public domain with DNS pointing at the server, and ports 80/443 open.

**Optional — behind your own reverse proxy:** point your proxy at port 80. Set `APP_HTTP_PORT` in `.env` if you need a different host port. Your proxy should forward `X-Forwarded-Proto: https` so that session cookies are marked Secure correctly. To stop MailFlow serving HTTPS on port 443 and generating a certificate, set `TLS_MODE=off` in `.env`.

**Optional — stay signed in longer:** a sign-in lasts 7 days without use, and each visit starts the count again. Each user can pick 7 to 90 days under Settings → Security. Set `SESSION_IDLE_DAYS` in `.env` (1 to 365) to change the default for users who haven't picked, then run `docker compose up -d` again. If your `docker-compose.yml` has no `SESSION_IDLE_DAYS` line, download it again with the first command in step 1, or the setting never reaches the backend.

If clients can reach MailFlow only through your proxy, also set `TRUST_PROXY_HOPS=2` in `.env`, so the login rate limit sees each client's address rather than the proxy's. Docker publishes `APP_PORT` and `APP_HTTP_PORT` on every interface, and firewalls such as ufw do not filter them, so first bind both to an address only your proxy can reach, for example `APP_HTTP_PORT=127.0.0.1:8080` and `APP_PORT=127.0.0.1:8443` for a proxy on the same host. Without that, leave `TRUST_PROXY_HOPS` unset: a client that connects directly could choose the address it is rate-limited and logged under. If your `docker-compose.yml` has no `TRUST_PROXY_HOPS` line, download it again with the first command in step 1, or the setting never reaches the backend.

### 4. Create your admin account

Open `https://your-domain.com` in a browser. The **first account registered becomes
the admin**, and registration then closes by itself. Invite others, add users or reopen
registration from the settings panel → Users tab.

### 5. Add your email accounts

In the settings panel → Accounts → Add account. Type your email address, or choose
Outlook.com, Microsoft 365, Gmail, Yahoo, iCloud or Other (IMAP) for any IMAP server.

### Updating

```bash
docker compose pull
docker compose up -d --remove-orphans
```

`--remove-orphans` removes containers of services MailFlow no longer uses. Since 4.4 that is the Redis container and, if you used the old `https` profile, the separate Caddy container, which would otherwise keep ports 80 and 443 and stop MailFlow's frontend from starting.

**If you used the `https` profile before 4.4** (`--profile https`, or `-f docker-compose.https.yml`): before updating, add `TLS_MODE=letsencrypt` to `.env` next to your `DOMAIN` and `ACME_EMAIL`, and remove `TRUST_PROXY_HOPS=2` if you set it for that profile. MailFlow's own frontend now gets the Let's Encrypt certificate. Without `TLS_MODE=letsencrypt` it starts with a self-signed certificate instead, which browsers that have visited your site refuse outright, as the site told them to accept only valid HTTPS (HSTS). Keeping `-f docker-compose.https.yml` in your commands also works: it sets the same for you.

To pin to a specific version instead of `latest`, add `MAILFLOW_VERSION=4.5.3` (or `4.5` for that release's fixes) to your `.env`.

---

## Option B — Build from source

### Prerequisites

- A server with Docker and Docker Compose installed

### 1. Get the code

```bash
git clone https://github.com/maathimself/mailflow.git mailflow
cd mailflow
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env` — the required fields are:

| Variable | Description |
|---|---|
| `APP_URL` | Full URL, e.g. `https://mail.example.com` |
| `SESSION_SECRET` | `openssl rand -hex 32` |
| `DB_PASSWORD` | `openssl rand -hex 16` |
| `ENCRYPTION_KEY` | `openssl rand -hex 32` |

### 3. Build and start

```bash
docker compose up -d --build
```

First build takes 2–3 minutes. MailFlow will be available on port 443 (HTTPS, self-signed certificate) and port 80 (HTTP).

**Optional — automatic HTTPS via Let's Encrypt:** set `TLS_MODE=letsencrypt`, `DOMAIN` and (optionally) `ACME_EMAIL` in `.env`, then run `docker compose up -d --build` again. MailFlow gets a certificate for `DOMAIN` and renews it automatically. Requires a public domain with DNS pointing at the server, and ports 80/443 open.

**Optional — behind your own reverse proxy:** point your proxy at port 80. Your proxy should forward `X-Forwarded-Proto: https` so that session cookies are marked Secure correctly. To stop MailFlow serving HTTPS on port 443 and generating a certificate, set `TLS_MODE=off` in `.env`.

### Updating

```bash
git pull
docker compose up -d --build --remove-orphans
```

See the note on `--remove-orphans` under Option A.

If clients can reach MailFlow only through your proxy, also set `TRUST_PROXY_HOPS=2` in `.env`, so the login rate limit sees each client's address rather than the proxy's. Docker publishes `APP_PORT` and `APP_HTTP_PORT` on every interface, and firewalls such as ufw do not filter them, so first bind both to an address only your proxy can reach, for example `APP_HTTP_PORT=127.0.0.1:8080` and `APP_PORT=127.0.0.1:8443` for a proxy on the same host. Without that, leave `TRUST_PROXY_HOPS` unset: a client that connects directly could choose the address it is rate-limited and logged under.

### 4. Create your admin account

Open `https://your-domain.com` in a browser. The **first account registered becomes
the admin**, and registration then closes by itself. Invite others, add users or reopen
registration from the settings panel → Users tab.

### 5. Add your email accounts

In the settings panel → Accounts → Add account. Type your email address, or choose
Outlook.com, Microsoft 365, Gmail, Yahoo, iCloud or Other (IMAP) for any IMAP server.

---

## Option C — Native install (no Docker)

Run MailFlow directly on any Linux, macOS, or BSD machine using Node.js and PostgreSQL.
No container runtime required. The steps below use Ubuntu/Debian; adapt package manager commands for other platforms.

### Prerequisites

- **Node.js 22 (LTS)** — [nodejs.org](https://nodejs.org) or via your package manager. Newer majors break the backend: Node's built-in `fetch` conflicts with the pinned `undici` dispatcher.
- **PostgreSQL 16+**
- **nginx** — serves the built frontend and proxies API/WebSocket requests to the backend

### 1. Install system dependencies

**Ubuntu / Debian:**
```bash
# Node.js 22 via NodeSource
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs postgresql nginx
```

**macOS (Homebrew):**
```bash
brew install node@22 postgresql@16 nginx
brew services start postgresql@16
```

### 2. Create the database

```bash
sudo -u postgres psql <<'SQL'
CREATE USER mailflow WITH PASSWORD 'replace-with-a-strong-password';
CREATE DATABASE mailflow OWNER mailflow;
SQL
```

### 3. Get the code

```bash
git clone https://github.com/maathimself/mailflow.git /opt/mailflow
cd /opt/mailflow
```

### 4. Configure environment

```bash
cp .env.example .env
```

Edit `.env`. In addition to the required secrets, set these for a native install:

| Variable | Value |
|---|---|
| `APP_URL` | Full URL, e.g. `https://mail.example.com` |
| `SESSION_SECRET` | `openssl rand -hex 32` |
| `DB_HOST` | `localhost` |
| `DB_PORT` | `5432` — override for a Postgres server on a non-standard port |
| `DB_NAME` | `mailflow` |
| `DB_USER` | `mailflow` |
| `DB_PASSWORD` | password you set in step 2 |
| `DATABASE_URL` | optional, e.g. `postgres://mailflow:password@localhost:5432/mailflow` |
| `ENCRYPTION_KEY` | `openssl rand -hex 32` |
| `HOST` | optional, the address the backend listens on (default `::`) |
| `SESSION_IDLE_DAYS` | optional, days a sign-in lasts without use, 1 to 365 (default `7`); users can pick 7 to 90 days in Settings |

When `DATABASE_URL` is set, the backend connects with it alone and ignores `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER` and `DB_PASSWORD`. Connection parameters in the URL, such as `sslmode`, apply as written. The bundled `postgres` service in Docker Compose still takes its password from `DB_PASSWORD`.

For Docker installs, the bundled Postgres works out of the box. To point at an **external** database server (any host/port), or to store data on a host **bind mount** (e.g. an Unraid appdata share with `PUID`/`PGID`), see the "Database" and "Storage & permissions" sections of [`.env.example`](.env.example).

### 5. Build the frontend

```bash
cd /opt/mailflow/frontend
npm ci
npm run build
# Built files are written to /opt/mailflow/frontend/dist
```

### 6. Install backend dependencies

```bash
cd /opt/mailflow/backend
npm ci --omit=dev
```

### 7. Configure nginx

A ready-to-use nginx config is provided in `contrib/nginx.conf`. Copy it, update the `root` path, then enable it:

```bash
sudo mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled
sudo cp /opt/mailflow/contrib/nginx.conf /etc/nginx/sites-available/mailflow
```

Open `/etc/nginx/sites-available/mailflow` and replace `/path/to/mailflow/frontend/dist` with `/opt/mailflow/frontend/dist`.

The provided config listens on port 80 for use behind a TLS-terminating reverse proxy (Nginx/Caddy/Traefik). If clients can reach nginx only through that proxy, set `TRUST_PROXY_HOPS=2` in `.env`, so the login rate limit sees each client's address rather than the proxy's. With the proxy on the same host, you can ensure that by changing `listen 80;` to `listen 127.0.0.1:8080;` and pointing the proxy there. Without that, leave `TRUST_PROXY_HOPS` unset: a client that connects to nginx directly could choose the address it is rate-limited and logged under. If you want nginx to terminate TLS directly, uncomment the HTTPS server block in the file and set your certificate paths. A quick self-signed cert:

```bash
sudo mkdir -p /etc/ssl/mailflow
sudo openssl req -x509 -nodes -newkey rsa:4096 -days 3650 \
  -keyout /etc/ssl/mailflow/key.pem \
  -out    /etc/ssl/mailflow/cert.pem \
  -subj "/CN=mailflow"
```

Enable the site and reload nginx:

```bash
sudo ln -sf /etc/nginx/sites-available/mailflow /etc/nginx/sites-enabled/mailflow
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

### 8. Run the backend

**Option A — systemd (recommended for production):**

```bash
sudo cp /opt/mailflow/contrib/mailflow.service /etc/systemd/system/mailflow.service
# Edit the service file if your install path or user differs from the defaults
sudo systemctl daemon-reload
sudo systemctl enable --now mailflow
sudo systemctl status mailflow
```

**Option B — PM2:**

```bash
sudo npm install -g pm2
cd /opt/mailflow/backend
pm2 start src/index.js --name mailflow
pm2 save
pm2 startup   # follow the printed command to register auto-start on boot
```

**Option C — foreground (testing only):**

```bash
cd /opt/mailflow/backend
node src/index.js
```

### 9. Create your admin account

Open the app in a browser. The **first account registered becomes the admin**, and registration then closes by itself. Invite others or add users from Settings → Users.

### 10. Add your email accounts

In the settings panel → Accounts → Add Account.

### Updating

```bash
cd /opt/mailflow
git pull
cd frontend && npm ci && npm run build && cd ..
cd backend && npm ci --omit=dev && cd ..
sudo systemctl restart mailflow   # or: pm2 restart mailflow
```

---

## Email Provider Setup

### Gmail

Gmail requires an **App Password** (not your normal password):

1. Enable 2-step verification on your Google account
2. Go to [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords)
3. Create a new App Password — name it "MailFlow"
4. Use the 16-character password in the MailFlow account form

| Setting | Value |
|---|---|
| IMAP Host | `imap.gmail.com` |
| IMAP Port | `993` |
| SMTP Host | `smtp.gmail.com` |
| SMTP Port | `587` |
| Username | your Gmail address |

### iCloud / Apple Mail

1. Go to [appleid.apple.com](https://appleid.apple.com) → Sign-In and Security → App-Specific Passwords
2. Generate a password — name it "MailFlow"

| Setting | Value |
|---|---|
| IMAP Host | `imap.mail.me.com` |
| IMAP Port | `993` |
| SMTP Host | `smtp.mail.me.com` |
| SMTP Port | `587` |
| Username | your full iCloud email (`you@icloud.com`) |

### Microsoft 365 / Outlook (OAuth2)

Microsoft has disabled basic (password) auth for Outlook.com, Hotmail, and most
Microsoft 365 accounts, so they connect with **Sign in with Microsoft**: in **Settings →
Accounts → Add account**, type the address or pick **Outlook.com, Hotmail, Live, MSN** or
**Microsoft 365 (work or school)**. Administrators configure how this works under
**Settings → Email providers**.

**Personal accounts (Outlook.com, Hotmail, Live, MSN) need no setup.** MailFlow shows a
code and a link to Microsoft's sign-in page (currently [microsoft.com/link](https://www.microsoft.com/link));
open it on any device and enter the code. In Outlook.com, IMAP must be allowed first: **Settings → Mail → Forwarding
and IMAP → Let devices and apps use IMAP**. When your instance has no Microsoft app of
its own that accepts personal accounts, this sign-in uses MailFlow's registered public
app, which accepts personal Microsoft accounts only. The app only identifies MailFlow to Microsoft: you
sign in on Microsoft's own page in your browser, Microsoft sends the tokens straight
to your server, and MailFlow's maintainers never see your mail or tokens. Microsoft
may label the app **"unverified"** on the consent screen; that refers to the
publisher verification status of the app registration and does not change what the
app can access.

To stop offering the shared app, turn off **Let people sign in with MailFlow's shared
app** in Settings → Email providers, or set `MS_BUILTIN_APP=false` in `.env`.
Once the switch has been used, its setting takes precedence over `MS_BUILTIN_APP`.
Turning it off stops new sign-ins through the shared app; accounts already connected
through it keep refreshing through it. Personal accounts then need your own app
registration, as below.

**Your own app registration** is needed for work / school accounts, and is an
option for admins who prefer not to use the shared app. Once its Client ID is saved,
work and school sign-ins use it, and so do personal ones if its tenant admits them
(`common` or `consumers`); with a tenant limited to organizations, personal accounts keep
using the shared app while it is on. Personal accounts already connected
through MailFlow's shared app keep working through it when you add your own app,
because each account remembers the app it was connected with. It is a one-time
setup: you create a free [Microsoft Entra app registration](https://portal.azure.com)
once, and the same app then serves every account and user on your instance. If you
later replace the app with a different one, reconnect the accounts that were connected
through the old one.

**1. Register the app.** In the Azure portal, go to **Microsoft Entra ID → App
registrations → New registration**. Under **Supported account types**, choose
**"Accounts in any organizational directory and personal Microsoft accounts"** so it
covers both Outlook.com/Hotmail and work/school accounts. After creating it, copy the
**Application (client) ID**.

**2. Grant the mail permissions.** Open the app's **API permissions** page and add
both of these, then follow the consent note:

- **Add a permission → APIs my organization uses → Office 365 Exchange Online →
  Delegated permissions**, and add **`IMAP.AccessAsUser.All`** and **`SMTP.Send`**
  (if Exchange Online is not listed, type "Exchange" in the search box).
- **Add a permission → Microsoft Graph → Delegated permissions**, and add
  **`offline_access`**, **`openid`**, **`email`**, and **`profile`**.
- For **work / school** accounts, click **Grant admin consent for your
  organization**. Personal accounts consent at sign-in and can skip this.

> This step is required. Without these permissions the account still "connects" and
> is added, but no mail loads and sending fails with a credentials error, because
> Outlook's IMAP and SMTP servers reject a token that lacks the mail scopes.

Then follow the steps for your account type:

**Personal accounts with your own app** (public client, device code):

1. In the Azure app, open **Authentication** and set **"Allow public client flows"**
   to **Yes**. No client secret or redirect URI is needed.
2. In Settings → Email providers → **Set up your own Microsoft Entra app**, enter the
   **Application (client) ID** and **Directory (tenant) ID** (`common`), leave Client
   secret and Redirect URI blank, then save.
3. People then add their accounts under Accounts → Add account, which shows the code and
   a link to the Microsoft page where they enter it.

**Work / school accounts (Microsoft 365)** (confidential client):

1. In the Azure app, open **Authentication → Add a platform → Web**, and set the
   redirect URI to `https://<your-mailflow-host>/oauth/microsoft/callback` (the exact
   value is shown under Settings → Email providers).
2. Under **Certificates & secrets → New client secret**, create a secret and copy its
   **Value** (not the Secret ID).
3. In Settings → Email providers, enter the Application (client) ID, Directory (tenant) ID,
   Client secret and Redirect URI, then save. People then add their accounts under
   Accounts → Add account → **Microsoft 365 (work or school)**, which signs in on
   Microsoft's page.

### Custom IMAP

Any standard IMAP/SMTP server works. Use port 993 for IMAP (TLS) and
587 (STARTTLS) or 465 (TLS) for SMTP.

### Server filters (Sieve)

Settings → Rules → Server Filters lists the Sieve scripts on an account's mail server
and lets you edit, check, activate, rename and delete them. MailFlow talks ManageSieve
(RFC 5804) to the account's IMAP host on port 4190 with the account's username and
password; set a different host or port under **Connection** on that page if your
provider uses one. The server checks every script before storing it, and a script it
refuses is not saved. Only the active script runs, on the server, as mail arrives.

Server filters are separate from MailFlow's inbox rules, which MailFlow runs itself.
They need an IMAP account with a password (accounts signed in with Microsoft or Google
don't support ManageSieve). The admin's Mail Server Connection Policy (Settings →
Security) applies as it does for IMAP and SMTP: a port other than 4190 needs **Allow
non-standard ports**, a private host needs **Allow private / local hosts**, and a
self-signed certificate is accepted only when **Allow insecure TLS** is on and the
account skips certificate checks. MailFlow sends the password only over an encrypted
connection, unless **Allow insecure TLS** is on and the account's IMAP itself doesn't
use a TLS port (993).

### Exchange with ActiveSync only (third-party bridge)

Some on-premises Exchange servers close IMAP and SMTP and allow only Exchange
ActiveSync. MailFlow does not speak ActiveSync, but
[EASBridge](https://github.com/Raed-Alghamdi/easbridge) can run next to it: the
bridge talks ActiveSync to Exchange and offers IMAP, SMTP and a read-only CardDAV
address book on MailFlow's Docker network. You then add the mailbox as a **Custom**
account and, optionally, connect the address book under CardDAV Contacts. Its
[install guide for MailFlow](https://github.com/Raed-Alghamdi/easbridge/blob/main/INSTALL.md)
covers the compose override and the account settings. MailFlow needs **Allow private /
local hosts** turned on (Settings → Security, Mail Server Connection Policy, admins
only) to reach it.

It works with on-premises Exchange that allows Basic authentication for ActiveSync,
not Microsoft 365, and has no calendar. EASBridge is a separate project: MailFlow's
maintainers don't maintain or review it, and it handles your Exchange password, so
decide for yourself whether to trust it.

---

## Management

```bash
# View all logs
docker compose logs -f

# View backend logs only
docker compose logs -f backend

# Stop
docker compose down

# Stop and delete all data (destructive)
docker compose down -v

# Update to latest images (pre-built install)
docker compose pull && docker compose up -d --remove-orphans

# Update a build-from-source install
git pull && docker compose up -d --build --remove-orphans

# Rebuild after a code change (Docker build-from-source install)
docker compose up -d --build

# Update a native install
git pull && \
  cd frontend && npm ci && npm run build && cd .. && \
  cd backend && npm ci --omit=dev && cd .. && \
  sudo systemctl restart mailflow   # or: pm2 restart mailflow
```

## Backup and Restore

Settings → Backup (admin only) downloads a backup of the installation's data: users, email accounts, rules, contacts, settings, plugin data and antispam training. Cached mail is downloaded again from the mail servers after a restore, unless **Include cached mail** is on, which adds the local copy of every synced message to the file. Without it, the newest unread messages in each inbox arrive as new mail after a restore, so inbox rules, forwarding included, run on them again.

The file does not hold what is set in `.env`. A new server needs the same `ENCRYPTION_KEY`, and the same VAPID keys and OAuth client settings if they are set there; with new VAPID keys, push notifications stop until each browser subscribes again.

The file holds password hashes, pending invite links and the accounts' credentials. The credentials are encrypted with `ENCRYPTION_KEY`; the rest is readable, and so is every message when cached mail is included, so keep the file safe.

Restoring replaces everything on the server with the file's contents, then MailFlow restarts. Docker, pm2 and the systemd unit in `contrib/` start it again; a MailFlow started by hand has to be started again the same way. Anyone whose account is not in the backup is signed out, and the passwords are the ones in the backup. A backup restores only on a MailFlow version with the same database schema as the one that made it; releases with no migration between them share one. To move to a version with a newer schema, restore the backup on the version that made it, then update, so the update converts its data as usual.

If your own reverse proxy sits in front of MailFlow, let `/api/admin/backup` through without a request size limit, without buffering and with long timeouts, as MailFlow's own frontend (`frontend/caddy/Caddyfile`) does. A native install set up before this version needs that location copied from `contrib/nginx.conf` into its nginx config.

The database can also be copied as-is with a dump. Restore a dump into an empty database: restored over the running one, it fails with errors and leaves old and new rows mixed. Restore on the MailFlow version that made the dump, then update.

```bash
# Backup database (in a crontab, write \% for each %)
docker exec mailflow-postgres pg_dump -U mailflow mailflow \
  > mailflow-$(date +%Y%m%d).sql

# Restore database
docker compose stop backend
docker exec mailflow-postgres dropdb -U mailflow mailflow
docker exec mailflow-postgres createdb -U mailflow mailflow
cat mailflow-YYYYMMDD.sql | \
  docker exec -i mailflow-postgres psql -U mailflow -d mailflow -v ON_ERROR_STOP=1
docker compose start backend
```

---

## Architecture

### Default deployment (self-signed HTTPS)

```
Browser (HTTPS / HTTP)
  │
  ▼
Caddy  (frontend container — ports 443 + 80; serves the app, terminates HTTPS)
  │
  ├── /api/*  → Node.js backend (port 3000)
  ├── /oauth/ → Node.js backend (port 3000)
  └── /ws     → Node.js backend WebSocket (port 3000)
                    │
                    ├── PostgreSQL  (messages, accounts, users, sessions)
                    └── IMAP        (outbound to mail servers)
```

The frontend and the backend communicate on an internal Docker network. PostgreSQL is not exposed outside that network.

### With your own reverse proxy

```
Browser (HTTPS)
  │
  ▼
Your proxy  (Nginx / Traefik / Caddy / etc. — TLS termination)
  │  X-Forwarded-Proto: https
  ▼
Caddy  (frontend container — port 80, TLS_MODE=off)
  │
  └── backend, PostgreSQL (internal network, unchanged)
```

### With automatic HTTPS (TLS_MODE=letsencrypt)

```
Browser (HTTPS)
  │
  ▼
Caddy  (frontend container — ports 80/443, certificate from Let's Encrypt)
  │
  └── backend, PostgreSQL (internal network, unchanged)
```

## Desktop and Android apps

MailFlow remains a self-hosted web app, but the repository includes native wrappers for users who prefer an installed desktop or mobile application:

- Windows, macOS, and Linux use Electron-based packages.
- Android uses a Capacitor WebView wrapper.
- On first launch, the native wrapper prompts for the MailFlow server URL, such as `https://mail.your-domain.com`, stores it locally, and connects to that server.
- Native package sources live under `frontend/packages`.

Prebuilt apps for Windows, macOS, Linux and Android are attached to each [GitHub release](https://github.com/maathimself/mailflow/releases/latest). The Android app is also on [Google Play](https://play.google.com/store/apps/details?id=sh.mailflow.app). To build them yourself from source:

```bash
cd frontend
npm ci
npm run electron:dist   # desktop installers (.exe / .dmg / .deb / .rpm)
npm run android:dist    # Android package (.apk / .aab)
```

## Supporters

MailFlow is free and open source, and built and maintained by one person. Sponsorships pay for the time that goes into fixes, reviews and releases. Sponsors appear below; businesses that sponsor get their logo here and on mailflow.sh.

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support_MailFlow-FF5E5B?logo=ko-fi&logoColor=white&style=for-the-badge)](https://ko-fi.com/mailflow)
[![GitHub Sponsors](https://img.shields.io/badge/GitHub_Sponsors-Sponsor-ea4aaa?logo=github-sponsors&logoColor=white&style=for-the-badge)](https://github.com/sponsors/maathimself)

### GitHub Sponsors

<!-- SPONSORS-START -->
#### Sponsors

<a href="https://github.com/Samuarcher" title="Samuarcher"><img src="https://avatars.githubusercontent.com/u/3508826?s=192&amp;u=b51d075a84fc497706806bb220253de08683bf1c&amp;v=4" width="48" height="48" alt="Samuarcher" style="border-radius:50%;margin:4px"></a>
<a href="https://github.com/GabrielNatucci" title="GabrielNatucci"><img src="https://avatars.githubusercontent.com/u/95428236?s=192&amp;u=1ce0da80c47a676c46fa6e2e22806ab2dc16b870&amp;v=4" width="48" height="48" alt="GabrielNatucci" style="border-radius:50%;margin:4px"></a>
<a href="https://github.com/philweber" title="philweber"><img src="https://avatars.githubusercontent.com/u/1858352?s=192&amp;u=e29467571ace97634ed0c00f39e30bbb16d84266&amp;v=4" width="48" height="48" alt="philweber" style="border-radius:50%;margin:4px"></a>
<a href="https://github.com/euklid123" title="euklid123"><img src="https://avatars.githubusercontent.com/u/68469912?s=192&amp;u=348cde708f1ec860b85ff6d762e4dc0434792a75&amp;v=4" width="48" height="48" alt="euklid123" style="border-radius:50%;margin:4px"></a>

#### Past supporters

<sub><a href="https://github.com/Rainson12">Rene Steen</a>, <a href="https://github.com/rahhing">rahh</a>, <a href="https://github.com/MikeScanlan5">Mike Scanlan</a>, <a href="https://github.com/lindstrm">Joachim Lindström</a>, <a href="https://github.com/shamoon">shamoon</a>, <a href="https://github.com/chip-well">Christopher Hipwell</a>, <a href="https://github.com/phillip9933">phillip9933</a></sub>
<!-- SPONSORS-END -->

---

## Star History

[![Stargazers over time](.github/assets/star-history.svg)](https://github.com/maathimself/mailflow/stargazers)

---

## Upgrading

From v3 on, each release's notes on [GitHub Releases](https://github.com/maathimself/mailflow/releases) list its upgrade steps. The notes below cover older versions.

### GTD

GTD is opt-in per account (**Settings → Categories → GTD**). Migrations for the new schema are additive and apply automatically on first startup. No operator action needed.

### v2.5.0 – v2.7.0

No manual migration steps required. All schema changes apply automatically on first startup.

### v2.2.0 – v2.4.1

No manual migration steps required. All schema changes apply automatically on first startup.

### v2.1.0

No manual migration steps required. All schema changes apply automatically on first startup.

### v2.0.0

No manual migration steps required. All schema changes apply automatically on first startup.

`ENCRYPTION_KEY` is now required at startup. The server will refuse to start if the variable is missing or not exactly 64 hex characters. Generate one with `openssl rand -hex 32` before upgrading if you have not already set this.

### v1.9.0

Two database migrations (`0019_user_integrations`, `0020_mfa_device_trust`) run automatically on startup. No manual steps required.

2FA is off by default. Existing users are unaffected unless an admin enables enforcement under **Settings → Security**.

### Mail Server Connection Policy (earlier releases)

**Breaking change for accounts with "Skip TLS verification" enabled.**

An earlier release introduced an admin-controlled connection policy (Settings → Security → Mail Server Connection Policy). TLS verification is now enforced by default at the server level.

If any accounts were configured with **Skip TLS verification** (e.g. for a self-signed certificate on a local IMAP server), those accounts will stop syncing after upgrading from an older version. To restore connectivity, an admin must enable **Allow insecure TLS** in Settings → Security before or immediately after deploying.

---

## Security notes

To report a vulnerability, see [SECURITY.md](SECURITY.md). Please don't open a public issue.

- The first registered user becomes the admin automatically
- Registration closes by itself once the first account exists; leave Open registration off in Settings → Users
- Use the invite system to onboard additional users
- Enable two-factor authentication in Settings → Security — supports TOTP (authenticator app), email OTP fallback, and persistent device trust. TOTP codes are one-time and cannot be replayed within their validity window
- Session cookies are `HttpOnly` and `SameSite=Lax`, and expire after 7 days without use by default (`SESSION_IDLE_DAYS`; each user can choose 7 to 90 days). The `Secure` flag is set automatically when the connection is HTTPS (direct or via a proxy that forwards `X-Forwarded-Proto: https`)
- Passwords are bcrypt-hashed (cost factor 12)
- Sign-in, registration, password reset and two-factor endpoints are rate-limited (10 attempts per 15 minutes per IP by default, adjustable under Settings → Security → Login Protection)
- Password reset tokens are consumed atomically — concurrent reset requests cannot both succeed
- The database is not exposed outside the Docker network
- IMAP/SMTP credentials are stored at rest in the database (standard for webmail clients — protect access to your server and database volume accordingly)
- Responses set a strict `Content-Security-Policy`, clickjacking protection via `X-Frame-Options`, and a restrictive `Referrer-Policy`
- Email HTML is sanitized before rendering, including stripping external `url()` references from CSS style blocks to prevent tracking
