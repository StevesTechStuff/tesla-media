import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Innertube, Log } from 'youtubei.js';
import { Agent, setGlobalDispatcher } from 'undici';

// YouTube responses can exceed undici's default 16KB header limit (UND_ERR_HEADERS_OVERFLOW)
setGlobalDispatcher(new Agent({ maxHeaderSize: 65536 }));
Log.setLevel(Log.Level.NONE);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_YTDLP = path.join(__dirname, 'bin', 'yt-dlp');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'yt-sessions');

const execFileAsync = promisify(execFile);
const router = express.Router();

// Shared unauthenticated Innertube for public search / URL resolve
let publicInnertube = null;
async function getPublicInnertube() {
  if (!publicInnertube) {
    publicInnertube = await Innertube.create({ retrieve_player: false });
  }
  return publicInnertube;
}

// Per-browser isolated YouTube sessions: Map<sessionId, { yt, authState, lastUsed }>
const sessions = new Map();

// Evict idle in-memory sessions after 2 hours (disk file persists for seamless restore)
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [sid, entry] of sessions.entries()) {
    if (!entry.authState.pending && entry.lastUsed < cutoff) {
      sessions.delete(sid);
    }
  }
}, 15 * 60 * 1000);

function sanitizeSessionId(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return clean.length >= 8 ? clean : null;
}

function getSessionIdFromReq(req) {
  return sanitizeSessionId(req.headers['x-yt-session'] || req.query.ytSession);
}

function sessionAuthFile(sessionId) {
  return path.join(SESSIONS_DIR, `${sessionId}.json`);
}

function loadSavedCredentials(sessionId) {
  try {
    const file = sessionAuthFile(sessionId);
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch {
    // ignore corrupt file
  }
  return null;
}

function saveCredentials(sessionId, creds) {
  try {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(sessionAuthFile(sessionId), JSON.stringify(creds, null, 2), 'utf8');
  } catch (err) {
    console.error('[youtube-auth] Failed to save credentials:', err.message);
  }
}

function clearSavedCredentials(sessionId) {
  try {
    const file = sessionAuthFile(sessionId);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    // ignore
  }
}

function emptyAuthState() {
  return {
    signedIn: false,
    pending: false,
    verificationUrl: null,
    userCode: null,
    error: null,
    account: null,
  };
}

async function fetchAccountSummary(yt) {
  try {
    const info = await yt.account.getInfo();
    const first = info?.contents?.contents?.[0];
    return {
      name: first?.account_name?.text || 'YouTube Account',
      handle: first?.channel_handle?.text || first?.account_byline?.text || '',
      avatar: first?.account_photo?.[0]?.url || '',
    };
  } catch {
    return { name: 'YouTube Account', handle: '', avatar: '' };
  }
}

async function getUserSession(sessionId, { createIfMissing = false } = {}) {
  if (!sessionId) return null;

  let entry = sessions.get(sessionId);
  if (entry) {
    entry.lastUsed = Date.now();
    return entry;
  }

  const saved = loadSavedCredentials(sessionId);
  if (!saved && !createIfMissing) {
    return null;
  }

  const yt = await Innertube.create({ retrieve_player: false });
  const authState = emptyAuthState();
  yt.session.on('update-credentials', ({ credentials }) => {
    saveCredentials(sessionId, credentials);
  });

  if (saved) {
    try {
      await yt.session.signIn(saved);
      authState.signedIn = true;
      authState.account = await fetchAccountSummary(yt);
    } catch (err) {
      console.error(`[youtube-auth] Saved session ${sessionId.slice(0, 8)} invalid:`, err.message);
      clearSavedCredentials(sessionId);
    }
  }

  entry = { yt, authState, lastUsed: Date.now() };
  sessions.set(sessionId, entry);
  return entry;
}

export function getYtDlpPath() {
  if (fs.existsSync(LOCAL_YTDLP)) return LOCAL_YTDLP;
  return 'yt-dlp';
}

export async function hasYtDlp() {
  try {
    await execFileAsync(getYtDlpPath(), ['--version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function extractYoutubeId(input) {
  if (!input) return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    if (u.hostname.includes('youtu.be')) {
      return u.pathname.slice(1).split('/')[0];
    }
    if (u.searchParams.has('v')) {
      return u.searchParams.get('v');
    }
    const shortsMatch = u.pathname.match(/\/(shorts|live|embed)\/([a-zA-Z0-9_-]{11})/);
    if (shortsMatch) return shortsMatch[2];
  } catch {
    // ignore
  }
  return null;
}

export function extractYoutubePlaylistId(input) {
  if (!input) return null;
  try {
    const u = new URL(input.trim());
    return u.searchParams.get('list');
  } catch {
    return null;
  }
}

function mapYtVideo(v) {
  if (!v) return null;
  const id = v.id || v.video_id || v.content_id;
  if (!id || typeof id !== 'string') return null;

  const title =
    v.title?.text ||
    v.metadata?.title?.text ||
    v.title?.toString?.() ||
    'Untitled';

  const thumb =
    v.best_thumbnail?.url ||
    v.thumbnails?.[0]?.url ||
    v.content_image?.image?.[0]?.url ||
    `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

  const durationSeconds = v.duration?.seconds || 0;
  const durationText = v.duration?.text || (v.is_live ? 'LIVE' : '');
  const isLive = Boolean(v.is_live || durationText === 'LIVE');
  const author =
    v.author?.name ||
    v.metadata?.metadata?.metadata_rows?.[0]?.metadata_parts?.[0]?.text?.text ||
    '';
  const ago =
    v.published?.text ||
    v.metadata?.metadata?.metadata_rows?.[1]?.metadata_parts?.[1]?.text?.text ||
    '';

  return {
    id,
    title,
    description: v.description || '',
    thumbnail: thumb,
    durationSeconds,
    durationText,
    ago,
    author,
    url: `https://www.youtube.com/watch?v=${id}`,
    isLive,
    type: isLive ? 'live' : 'video',
  };
}

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node.simpleText === 'string') return node.simpleText;
  if (typeof node.text === 'string') return node.text;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || '').join('');
  return '';
}

