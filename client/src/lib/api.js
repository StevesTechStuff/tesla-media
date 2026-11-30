const STORAGE_KEYS = {
  JF_AUTH: 'teslamedia_jf_auth',
  SETTINGS: 'teslamedia_settings',
  YT_HISTORY: 'teslamedia_yt_history',
  YT_FAVORITES: 'teslamedia_yt_favorites',
  YT_PROGRESS: 'teslamedia_yt_progress',
  YT_SESSION: 'teslamedia_yt_session_id',
};

export function getYtProgress(videoId) {
  if (!videoId) return 0;
  try {
    const map = JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_PROGRESS) || '{}');
    return Number(map[videoId]?.seconds || 0);
  } catch {
    return 0;
  }
}

export function saveYtProgress(videoId, seconds, duration = 0) {
  if (!videoId) return;
  try {
    const map = JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_PROGRESS) || '{}');
    const sec = Math.floor(Number(seconds) || 0);
    // Clear saved position if watched >= 92% or under 10s
    if (sec < 10 || (duration > 0 && sec / duration >= 0.92)) {
      delete map[videoId];
    } else {
      map[videoId] = { seconds: sec, updatedAt: Date.now() };
      // Keep at most 100 entries
      const keys = Object.keys(map);
      if (keys.length > 100) {
        keys
          .sort((a, b) => (map[a].updatedAt || 0) - (map[b].updatedAt || 0))
          .slice(0, keys.length - 100)
          .forEach((k) => delete map[k]);
      }
    }
    localStorage.setItem(STORAGE_KEYS.YT_PROGRESS, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export function getYtSessionId() {
  try {
    let id = localStorage.getItem(STORAGE_KEYS.YT_SESSION);
    if (!id) {
      id =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      localStorage.setItem(STORAGE_KEYS.YT_SESSION, id);
    }
    return id;
  } catch {
    return 'anonymous';
  }
}

export function ytHeaders() {
  return { 'x-yt-session': getYtSessionId() };
}

export function loadJellyfinAuth() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.JF_AUTH);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveJellyfinAuth(auth) {
  if (!auth) {
    localStorage.removeItem(STORAGE_KEYS.JF_AUTH);
  } else {
    localStorage.setItem(STORAGE_KEYS.JF_AUTH, JSON.stringify(auth));
  }
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.SETTINGS);
    return {
      playerMode: 'canvas', // 'canvas' (Any Gear) | 'native' (Park Only)
      canvasCodec: 'auto',  // 'auto' (WebCodecs H.264 if supported, else JSMpeg) | 'h264' | 'mpeg1'
      quality: '1080p',     // '480p' | '720p' | '1080p'
      autoPlayNext: true,
      ...(raw ? JSON.parse(raw) : {}),
    };
  } catch {
    return { playerMode: 'canvas', canvasCodec: 'auto', quality: '1080p', autoPlayNext: true };
  }
}

export function saveSettings(settings) {
  localStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(settings));
}

export function loadYtHistory() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_HISTORY) || '[]');
  } catch {
    return [];
  }
}

export function pushYtHistory(video) {
  const list = loadYtHistory().filter((v) => v.id !== video.id);
  list.unshift({ ...video, watchedAt: Date.now() });
  localStorage.setItem(STORAGE_KEYS.YT_HISTORY, JSON.stringify(list.slice(0, 40)));
}

export function loadYtFavorites() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.YT_FAVORITES) || '[]');
  } catch {
    return [];
  }
}

export function toggleYtFavorite(video) {
  const list = loadYtFavorites();
  const exists = list.some((v) => v.id === video.id);
  const next = exists ? list.filter((v) => v.id !== video.id) : [video, ...list];
  localStorage.setItem(STORAGE_KEYS.YT_FAVORITES, JSON.stringify(next));
  return next;
}

// Generic API helper
async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export function jfHeaders(auth) {
  if (!auth) return {};
  return {
    'x-jf-server': auth.serverUrl,
    'x-jf-token': auth.accessToken,
    'x-jf-userid': auth.userId,
  };
}

