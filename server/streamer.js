import { spawn } from 'node:child_process';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { buildJellyfinStreamUrl } from './jellyfin.js';
import {
  extractYoutubeId,
  getYtDlpPath,
  hasYtDlp,
  invalidateYoutubeStreamCache,
  resolveYoutubeHlsUrls,
  resolveYoutubeStream,
} from './youtube.js';

const YTDLP_CACHE_DIR = path.join(process.env.DATA_DIR || '/tmp', 'yt-dlp-cache');
const MAX_STREAMS = Math.max(1, Number(process.env.MAX_STREAMS || 10));
const MAX_STREAMS_PER_IP = Math.max(1, Number(process.env.MAX_STREAMS_PER_IP || 2));

const activeStreams = new Set();
const streamsByIp = new Map();

export function getActiveStreamCount() {
  return activeStreams.size;
}

function getClientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

const MPEG1_PROFILES = {
  '480p': { height: 480, vBitrate: '1000k', maxRate: '1300k', bufSize: '800k', aBitrate: '128k', fps: 25 },
  '720p': { height: 720, vBitrate: '1800k', maxRate: '2200k', bufSize: '1200k', aBitrate: '160k', fps: 25 },
  '1080p': { height: 1080, vBitrate: '3000k', maxRate: '3800k', bufSize: '2000k', aBitrate: '192k', fps: 25 },
};

// H.264 uses roughly half the cellular bandwidth of MPEG-1 at higher visual quality
const H264_PROFILES = {
  '480p': { height: 480, vBitrate: '550k', maxRate: '750k', bufSize: '750k', aBitrate: '96k', fps: 30 },
  '720p': { height: 720, vBitrate: '1100k', maxRate: '1450k', bufSize: '1450k', aBitrate: '96k', fps: 30 },
  '1080p': { height: 1080, vBitrate: '1800k', maxRate: '2400k', bufSize: '2400k', aBitrate: '96k', fps: 30 },
};

function makePacket(type, flags, ptsMs, payload) {
  const out = Buffer.allocUnsafe(6 + payload.length);
  out[0] = type; // 1 = H.264 video access unit, 2 = ADTS AAC audio frame
  out[1] = flags; // 1 = keyframe
  out.writeUInt32BE(ptsMs >>> 0, 2);
  payload.copy(out, 6);
  return out;
}

/**
 * Finds the next Annex-B start code (00 00 00 01 or 00 00 01) starting at `from`.
 * Returns { pos, len } or null.
 */
function findStartCode(buf, from) {
  for (let i = from; i <= buf.length - 3; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return { pos: i, len: 3 };
      if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) {
        return { pos: i, len: 4 };
      }
    }
  }
  return null;
}

/**
 * Splits raw H.264 Annex-B byte stream (handling both 3-byte and 4-byte start codes)
 * into complete Access Units (SPS+PPS+IDR or P-slice).
 */
function createH264Splitter(fps, onFrame) {
  let buf = Buffer.alloc(0);
  let pendingHeaders = [];
  let frameIndex = 0;

  const emitNal = (nal, scLen) => {
    if (nal.length <= scLen) return;
    const nalType = nal[scLen] & 0x1f;
    // Normalize to 4-byte start code for clean WebCodecs Annex-B input
    const normalized =
      scLen === 4 ? nal : Buffer.concat([Buffer.from([0x00]), nal]);

    if (nalType === 7 || nalType === 8) {
      // SPS / PPS — attach to the upcoming IDR frame
      pendingHeaders.push(normalized);
      return;
    }
    if (nalType === 5) {
      // IDR keyframe
      const au = pendingHeaders.length ? Buffer.concat([...pendingHeaders, normalized]) : normalized;
      pendingHeaders = [];
      const ptsMs = Math.round((frameIndex++ * 1000) / fps);
      onFrame(au, true, ptsMs);
    } else if (nalType === 1) {
      // Non-IDR P-frame
      const ptsMs = Math.round((frameIndex++ * 1000) / fps);
      onFrame(normalized, false, ptsMs);
    }
  };

  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let cur = findStartCode(buf, 0);
    if (!cur) return;
    while (true) {
      const next = findStartCode(buf, cur.pos + cur.len);
      if (!next) break;
      emitNal(buf.subarray(cur.pos, next.pos), cur.len);
      cur = next;
    }
    buf = cur.pos > 0 ? buf.subarray(cur.pos) : buf;
  };
}

