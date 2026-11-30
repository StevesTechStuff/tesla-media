import React, { useEffect, useState, useCallback } from 'react';
import {
  Search,
  Link2,
  Play,
  Shuffle,
  Clock,
  Heart,
  Radio,
  ListVideo,
  ChevronLeft,
  Loader2,
  Home,
  Tv,
  LogIn,
  LogOut,
  X,
  QrCode,
  ExternalLink,
} from 'lucide-react';
import {
  api,
  getYtProgress,
  loadYtFavorites,
  loadYtHistory,
  pushYtHistory,
  toggleYtFavorite,
} from '../lib/api.js';

const QUICK_TOPICS = [
  'Live News',
  'Tesla News',
  'Tech Reviews',
  'Podcasts',
  'Lofi Hip Hop Live',
  'Sports Highlights',
  'Stand Up Comedy',
  'Kids Cartoons',
];

function toPlayableYt(video) {
  return {
    source: 'youtube',
    id: video.id,
    title: video.title,
    subtitle: video.author || '',
    thumbnail: video.thumbnail,
    durationSeconds: video.durationSeconds || 0,
    resumeSeconds: video.isLive ? 0 : getYtProgress(video.id),
    isLive: Boolean(video.isLive),
    mediaType: 'Video',
  };
}

export default function YoutubeView({ onPlayQueue }) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState('search'); // 'home' | 'subs' | 'playlists' | 'search' | 'history' | 'favorites'
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState({ videos: [], live: [], playlists: [] });
  const [feedVideos, setFeedVideos] = useState([]);
  const [myPlaylists, setMyPlaylists] = useState([]);
  const [openPlaylist, setOpenPlaylist] = useState(null);

  // YouTube OAuth state
  const [ytAuth, setYtAuth] = useState({ signedIn: false, pending: false, account: null });
  const [showSignInModal, setShowSignInModal] = useState(false);
  const [signInLoading, setSignInLoading] = useState(false);

  const [localHistory, setLocalHistory] = useState(() => loadYtHistory());
  const [favorites, setFavorites] = useState(() => loadYtFavorites());

  const loadFeed = useCallback(async (targetTab) => {
    setTab(targetTab);
    setOpenPlaylist(null);
    setError('');
    if (['search', 'favorites'].includes(targetTab)) return;

    setLoading(true);
    try {
      if (targetTab === 'home') {
        const res = await api.ytFeedHome();
        setFeedVideos(res.videos || []);
      } else if (targetTab === 'subs') {
        const res = await api.ytFeedSubscriptions();
        setFeedVideos(res.videos || []);
      } else if (targetTab === 'playlists') {
        const res = await api.ytFeedPlaylists();
        setMyPlaylists(res.playlists || []);
      } else if (targetTab === 'history') {
        if (ytAuth.signedIn) {
          const res = await api.ytFeedHistory();
          setFeedVideos(res.videos || []);
        } else {
          setFeedVideos(loadYtHistory());
        }
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [ytAuth.signedIn]);

  // Check initial YouTube auth status on mount
  useEffect(() => {
    api
      .ytAuthStatus()
      .then((status) => {
        setYtAuth(status);
        if (status.signedIn) {
          setTab('home');
          setLoading(true);
          api
            .ytFeedHome()
            .then((r) => setFeedVideos(r.videos || []))
            .catch(() => {})
            .finally(() => setLoading(false));
        }
      })
      .catch(() => {});
  }, []);

  // Poll YouTube OAuth status while device-code modal is open
  useEffect(() => {
    if (!showSignInModal || ytAuth.signedIn) return;
    const interval = setInterval(async () => {
      try {
        const status = await api.ytAuthStatus();
        setYtAuth(status);
        if (status.signedIn) {
          clearInterval(interval);
          setShowSignInModal(false);
          setTab('home');
          setLoading(true);
          api
            .ytFeedHome()
            .then((r) => setFeedVideos(r.videos || []))
            .catch(() => {})
            .finally(() => setLoading(false));
        }
      } catch {
        // keep polling
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [showSignInModal, ytAuth.signedIn]);

  const handleStartSignIn = async () => {
    setShowSignInModal(true);
    setSignInLoading(true);
    setError('');
    try {
      const status = await api.ytAuthStart();
      setYtAuth(status);
    } catch (err) {
      setError(err.message);
    } finally {
      setSignInLoading(false);
    }
  };

  const handleSignOut = async () => {
    try {
      const status = await api.ytAuthSignOut();
      setYtAuth(status);
      setFeedVideos([]);
      setMyPlaylists([]);
      setTab('search');
    } catch (err) {
      setError(err.message);
    }
  };

  const runSearch = async (term) => {
    const q = (term ?? query).trim();
    if (!q) return;
    setError('');
    setLoading(true);
    setTab('search');
    setOpenPlaylist(null);

    try {
      if (/^(https?:\/\/)?(www\.|m\.)?(youtube\.com|youtu\.be)\//i.test(q)) {
        const resolved = await api.ytResolve(q);
        if (resolved.kind === 'playlist') {
          setOpenPlaylist(resolved);
        } else if (resolved.kind === 'video') {
          playVideos([resolved.video], 0);
        }
        return;
      }

      const data = await api.ytSearch(q);
      setResults(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const openYtPlaylist = async (pl) => {
    setLoading(true);
    setError('');
    try {
      const data = await api.ytPlaylist(pl.id);
      setOpenPlaylist(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const playVideos = (videos, startIdx = 0, shuffle = false) => {
    let list = [...videos];
    if (shuffle) {
      for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
      }
      startIdx = 0;
    }
    const chosen = list[startIdx];
    if (chosen) {
      pushYtHistory(chosen);
      setLocalHistory(loadYtHistory());
    }
    onPlayQueue(list.map(toPlayableYt), startIdx);
  };

  const handleToggleFav = (e, video) => {
    e.stopPropagation();
    setFavorites(toggleYtFavorite(video));
  };

  const isFav = (id) => favorites.some((f) => f.id === id);

  const renderVideoCard = (v, siblingList = null) => (
    <div
      key={v.id}
      onClick={() => {
        if (siblingList) {
          const idx = siblingList.findIndex((x) => x.id === v.id);
          playVideos(siblingList, idx >= 0 ? idx : 0);
        } else {
          playVideos([v], 0);
        }
      }}
      className="group cursor-pointer rounded-2xl bg-zinc-900 border border-zinc-800/80 hover:border-red-500/70 overflow-hidden transition flex flex-col"
    >
      <div className="relative aspect-video bg-zinc-950 overflow-hidden">
        <img
          src={v.thumbnail}
          alt={v.title}
          loading="lazy"
          className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
        />
        {v.isLive ? (
          <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-red-600 text-xs font-bold text-white">
            LIVE
          </span>
        ) : (
          v.durationText && (
            <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/85 text-xs font-mono text-white">
              {v.durationText}
            </span>
          )
        )}
        <button
          onClick={(e) => handleToggleFav(e, v)}
          className="absolute top-2 right-2 p-2 rounded-full bg-black/70 hover:bg-black text-white"
          title="Save favorite"
        >
          <Heart
            className={`w-4 h-4 ${isFav(v.id) ? 'fill-red-500 text-red-500' : 'text-zinc-300'}`}
          />
        </button>
      </div>
      <div className="p-3 flex-1 flex flex-col justify-between">
        <div className="font-semibold text-sm text-white line-clamp-2">{v.title}</div>
        <div className="text-xs text-zinc-400 mt-1.5 flex items-center justify-between gap-2">
          <span className="truncate">{v.author}</span>
          {v.ago && <span className="shrink-0 text-zinc-500">{v.ago}</span>}
        </div>
      </div>
    </div>
  );

  const navTabs = ytAuth.signedIn
    ? [
        { id: 'home', label: 'Home', icon: Home },
        { id: 'subs', label: 'Subscriptions', icon: Tv },
        { id: 'playlists', label: 'My Playlists', icon: ListVideo },
        { id: 'history', label: 'History', icon: Clock },
        { id: 'search', label: 'Explore', icon: Search },
        { id: 'favorites', label: `Saved (${favorites.length})`, icon: Heart },
      ]
    : [
        { id: 'search', label: 'Explore', icon: Search },
        { id: 'history', label: `History (${localHistory.length})`, icon: Clock },
        { id: 'favorites', label: `Saved (${favorites.length})`, icon: Heart },
      ];

  return (
    <div className="space-y-5">
      {/* Top Bar: Search + YouTube Account Sign-In */}
      <div className="flex flex-wrap items-center gap-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runSearch();
          }}
          className="flex gap-2 flex-1 min-w-[260px]"
        >
          <div className="relative flex-1">
            <Search className="w-5 h-5 text-zinc-400 absolute left-4 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search YouTube or paste a video / playlist URL..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full pl-12 pr-4 py-3.5 rounded-xl bg-zinc-900 border border-zinc-800 text-white placeholder-zinc-500 focus:outline-none focus:border-red-500"
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="px-6 py-3.5 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white font-bold flex items-center gap-2"
          >
            {loading ? <Loader2 className="w-5 h-5 animate-spin" /> : <Link2 className="w-5 h-5" />}
            Go
          </button>
        </form>

        {/* YouTube Account Status / Sign In Button */}
        {ytAuth.signedIn ? (
          <div className="flex items-center gap-2.5 px-3.5 py-2 rounded-xl bg-zinc-900 border border-zinc-800">
            {ytAuth.account?.avatar && (
              <img
                src={ytAuth.account.avatar}
                alt=""
                className="w-8 h-8 rounded-full object-cover"
              />
            )}
            <div className="text-sm leading-tight">
              <div className="font-semibold text-white">{ytAuth.account?.name || 'Signed In'}</div>
              {ytAuth.account?.handle && (
                <div className="text-[11px] text-zinc-400">{ytAuth.account.handle}</div>
              )}
            </div>
            <button
              onClick={handleSignOut}
              className="ml-1 p-2 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-red-400"
              title="Sign out of YouTube"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <button
            onClick={handleStartSignIn}
            className="px-4 py-3.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-red-500/40 text-white font-semibold text-sm flex items-center gap-2"
          >
            <LogIn className="w-4 h-4 text-red-500" />
            Sign in to YouTube
          </button>
        )}
      </div>

      {/* Sub-navigation tabs */}
      <div className="flex flex-wrap items-center gap-2">
        {navTabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id && !openPlaylist;
          return (
            <button
              key={t.id}
              onClick={() => loadFeed(t.id)}
              className={`px-4 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-2 transition ${
                active
                  ? 'bg-red-600 text-white'
                  : 'bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800'
              }`}
            >
              <Icon className="w-4 h-4" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Quick Topic Pills (Explore tab) */}
      {tab === 'search' && !openPlaylist && (
        <div className="flex flex-wrap gap-2">
          {QUICK_TOPICS.map((topic) => (
            <button
              key={topic}
              onClick={() => {
                setQuery(topic);
                runSearch(topic);
              }}
              className="px-4 py-2 rounded-full bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-sm text-zinc-300 hover:text-white transition"
            >
              {topic}
            </button>
          ))}
        </div>
      )}

      {error && (
        <div className="p-4 rounded-xl bg-red-950/60 border border-red-700/60 text-red-300 text-sm">
          {error}
        </div>
      )}

      {loading && (
        <div className="flex items-center gap-2 text-zinc-400 py-4">
          <Loader2 className="w-5 h-5 animate-spin text-red-500" />
          <span>Loading YouTube...</span>
        </div>
      )}

      {/* Open YouTube Playlist View */}
      {openPlaylist ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-zinc-800">
            <div className="flex items-center gap-3">
              <button
                onClick={() => setOpenPlaylist(null)}
                className="px-3.5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-white flex items-center gap-1 text-sm font-semibold"
              >
                <ChevronLeft className="w-5 h-5" />
                Back
              </button>
              <div>
                <h2 className="text-xl font-bold text-white">{openPlaylist.title}</h2>
                <p className="text-xs text-zinc-400">{openPlaylist.videos?.length || 0} videos</p>
              </div>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => playVideos(openPlaylist.videos || [], 0, false)}
                className="px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold text-sm flex items-center gap-2"
              >
                <Play className="w-4 h-4" />
                Play All
              </button>
              <button
                onClick={() => playVideos(openPlaylist.videos || [], 0, true)}
                className="px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-semibold text-sm flex items-center gap-2"
              >
                <Shuffle className="w-4 h-4" />
                Shuffle
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            {(openPlaylist.videos || []).map((v) => renderVideoCard(v, openPlaylist.videos))}
          </div>
        </div>
      ) : tab === 'home' || tab === 'subs' || tab === 'history' ? (
        <div>
          <h3 className="text-lg font-bold text-white mb-4">
            {tab === 'home'
              ? 'Your YouTube Home'
              : tab === 'subs'
                ? 'Subscriptions'
                : ytAuth.signedIn
                  ? 'YouTube Watch History'
                  : 'Local Watch History'}
          </h3>
          {(tab === 'history' && !ytAuth.signedIn ? localHistory : feedVideos).length === 0 &&
          !loading ? (
            <p className="text-zinc-500 py-8">No videos found here yet.</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
              {(tab === 'history' && !ytAuth.signedIn ? localHistory : feedVideos).map((v) =>
                renderVideoCard(v)
              )}
            </div>
          )}
        </div>
      ) : tab === 'playlists' ? (
        <div>
          <h3 className="text-lg font-bold text-white mb-4">Your YouTube Playlists</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
            {myPlaylists.map((pl) => (
              <button
                key={pl.id}
                onClick={() => openYtPlaylist(pl)}
                className="group text-left rounded-2xl bg-zinc-900 border border-zinc-800 hover:border-red-500/70 overflow-hidden transition"
              >
                <div className="relative aspect-video bg-zinc-950 flex items-center justify-center">
                  {pl.thumbnail ? (
                    <img
                      src={pl.thumbnail}
                      alt={pl.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ListVideo className="w-12 h-12 text-red-500/60" />
                  )}
                  {pl.videoCount > 0 && (
                    <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/85 text-xs font-bold text-white">
                      {pl.videoCount} videos
                    </div>
                  )}
                </div>
                <div className="p-3">
                  <div className="font-semibold text-sm text-white line-clamp-2">{pl.title}</div>
                  <div className="text-xs text-zinc-400 mt-1 truncate">{pl.author}</div>
                </div>
              </button>
            ))}
          </div>
        </div>
      ) : tab === 'favorites' ? (
        <div>
          <h3 className="text-lg font-bold text-white mb-4">Saved YouTube Videos</h3>
          {favorites.length === 0 ? (
            <p className="text-zinc-500 py-8">Tap the heart icon on any video to save it here.</p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
              {favorites.map((v) => renderVideoCard(v, favorites))}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-8">
          {results.live.length > 0 && (
            <div>
              <h3 className="text-base font-bold text-zinc-300 mb-3 flex items-center gap-2">
                <Radio className="w-4 h-4 text-red-500" />
                Live Streams
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                {results.live.map((v) => renderVideoCard(v))}
              </div>
            </div>
          )}

          {results.playlists.length > 0 && (
            <div>
              <h3 className="text-base font-bold text-zinc-300 mb-3 flex items-center gap-2">
                <ListVideo className="w-4 h-4 text-red-500" />
                Playlists
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                {results.playlists.map((pl) => (
                  <button
                    key={pl.id}
                    onClick={() => openYtPlaylist(pl)}
                    className="group text-left rounded-2xl bg-zinc-900 border border-zinc-800 hover:border-red-500/70 overflow-hidden transition"
                  >
                    <div className="relative aspect-video bg-zinc-950">
                      <img
                        src={pl.thumbnail}
                        alt={pl.title}
                        className="w-full h-full object-cover"
                      />
                      <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/85 text-xs font-bold text-white">
                        {pl.videoCount} videos
                      </div>
                    </div>
                    <div className="p-3">
                      <div className="font-semibold text-sm text-white line-clamp-2">{pl.title}</div>
                      <div className="text-xs text-zinc-400 mt-1 truncate">{pl.author}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {results.videos.length > 0 ? (
            <div>
              <h3 className="text-base font-bold text-zinc-300 mb-3">Videos</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                {results.videos.map((v) => renderVideoCard(v, results.videos))}
              </div>
            </div>
          ) : (
            !loading && (
              <div className="text-center py-16 text-zinc-500">
                <p className="text-lg font-medium text-zinc-400">
                  Search YouTube, pick a topic above, paste a URL, or sign in to view your Home, Subscriptions &amp; Playlists.
                </p>
              </div>
            )
          )}
        </div>
      )}

      {/* YouTube TV Device-Code Sign-In Modal */}
      {showSignInModal && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setShowSignInModal(false)}
        >
          <div
            className="w-full max-w-md bg-zinc-900 border border-zinc-800 rounded-2xl shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-5 border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <QrCode className="w-5 h-5 text-red-500" />
                <h2 className="text-lg font-bold text-white">Sign in to YouTube</h2>
              </div>
              <button
                onClick={() => setShowSignInModal(false)}
                className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 text-center space-y-5">
              {signInLoading || !ytAuth.userCode ? (
                <div className="py-10 flex flex-col items-center gap-3">
                  <Loader2 className="w-10 h-10 text-red-500 animate-spin" />
                  <p className="text-sm text-zinc-400">Requesting sign-in code from Google...</p>
                </div>
              ) : (
                <>
                  <p className="text-sm text-zinc-300">
                    Scan the QR code with your phone to copy the code &amp; open{' '}
                    <a
                      href={`${ytAuth.verificationUrl || 'https://www.google.com/device'}?user_code=${encodeURIComponent(ytAuth.userCode)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-red-400 font-semibold underline inline-flex items-center gap-1"
                    >
                      google.com/device
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                    :
                  </p>

                  <div className="inline-block p-3 rounded-2xl bg-white">
                    <img
                      src={`https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(
                        `${window.location.origin}/yt-activate?code=${encodeURIComponent(ytAuth.userCode)}`
                      )}`}
                      alt="Scan to copy code and open google.com/device"
                      className="w-44 h-44"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => navigator.clipboard?.writeText?.(ytAuth.userCode).catch(() => {})}
                    className="w-full py-3 px-5 rounded-xl bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-3xl font-mono font-black tracking-widest text-white transition"
                    title="Tap to copy code"
                  >
                    {ytAuth.userCode}
                  </button>

                  <div className="flex items-center justify-center gap-2 text-xs text-zinc-400">
                    <Loader2 className="w-4 h-4 animate-spin text-red-500" />
                    Waiting for you to tap Allow on your phone...
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
