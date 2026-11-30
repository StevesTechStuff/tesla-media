import React, { useState } from 'react';
import { Youtube, Tv, Settings, Car, Monitor, Maximize2, ShieldAlert } from 'lucide-react';
import JellyfinView from './components/JellyfinView.jsx';
import YoutubeView from './components/YoutubeView.jsx';
import MediaPlayer from './components/MediaPlayer.jsx';
import SettingsModal from './components/SettingsModal.jsx';
import {
  loadJellyfinAuth,
  saveJellyfinAuth,
  loadSettings,
  saveSettings,
} from './lib/api.js';

const DISCLAIMER_KEY = 'teslamedia_disclaimer_accepted_v1';

export default function App() {
  const [activeTab, setActiveTab] = useState('jellyfin'); // 'jellyfin' | 'youtube'
  const [jfAuth, setJfAuth] = useState(() => loadJellyfinAuth());
  const [settings, setSettings] = useState(() => loadSettings());
  const [showSettings, setShowSettings] = useState(false);
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(() => {
    try {
      return localStorage.getItem(DISCLAIMER_KEY) === '1';
    } catch {
      return false;
    }
  });

  const handleAcceptDisclaimer = () => {
    try {
      localStorage.setItem(DISCLAIMER_KEY, '1');
    } catch {
      // ignore
    }
    setDisclaimerAccepted(true);
  };

  // Active playback queue
  const [queue, setQueue] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [jfRefreshKey, setJfRefreshKey] = useState(0);

  const handleAuthChange = (nextAuth) => {
    setJfAuth(nextAuth);
    saveJellyfinAuth(nextAuth);
  };

  const handleUpdateSettings = (next) => {
    setSettings(next);
    saveSettings(next);
  };

  const handlePlayQueue = (items, startIndex = 0) => {
    if (!items || items.length === 0) return;
    setQueue(items);
    setCurrentIndex(startIndex);
  };

  const handleShuffleQueue = () => {
    if (queue.length <= 1) return;
    const current = queue[currentIndex];
    const rest = queue.filter((_, idx) => idx !== currentIndex);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    setQueue([current, ...rest]);
    setCurrentIndex(0);
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      {/* Top Tesla-Friendly Navigation Bar */}
      <header className="sticky top-0 z-30 bg-zinc-950/90 backdrop-blur-md border-b border-zinc-800/80 px-5 py-3 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <img
            src="/logo.png"
            alt="TeslaMedia"
            className="w-10 h-10 rounded-full object-cover shadow-lg ring-1 ring-white/15"
          />
          <div className="hidden sm:block">
            <h1 className="text-lg font-extrabold tracking-tight text-white leading-none">
              TeslaMedia
            </h1>
            <p className="text-[11px] text-zinc-400 mt-0.5">For passengers • Self-hosted</p>
          </div>
        </div>

        {/* Main Source Tabs */}
        <nav className="flex items-center gap-2 bg-zinc-900 p-1.5 rounded-2xl border border-zinc-800">
          <button
            onClick={() => setActiveTab('jellyfin')}
            className={`px-6 py-2.5 rounded-xl font-bold text-sm flex items-center gap-2 transition ${
              activeTab === 'jellyfin'
                ? 'bg-purple-600 text-white shadow'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Tv className="w-5 h-5" />
            Jellyfin
          </button>
          <button
            onClick={() => setActiveTab('youtube')}
            className={`px-6 py-2.5 rounded-xl font-bold text-sm flex items-center gap-2 transition ${
              activeTab === 'youtube'
                ? 'bg-red-600 text-white shadow'
                : 'text-zinc-400 hover:text-white'
            }`}
          >
            <Youtube className="w-5 h-5" />
            YouTube
          </button>
        </nav>

        {/* Right Quick Controls */}
        <div className="flex items-center gap-2">
          <a
            href={`https://www.youtube.com/redirect?q=${encodeURIComponent(window.location.href)}`}
            className="px-3.5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-200 transition"
            title="Launch in Tesla Fullscreen Theatre mode (while parked)"
          >
            <Maximize2 className="w-4 h-4 text-red-400" />
            <span className="hidden lg:inline">Full Screen</span>
          </a>

          <button
            onClick={() =>
              handleUpdateSettings({
                ...settings,
                playerMode: settings.playerMode === 'canvas' ? 'native' : 'canvas',
              })
            }
            className={`px-3.5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition ${
              settings.playerMode === 'canvas'
                ? 'bg-emerald-600/15 border-emerald-500/40 text-emerald-300'
                : 'bg-zinc-900 border-zinc-800 text-zinc-300'
            }`}
            title="Switch playback engine"
          >
            {settings.playerMode === 'canvas' ? (
              <>
                <Car className="w-4 h-4" />
                <span className="hidden md:inline">Any Gear (Canvas)</span>
              </>
            ) : (
              <>
                <Monitor className="w-4 h-4" />
                <span className="hidden md:inline">Park Only</span>
              </>
            )}
          </button>

          <button
            onClick={() => setShowSettings(true)}
            className="p-3 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-zinc-300 hover:text-white"
            title="Settings"
          >
            <Settings className="w-5 h-5" />
          </button>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-5 py-6">
        {activeTab === 'jellyfin' ? (
          <JellyfinView
            auth={jfAuth}
            onAuthChange={handleAuthChange}
            onPlayQueue={handlePlayQueue}
            refreshKey={jfRefreshKey}
          />
        ) : (
          <YoutubeView onPlayQueue={handlePlayQueue} />
        )}
      </main>

      {/* Fullscreen Media Player Overlay */}
      {queue.length > 0 && (
        <MediaPlayer
          queue={queue}
          currentIndex={currentIndex}
          onSelectIndex={setCurrentIndex}
          onShuffleQueue={handleShuffleQueue}
          onClose={() => {
            setQueue([]);
            setJfRefreshKey((k) => k + 1);
          }}
          auth={jfAuth}
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
        />
      )}

      {/* Settings Modal */}
      {showSettings && (
        <SettingsModal
          settings={settings}
          onUpdateSettings={handleUpdateSettings}
          jfAuth={jfAuth}
          onDisconnectJellyfin={() => {
            handleAuthChange(null);
            setShowSettings(false);
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {/* First-Use Safety & Liability Disclaimer Modal (shown once per browser) */}
      {!disclaimerAccepted && (
        <div className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-2xl bg-zinc-900 border border-zinc-700 rounded-2xl shadow-2xl overflow-hidden">
            <div className="p-6 border-b border-zinc-800 flex items-center gap-4">
              <img
                src="/logo.png"
                alt="TeslaMedia"
                className="w-12 h-12 rounded-full object-cover ring-1 ring-white/15 shrink-0"
              />
              <div>
                <h2 className="text-xl font-extrabold text-white flex items-center gap-2">
                  <ShieldAlert className="w-5 h-5 text-amber-400" />
                  Important Safety &amp; Liability Disclaimer
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Please read and agree before using TeslaMedia
                </p>
              </div>
            </div>

            <div className="p-6 space-y-4 text-sm text-zinc-300 leading-relaxed">
              <p className="font-semibold text-amber-300">
                Use this site strictly at your own risk.
              </p>
              <ul className="list-disc pl-5 space-y-2 text-zinc-300">
                <li>
                  <strong>Passengers only:</strong> Video playback while a vehicle is in motion is
                  intended strictly for passengers where permitted by law. The driver must never
                  watch video while driving, even with Autopilot or Full Self-Driving (FSD)
                  engaged.
                </li>
                <li>
                  <strong>No liability:</strong> This service is provided &ldquo;as is&rdquo; with
                  no warranties of any kind. The owner and host assume{' '}
                  <strong>zero responsibility or liability</strong> for any accidents, injuries,
                  traffic citations, vehicle issues, account issues, data charges, or any other
                  damages resulting from your use of this site.
                </li>
                <li>
                  <strong>Know your local laws:</strong> You are solely responsible for complying
                  with all local, state, and federal laws regarding in-vehicle screens.
                </li>
                <li>
                  Not affiliated with or endorsed by Tesla, YouTube, Google, or Jellyfin.
                </li>
              </ul>
            </div>

            <div className="px-6 py-4 bg-zinc-950 border-t border-zinc-800 flex items-center justify-end">
              <button
                onClick={handleAcceptDisclaimer}
                className="px-8 py-3.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-base shadow-lg active:scale-95 transition"
              >
                I Understand &amp; Agree
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
