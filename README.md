# TeslaMedia

A self-hosted web media hub built for Tesla's in-car Chromium browser, giving passengers seamless access to **Jellyfin** (all libraries, playlists, Live TV, audio/subtitles, and watched-status sync) and **YouTube** (with per-browser Google TV device-code sign-in, subscriptions, playlists, and resume playback).

> **Safety & Liability Notice:** Video playback while a vehicle is in motion is intended strictly for **passengers** where permitted by local, state, and federal law. The driver must never watch video while driving, even with Autopilot or Full Self-Driving (FSD) engaged. This software is provided as-is, at your own risk.

---

## How It Works

Tesla's built-in browser pauses standard HTML5 `<video>` elements as soon as the car shifts out of Park, while standard canvas rendering and Web Audio continue to work. **TeslaMedia** defaults to **Any Gear (Canvas) Mode** with two automatic decoding engines:

1. **WebCodecs H.264 + AAC (Auto on AMD Ryzen Teslas & modern browsers)**
   - Streams hardware-decodable H.264 Baseline + ADTS AAC over a WebSocket (`/ws/stream?codec=h264`), decoded directly onto an HTML5 `<canvas>` + Web Audio API—roughly half the cellular bandwidth of MPEG-1 with sharp 1080p playback.
2. **JSMpeg MPEG-1 + MP2 (Universal fallback for Intel Atom Teslas)**
   - Automatically falls back to pure JS/WebGL canvas decoding when WebCodecs isn't available, with a pre-buffer ring cushion for smooth playback over LTE/5G.
3. **Park Only (Native `<video>` Mode)**
   - One-tap toggle in the HUD or Settings for direct proxied playback when parked.

---

## Features

### Jellyfin
- **Zero-friction login**: Sign in with **Quick Connect** or **Username & Password**—just enter your server address (e.g. `jellyfin.yourdomain.com` or `192.168.1.50:8096`); `https://` is tried first with automatic `http://` fallback.
- **Complete library access**: Movies, TV Shows (Series → Seasons → Episodes), Music (Artists → Albums → Tracks), Home Videos, Collections/BoxSets, Folders, Favorites, Live TV, Continue Watching, Next Up, Recently Added, and Global Search.
- **Full Playlists support**: Dedicated **Playlists** tab, full tracklist view in playlist order, **Play All**, **Shuffle**, **Up Next Queue** drawer, and an **Up Next** countdown card in the final 12 seconds.
- **Audio & Subtitle Picker**: Switch audio languages or burn in subtitles (`CC / Audio` in the player HUD) without losing your playback position.
- **Two-Way Watched Sync**: Reports playback start, live progress, and stop position back to Jellyfin, automatically marks items **Watched** at 90% / completion, and includes manual Watched checkmarks on cards, playlist rows, and the player HUD.
- **Per-browser isolation**: Credentials live only in each browser's `localStorage`—every user connects to their own Jellyfin server.

### YouTube
- **Smart TV Device-Code Sign-In**: Scan the QR code with your phone to copy the code and open `google.com/device`, unlocking your **Home**, **Subscriptions**, **My Playlists** (including Watch Later & Liked Videos), and **Watch History**.
- **Per-browser sessions**: Each browser gets an isolated session ID (`x-yt-session`) saved in `/data/yt-sessions/`, so multiple users never see each other's accounts.
- **Search & Direct URLs**: Search videos, live streams, and playlists, or paste any YouTube video/playlist URL directly.
- **Local Resume & History**: Automatically remembers where you left off in long YouTube videos and podcasts, plus local Favorites.
- **Automatic `yt-dlp` updates**: Runs a non-blocking `yt-dlp -U` check on startup and every 24 hours, with a persistent JS-solver cache in `/data/yt-dlp-cache`.

### Tesla In-Car Ergonomics & Reliability
- **Touch-optimized dark UI**: Large center-screen **-10s / Play-Pause / +10s** buttons, **double-tap left/right** to skip 10s, tap-to-toggle HUD with 3.5s auto-hide, **1x / 1.25x / 1.5x / 2x** playback speed, and a **Night Dimmer** (`100% / 75% / 50%`).
- **Steering-wheel controls**: Integrates with the browser Media Session API for Play/Pause, Next/Previous track, and Seek.
- **One-tap Full Screen**: Header shortcut to launch the app edge-to-edge in Tesla Theatre mode while parked.
- **Cell → Wi-Fi & Dead-Zone Recovery**: Includes a 30s WebSocket keepalive ping (prevents Cloudflare's 100s idle timeout), a 6-second stall watchdog, and network-change listeners to detect half-open cellular sockets and automatically resume at your exact timestamp.
- **Server guardrails**: Configurable global (`MAX_STREAMS`) and per-IP (`MAX_STREAMS_PER_IP`) stream limits plus automatic cleanup of unresponsive connections.

---

## Quick Start (Docker Compose)

The Docker image bundles Node.js 22, FFmpeg (with `libx264` and `aac`), and `yt-dlp`:

```bash
docker compose up -d --build
```

The app listens on port **`3001`** (`http://<your-host>:3001`).

### Configuration (`docker-compose.yml`)

| Environment Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3001` | HTTP & WebSocket server port |
| `DATA_DIR` | `/data` | Persistent directory for YouTube sessions & `yt-dlp` cache |
| `MAX_STREAMS` | `10` | Maximum simultaneous active transcode streams |
| `MAX_STREAMS_PER_IP` | `2` | Maximum simultaneous streams per client IP (oldest is replaced) |
| `YT_COOKIES_FILE` | *(unset)* | Optional path to a Netscape `cookies.txt` file for `yt-dlp` |

### Exposing via Cloudflare Tunnel

`docker-compose.yml` attaches `tesla-media` to an external Docker network named `external` (shared with `cloudflared`). In Cloudflare Zero Trust (**Networks → Tunnels → Public Hostname**):

- **Service Type**: `HTTP`
- **URL**: `tesla-media:3001`

*(If you don't use an `external` Docker network, remove the `external` network entries from `docker-compose.yml`.)*

---

## Local Development (Without Docker)

Requires Node.js 20+, `ffmpeg`, and (recommended) `yt-dlp`:

```bash
npm run install:all
npm run dev
```

- Frontend (Vite): `http://localhost:5173`
- Backend API & WebSocket: `http://localhost:3001`

Production build:

```bash
npm run build
npm start
```

---

## Support & Donate

TeslaMedia is 100% free, open-source, and self-hosted—built for passengers to watch their own Jellyfin libraries, playlists, and YouTube on the road with zero ads or paywalls. If it made your road trip better, consider supporting ongoing development and updates:

[![Donate via PayPal](https://img.shields.io/badge/Donate-PayPal-00457C?style=for-the-badge&logo=paypal&logoColor=white)](https://www.paypal.com/donate/?hosted_button_id=J3T9TY2YDCXX4)

---

## Disclaimer

TeslaMedia is an independent open-source project and is not affiliated with, endorsed by, or connected to Tesla, Google, YouTube, or Jellyfin.