function parseDurationTextToSeconds(text) {
  if (!text || /live/i.test(text)) return 0;
  const parts = text.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function extractTvTiles(root, limit = 60) {
  const videos = [];
  const playlists = [];
  const seenVideos = new Set();
  const seenPlaylists = new Set();

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const el of node) walk(el);
      return;
    }

    if (node.tileRenderer) {
      const tile = node.tileRenderer;
      const cmd = tile.onSelectCommand || {};
      const videoId = cmd.watchEndpoint?.videoId || cmd.reelWatchEndpoint?.videoId;
      const browseId = cmd.browseEndpoint?.browseId;
      const playlistId =
        cmd.watchPlaylistEndpoint?.playlistId ||
        (browseId && browseId.startsWith('VL') ? browseId.slice(2) : null);

      const meta = tile.metadata?.tileMetadataRenderer || {};
      const title = textOf(meta.title) || 'Untitled';
      const lines = (meta.lines || [])
        .map((l) =>
          (l.lineRenderer?.items || [])
            .map((it) => textOf(it.lineItemRenderer?.text))
            .filter(Boolean)
            .join(' • ')
        )
        .filter(Boolean);

      const thumbs = tile.header?.tileHeaderRenderer?.thumbnail?.thumbnails || [];
      const thumbnail =
        thumbs[thumbs.length - 1]?.url ||
        (videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : '');

      const overlays = tile.header?.tileHeaderRenderer?.thumbnailOverlays || [];
      let durationText = '';
      let isLive = false;
      for (const ov of overlays) {
        const ts = ov.thumbnailOverlayTimeStatusRenderer;
        if (ts) {
          durationText = textOf(ts.text);
          if (ts.style === 'LIVE' || /live/i.test(durationText)) isLive = true;
        }
      }

      if (videoId && !seenVideos.has(videoId)) {
        seenVideos.add(videoId);
        videos.push({
          id: videoId,
          title,
          description: '',
          thumbnail,
          durationSeconds: parseDurationTextToSeconds(durationText),
          durationText: isLive ? 'LIVE' : durationText,
          author: lines[0] || '',
          ago: lines[1] || '',
          url: `https://www.youtube.com/watch?v=${videoId}`,
          isLive,
          type: isLive ? 'live' : 'video',
        });
      } else if (playlistId && !seenPlaylists.has(playlistId)) {
        seenPlaylists.add(playlistId);
        playlists.push({
          id: playlistId,
          title,
          thumbnail,
          videoCount: 0,
          author: lines[0] || '',
          url: `https://www.youtube.com/playlist?list=${playlistId}`,
          type: 'playlist',
        });
      }
      return;
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') walk(val);
    }
  };

  walk(root);
  return {
    videos: videos.slice(0, limit),
    playlists: playlists.slice(0, limit),
  };
}