/**
 * Splits raw Ogg/Opus byte stream from FFmpeg into individual 20ms Opus audio packets,
 * skipping the initial OpusHead / OpusTags header packets.
 */
function createOggOpusSplitter(onPacket) {
  let buf = Buffer.alloc(0);
  let pending = [];
  let packetIndex = 0;

  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let offset = 0;

    while (offset + 27 <= buf.length) {
      // Sync to 'OggS' magic
      if (
        buf[offset] !== 0x4f ||
        buf[offset + 1] !== 0x67 ||
        buf[offset + 2] !== 0x67 ||
        buf[offset + 3] !== 0x53
      ) {
        const nextMagic = buf.indexOf('OggS', offset + 1);
        if (nextMagic === -1) {
          offset = Math.max(0, buf.length - 3);
          break;
        }
        offset = nextMagic;
        continue;
      }

      const numSegments = buf[offset + 26];
      const headerSize = 27 + numSegments;
      if (offset + headerSize > buf.length) break;

      let bodySize = 0;
      for (let i = 0; i < numSegments; i++) {
        bodySize += buf[offset + 27 + i];
      }
      const pageSize = headerSize + bodySize;
      if (offset + pageSize > buf.length) break;

      let bodyPos = offset + headerSize;
      for (let i = 0; i < numSegments; i++) {
        const segLen = buf[offset + 27 + i];
        if (segLen > 0) {
          pending.push(buf.subarray(bodyPos, bodyPos + segLen));
          bodyPos += segLen;
        }
        // Any segment < 255 bytes marks the end of the current Ogg packet
        if (segLen < 255) {
          const pkt = pending.length === 1 ? pending[0] : Buffer.concat(pending);
          pending = [];
          if (pkt.length > 0) {
            // Skip OpusHead and OpusTags header packets
            const isHeader =
              pkt.length >= 8 &&
              ((pkt[0] === 0x4f && pkt[1] === 0x70 && pkt[2] === 0x75 && pkt[3] === 0x73 &&
                pkt[4] === 0x48 && pkt[5] === 0x65 && pkt[6] === 0x61 && pkt[7] === 0x64) ||
               (pkt[0] === 0x4f && pkt[1] === 0x70 && pkt[2] === 0x75 && pkt[3] === 0x73 &&
                pkt[4] === 0x54 && pkt[5] === 0x61 && pkt[6] === 0x67 && pkt[7] === 0x73));
            if (!isHeader) {
              const ptsMs = packetIndex++ * 20;
              onPacket(pkt, ptsMs);
            }
          }
        }
      }

      offset += pageSize;
    }

    buf = offset > 0 ? buf.subarray(offset) : buf;
  };
}

