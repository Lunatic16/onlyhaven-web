<div align="center">

<img src="public/logo-128.webp" alt="onlyhaven-web logo" width="84">

# onlyhaven-web

**Browse, search, and archive [OnlyHaven](https://cum.st) (`cum.st`) creators, posts, and DMs from your own machine.**

![Node.js](https://img.shields.io/badge/Node.js-26-339933?logo=nodedotjs&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)
![Dependencies](https://img.shields.io/badge/npm_dependencies-0-brightgreen)
![Self-hosted](https://img.shields.io/badge/self--hosted-yes-028cd4)
![License](https://img.shields.io/badge/license-MIT-blue)

[Screenshots](#-screenshots) • [Features](#-features) • [Quick start](#-quick-start) • [Session token](#-account-bookmarks--session-token) • [Configuration](#%EF%B8%8F-configuration) • [Troubleshooting](#-troubleshooting)

<img src="docs/screenshots/creators.png" alt="Creators directory with header banners" width="850">

</div>

---

## 📸 Screenshots

*All screenshots use made-up demo data.*

| 🔍 Creators | 👤 Creator page |
|:---:|:---:|
| <img src="docs/screenshots/creators.png" alt="Creators search and banners"> | <img src="docs/screenshots/creator.png" alt="Creator profile with posts, DMs, and tags"> |
| **🖼️ Post detail** | **🩺 API spec check** |
| <img src="docs/screenshots/post.png" alt="Post page with media gallery and comments"> | <img src="docs/screenshots/api-check.png" alt="Live OpenAPI spec check"> |

## ✨ Features

| | Feature | What you get |
|---|---|---|
| 🔍 | **Creators** | Search by username/name, filter by service (`onlyfans`, `fansly`, `patreon`), gender, community tags, or jump directly via `service/id` or a `cum.st` URL |
| 📰 | **Posts & DMs** | Global feeds and date-anchored **Popular Leaderboards** (`day`, `week`, `month`), full-text search, exact word match, media type, and tag filters |
| 👤 | **Creator pages** | Banner & avatar, community tags, Posts, DMs, Similar Creators, and per-creator Post Tags |
| 🖼️ | **Post & DM pages** | Lightbox gallery, video/audio players with **Viewer Attention Heatmaps**, revision history, threaded comments, and raw JSON view |
| 🏷️ | **Tag directory** | Browse global post tags and creator community tags, sorted by usage or alphabetically |
| ⭐ | **Bookmarks** | Pull your **OnlyHaven account bookmarks** using your session token, plus manage **local bookmarks** in `data/bookmarks.json` |
| 📦 | **Browser downloads** | Single files with `Range` support, or streamed ZIPs of selected posts/DMs or library folders (ZIP64-safe, constant memory) |
| 💾 | **Server library** | Background download jobs with live SSE progress, resume support, SHA-256 verification, and one-click retry for failed items |
| 🗂️ | **Library manager** | Preview, download, ZIP, and delete saved files on disk |
| #️⃣ | **Hash lookup** | Resolve any media SHA-256 hash back to its owning post or DM |
| 🩺 | **API check** | Verify all 19 endpoints live against `https://cum.st/swagger/openapi.yaml` |

## 🚀 Quick start

### 🐳 Docker (recommended)

```bash
git clone https://github.com/Lunatic16/onlyhaven-web.git
cd onlyhaven-web

cp .env.example .env    # optional: auth, session token, tuning
mkdir -p data           # make sure it exists and belongs to you
docker compose up -d --build
```

Then open **<http://127.0.0.1:3000>** 🎉

### 🟢 Without Docker

Requires **Node.js 26** or newer. There is nothing to `npm install`.

```bash
npm start               # data is stored in ./data
```

The `.env` file is read by Docker Compose only. Without Docker, set environment variables in your shell.

## 🔑 Account bookmarks & session token

Public browsing, search, media playback, and downloads work **without an account**. If you want to pull your account's bookmarked creators, posts, and DMs:

1. Log in to [cum.st](https://cum.st) in your browser
2. Open Developer Tools → **Application** (Firefox: **Storage**) → **Cookies** → `https://cum.st`
3. Copy the value of the **`oh.session_token`** cookie (shown as `__Secure-oh.session_token` over HTTPS) — the bare value or the full `name=value` pair both work. Paste it **exactly as shown**; the token is percent-encoded and must not be decoded.
4. In `onlyhaven-web`, click **Session** in the top bar and paste it

> [!IMPORTANT]
> Your session token gives access to your account. It is stored in `data/session.txt` (`0600`) and is **only** ever sent to `ONLYHAVEN_SITE` (`https://cum.st`), never to the CDN or browser. Never commit or share `data/` or `.env`.

## 🌐 Access from other devices

The app listens on localhost only by default (`127.0.0.1`). To expose it on your LAN, set these in `.env`:

```ini
BIND=0.0.0.0
AUTH_USER=choose-a-name
AUTH_PASS=choose-a-long-password
```

> [!WARNING]
> Don't expose the app without a password. HTTP Basic auth is not encrypted over plain HTTP, so use an HTTPS reverse proxy or VPN outside your own network.

## ⚙️ Configuration

| Variable | Default | Description |
|---|---|---|
| `BIND` | `127.0.0.1` | Host interface (Docker Compose) |
| `PORT` | `3000` | Port |
| `HOST` | `0.0.0.0` | Listen address (without Docker, or inside the container) |
| `AUTH_USER` / `AUTH_PASS` | – | Enable HTTP Basic auth (all routes except `/api/health`) |
| `ALLOWED_HOSTS` | – | Extra domain names allowed when auth is off, comma separated |
| `ONLYHAVEN_SITE` | `https://cum.st` | API host |
| `ONLYHAVEN_CDN` | `https://cdn.cum.st` | Media CDN host |
| `ONLYHAVEN_THUMBS` | `https://img.cum.st` | Thumbnail, avatar & banner host |
| `ONLYHAVEN_SESSION` | – | Session token/cookie (a token saved in the UI takes priority) |
| `DATA_DIR` | `./data` (`/data` in Docker) | Library, caches, bookmarks, and job state |
| `DATA_PATH` | `./data` | Host folder mounted by Docker Compose |
| `PUID` / `PGID` | `1000` / `1000` | Owner of downloaded files |
| `WORKERS` | `4` | Parallel file downloads across all jobs |
| `MAX_JOBS` | `2` | Jobs running at once |
| `API_DELAY_MS` | `150` | Minimum gap between API calls (be polite) |
| `MAX_ZIP_POSTS` | `50` | Posts/DMs per ZIP download |

## 📁 Library layout

```text
data/library/
└── <service>/
    └── <Creator> [<id>]/
        └── <YYYY-MM-DD>_<post|dm>_<id>_<title>/
            ├── 001_<file>
            └── 002_<file>
```

Downloaded files are checked against disk size and verified with SHA-256 for original variants, so anything you delete can be downloaded again.

## 🛠️ How it works

- 🔄 **OpenAPI spec check:** Verifies all documented `/api/v1/*` routes against `/swagger/openapi.yaml`
- 🛰️ **Media & image proxy:** Streams media with `Range` support, thumbnails, avatars, and banners through the local server
- 🧼 **Safe post HTML:** Rebuilds `captionHtml` from a strict allow-list with no scripts, iframes, or external embeds
- 🛡️ **Hardening:** Strict CSP, host/DNS-rebinding and origin checks, `nosniff`, and path-traversal/symlink guards

## 🧪 Tests

```bash
npm test    # uses a mock OnlyHaven upstream, no network needed
```

## 🩹 Troubleshooting

<details>
<summary><b>Permission denied on <code>data/</code></b></summary>

```bash
docker compose down
sudo chown -R "$(id -u):$(id -g)" data
docker compose up -d
```

Make sure `PUID` and `PGID` in `.env` match `id -u` and `id -g`.
On SELinux systems such as Fedora, you may also need `:Z` on the volume in `compose.yaml`:

```yaml
- ${DATA_PATH:-./data}:/data:Z
```
</details>

<details>
<summary><b>"Unrecognised host name"</b></summary>

Add your domain to `ALLOWED_HOSTS`, or set `AUTH_USER` and `AUTH_PASS`.
</details>

## ⚖️ Disclaimer

This is an unofficial project, not affiliated with OnlyHaven. Use it responsibly, respect creators' rights and the site's rules, and keep `API_DELAY_MS` polite.

## 📄 License

MIT