export const api = {
  health: () => apiJson('/api/health'),

  // Jellyfin Auth
  jfInfo: (serverUrl) =>
    apiJson('/api/jellyfin/info', { method: 'POST', body: JSON.stringify({ serverUrl }) }),
  jfLogin: (serverUrl, username, password) =>
    apiJson('/api/jellyfin/auth/login', {
      method: 'POST',
      body: JSON.stringify({ serverUrl, username, password }),
    }),
  jfQuickConnectInit: (serverUrl) =>
    apiJson('/api/jellyfin/auth/quickconnect/initiate', {
      method: 'POST',
      body: JSON.stringify({ serverUrl }),
    }),
  jfQuickConnectPoll: (serverUrl, secret) =>
    apiJson('/api/jellyfin/auth/quickconnect/poll', {
      method: 'POST',
      body: JSON.stringify({ serverUrl, secret }),
    }),

  // Jellyfin Libraries & Content
  jfViews: (auth) => apiJson('/api/jellyfin/views', { headers: jfHeaders(auth) }),
  jfResume: (auth) => apiJson('/api/jellyfin/resume', { headers: jfHeaders(auth) }),
  jfNextUp: (auth) => apiJson('/api/jellyfin/nextup', { headers: jfHeaders(auth) }),
  jfLatest: (auth, parentId) =>
    apiJson(`/api/jellyfin/latest${parentId ? `?parentId=${encodeURIComponent(parentId)}` : ''}`, {
      headers: jfHeaders(auth),
    }),
  jfPlaylists: (auth) => apiJson('/api/jellyfin/playlists', { headers: jfHeaders(auth) }),
  jfPlaylistItems: (auth, playlistId) =>
    apiJson(`/api/jellyfin/playlists/${encodeURIComponent(playlistId)}/items`, {
      headers: jfHeaders(auth),
    }),
  jfItems: (auth, params = {}) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    });
    return apiJson(`/api/jellyfin/items?${qs.toString()}`, { headers: jfHeaders(auth) });
  },
  jfItem: (auth, itemId) =>
    apiJson(`/api/jellyfin/items/${encodeURIComponent(itemId)}`, { headers: jfHeaders(auth) }),
  jfSeasons: (auth, seriesId) =>
    apiJson(`/api/jellyfin/shows/${encodeURIComponent(seriesId)}/seasons`, {
      headers: jfHeaders(auth),
    }),
  jfEpisodes: (auth, seriesId, seasonId) =>
    apiJson(
      `/api/jellyfin/shows/${encodeURIComponent(seriesId)}/episodes${seasonId ? `?seasonId=${encodeURIComponent(seasonId)}` : ''}`,
      { headers: jfHeaders(auth) }
    ),
  jfLiveTvChannels: (auth) =>
    apiJson('/api/jellyfin/livetv/channels', { headers: jfHeaders(auth) }),
  jfToggleFavorite: (auth, itemId, isFavorite) =>
    apiJson(`/api/jellyfin/favorite/${encodeURIComponent(itemId)}`, {
      method: 'POST',
      headers: jfHeaders(auth),
      body: JSON.stringify({ isFavorite }),
    }),
  jfSetPlayed: (auth, itemId, played) =>
    apiJson(`/api/jellyfin/played/${encodeURIComponent(itemId)}`, {
      method: 'POST',
      headers: jfHeaders(auth),
      body: JSON.stringify({ played }),
    }),
  jfProgress: (auth, payload) =>
    apiJson('/api/jellyfin/progress', {
      method: 'POST',
      headers: jfHeaders(auth),
      body: JSON.stringify(payload),
    }).catch(() => {}),

  // YouTube (per-browser isolated session via x-yt-session header)
  ytAuthStatus: () => apiJson('/api/youtube/auth/status', { headers: ytHeaders() }),
  ytAuthStart: () => apiJson('/api/youtube/auth/start', { method: 'POST', headers: ytHeaders() }),
  ytAuthSignOut: () => apiJson('/api/youtube/auth/signout', { method: 'POST', headers: ytHeaders() }),
  ytFeedHome: () => apiJson('/api/youtube/feed/home', { headers: ytHeaders() }),
  ytFeedSubscriptions: () => apiJson('/api/youtube/feed/subscriptions', { headers: ytHeaders() }),
  ytFeedHistory: () => apiJson('/api/youtube/feed/history', { headers: ytHeaders() }),
  ytFeedPlaylists: () => apiJson('/api/youtube/feed/playlists', { headers: ytHeaders() }),
  ytSearch: (q) => apiJson(`/api/youtube/search?q=${encodeURIComponent(q)}`, { headers: ytHeaders() }),
  ytPlaylist: (listId) => apiJson(`/api/youtube/playlist/${encodeURIComponent(listId)}`, { headers: ytHeaders() }),
  ytResolve: (url) => apiJson(`/api/youtube/resolve?url=${encodeURIComponent(url)}`, { headers: ytHeaders() }),
};

