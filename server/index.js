import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express from 'express';
import cors from 'cors';

import jellyfinRouter from './jellyfin.js';
import youtubeRouter, { getYtDlpPath, hasYtDlp } from './youtube.js';
import { attachStreamWebSocket, getActiveStreamCount } from './streamer.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.disable('x-powered-by');
app.use(cors());
app.use(express.json());

// API routes
app.use('/api/jellyfin', jellyfinRouter);
app.use('/api/youtube', youtubeRouter);

// Mobile QR helper page: copies the device code to clipboard & opens google.com/device?user_code=...
app.get('/yt-activate', (req, res) => {
  const rawCode = String(req.query.code || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20);
  const googleUrl = rawCode
    ? `https://www.google.com/device?user_code=${encodeURIComponent(rawCode)}`
    : 'https://www.google.com/device';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in to YouTube — TeslaMedia</title>
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
      background:#09090b; color:#f4f4f5; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; padding:24px; }
    .card { width:100%; max-width:400px; background:#18181b; border:1px solid #27272a; border-radius:20px; padding:28px; text-align:center; }
    h1 { margin:0 0 8px; font-size:22px; }
    p { margin:0 0 20px; color:#a1a1aa; font-size:14px; line-height:1.5; }
    .code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:32px; font-weight:900; letter-spacing:4px;
      background:#09090b; border:1px solid #3f3f46; border-radius:14px; padding:16px; margin-bottom:20px; color:#fff; user-select:all; }
    button { width:100%; padding:16px; border:none; border-radius:14px; background:#dc2626; color:#fff;
      font-size:16px; font-weight:700; cursor:pointer; }
    button:active { opacity:0.85; }
    .status { margin-top:12px; font-size:13px; color:#34d399; min-height:18px; }
    a.link { display:inline-block; margin-top:14px; color:#a1a1aa; font-size:13px; }
  </style>
</head>
<body>
  <div class="card">
    <img src="/logo.png" alt="Logo" style="width:64px;height:64px;border-radius:9999px;margin-bottom:14px;object-fit:cover;" />
    <h1>YouTube Sign-In</h1>
    <p>Tap below to copy your code and open Google's device sign-in page.</p>
    <div class="code" id="code">${rawCode || '---'}</div>
    <button id="go">Copy Code &amp; Continue to Google</button>
    <div class="status" id="status"></div>
    <a class="link" href="${googleUrl}">Open google.com/device directly</a>
  </div>
  <script>
    const code = ${JSON.stringify(rawCode)};
    const url = ${JSON.stringify(googleUrl)};
    document.getElementById('go').addEventListener('click', async () => {
      try {
        if (code && navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(code);
          document.getElementById('status').textContent = 'Code copied! Opening Google...';
        }
      } catch (e) {
        // Fallback textarea copy
        try {
          const ta = document.createElement('textarea');
          ta.value = code;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          document.getElementById('status').textContent = 'Code copied! Opening Google...';
        } catch (_) {}
      }
      setTimeout(() => { window.location.href = url; }, 200);
    });
  </script>
</body>
</html>`);
});

// Lightweight client diagnostic log (helps debug Tesla in-car browser without DevTools)
app.post('/api/client-log', (req, res) => {
  const { event, detail } = req.body || {};
  if (event) {
    console.warn(`[client] ${String(event).slice(0, 60)}: ${String(detail || '').slice(0, 300)}`);
  }
  res.json({ ok: true });
});

app.get('/api/health', async (_req, res) => {
  let ffmpegOk = false;
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 3000 });
    ffmpegOk = true;
  } catch {
    ffmpegOk = false;
  }
  const ytDlpOk = await hasYtDlp();
  res.json({
    ok: true,
    ffmpeg: ffmpegOk,
    ytDlp: ytDlpOk,
    activeStreams: getActiveStreamCount(),
    version: '1.0.0',
  });
});

// Background yt-dlp self-update (on startup + every 24h) so YouTube keeps working without manual rebuilds
async function updateYtDlpBackground() {
  if (!(await hasYtDlp())) return;
  try {
    const { stdout } = await execFileAsync(getYtDlpPath(), ['-U'], { timeout: 60000 });
    const summary = stdout.trim().split(/\r?\n/).pop();
    if (summary) console.log('[yt-dlp auto-update]', summary);
  } catch (err) {
    console.warn('[yt-dlp auto-update] skipped:', err.message.slice(0, 120));
  }
}
setTimeout(updateYtDlpBackground, 5000);
setInterval(updateYtDlpBackground, 24 * 60 * 60 * 1000);

// Serve built frontend in production (cache hashed assets for fast Tesla reloads, never cache index.html)
const clientDist = path.resolve(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use(
    '/assets',
    express.static(path.join(clientDist, 'assets'), { maxAge: '30d', immutable: true })
  );
  app.use(
    express.static(clientDist, {
      maxAge: '1h',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
      },
    })
  );
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) return next();
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

const server = http.createServer(app);
attachStreamWebSocket(server);

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || '0.0.0.0';

server.listen(PORT, HOST, () => {
  console.log(`TeslaMedia server listening on http://${HOST}:${PORT}`);
});
