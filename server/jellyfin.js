import express from 'express';

const router = express.Router();

const CLIENT_NAME = 'TeslaMedia';
const CLIENT_VERSION = '1.0.0';
const DEVICE_NAME = 'Tesla Browser';
const DEVICE_ID = 'tesla-media-web-client';

function buildAuthHeader(token) {
  let header = `MediaBrowser Client="${CLIENT_NAME}", Device="${DEVICE_NAME}", DeviceId="${DEVICE_ID}", Version="${CLIENT_VERSION}"`;
  if (token) {
    header += `, Token="${token}"`;
  }
  return header;
}

function stripServerPath(url) {
  if (!url) return '';
  return url.trim().split('#')[0].replace(/\/web(\/.*)?$/i, '').replace(/\/+$/, '');
}

function normalizeServerUrl(url) {
  const clean = stripServerPath(url);
  if (!clean) return '';
  if (!/^https?:\/\//i.test(clean)) {
    return `https://${clean}`;
  }
  return clean;
}

/**
 * If the user omitted http:// or https://, try https:// first and
 * automatically fall back to http:// if https fails.
 */
async function resolveWorkingServerUrl(rawUrl) {
  const clean = stripServerPath(rawUrl);
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;

  const httpsUrl = `https://${clean}`;
  const httpUrl = `http://${clean}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`${httpsUrl}/System/Info/Public`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) return httpsUrl;
  } catch {
    // Fall back to http://
  }
  return httpUrl;
}

function getJfContext(req) {
  const serverUrl = normalizeServerUrl(
    req.headers['x-jf-server'] || req.query.serverUrl || req.body?.serverUrl
  );
  const token = req.headers['x-jf-token'] || req.query.token || req.body?.token;
  const userId = req.headers['x-jf-userid'] || req.query.userId || req.body?.userId;
  return { serverUrl, token, userId };
}

async function jfFetch(serverUrl, path, { token, method = 'GET', body } = {}) {
  const base = normalizeServerUrl(serverUrl);
  if (!base) {
    const err = new Error('Missing Jellyfin serverUrl');
    err.status = 400;
    throw err;
  }
  const url = `${base}${path}`;
  const authHeader = buildAuthHeader(token);
  const headers = {
    Authorization: authHeader,
    'X-Emby-Authorization': authHeader,
    Accept: 'application/json',
  };
  if (token) {
    headers['X-Emby-Token'] = token;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    console.error(`[jellyfin] ${method} ${url} -> ${res.status}: ${text.slice(0, 300)}`);
    const err = new Error(`Jellyfin API ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    return res.json();
  }
  return res.text();
}