export function jfImageUrl(auth, itemId, imageType = 'Primary', maxWidth = 420) {
  if (!auth || !itemId) return '';
  const qs = new URLSearchParams({
    serverUrl: auth.serverUrl,
    token: auth.accessToken,
    maxWidth: String(maxWidth),
  });
  return `/api/jellyfin/image/${encodeURIComponent(itemId)}/${encodeURIComponent(imageType)}?${qs.toString()}`;
}

export function buildWsStreamUrl({
  item,
  auth,
  start = 0,
  quality = '1080p',
  codec = 'mpeg1',
  speed = 1,
  audioStreamIndex = null,
  subtitleStreamIndex = null,
}) {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = `${proto}//${window.location.host}/ws/stream`;
  const qs = new URLSearchParams({
    source: item.source,
    start: String(Math.floor(start)),
    quality,
    codec,
  });
  if (speed && speed !== 1 && !item.isLive) qs.set('speed', String(speed));
  if (item.isLive) qs.set('live', '1');
  if (item.mediaType) qs.set('mediaType', item.mediaType);

  if (item.source === 'jellyfin') {
    qs.set('serverUrl', auth.serverUrl);
    qs.set('token', auth.accessToken);
    qs.set('itemId', item.id);
    if (item.mediaSourceId) qs.set('mediaSourceId', item.mediaSourceId);
    if (audioStreamIndex !== null && audioStreamIndex !== undefined) {
      qs.set('audioStreamIndex', String(audioStreamIndex));
    }
    if (subtitleStreamIndex !== null && subtitleStreamIndex !== undefined && subtitleStreamIndex >= 0) {
      qs.set('subtitleStreamIndex', String(subtitleStreamIndex));
    }
  } else if (item.source === 'youtube') {
    qs.set('videoId', item.id);
  }
  return `${base}?${qs.toString()}`;
}

export function buildNativeStreamUrl({
  item,
  auth,
  quality = '720p',
  audioStreamIndex = null,
  subtitleStreamIndex = null,
}) {
  if (item.source === 'jellyfin') {
    const qs = new URLSearchParams({
      serverUrl: auth.serverUrl,
      token: auth.accessToken,
      mediaType: item.mediaType || 'Video',
      quality,
    });
    if (item.mediaSourceId) qs.set('mediaSourceId', item.mediaSourceId);
    if (audioStreamIndex !== null && audioStreamIndex !== undefined) {
      qs.set('audioStreamIndex', String(audioStreamIndex));
    }
    if (subtitleStreamIndex !== null && subtitleStreamIndex !== undefined && subtitleStreamIndex >= 0) {
      qs.set('subtitleStreamIndex', String(subtitleStreamIndex));
    }
    return `/api/jellyfin/stream/${encodeURIComponent(item.id)}?${qs.toString()}`;
  }
  return `/api/youtube/stream/${encodeURIComponent(item.id)}?quality=${encodeURIComponent(quality)}`;
}

export function formatDuration(seconds) {
  if (!seconds || !Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function ticksToSeconds(ticks) {
  return ticks ? Math.floor(ticks / 10_000_000) : 0;
}
