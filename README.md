<p align="center">
  <img src="public/logo-128.webp" alt="onlyhaven-web logo" width="96" height="96">
</p>

<h1 align="center">onlyhaven-web</h1>

<p align="center">
  Browse and archive <strong>OnlyHaven</strong> creators, posts and DMs — from any browser, on any device.
</p>

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js" src="https://img.shields.io/badge/Node.js-%E2%89%A526-339933?logo=node.js&logoColor=white"></a>
  <img alt="npm dependencies" src="https://img.shields.io/badge/dependencies-0-brightgreen">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue.svg">
</p>

<p align="center">
  <a href="#-features">Features</a> ·
  <a href="#-screenshots">Screenshots</a> ·
  <a href="#-quick-start">Quick start</a> ·
  <a href="#-configuration">Configuration</a> ·
  <a href="#-using-the-app">Using the app</a> ·
  <a href="#-http-api">HTTP API</a> ·
  <a href="#-security">Security</a>
</p>

<img src="docs/screenshots/hero.jpg" alt="onlyhaven-web on desktop and mobile" width="100%">

---

## ✨ Features

- 🧭 **Browse** creators, posts, DMs and tags, with search, filters, sorting and popular leaderboards
- 👤 **Creator pages** with banner, stats, community tags, similar creators and per-creator post/DM tabs
- 🖼️ **Post & DM details** with galleries, video, audio, comments, tags, edit revisions and viewer-attention heatmaps
- ⚡ **Two ways to save**
  - **Download ZIP** — one click, streamed straight to your browser (no disk space used on the server)
  - **Save to Library** — a server-side job that writes to your `data/library` folder with live progress
- 📦 **Streaming ZIP** — built on the fly, ZIP64-safe, constant memory, with HTTP Range support
- 🔄 **Resumable downloads** — interrupted files continue from where they stopped, and originals are verified by SHA-256
- 📈 **Live progress** — the downloads panel updates in real time over Server-Sent Events
- ⭐ **Bookmarks** — keep local bookmarks, or pull the bookmarks from your own OnlyHaven account
- 🔍 **Media hash lookup** — find which post or DM a file belongs to by its SHA-256
- 📁 **Library browser** — browse, download, ZIP or delete archived files from the UI
- 🛡️ **Hardened by default** — strict Content-Security-Policy, Host header checking, optional HTTP Basic auth
- 📱 **Fully responsive** — designed for phones, tablets and desktops
- 🪶 **Zero dependencies** — one `server.js`, a vanilla front end, no build step

## 📸 Screenshots

> Screenshots were taken with **demo data** and placeholder images.

| Creators | Creator profile |
|---|---|
| <img src="docs/screenshots/creators.jpg" alt="Creators page"> | <img src="docs/screenshots/creator-profile.jpg" alt="Creator profile"> |

| Post details | Downloads with live progress |
|---|---|
| <img src="docs/screenshots/post-detail.jpg" alt="Post details with gallery and comments"> | <img src="docs/screenshots/downloads.jpg" alt="Posts feed with selection and the downloads panel"> |

| Tag directory | Library |
|---|---|
| <img src="docs/screenshots/tags.jpg" alt="Tag directory"> | <img src="docs/screenshots/library.jpg" alt="Library browser"> |

| Bookmarks | OpenAPI spec check |
|---|---|
| <img src="docs/screenshots/bookmarks.jpg" alt="Bookmarks"> | <img src="docs/screenshots/api-check.jpg" alt="OpenAPI spec check"> |

<details>
<summary><strong>📱 Mobile views</strong></summary>
<br>

| Creators | Selecting posts | Post details | Session token |
|---|---|---|---|
| <img src="docs/screenshots/mobile-creators.jpg" alt="Mobile creators page"> | <img src="docs/screenshots/mobile-selection.jpg" alt="Mobile selection bar"> | <img src="docs/screenshots/mobile-post.jpg" alt="Mobile post details"> | <img src="docs/screenshots/mobile-session.jpg" alt="Mobile session token dialog"> |

</details>

## 🚀 Quick start

You need either **Docker with Compose** or **Node.js 26 or newer**.

### 🐳 Option 1 — Docker Compose (recommended)

```bash
git clone https://github.com/Lunatic16/onlyhaven-web.git
cd onlyhaven-web

mkdir -p data                 # must exist before the first start
cp .env.example .env          # optional: adjust ports, PUID/PGID, auth…

docker compose up -d --build
```