// Test server connectivity & public info
router.post('/info', async (req, res) => {
  try {
    const serverUrl = await resolveWorkingServerUrl(req.body?.serverUrl);
    if (!serverUrl) return res.status(400).json({ error: 'serverUrl is required' });
    const info = await jfFetch(serverUrl, '/System/Info/Public');
    let quickConnectEnabled = false;
    try {
      const qc = await jfFetch(serverUrl, '/QuickConnect/Enabled');
      quickConnectEnabled = qc === true || qc === 'true';
    } catch {
      quickConnectEnabled = false;
    }
    res.json({ ...info, serverUrl, quickConnectEnabled });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Username + password authentication
router.post('/auth/login', async (req, res) => {
  try {
    const { serverUrl: rawUrl, username, password } = req.body || {};
    const serverUrl = await resolveWorkingServerUrl(rawUrl);
    if (!serverUrl || !username) {
      return res.status(400).json({ error: 'serverUrl and username are required' });
    }
    const data = await jfFetch(serverUrl, '/Users/AuthenticateByName', {
      method: 'POST',
      body: { Username: username, Pw: password || '' },
    });
    res.json({
      serverUrl,
      accessToken: data.AccessToken,
      userId: data.User?.Id,
      username: data.User?.Name,
      serverId: data.ServerId,
    });
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
  }
});

// Quick Connect: initiate (POST on Jellyfin 10.9+, GET fallback on 10.8)
router.post('/auth/quickconnect/initiate', async (req, res) => {
  try {
    const serverUrl = await resolveWorkingServerUrl(req.body?.serverUrl);
    if (!serverUrl) return res.status(400).json({ error: 'serverUrl is required' });
    let data;
    try {
      data = await jfFetch(serverUrl, '/QuickConnect/Initiate', { method: 'POST' });
    } catch (err) {
      if (err.status === 405 || err.status === 400) {
        data = await jfFetch(serverUrl, '/QuickConnect/Initiate', { method: 'GET' });
      } else {
        throw err;
      }
    }
    res.json({
      code: data.Code,
      secret: data.Secret,
      serverUrl,
    });
  } catch (err) {
    const hint =
      err.status === 401 || err.status === 400
        ? ' (Make sure Quick Connect is enabled in Jellyfin Dashboard → General, or use Username & Password)'
        : '';
    res.status(err.status || 502).json({ error: `${err.message}${hint}` });
  }
});

// Quick Connect: poll & exchange
router.post('/auth/quickconnect/poll', async (req, res) => {
  try {
    const { serverUrl: rawUrl, secret } = req.body || {};
    const serverUrl = normalizeServerUrl(rawUrl);
    if (!serverUrl || !secret) {
      return res.status(400).json({ error: 'serverUrl and secret are required' });
    }
    const status = await jfFetch(
      serverUrl,
      `/QuickConnect/Connect?secret=${encodeURIComponent(secret)}`
    );
    if (!status.Authenticated) {
      return res.json({ authenticated: false });
    }
    const auth = await jfFetch(serverUrl, '/Users/AuthenticateWithQuickConnect', {
      method: 'POST',
      body: { Secret: secret },
    });
    res.json({
      authenticated: true,
      serverUrl,
      accessToken: auth.AccessToken,
      userId: auth.User?.Id,
      username: auth.User?.Name,
      serverId: auth.ServerId,
    });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// All user libraries / views (Movies, Shows, Music, Playlists, Live TV, Home Videos, etc.)
router.get('/views', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const data = await jfFetch(serverUrl, `/Users/${userId}/Views`, { token });
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Continue Watching
router.get('/resume', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const limit = req.query.limit || 20;
    const fields = 'PrimaryImageAspectRatio,BasicSyncInfo,Overview,RunTimeTicks,MediaSources,SeriesName,ParentIndexNumber,IndexNumber';
    const data = await jfFetch(
      serverUrl,
      `/Users/${userId}/Items/Resume?Limit=${limit}&Recursive=true&Fields=${fields}&EnableImageTypes=Primary,Backdrop,Thumb`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Next Up episodes
router.get('/nextup', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const limit = req.query.limit || 20;
    const fields = 'PrimaryImageAspectRatio,Overview,RunTimeTicks,MediaSources,SeriesName,ParentIndexNumber,IndexNumber';
    const data = await jfFetch(
      serverUrl,
      `/Shows/NextUp?UserId=${userId}&Limit=${limit}&Fields=${fields}&EnableImageTypes=Primary,Backdrop,Thumb`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Latest items across all libraries
router.get('/latest', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const limit = req.query.limit || 24;
    const parentId = req.query.parentId ? `&ParentId=${encodeURIComponent(req.query.parentId)}` : '';
    const fields = 'PrimaryImageAspectRatio,Overview,RunTimeTicks,MediaSources,ChildCount';
    const data = await jfFetch(
      serverUrl,
      `/Users/${userId}/Items/Latest?Limit=${limit}&Fields=${fields}${parentId}`,
      { token }
    );
    res.json({ Items: Array.isArray(data) ? data : [] });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// All Playlists
router.get('/playlists', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const fields = 'PrimaryImageAspectRatio,BasicSyncInfo,ChildCount,RecursiveItemCount,Overview,MediaType,RunTimeTicks';
    const data = await jfFetch(
      serverUrl,
      `/Users/${userId}/Items?IncludeItemTypes=Playlist&Recursive=true&SortBy=SortName&SortOrder=Ascending&Fields=${fields}`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Items inside a specific Playlist (preserves exact playlist order!)
router.get('/playlists/:playlistId/items', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const { playlistId } = req.params;
    const fields = 'PrimaryImageAspectRatio,RunTimeTicks,Overview,SeriesName,ParentIndexNumber,IndexNumber,Album,Artists,MediaSources,MediaType,ChannelId';
    const data = await jfFetch(
      serverUrl,
      `/Playlists/${encodeURIComponent(playlistId)}/Items?UserId=${encodeURIComponent(userId)}&Fields=${fields}`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// General library / folder / search / favorites / collections query
router.get('/items', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const params = new URLSearchParams();
    const allowed = [
      'parentId',
      'includeItemTypes',
      'excludeItemTypes',
      'recursive',
      'searchTerm',
      'filters',
      'sortBy',
      'sortOrder',
      'startIndex',
      'limit',
      'albumIds',
      'artistIds',
      'genres',
      'mediaTypes',
    ];
    for (const key of allowed) {
      if (req.query[key] !== undefined && req.query[key] !== '') {
        const jfKey = key.charAt(0).toUpperCase() + key.slice(1);
        params.set(jfKey, req.query[key]);
      }
    }
    params.set(
      'Fields',
      'PrimaryImageAspectRatio,BasicSyncInfo,Overview,RunTimeTicks,MediaSources,ChildCount,RecursiveItemCount,SeriesName,ParentIndexNumber,IndexNumber,Album,Artists,MediaType,CollectionType,ProductionYear'
    );
    params.set('EnableImageTypes', 'Primary,Backdrop,Thumb,Logo');
    if (!params.has('Limit')) params.set('Limit', '100');

    const data = await jfFetch(
      serverUrl,
      `/Users/${userId}/Items?${params.toString()}`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Single item full metadata
router.get('/items/:itemId', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const data = await jfFetch(
      serverUrl,
      `/Users/${userId}/Items/${encodeURIComponent(req.params.itemId)}`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// TV Series Seasons
router.get('/shows/:seriesId/seasons', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const data = await jfFetch(
      serverUrl,
      `/Shows/${encodeURIComponent(req.params.seriesId)}/Seasons?UserId=${encodeURIComponent(userId)}&Fields=PrimaryImageAspectRatio,Overview,ChildCount`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// TV Series Episodes
router.get('/shows/:seriesId/episodes', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const seasonParam = req.query.seasonId
      ? `&SeasonId=${encodeURIComponent(req.query.seasonId)}`
      : '';
    const data = await jfFetch(
      serverUrl,
      `/Shows/${encodeURIComponent(req.params.seriesId)}/Episodes?UserId=${encodeURIComponent(userId)}${seasonParam}&Fields=PrimaryImageAspectRatio,Overview,RunTimeTicks,MediaSources,SeriesName,ParentIndexNumber,IndexNumber`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Live TV Channels
router.get('/livetv/channels', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const data = await jfFetch(
      serverUrl,
      `/LiveTv/Channels?UserId=${encodeURIComponent(userId)}&EnableImages=true&AddCurrentProgram=true`,
      { token }
    );
    res.json(data);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Toggle favorite
router.post('/favorite/:itemId', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const isFavorite = req.body?.isFavorite === true;
    const data = await jfFetch(
      serverUrl,
      `/Users/${userId}/FavoriteItems/${encodeURIComponent(req.params.itemId)}`,
      { token, method: isFavorite ? 'POST' : 'DELETE' }
    );
    res.json(data || { ok: true });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Toggle watched / played status
router.post('/played/:itemId', async (req, res) => {
  try {
    const { serverUrl, token, userId } = getJfContext(req);
    const played = req.body?.played !== false;
    const data = await jfFetch(
      serverUrl,
      `/Users/${encodeURIComponent(userId)}/PlayedItems/${encodeURIComponent(req.params.itemId)}`,
      { token, method: played ? 'POST' : 'DELETE' }
    );
    res.json(data || { Played: played });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// Report playback progress back to Jellyfin
router.post('/progress', async (req, res) => {
  try {
    const { serverUrl, token } = getJfContext(req);
    const {
      event = 'progress',
      itemId,
      mediaSourceId,
      playSessionId,
      positionSeconds = 0,
      isPaused = false,
    } = req.body || {};
    if (!itemId) return res.status(400).json({ error: 'itemId is required' });

    const positionTicks = Math.floor(Number(positionSeconds) * 10_000_000);
    const payload = {
      ItemId: itemId,
      MediaSourceId: mediaSourceId || itemId,
      PlaySessionId: playSessionId || `teslamedia-${itemId}`,
      PositionTicks: positionTicks,
      IsPaused: Boolean(isPaused),
      CanSeek: true,
      PlayMethod: 'DirectStream',
    };

    const endpoint =
      event === 'start'
        ? '/Sessions/Playing'
        : event === 'stop'
          ? '/Sessions/Playing/Stopped'
          : '/Sessions/Playing/Progress';

    await jfFetch(serverUrl, endpoint, { token, method: 'POST', body: payload });
    res.json({ ok: true });
  } catch (err) {
    // Non-fatal
    res.status(200).json({ ok: false, warning: err.message });
  }
});

// Image proxy (avoids CORS & mixed content in Tesla browser)
router.get('/image/:itemId/:imageType', async (req, res) => {
  try {
    const { serverUrl, token } = getJfContext(req);
    if (!serverUrl) return res.status(400).end();
    const { itemId, imageType } = req.params;
    const maxWidth = req.query.maxWidth || 480;
    const tag = req.query.tag ? `&tag=${encodeURIComponent(req.query.tag)}` : '';
    const url = `${serverUrl}/Items/${encodeURIComponent(itemId)}/Images/${encodeURIComponent(imageType)}?maxWidth=${maxWidth}&quality=85${tag}`;

    const upstream = await fetch(url, {
      headers: token
        ? {
            Authorization: buildAuthHeader(token),
            'X-Emby-Authorization': buildAuthHeader(token),
            'X-Emby-Token': token,
          }
        : {},
    });
    if (!upstream.ok) {
      return res.status(upstream.status).end();
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.send(buf);
  } catch {
    res.status(502).end();
  }
});

// Direct stream proxy for Native ("Park Only") <video> / <audio> mode
router.get('/stream/:itemId', async (req, res) => {
  try {
    const { serverUrl, token } = getJfContext(req);
    const { itemId } = req.params;
    const mediaType = req.query.mediaType || 'Video';
    const streamUrl = buildJellyfinStreamUrl({
      serverUrl,
      token,
      itemId,
      mediaSourceId: req.query.mediaSourceId,
      mediaType,
      forNative: true,
      quality: req.query.quality || '720p',
      audioStreamIndex: req.query.audioStreamIndex,
      subtitleStreamIndex: req.query.subtitleStreamIndex,
    });

    const headers = token
      ? {
          Authorization: buildAuthHeader(token),
          'X-Emby-Authorization': buildAuthHeader(token),
          'X-Emby-Token': token,
        }
      : {};
    if (req.headers.range) headers.Range = req.headers.range;

    const upstream = await fetch(streamUrl, { headers });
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
    if (!res.headersSent) {
      res.status(502).json({ error: err.message });
    } else {
      res.end();
    }
  }
});

export function buildJellyfinStreamUrl({
  serverUrl,
  token,
  itemId,
  mediaSourceId,
  mediaType = 'Video',
  forNative = false,
  isLive = false,
  quality = '1080p',
  audioStreamIndex,
  subtitleStreamIndex,
}) {
  const base = normalizeServerUrl(serverUrl);
  const params = new URLSearchParams();
  params.set('api_key', token);
  if (mediaSourceId) params.set('mediaSourceId', mediaSourceId);

  if (mediaType === 'Audio') {
    params.set('static', 'true');
    return `${base}/Audio/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
  }

  const hasSub =
    subtitleStreamIndex !== undefined &&
    subtitleStreamIndex !== '' &&
    subtitleStreamIndex !== null &&
    Number(subtitleStreamIndex) >= 0;
  const hasCustomAudio =
    audioStreamIndex !== undefined &&
    audioStreamIndex !== '' &&
    audioStreamIndex !== null;

  // For Canvas mode without Live TV or custom subtitle burn-in:
  // fetch the static file directly so Jellyfin does ZERO transcoding (no double-transcode stutter!)
  // and our own FFmpeg handles instant HTTP Range seeking (-ss) AND direct audio track selection (-map 0:<idx>).
  if (!forNative && !isLive && !hasSub) {
    params.set('static', 'true');
    return `${base}/Videos/${encodeURIComponent(itemId)}/stream?${params.toString()}`;
  }

  const maxWidth = quality === '1080p' ? '1920' : quality === '480p' ? '854' : '1280';
  const videoBitrate =
    quality === '1080p' ? '6000000' : quality === '480p' ? '2000000' : '3500000';

  params.set('DeviceId', DEVICE_ID);
  params.set('VideoCodec', 'h264');
  params.set('AudioCodec', 'aac');
  params.set('TranscodingMaxAudioChannels', '2');
  params.set('MaxWidth', maxWidth);
  params.set('VideoBitrate', videoBitrate);
  if (hasCustomAudio) {
    params.set('AudioStreamIndex', String(audioStreamIndex));
  }
  if (hasSub) {
    params.set('SubtitleStreamIndex', String(subtitleStreamIndex));
    params.set('SubtitleMethod', 'Encode');
  }

  if (forNative) {
    return `${base}/Videos/${encodeURIComponent(itemId)}/stream.mp4?${params.toString()}`;
  }

  // Use Jellyfin HLS (main.m3u8) when transcoding subtitles/audio so FFmpeg -ss seeks instantly by segment
  params.set('SegmentContainer', 'ts');
  params.set('MinSegments', '1');
  params.set('BreakOnNonKeyFrames', 'true');
  return `${base}/Videos/${encodeURIComponent(itemId)}/main.m3u8?${params.toString()}`;
}

export default router;
