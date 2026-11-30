import React, { useEffect, useState } from 'react';
import { X, Car, Monitor, CheckCircle2, AlertTriangle, LogOut, Cpu, Heart } from 'lucide-react';
import { api } from '../lib/api.js';
import { supportsWebCodecs } from '../lib/webcodecsPlayer.js';

export default function SettingsModal({
  settings,
  onUpdateSettings,
  jfAuth,
  onDisconnectJellyfin,
  onClose,
}) {
  const [health, setHealth] = useState(null);

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth({ ok: false }));
  }, []);

  return (
    <div
      className="fixed inset-0 z-40 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-5xl bg-zinc-900 border border-zinc-800 rounded-2xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between">
          <h2 className="text-xl font-bold text-white">Settings</h2>
          <button
            onClick={onClose}
            className="p-2 rounded-xl hover:bg-zinc-800 text-zinc-400 hover:text-white"
          >
            <X className="w-6 h-6" />
          </button>
        </div>

        <div className="p-6 grid grid-cols-1 md:grid-cols-2 gap-6 max-h-[85vh] overflow-y-auto">
          {/* LEFT COLUMN: Playback Controls */}
          <div className="space-y-5">
            {/* Player Mode */}
            <div>
              <label className="block text-sm font-semibold text-zinc-300 mb-2">
                Playback Engine
              </label>
              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={() => onUpdateSettings({ ...settings, playerMode: 'canvas' })}
                  className={`p-3.5 rounded-xl border text-left transition ${
                    settings.playerMode === 'canvas'
                      ? 'bg-emerald-600/15 border-emerald-500 text-white'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-center gap-2 font-bold text-sm mb-1">
                    <Car className="w-4 h-4 text-emerald-400" />
                    Any Gear (Canvas)
                  </div>
                  <p className="text-xs text-zinc-400">
                    Draws video to Canvas + WebAudio. Plays for passengers out of Park.
                  </p>
                </button>

                <button
                  onClick={() => onUpdateSettings({ ...settings, playerMode: 'native' })}
                  className={`p-3.5 rounded-xl border text-left transition ${
                    settings.playerMode === 'native'
                      ? 'bg-red-600/15 border-red-500 text-white'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-center gap-2 font-bold text-sm mb-1">
                    <Monitor className="w-4 h-4 text-red-400" />
                    Park Only (Native)
                  </div>
                  <p className="text-xs text-zinc-400">
                    Standard browser player. Pauses when shifting out of Park.
                  </p>
                </button>
              </div>
            </div>

            {/* Canvas Decoder */}
            {settings.playerMode === 'canvas' && (
              <div>
                <label className="block text-sm font-semibold text-zinc-300 mb-2 flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-emerald-400" />
                  Canvas Decoder{' '}
                  <span className="text-xs font-normal text-zinc-400">
                    ({supportsWebCodecs() ? 'WebCodecs supported' : 'Using JSMpeg'})
                  </span>
                </label>
                <div className="grid grid-cols-3 gap-2.5">
                  {[
                    { id: 'auto', label: 'Auto', desc: 'H.264 if supported' },
                    { id: 'h264', label: 'H.264', desc: 'Half data (Ryzen)' },
                    { id: 'mpeg1', label: 'JSMpeg', desc: 'Universal fallback' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      onClick={() => onUpdateSettings({ ...settings, canvasCodec: opt.id })}
                      className={`p-3 rounded-xl border text-left ${
                        (settings.canvasCodec || 'auto') === opt.id
                          ? 'bg-emerald-600/20 border-emerald-500 text-white'
                          : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                      }`}
                    >
                      <div className="font-bold text-sm">{opt.label}</div>
                      <div className="text-[11px] text-zinc-400">{opt.desc}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Default Quality */}
            <div>
              <label className="block text-sm font-semibold text-zinc-300 mb-2">
                Default Stream Quality
              </label>
              <div className="grid grid-cols-3 gap-2.5">
                {[
                  { id: '480p', desc: 'Low data' },
                  { id: '720p', desc: 'Balanced' },
                  { id: '1080p', desc: 'Sharpest' },
                ].map((q) => (
                  <button
                    key={q.id}
                    onClick={() => onUpdateSettings({ ...settings, quality: q.id })}
                    className={`p-3 rounded-xl border text-left ${
                      settings.quality === q.id
                        ? 'bg-red-600/20 border-red-500 text-white'
                        : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                    }`}
                  >
                    <div className="font-bold text-sm">{q.id}</div>
                    <div className="text-[11px] text-zinc-400">{q.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Auto-play next */}
            <div className="flex items-center justify-between p-4 rounded-xl bg-zinc-950 border border-zinc-800">
              <div>
                <div className="font-semibold text-sm text-white">Auto-Play Next Item</div>
                <div className="text-xs text-zinc-400">
                  Advance through Jellyfin Playlists, TV Episodes &amp; YouTube Playlists
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.autoPlayNext}
                onChange={(e) =>
                  onUpdateSettings({ ...settings, autoPlayNext: e.target.checked })
                }
                className="w-6 h-6 accent-red-600 cursor-pointer shrink-0 ml-3"
              />
            </div>
          </div>

          {/* RIGHT COLUMN: Account, Support/Donate & Diagnostics */}
          <div className="space-y-5 flex flex-col justify-between">
            <div className="space-y-5">
              {/* Jellyfin Connection */}
              <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm text-white">Jellyfin Server</div>
                    {jfAuth ? (
                      <div className="text-xs text-zinc-400 mt-0.5 truncate">
                        Signed in as <span className="text-zinc-200">{jfAuth.username}</span> on{' '}
                        <span className="text-zinc-200">{jfAuth.serverUrl}</span>
                      </div>
                    ) : (
                      <div className="text-xs text-zinc-500 mt-0.5">Not connected</div>
                    )}
                  </div>
                  {jfAuth && (
                    <button
                      onClick={onDisconnectJellyfin}
                      className="px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-red-600/80 text-white text-xs font-semibold flex items-center gap-1.5 shrink-0"
                    >
                      <LogOut className="w-4 h-4" />
                      Sign Out
                    </button>
                  )}
                </div>
              </div>

              {/* Support / Donate */}
              <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800 flex items-center gap-4">
                <div className="p-2 rounded-xl bg-white shrink-0 shadow">
                  <img
                    src="/donate-qr.png"
                    alt="Scan to donate"
                    className="w-28 h-28 object-contain"
                  />
                </div>
                <div>
                  <div className="font-bold text-white text-base flex items-center gap-2">
                    <Heart className="w-4 h-4 text-red-500 fill-red-500" />
                    Support &amp; Donate
                  </div>
                  <p className="text-xs text-zinc-400 mt-1.5 leading-relaxed">
                    Enjoying TeslaMedia? Scan the QR code or use the link below to support ongoing
                    updates and development.
                  </p>
                  <a
                    href="https://www.paypal.com/donate/?hosted_button_id=J3T9TY2YDCXX4"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-block mt-2.5 px-3.5 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition"
                  >
                    Donate via PayPal
                  </a>
                </div>
              </div>
            </div>

            {/* Backend Health */}
            <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800">
              <div className="font-semibold text-sm text-white mb-2">Backend Diagnostics</div>
              {health ? (
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="flex items-center gap-1.5">
                    {health.ffmpeg ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    )}
                    <span className="text-zinc-300">
                      FFmpeg: {health.ffmpeg ? 'Ready' : 'Missing'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {health.ytDlp ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                    )}
                    <span className="text-zinc-300">
                      yt-dlp: {health.ytDlp ? 'Ready' : 'Fallback'}
                    </span>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-zinc-500">Checking backend...</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