Open **http://localhost:3000**.

The container runs read-only, drops all Linux capabilities and runs as the user given by
`PUID`/`PGID`, so that everything written to `data/` is owned by you. Set `PUID` and `PGID` to
the output of `id -u` and `id -g`.

### 🟢 Option 2 — Node.js

```bash
git clone https://github.com/<your-user>/onlyhaven-web.git
cd onlyhaven-web

node --version                # v26.0.0 or newer
mkdir -p data

node server.js
```

Open **http://localhost:3000**. Settings are read from environment variables
(see [Configuration](#-configuration)).

To expose the app on your network, set `HOST=0.0.0.0` **and** configure `AUTH_USER` / `AUTH_PASS`.

## 🔧 Configuration

Settings come from environment variables, or from a `.env` file when using Docker Compose.
Copy `.env.example` to get started — every value has a default.

| Variable | Default | Description |
|---|---|---|
| `BIND` | `127.0.0.1` | Host interface Docker Compose publishes the port on. Use `0.0.0.0` for LAN access. |
| `PORT` | `3000` | Port to listen on. |
| `HOST` | `0.0.0.0` | Address to listen on when running Node directly. |
| `AUTH_USER` / `AUTH_PASS` | *(empty)* | Enable HTTP Basic auth. Strongly recommended if the app is reachable beyond localhost. |
| `ALLOWED_HOSTS` | *(empty)* | Extra host names to accept when no Basic auth is set (comma separated). `localhost`, IP addresses, bare host names and `*.local` / `*.lan` always work. |
| `ONLYHAVEN_SITE` | `https://cum.st` | OnlyHaven site used for the API. |
| `ONLYHAVEN_CDN` | `https://cdn.cum.st` | CDN used for media files. |
| `ONLYHAVEN_THUMBS` | `https://img.cum.st` | Host used for thumbnails. |
| `ONLYHAVEN_SESSION` | *(empty)* | Session token for pulling your account's bookmarks. A token saved in the UI takes priority. |
| `DATA_PATH` | `./data` | Host folder mounted into the container (Docker Compose). |
| `DATA_DIR` | `./data` | Data folder when running Node directly. |
| `PUID` / `PGID` | `1000` | User and group the container runs as. Match them to the owner of `DATA_PATH`. |
| `WORKERS` | `4` | Parallel file downloads across all jobs. |
| `MAX_JOBS` | `2` | Download jobs that run at the same time. |
| `API_DELAY_MS` | `150` | Minimum pause between API calls, to stay polite to upstream. |
| `MAX_ZIP_POSTS` | `50` | Maximum number of posts or DMs in one ZIP download. |
| `LOG` | `1` | Set to `0` to turn off request logging. |

### 📂 Data folder

Everything the app stores lives in one folder (`data/` by default):

| Path | Contents |
|---|---|
| `library/` | 🎬 Your archived downloads |
| `cache/` | Creator index and API specification cache |
| `session.txt` | 🔒 Your OnlyHaven session token |
| `state.json` | Saved bookmarks and the download queue |

Back up this folder to keep your archive, bookmarks and settings.

## 📖 Using the app

### 🧭 Browsing

- **Creators** — search by name, filter by service (OnlyFans, Fansly, Patreon), gender, content and
  community tags, then sort by bookmarks, activity or post count. Paste a `service/id` pair or an
  OnlyHaven URL straight into the search box to jump to a profile.
- **Posts & DMs** — browse the feed or the popular leaderboard, filter by service, media type and
  tags, and search text.
- **Tags** — a directory of post tags and creator community tags.
- **Hash** — paste a SHA-256 hash to find the post or DM that contains that media file.
- **API** — checks which upstream endpoints are currently available.

### ⬇️ Downloading

Tick the checkbox on any post or DM card, then use the bar that appears:

| Action | What happens |
|---|---|
| **Download ZIP** | The server streams a single ZIP to your browser. Nothing is stored on the server. |
| **Save to Library** | A download job saves the files into `data/library`. Track it in the **Downloads** panel. |

On a creator's page, **Archive All** queues every post and DM of that creator.

The **Downloads** panel shows each job's progress, lets you cancel running jobs, retry failed
files and clear finished ones. Downloads resume after an interruption and originals are checked
against their SHA-256 hash.

### ⭐ Bookmarks

- Bookmark creators and posts locally — they are stored in `data/state.json`.
- To see the bookmarks of your **OnlyHaven account**, open **Bookmarks → Set Session Token** and
  paste the value of the `oh.session_token` cookie from your browser (the cookie may be named
  `__Secure-oh.session_token`). The token is stored only in `data/session.txt` and is sent only to
  OnlyHaven.

### 📁 Library

Browse the archived files, open or download single files, download any folder as a ZIP, or delete
files and folders. Nothing outside `data/library` is reachable.

## 🔌 HTTP API

The front end is a client of a small JSON API, which you can also use directly.

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/health` | Health check. |
| `GET` | `/api/config` | Public configuration. |
| `GET` | `/api/creators` · `/api/posts` · `/api/dms` | Lists, with search, filter, sort and paging parameters. |
| `GET` | `/api/posts/popular` · `/api/dms/popular` | Popular leaderboards. |
| `GET` | `/api/tags` | Tag directory. |
| `GET` | `/api/creator/:service/:id` | Creator profile. |
| `GET` | `/api/creator/:service/:id/posts` · `/dms` · `/similar` · `/tags` | A creator's posts, DMs, similar creators and tags. |
| `GET` | `/api/post/:service/:creatorId/:id` · `/api/dm/…` | Post or DM details. |
| `GET` | `/api/media/:id/heatmap` | Viewer-attention heatmap for a video. |
| `GET` | `/api/hash?sha256=…` | Look up a post or DM by media hash. |
| `GET` | `/m/:sha256/:file` · `/t/:sha256` | Proxied media and thumbnails (Range requests supported). |
| `GET` | `/api/avatar/:service/:id` · `/api/header/:service/:id` | Proxied avatars and banners. |
| `POST` | `/api/zip` | Stream a ZIP of the given posts and DMs. |
| `GET` · `POST` | `/api/jobs` | List jobs · create a job (`creator` or `items`). |
| `GET` | `/api/jobs/events` | Live job updates (Server-Sent Events). |
| `POST` | `/api/jobs/:id/cancel` · `/retry` · `/api/jobs/clear` | Cancel, retry or clear jobs. |
| `GET` · `POST` | `/api/session` | Read · save or clear the session token. |
| `GET` | `/api/bookmarks` · `/api/account/bookmarks` | Local bookmarks · bookmarks of your account. |
| `POST` | `/api/bookmarks/creator` · `/api/bookmarks/item` | Toggle a bookmark. |
| `GET` · `DELETE` | `/api/library?path=…` | List · delete a library folder or file. |
| `GET` | `/api/library/file` · `/api/library/zip` | Download a file · a folder as ZIP. |
| `GET` | `/api/spec-check` | Compare the app's endpoints with the upstream OpenAPI spec. |

## 🔒 Security

- 🔐 **Bound to localhost by default.** Add Basic auth before exposing the app to a network.
- 🕸️ **Strict Content-Security-Policy** — `default-src 'self'`, no inline scripts, no framing.
- 🚫 **Host header checking** to block DNS-rebinding-style access.
- 📄 **Path traversal protection** — the library API can only reach files inside `data/library`.
- 🐳 **Hardened container** — read-only root filesystem, all capabilities dropped, `no-new-privileges`.
- 🔒 **Session token** — stored in plain text in `data/session.txt`; treat the data folder as private.

## 🧪 Development

No build step and no dependencies. Run the test suite with:

```bash
npm test
```

```
onlyhaven-web/
├── server.js          # HTTP server, OnlyHaven client, jobs, ZIP streaming
├── public/            # Front end (vanilla ES module, no framework)
│   ├── index.html
│   ├── app.js
│   └── style.css
├── test/              # node:test suites with a mocked upstream
├── docs/screenshots/  # Images used in this README
├── data/              # Created by you: library, cache, state (not committed)
├── Dockerfile
├── compose.yaml
└── .env.example
```

## ⚠️ Disclaimer

onlyhaven-web is an independent, personal archival tool and is not affiliated with or endorsed by
OnlyHaven or any of the platforms it indexes. Only archive content that you have lawful access to,
respect creators' rights and the terms of service of the services involved, and keep your
downloads private. You are responsible for how you use this software.

## 📄 License

Released under the [MIT License](https://opensource.org/licenses/MIT).