export function attachStreamWebSocket(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/stream' });

  wss.on('connection', async (ws, req) => {
    const clientIp = getClientIp(req);

    // Enforce per-IP limit by closing the oldest stream from the same client
    let ipSet = streamsByIp.get(clientIp);
    if (!ipSet) {
      ipSet = new Set();
      streamsByIp.set(clientIp, ipSet);
    }
    while (ipSet.size >= MAX_STREAMS_PER_IP) {
      const oldest = ipSet.values().next().value;
      ipSet.delete(oldest);
      activeStreams.delete(oldest);
      try {
        oldest.close(1000, 'Replaced by newer stream');
      } catch {
        // ignore
      }
    }

    // Enforce global concurrent stream cap
    if (activeStreams.size >= MAX_STREAMS) {
      ws.close(1013, 'Server busy — max concurrent streams reached');
      return;
    }

    activeStreams.add(ws);
    ipSet.add(ws);

    let ffmpeg = null;
    let ytdlp = null;
    let closed = false;
    let isAlive = true;

    ws.on('pong', () => {
      isAlive = true;
    });

    // 30s WebSocket ping keeps paused streams alive behind Cloudflare Tunnel (100s idle timeout)
    // AND reaps orphaned/dead client connections after 60s without a pong
    const pingTimer = setInterval(() => {
      if (ws.readyState !== ws.OPEN) return;
      if (!isAlive) {
        console.warn(`[streamer] Terminating unresponsive stream from ${clientIp}`);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        cleanup();
        return;
      }
      isAlive = false;
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }, 30000);

    const signalGroup = (proc, sig) => {
      if (!proc || !proc.pid || proc.exitCode !== null) return;
      try {
        // Negative PID signals the entire process group (including yt-dlp's child ffmpeg!)
        process.kill(-proc.pid, sig);
      } catch {
        try {
          process.kill(proc.pid, sig);
        } catch {
          // already exited
        }
      }
    };

    const killProc = (proc) => {
      if (!proc || !proc.pid || proc.exitCode !== null) return;
      signalGroup(proc, 'SIGCONT');
      signalGroup(proc, 'SIGKILL');
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      activeStreams.delete(ws);
      const setForIp = streamsByIp.get(clientIp);
      if (setForIp) {
        setForIp.delete(ws);
        if (setForIp.size === 0) streamsByIp.delete(clientIp);
      }
      killProc(ytdlp);
      killProc(ffmpeg);
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);

    try {
      const urlObj = new URL(req.url, 'http://localhost');
      const source = urlObj.searchParams.get('source');
      const rawStart = Number(urlObj.searchParams.get('start') || 0);
      const start = Number.isFinite(rawStart) ? Math.max(0, rawStart) : 0;
      const quality = urlObj.searchParams.get('quality') || '1080p';
      const codec = urlObj.searchParams.get('codec') === 'h264' ? 'h264' : 'mpeg1';
      const isLive = urlObj.searchParams.get('live') === '1';
      const mediaType = urlObj.searchParams.get('mediaType') || 'Video';
      const rawSpeed = Number(urlObj.searchParams.get('speed') || 1);
      const speed = !isLive && [1, 1.25, 1.5, 2].includes(rawSpeed) ? rawSpeed : 1;
      // Use exact 1.0x (-re) pacing so client audio/video buffers never drift or trim-jump
      const paceArgs = isLive ? [] : speed === 1 ? ['-re'] : ['-readrate', String(speed)];
      console.log(`[stream] source=${source} codec=${codec} quality=${quality} start=${start} speed=${speed} live=${isLive}`);

      const useH264 = codec === 'h264' && mediaType !== 'Audio';
      const profile = useH264
        ? H264_PROFILES[quality] || H264_PROFILES['720p']
        : MPEG1_PROFILES[quality] || MPEG1_PROFILES['720p'];

      const args = [
        '-hide_banner',
        '-loglevel', 'warning',
        '-probesize', '3000000',
        '-analyzeduration', '3000000',
      ];
      let usePipeInput = false;
      let hasSeparateAudioInput = false;
      let directAudioStreamIndex = null;
      let resolvedYoutubeId = null;

      if (source === 'jellyfin') {
        const serverUrl = urlObj.searchParams.get('serverUrl');
        const token = urlObj.searchParams.get('token');
        const itemId = urlObj.searchParams.get('itemId');
        const mediaSourceId = urlObj.searchParams.get('mediaSourceId') || undefined;
        const audioStreamIndex = urlObj.searchParams.get('audioStreamIndex');
        const subtitleStreamIndex = urlObj.searchParams.get('subtitleStreamIndex');
        if (!serverUrl || !token || !itemId) {
          ws.close(1008, 'Missing Jellyfin stream parameters');
          return;
        }
        const hasSub =
          subtitleStreamIndex !== null &&
          subtitleStreamIndex !== '' &&
          Number(subtitleStreamIndex) >= 0;
        if (!isLive && !hasSub && audioStreamIndex !== null && audioStreamIndex !== '') {
          const parsedIdx = Number(audioStreamIndex);
          if (Number.isInteger(parsedIdx) && parsedIdx >= 0) {
            directAudioStreamIndex = parsedIdx;
          }
        }
        const videoUrl = buildJellyfinStreamUrl({
          serverUrl,
          token,
          itemId,
          mediaSourceId,
          mediaType,
          forNative: false,
          isLive,
          quality,
          audioStreamIndex,
          subtitleStreamIndex,
        });

        args.push('-fflags', '+genpts');
        args.push(...paceArgs);
        args.push(
          '-headers',
          `X-Emby-Token: ${token}\r\nAuthorization: MediaBrowser Client="TeslaMedia", Device="Tesla Browser", DeviceId="tesla-media-web-client", Version="1.0.0", Token="${token}"\r\n`
        );
        args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
        // Fast input-level seeking (-ss before -i): HTTP Range seek on static stream, segment seek on HLS
        if (start > 0 && !isLive) args.push('-ss', String(start));
        args.push('-i', videoUrl);
      } else if (source === 'youtube') {
        const rawVideoId = urlObj.searchParams.get('videoId');
        const videoId = extractYoutubeId(rawVideoId) || rawVideoId;
        if (!videoId) {
          ws.close(1008, 'Missing YouTube videoId');
          return;
        }
        resolvedYoutubeId = videoId;

        if (await hasYtDlp()) {
          // Preferred fast path: resolve & cache direct YouTube HLS (m3u8) manifest URLs
          // via ONE yt-dlp -g call. Seeks, reconnects, and speed changes hit the cache in 0ms
          // with zero yt-dlp subprocesses, instant -ss seeking, and 2.5x+ throughput!
          const hls = await resolveYoutubeHlsUrls(videoId, quality);
          if (closed) {
            cleanup();
            return;
          }

          if (hls?.videoUrl) {
            args.push('-fflags', '+genpts');
        args.push(...paceArgs);
            args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
            if (start > 0 && !isLive) args.push('-ss', String(start));
            args.push('-i', hls.videoUrl);

            if (hls.audioUrl) {
              hasSeparateAudioInput = true;
              args.push('-fflags', '+genpts');
        args.push(...paceArgs);
              args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
              if (start > 0 && !isLive) args.push('-ss', String(start));
              args.push('-i', hls.audioUrl);
            }
          } else {
            // Fallback for rare videos without m3u8_native: single yt-dlp pipe (never dual-spawn)
            usePipeInput = true;
            const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
            const ytArgs = [
              '--js-runtimes', 'node',
              '--cache-dir', YTDLP_CACHE_DIR,
              '--no-warnings',
              '--no-progress',
              '--no-playlist',
            ];
            if (process.env.YT_COOKIES_FILE) {
              ytArgs.push('--cookies', process.env.YT_COOKIES_FILE);
            }
            if (start > 0 && !isLive) {
              ytArgs.push(
                '-N', '4',
                '-f',
                `bestvideo[height<=${profile.height}][vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo[height<=${profile.height}]+bestaudio/best[height<=${profile.height}]/best`,
                '--download-sections',
                `*${start}-inf`,
                '-o',
                '-',
                watchUrl
              );
            } else {
              ytArgs.push(
                '-f',
                `best[height<=${profile.height}][ext=mp4]/best[height<=${profile.height}]/best`,
                '-o',
                '-',
                watchUrl
              );
            }
            ytdlp = spawn(getYtDlpPath(), ytArgs, {
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: true,
            });
            ytdlp.stderr.on('data', (d) => {
              const msg = d.toString().trim();
              if (msg) console.error('[yt-dlp]', msg);
            });
            args.push('-fflags', '+genpts');
        args.push(...paceArgs);
            args.push('-i', 'pipe:0');
          }
        } else {
          const resolved = await resolveYoutubeStream(videoId, quality);
          const live = isLive || resolved.isLive;
          if (!live) args.push(...paceArgs);
          if (start > 0 && !live) args.push('-ss', String(start));
          args.push('-i', resolved.videoUrl);
          if (resolved.audioUrl) {
            hasSeparateAudioInput = true;
            if (!live) args.push(...paceArgs);
            if (start > 0 && !live) args.push('-ss', String(start));
            args.push('-i', resolved.audioUrl);
          }
        }
      } else {
        ws.close(1008, 'Unknown stream source');
        return;
      }

      if (closed) {
        cleanup();
        return;
      }

      const vf =
        speed !== 1
          ? `setpts=PTS/${speed},scale=-2:'min(${profile.height},ih)'`
          : `scale=-2:'min(${profile.height},ih)'`;
      const af =
        speed !== 1
          ? `aresample=async=1000:min_hard_comp=0.100:first_pts=0,atempo=${speed}`
          : 'aresample=async=1000:min_hard_comp=0.100:first_pts=0';

      const audioMap = hasSeparateAudioInput
        ? '1:a:0?'
        : directAudioStreamIndex !== null
          ? `0:${directAudioStreamIndex}?`
          : '0:a:0?';

      if (mediaType === 'Audio') {
        args.push(
          '-f', 'mpegts',
          '-codec:a', 'mp2',
          '-af', af,
          '-ar', '44100',
          '-ac', '2',
          '-b:a', profile.aBitrate,
          '-vn',
          'pipe:1'
        );
      } else if (useH264) {
        // WebCodecs H.264 + Opus Canvas mode:
        // fd 1 -> Single-slice H.264 Annex-B (sliced-threads=0:slices=1 so 1 frame = 1 NAL!)
        // fd 3 -> Ogg/Opus stereo 48kHz (20ms packets, zero priming drift)
        args.push(
          '-threads', '8',
          '-map', '0:v:0',
          '-c:v', 'libx264',
          '-preset', 'superfast',
          '-profile:v', 'baseline',
          '-level', '4.0',
          '-pix_fmt', 'yuv420p',
          '-vf', vf,
          '-r', String(profile.fps),
          '-vsync', 'cfr',
          '-g', String(profile.fps * 2),
          '-bf', '0',
          '-b:v', profile.vBitrate,
          '-maxrate', profile.maxRate,
          '-bufsize', profile.bufSize,
          '-x264-params', 'repeat-headers=1:sliced-threads=0:slices=1:rc-lookahead=0:sync-lookahead=0',
          '-f', 'h264',
          'pipe:1',
          '-map', audioMap,
          '-c:a', 'libopus',
          '-af', af,
          '-ar', '48000',
          '-ac', '2',
          '-b:a', '96k',
          '-frame_duration', '20',
          '-application', 'audio',
          '-page_duration', '20000',
          '-flush_packets', '1',
          '-f', 'ogg',
          'pipe:3'
        );
      } else {
        // Universal JSMpeg MPEG-1 + MP2 mode
        args.push(
          '-threads', '0',
          '-map', '0:v:0',
          '-map', audioMap,
          '-f', 'mpegts',
          '-codec:v', 'mpeg1video',
          '-vf', vf,
          '-r', String(profile.fps),
          '-vsync', 'cfr',
          '-g', String(profile.fps),
          '-b:v', profile.vBitrate,
          '-maxrate', profile.maxRate,
          '-bufsize', profile.bufSize,
          '-bf', '0',
          '-qmin', '2',
          '-qmax', '18',
          '-codec:a', 'mp2',
          '-af', af,
          '-ar', '44100',
          '-ac', '2',
          '-b:a', profile.aBitrate,
          '-mpegts_flags', '+resend_headers',
          'pipe:1'
        );
      }

      // stdio slots: 0=stdin(pipe), 1=stdout(vid out), 2=stderr, 3=audio out(h264)
      const stdio = [
        usePipeInput ? 'pipe' : 'ignore',
        'pipe',
        'pipe',
        useH264 ? 'pipe' : 'ignore',
      ];

      ffmpeg = spawn('ffmpeg', args, { stdio, detached: true });

      if (usePipeInput && ytdlp) {
        ytdlp.stdout.pipe(ffmpeg.stdin);
        ffmpeg.stdin.on('error', () => {});
        ytdlp.on('error', (err) => console.error('[yt-dlp error]', err.message));
      }

      // Control messages from client (pause/resume entire process groups cleanly)
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.type === 'pause') {
            signalGroup(ytdlp, 'SIGSTOP');
            signalGroup(ffmpeg, 'SIGSTOP');
          } else if (msg.type === 'resume') {
            signalGroup(ytdlp, 'SIGCONT');
            signalGroup(ffmpeg, 'SIGCONT');
          }
        } catch {
          // ignore
        }
      });

      let backpressurePaused = false;
      const sendWithBackpressure = (packet) => {
        if (ws.readyState !== ws.OPEN) return;
        ws.send(packet, { binary: true });
        if (ws.bufferedAmount > 2 * 1024 * 1024 && !backpressurePaused) {
          backpressurePaused = true;
          ffmpeg.stdout?.pause();
          ffmpeg.stdio[3]?.pause();
          const checkDrain = setInterval(() => {
            if (closed || ws.readyState !== ws.OPEN || ws.bufferedAmount < 512 * 1024) {
              clearInterval(checkDrain);
              backpressurePaused = false;
              if (!closed) {
                ffmpeg.stdout?.resume();
                ffmpeg.stdio[3]?.resume();
              }
            }
          }, 50);
        }
      };

      if (useH264) {
        const pushH264 = createH264Splitter(profile.fps, (au, isKey, ptsMs) => {
          sendWithBackpressure(makePacket(1, isKey ? 1 : 0, ptsMs, au));
        });
        const pushOpus = createOggOpusSplitter((opusPkt, ptsMs) => {
          sendWithBackpressure(makePacket(2, 0, ptsMs, opusPkt));
        });
        ffmpeg.stdout.on('data', pushH264);
        if (ffmpeg.stdio[3]) {
          ffmpeg.stdio[3].on('data', pushOpus);
        }
      } else {
        ffmpeg.stdout.on('data', (chunk) => {
          sendWithBackpressure(chunk);
        });
      }

      let stderrTail = '';
      ffmpeg.stderr.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-800);
      });

      ffmpeg.on('close', (code) => {
        killProc(ytdlp);
        if (code !== 0 && !closed) {
          if (resolvedYoutubeId) invalidateYoutubeStreamCache(resolvedYoutubeId);
          console.error(`[ffmpeg exit ${code}]`, stderrTail.trim());
        }
        if (ws.readyState === ws.OPEN) {
          if (code === 0) {
            ws.close(1000, 'EOF');
          } else {
            const lastLine =
              stderrTail
                .trim()
                .split(/\r?\n/)
                .filter(Boolean)
                .pop() || `code ${code}`;
            ws.close(1011, `Stream error: ${lastLine.slice(-100)}`);
          }
        }
      });

      ffmpeg.on('error', (err) => {
        console.error('[ffmpeg spawn error]', err.message);
        if (ws.readyState === ws.OPEN) {
          ws.close(1011, `ffmpeg error: ${err.message}`);
        }
      });
    } catch (err) {
      console.error('[streamer error]', err.message);
      if (ws.readyState === ws.OPEN) {
        ws.close(1011, err.message.slice(0, 115));
      }
      cleanup();
    }
  });

  return wss;
}