async function tvBrowse(yt, browseId) {
  const res = await yt.actions.execute('/browse', { browseId, client: 'TV' });
  return res.data;
}

// --- Per-Browser YouTube TV Device-Code OAuth Routes ---

router.get('/auth/status', async (req, res) => {
  const sid = getSessionIdFromReq(req);
  if (!sid) return res.json(emptyAuthState());
  try {
    const entry = await getUserSession(sid, { createIfMissing: false });
    return res.json(entry ? entry.authState : emptyAuthState());
  } catch {
    return res.json(emptyAuthState());
  }
});

router.post('/auth/start', async (req, res) => {
  const sid = getSessionIdFromReq(req);
  if (!sid) return res.status(400).json({ error: 'Missing x-yt-session header' });

  try {
    const entry = await getUserSession(sid, { createIfMissing: true });
    if (entry.authState.signedIn) {
      return res.json(entry.authState);
    }
    if (entry.authState.pending && entry.authState.userCode) {
      return res.json(entry.authState);
    }

    entry.authState = { ...emptyAuthState(), pending: true };
    const yt = entry.yt;

    const pendingPromise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out requesting Google device code')), 15000);

      yt.session.once('auth-pending', (data) => {
        clearTimeout(timeout);
        entry.authState.verificationUrl = data.verification_url || 'https://www.google.com/device';
        entry.authState.userCode = data.user_code;
        resolve(data);
      });

      yt.session.once('auth', async ({ credentials }) => {
        saveCredentials(sid, credentials);
        entry.authState.signedIn = true;
        entry.authState.pending = false;
        entry.authState.userCode = null;
        entry.authState.verificationUrl = null;
        entry.authState.error = null;
        entry.authState.account = await fetchAccountSummary(yt);
      });

      yt.session.once('auth-error', (err) => {
        clearTimeout(timeout);
        entry.authState.pending = false;
        entry.authState.error = err?.message || 'YouTube sign-in failed';
        reject(err);
      });
    });

    yt.session.signIn().catch((err) => {
      entry.authState.pending = false;
      entry.authState.error = err?.message || 'YouTube sign-in failed';
    });

    await pendingPromise;
    res.json(entry.authState);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.post('/auth/signout', async (req, res) => {
  const sid = getSessionIdFromReq(req);
  if (!sid) return res.json(emptyAuthState());

  try {
    const entry = sessions.get(sid);
    if (entry) {
      try {
        await entry.yt.session.signOut();
      } catch {
        // ignore
      }
      sessions.delete(sid);
    }
    clearSavedCredentials(sid);
    res.json(emptyAuthState());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Authenticated Per-User YouTube Feeds (via TV client) ---

async function requireSignedInSession(req, res) {
  const sid = getSessionIdFromReq(req);
  const entry = sid ? await getUserSession(sid, { createIfMissing: false }) : null;
  if (!entry || !entry.authState.signedIn) {
    res.status(401).json({ error: 'Not signed in to YouTube' });
    return null;
  }
  return entry;
}

router.get('/feed/home', async (req, res) => {
  try {
    const entry = await requireSignedInSession(req, res);
    if (!entry) return;
    const data = await tvBrowse(entry.yt, 'FEwhat_to_watch');
    const { videos } = extractTvTiles(data, 48);
    res.json({ videos });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/feed/subscriptions', async (req, res) => {
  try {
    const entry = await requireSignedInSession(req, res);
    if (!entry) return;
    const data = await tvBrowse(entry.yt, 'FEsubscriptions');
    const { videos } = extractTvTiles(data, 48);
    res.json({ videos });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/feed/history', async (req, res) => {
  try {
    const entry = await requireSignedInSession(req, res);
    if (!entry) return;
    const data = await tvBrowse(entry.yt, 'FEhistory');
    const { videos } = extractTvTiles(data, 48);
    res.json({ videos });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/feed/playlists', async (req, res) => {
  try {
    const entry = await requireSignedInSession(req, res);
    if (!entry) return;

    const ownerName = entry.authState.account?.name || 'You';
    const builtins = [
      { id: 'WL', title: 'Watch Later', thumbnail: '', videoCount: 0, author: ownerName, type: 'playlist' },
      { id: 'LL', title: 'Liked Videos', thumbnail: '', videoCount: 0, author: ownerName, type: 'playlist' },
    ];

    let custom = [];
    try {
      const data = await tvBrowse(entry.yt, 'FEmy_youtube');
      const extracted = extractTvTiles(data, 40);
      custom = extracted.playlists || [];
    } catch {
      custom = [];
    }

    const seen = new Set(builtins.map((b) => b.id));
    const merged = [...builtins, ...custom.filter((c) => !seen.has(c.id))];
    res.json({ playlists: merged });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// --- Search, Playlist & URL Resolve ---

router.get('/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Query parameter q is required' });

    const yt = await getPublicInnertube();
    const results = await yt.search(q);

    const allVideos = (results.videos || []).map(mapYtVideo).filter(Boolean);
    const live = allVideos.filter((v) => v.isLive).slice(0, 8);
    const videos = allVideos.filter((v) => !v.isLive).slice(0, 24);

    const playlists = (results.playlists || [])
      .filter((p) => p && p.id)
      .slice(0, 8)
      .map((p) => ({
        id: p.id,
        title: p.title?.text || p.title?.toString?.() || 'Playlist',
        thumbnail: p.thumbnails?.[0]?.url || '',
        videoCount: Number(p.video_count?.text?.replace(/[^\d]/g, '') || 0),
        author: p.author?.name || '',
        url: `https://www.youtube.com/playlist?list=${p.id}`,
        type: 'playlist',
      }));

    res.json({ videos, live, playlists });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/playlist/:listId', async (req, res) => {
  try {
    const listId = req.params.listId;
    const sid = getSessionIdFromReq(req);
    const entry = sid ? await getUserSession(sid, { createIfMissing: false }) : null;

    // Use user's signed-in TV session for private Watch Later / Liked / custom playlists
    if (entry && entry.authState.signedIn) {
      try {
        const browseId = listId.startsWith('VL') ? listId : `VL${listId}`;
        const data = await tvBrowse(entry.yt, browseId);
        const { videos } = extractTvTiles(data, 100);
        if (videos.length > 0) {
          return res.json({
            id: listId,
            title:
              listId === 'WL'
                ? 'Watch Later'
                : listId === 'LL'
                  ? 'Liked Videos'
                  : 'YouTube Playlist',
            author: entry.authState.account?.name || '',
            thumbnail: videos[0]?.thumbnail || '',
            videos,
          });
        }
      } catch {
        // fall through to public lookup
      }
    }

    const yt = await getPublicInnertube();
    const pl = await yt.getPlaylist(listId);
    const videos = (pl.videos || []).map(mapYtVideo).filter(Boolean);
    res.json({
      id: listId,
      title: pl.info?.title || (listId === 'WL' ? 'Watch Later' : listId === 'LL' ? 'Liked Videos' : 'YouTube Playlist'),
      author: pl.info?.author?.name || '',
      thumbnail: pl.info?.thumbnails?.[0]?.url || videos[0]?.thumbnail || '',
      videos,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

router.get('/resolve', async (req, res) => {
  try {
    const url = String(req.query.url || '').trim();
    if (!url) return res.status(400).json({ error: 'url is required' });

    const playlistId = extractYoutubePlaylistId(url);
    const videoId = extractYoutubeId(url);
    const yt = await getPublicInnertube();

    if (playlistId && !videoId) {
      const pl = await yt.getPlaylist(playlistId);
      const videos = (pl.videos || []).map(mapYtVideo).filter(Boolean);
      return res.json({
        kind: 'playlist',
        id: playlistId,
        title: pl.info?.title || 'YouTube Playlist',
        videos,
      });
    }

    if (videoId) {
      const info = await yt.getBasicInfo(videoId);
      const d = info.basic_info || {};
      return res.json({
        kind: 'video',
        video: {
          id: videoId,
          title: d.title || 'YouTube Video',
          description: d.short_description || '',
          thumbnail: d.thumbnail?.[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          durationSeconds: d.duration || 0,
          durationText: '',
          author: d.author || '',
          url: `https://www.youtube.com/watch?v=${videoId}`,
          isLive: Boolean(d.is_live),
        },
      });
    }

    res.status(400).json({ error: 'Could not recognize YouTube video or playlist URL' });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

const resolvedHlsCache = new Map(); // key: `${videoId}:${height}` -> { videoUrl, audioUrl, expiresAt }
const inFlightHlsResolves = new Map(); // deduplicate concurrent yt-dlp calls

export function invalidateYoutubeStreamCache(videoId) {
  if (!videoId) return;
  for (const key of resolvedHlsCache.keys()) {
    if (key.startsWith(`${videoId}:`)) resolvedHlsCache.delete(key);
  }
}

function parseUrlExpiryMs(url) {
  const m = String(url || '').match(/[/?&]expire[=/](\d{9,12})/);
  if (m) {
    // Refresh 10 minutes before actual expiry
    return Number(m[1]) * 1000 - 10 * 60 * 1000;
  }
  return Date.now() + 2 * 60 * 60 * 1000;
}

/**
 * Resolves direct YouTube HLS (m3u8) video+audio manifest URLs with a single yt-dlp -g call
 * and caches them in memory until expiry so seeks, reconnects, and speed changes cost 0 yt-dlp calls
 * and never trigger YouTube bot-check rate limits.
 */
export async function resolveYoutubeHlsUrls(videoIdOrUrl, quality = '720p') {
  const videoId = extractYoutubeId(videoIdOrUrl) || videoIdOrUrl;
  const height = quality === '1080p' ? 1080 : quality === '480p' ? 480 : 720;
  const cacheKey = `${videoId}:${height}`;

  const cached = resolvedHlsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { videoUrl: cached.videoUrl, audioUrl: cached.audioUrl };
  }

  if (inFlightHlsResolves.has(cacheKey)) {
    return inFlightHlsResolves.get(cacheKey);
  }

  const work = (async () => {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const cacheDir = path.join(DATA_DIR, 'yt-dlp-cache');
    const formatSelector =
      `bestvideo[height<=${height}][vcodec^=avc1][protocol=m3u8_native]+bestaudio[protocol=m3u8_native]/` +
      `bestvideo[height<=${height}][protocol=m3u8_native]+bestaudio[protocol=m3u8_native]/` +
      `best[height<=${height}][protocol=m3u8_native]/` +
      `best[protocol=m3u8_native]`;
    const args = [
      '--js-runtimes', 'node',
      '--cache-dir', cacheDir,
      '--no-warnings',
      '--no-playlist',
      '-f', formatSelector,
      '-g',
    ];
    if (process.env.YT_COOKIES_FILE) {
      args.push('--cookies', process.env.YT_COOKIES_FILE);
    }
    args.push(watchUrl);

    try {
      const { stdout } = await execFileAsync(getYtDlpPath(), args, { timeout: 25000 });
      const urls = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.startsWith('http'));
      if (urls.length === 0) return null;

      const result = {
        videoUrl: urls[0],
        audioUrl: urls[1] || null,
        expiresAt: Math.min(
          parseUrlExpiryMs(urls[0]),
          urls[1] ? parseUrlExpiryMs(urls[1]) : Infinity
        ),
      };

      // Cap cache at 200 entries
      if (resolvedHlsCache.size >= 200) {
        const oldestKey = resolvedHlsCache.keys().next().value;
        resolvedHlsCache.delete(oldestKey);
      }
      resolvedHlsCache.set(cacheKey, result);
      return { videoUrl: result.videoUrl, audioUrl: result.audioUrl };
    } catch (err) {
      const msg = String(err.stderr || err.message || '');
      if (/confirm you.*not a bot/i.test(msg)) {
        throw new Error('YouTube bot check triggered — wait a minute or configure YT_COOKIES_FILE');
      }
      if (/Video unavailable|Private video|Sign in to confirm your age/i.test(msg)) {
        throw new Error(msg.split(/\r?\n/).find((l) => /ERROR:/i.test(l)) || 'YouTube video unavailable');
      }
      // No m3u8_native format available for this video — caller can fall back to yt-dlp pipe
      return null;
    } finally {
      inFlightHlsResolves.delete(cacheKey);
    }
  })();

  inFlightHlsResolves.set(cacheKey, work);
  return work;
}

export async function resolveYoutubeStream(videoIdOrUrl, quality = '720p', { preferMuxed = false } = {}) {
  const videoId = extractYoutubeId(videoIdOrUrl) || videoIdOrUrl;
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  const height = quality === '1080p' ? 1080 : quality === '480p' ? 480 : 720;

  if (await hasYtDlp()) {
    const formatSelector = preferMuxed
      ? `best[height<=${height}][ext=mp4]/best[height<=${height}]/best`
      : `bestvideo[height<=${height}][vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`;
    const args = ['--js-runtimes', 'node', '-f', formatSelector, '-g', '--no-warnings', '--no-playlist'];
    if (process.env.YT_COOKIES_FILE) {
      args.push('--cookies', process.env.YT_COOKIES_FILE);
    }
    args.push(watchUrl);

    const { stdout } = await execFileAsync(getYtDlpPath(), args, { timeout: 25000 });
    const urls = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (urls.length === 1) return { videoUrl: urls[0], audioUrl: null };
    if (urls.length >= 2) return { videoUrl: urls[0], audioUrl: urls[1] };
  }

  const yt = await getPublicInnertube();
  const info = await yt.getBasicInfo(videoId);
  const streamingData = info.streaming_data;
  if (!streamingData) throw new Error('YouTube did not return streaming data.');
  if (streamingData.hls_manifest_url) {
    return { videoUrl: streamingData.hls_manifest_url, audioUrl: null, isLive: true };
  }
  const muxed = (streamingData.formats || [])
    .filter((f) => f.has_video && f.has_audio)
    .sort((a, b) => (b.height || 0) - (a.height || 0));
  const pickedMuxed = muxed.find((f) => (f.height || 0) <= height) || muxed[0];
  if (pickedMuxed) {
    const url = pickedMuxed.url || pickedMuxed.decipher(yt.session.player);
    if (url) return { videoUrl: url, audioUrl: null };
  }
  throw new Error('No playable YouTube stream found');
}

// Native ("Park Only") <video> proxy for YouTube
router.get('/stream/:videoId', async (req, res) => {
  try {
    const videoId = extractYoutubeId(req.params.videoId) || req.params.videoId;
    const quality = req.query.quality || '720p';
    const height = quality === '1080p' ? 1080 : quality === '480p' ? 480 : 720;

    if (await hasYtDlp()) {
      const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
      const args = [
        '--js-runtimes',
        'node',
        '--cache-dir',
        path.join(DATA_DIR, 'yt-dlp-cache'),
        '--no-warnings',
        '--no-progress',
        '--no-playlist',
        '-f',
        `best[height<=${height}][ext=mp4]/best[height<=${height}]/best`,
        '-o',
        '-',
      ];
      if (process.env.YT_COOKIES_FILE) {
        args.push('--cookies', process.env.YT_COOKIES_FILE);
      }
      args.push(watchUrl);

      res.setHeader('Content-Type', 'video/mp4');
      const proc = spawn(getYtDlpPath(), args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      req.on('close', () => {
        if (proc.pid && proc.exitCode === null) {
          try {
            process.kill(-proc.pid, 'SIGKILL');
          } catch {
            try {
              process.kill(proc.pid, 'SIGKILL');
            } catch {}
          }
        }
      });
      proc.stdout.pipe(res);
      proc.on('close', () => {
        if (!res.writableEnded) res.end();
      });
      return;
    }

    const { videoUrl } = await resolveYoutubeStream(videoId, quality, { preferMuxed: true });
    const headers = {};
    if (req.headers.range) headers.Range = req.headers.range;
    const upstream = await fetch(videoUrl, { headers });
    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (!upstream.body) return res.end();
    const reader = upstream.body.getReader();
    req.on('close', () => reader.cancel().catch(() => {}));
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve));
      }
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: err.message });
    else res.end();
  }
});

export default router;
