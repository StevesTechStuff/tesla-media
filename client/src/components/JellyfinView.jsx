import React, { useEffect, useState, useCallback } from 'react';
import {
  Play,
  Shuffle,
  Search,
  ListMusic,
  Film,
  Tv,
  Folder,
  Heart,
  Radio,
  Home,
  ChevronLeft,
  Loader2,
  QrCode,
  KeyRound,
  Server,
  Clock,
  Music,
  CheckCircle2,
} from 'lucide-react';
import { api, jfImageUrl, formatDuration, ticksToSeconds } from '../lib/api.js';

function toPlayableItem(item, auth) {
  const isAudio = item.MediaType === 'Audio' || item.Type === 'Audio';
  const isLive = item.Type === 'TvChannel';
  let subtitle = '';
  if (item.Type === 'Episode') {
    const s = item.ParentIndexNumber != null ? `S${item.ParentIndexNumber}` : '';
    const e = item.IndexNumber != null ? `E${item.IndexNumber}` : '';
    subtitle = [item.SeriesName, `${s}${e}`].filter(Boolean).join(' • ');
  } else if (isAudio) {
    subtitle = [item.Artists?.join(', '), item.Album].filter(Boolean).join(' • ');
  } else if (item.ProductionYear) {
    subtitle = String(item.ProductionYear);
  }

  const streams = item.MediaSources?.[0]?.MediaStreams || item.MediaStreams || [];
  const audios = streams.filter((s) => s.Type === 'Audio');
  const preferredAudio =
    audios.find((s) => s.IsDefault) ||
    audios.find((s) => /^(en|eng)/i.test(s.Language || '')) ||
    audios[0] ||
    null;

  return {
    source: 'jellyfin',
    id: item.Id,
    title: item.Name,
    subtitle,
    thumbnail: jfImageUrl(auth, item.Id, 'Primary', 480),
    durationSeconds: ticksToSeconds(item.RunTimeTicks),
    resumeSeconds: ticksToSeconds(item.UserData?.PlaybackPositionTicks),
    mediaSourceId: item.MediaSources?.[0]?.Id || item.Id,
    defaultAudioIndex: preferredAudio ? preferredAudio.Index : null,
    mediaType: isAudio ? 'Audio' : 'Video',
    isLive,
    isPlayed: Boolean(item.UserData?.Played),
    rawType: item.Type,
  };
}

function isContainerType(type) {
  return [
    'Series',
    'Season',
    'Playlist',
    'BoxSet',
    'CollectionFolder',
    'Folder',
    'UserView',
    'MusicAlbum',
    'MusicArtist',
    'PhotoAlbum',
  ].includes(type);
}

export default function JellyfinView({ auth, onAuthChange, onPlayQueue, refreshKey = 0 }) {
  // Login state
  const [serverUrl, setServerUrl] = useState(auth?.serverUrl || '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loginMode, setLoginMode] = useState('password'); // 'password' | 'quickconnect'
  const [qcData, setQcData] = useState(null);
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);

  // Browsing state
  const [section, setSection] = useState('home'); // 'home' | 'playlists' | 'libraries' | 'favorites' | 'livetv' | 'search'
  const [views, setViews] = useState([]);
  const [resumeItems, setResumeItems] = useState([]);
  const [nextUpItems, setNextUpItems] = useState([]);
  const [latestItems, setLatestItems] = useState([]);
  const [playlists, setPlaylists] = useState([]);
  const [favorites, setFavorites] = useState([]);
  const [liveChannels, setLiveChannels] = useState([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [browseError, setBrowseError] = useState('');

  // Drill-down stack: [{ title, kind, id, itemType, items }]
  const [stack, setStack] = useState([]);

  // Quick Connect polling
  useEffect(() => {
    if (!qcData || auth) return;
    const interval = setInterval(async () => {
      try {
        const res = await api.jfQuickConnectPoll(qcData.serverUrl, qcData.secret);
        if (res.authenticated) {
          clearInterval(interval);
          setQcData(null);
          onAuthChange({
            serverUrl: res.serverUrl,
            accessToken: res.accessToken,
            userId: res.userId,
            username: res.username,
          });
        }
      } catch {
        // keep polling
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [qcData, auth, onAuthChange]);

  const handlePasswordLogin = async (e) => {
    e.preventDefault();
    setAuthError('');
    setAuthLoading(true);
    try {
      const res = await api.jfLogin(serverUrl, username, password);
      onAuthChange(res);
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthLoading(false);
    }
  };

  const handleStartQuickConnect = async () => {
    setAuthError('');
    setAuthLoading(true);
    try {
      const res = await api.jfQuickConnectInit(serverUrl);
      setQcData(res);
    } catch (err) {
      setAuthError(err.message);
    } finally {
      setAuthLoading(false);
    }
  };

  // Load Jellyfin views & home data when authenticated
  const loadHome = useCallback(async () => {
    if (!auth) return;
    setLoading(true);
    setBrowseError('');
    try {
      const results = await Promise.allSettled([
        api.jfViews(auth),
        api.jfResume(auth),
        api.jfNextUp(auth),
        api.jfLatest(auth),
        api.jfPlaylists(auth),
      ]);
      const [vRes, rRes, nRes, lRes, pRes] = results;
      if (vRes.status === 'fulfilled') setViews(vRes.value.Items || []);
      if (rRes.status === 'fulfilled') setResumeItems(rRes.value.Items || []);
      if (nRes.status === 'fulfilled') setNextUpItems(nRes.value.Items || []);
      if (lRes.status === 'fulfilled') setLatestItems(lRes.value.Items || []);
      if (pRes.status === 'fulfilled') setPlaylists(pRes.value.Items || []);

      if (results.every((r) => r.status === 'rejected')) {
        const firstErr = results.find((r) => r.status === 'rejected')?.reason;
        setBrowseError(firstErr?.message || 'Could not reach Jellyfin server.');
      }
    } catch (err) {
      setBrowseError(err.message || 'Could not reach Jellyfin server.');
    } finally {
      setLoading(false);
    }
  }, [auth]);

  useEffect(() => {
    if (auth) loadHome();
  }, [auth, loadHome, refreshKey]);

  // Refresh the currently open playlist/folder when returning from the player
  useEffect(() => {
    if (!auth || refreshKey === 0 || stack.length === 0) return;
    const top = stack[stack.length - 1];
    (async () => {
      try {
        let children = [];
        if (top.type === 'Playlist') {
          const res = await api.jfPlaylistItems(auth, top.id);
          children = res.Items || [];
        } else if (top.type === 'Series') {
          const res = await api.jfSeasons(auth, top.id);
          children = res.Items || [];
        } else if (top.type === 'Season' && top.seriesId) {
          const res = await api.jfEpisodes(auth, top.seriesId, top.id);
          children = res.Items || [];
        } else if (top.type === 'MusicArtist') {
          const res = await api.jfItems(auth, {
            artistIds: top.id,
            includeItemTypes: 'MusicAlbum',
            recursive: 'true',
            sortBy: 'ProductionYear,SortName',
          });
          children = res.Items || [];
        } else if (top.collectionType === 'livetv') {
          const res = await api.jfLiveTvChannels(auth);
          children = res.Items || [];
        } else if (top.collectionType === 'playlists') {
          const res = await api.jfPlaylists(auth);
          children = res.Items || [];
        } else {
          const res = await api.jfItems(auth, {
            parentId: top.id,
            sortBy: top.type === 'MusicAlbum' ? 'ParentIndexNumber,IndexNumber,SortName' : 'SortName',
            sortOrder: 'Ascending',
            limit: 200,
          });
          children = res.Items || [];
        }
        setStack((prev) =>
          prev.map((entry, i) => (i === prev.length - 1 ? { ...entry, items: children } : entry))
        );
      } catch {
        // non-fatal
      }
    })();
  }, [refreshKey]);

  const handleTogglePlayed = async (e, item) => {
    e.stopPropagation();
    const nextPlayed = !item.UserData?.Played;
    const patchList = (list) =>
      list.map((x) =>
        x.Id === item.Id
          ? {
              ...x,
              UserData: {
                ...(x.UserData || {}),
                Played: nextPlayed,
                PlaybackPositionTicks: nextPlayed ? 0 : x.UserData?.PlaybackPositionTicks,
                PlayedPercentage: nextPlayed ? 100 : 0,
              },
            }
          : x
      );
    setResumeItems((prev) => patchList(prev));
    setNextUpItems((prev) => patchList(prev));
    setLatestItems((prev) => patchList(prev));
    setFavorites((prev) => patchList(prev));
    setSearchResults((prev) => patchList(prev));
    setStack((prev) => prev.map((f) => ({ ...f, items: patchList(f.items) })));
    try {
      await api.jfSetPlayed(auth, item.Id, nextPlayed);
    } catch {
      // non-fatal
    }
  };

  const loadSectionData = async (sec) => {
    setSection(sec);
    setStack([]);
    setBrowseError('');
    if (!auth) return;
    setLoading(true);
    try {
      if (sec === 'playlists') {
        const res = await api.jfPlaylists(auth);
        setPlaylists(res.Items || []);
      } else if (sec === 'favorites') {
        const res = await api.jfItems(auth, {
          recursive: 'true',
          filters: 'IsFavorite',
          sortBy: 'SortName',
          limit: 100,
        });
        setFavorites(res.Items || []);
      } else if (sec === 'livetv') {
        const res = await api.jfLiveTvChannels(auth);
        setLiveChannels(res.Items || []);
      } else if (sec === 'home') {
        await loadHome();
      }
    } catch (err) {
      setBrowseError(err.message || 'Failed to load Jellyfin section.');
    } finally {
      setLoading(false);
    }
  };

  const handleSearch = async (e) => {
    e?.preventDefault();
    if (!searchQuery.trim() || !auth) return;
    setSection('search');
    setStack([]);
    setBrowseError('');
    setLoading(true);
    try {
      const res = await api.jfItems(auth, {
        searchTerm: searchQuery.trim(),
        recursive: 'true',
        limit: 80,
      });
      setSearchResults(res.Items || []);
    } catch (err) {
      setBrowseError(err.message || 'Jellyfin search failed.');
    } finally {
      setLoading(false);
    }
  };

  // Open any container (Library, Playlist, Series, Season, BoxSet, Album, Artist, Folder)
  const openContainer = async (item) => {
    setLoading(true);
    setBrowseError('');
    try {
      let children = [];
      if (item.Type === 'Playlist') {
        const res = await api.jfPlaylistItems(auth, item.Id);
        children = res.Items || [];
      } else if (item.Type === 'Series') {
        const res = await api.jfSeasons(auth, item.Id);
        children = res.Items || [];
      } else if (item.Type === 'Season') {
        const res = await api.jfEpisodes(auth, item.SeriesId, item.Id);
        children = res.Items || [];
      } else if (item.Type === 'MusicArtist') {
        const res = await api.jfItems(auth, {
          artistIds: item.Id,
          includeItemTypes: 'MusicAlbum',
          recursive: 'true',
          sortBy: 'ProductionYear,SortName',
        });
        children = res.Items || [];
      } else if (item.CollectionType === 'livetv') {
        const res = await api.jfLiveTvChannels(auth);
        children = res.Items || [];
      } else if (item.CollectionType === 'playlists') {
        const res = await api.jfPlaylists(auth);
        children = res.Items || [];
      } else {
        const res = await api.jfItems(auth, {
          parentId: item.Id,
          sortBy: item.Type === 'MusicAlbum' ? 'ParentIndexNumber,IndexNumber,SortName' : 'SortName',
          sortOrder: 'Ascending',
          limit: 200,
        });
        children = res.Items || [];
      }

      setStack((prev) => [
        ...prev,
        {
          id: item.Id,
          seriesId: item.SeriesId,
          title: item.Name,
          type: item.Type,
          collectionType: item.CollectionType,
          items: children,
        },
      ]);
    } catch (err) {
      setBrowseError(err.message || `Failed to open ${item.Name}.`);
    } finally {
      setLoading(false);
    }
  };

  const handleItemClick = (item, siblingList = null) => {
    if (isContainerType(item.Type)) {
      openContainer(item);
      return;
    }
    // Playable item! If part of a playlist, album, or season, queue all playable siblings from here!
    if (siblingList && siblingList.length > 1) {
      const playables = siblingList.filter((x) => !isContainerType(x.Type));
      const idx = playables.findIndex((x) => x.Id === item.Id);
      if (idx >= 0) {
        onPlayQueue(
          playables.map((x) => toPlayableItem(x, auth)),
          idx
        );
        return;
      }
    }
    onPlayQueue([toPlayableItem(item, auth)], 0);
  };

  const playContainerAll = (items, shuffle = false) => {
    const playables = items.filter((x) => !isContainerType(x.Type)).map((x) => toPlayableItem(x, auth));
    if (!playables.length) return;
    if (shuffle) {
      for (let i = playables.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [playables[i], playables[j]] = [playables[j], playables[i]];
      }
    }
    onPlayQueue(playables, 0);
  };

  // --- Not signed in: Jellyfin Connect Screen ---
  if (!auth) {
    return (
      <div className="max-w-lg mx-auto my-8 p-6 rounded-2xl bg-zinc-900 border border-zinc-800 shadow-xl">
        <div className="flex items-center gap-3 mb-5">
          <div className="p-3 rounded-xl bg-purple-600/20 text-purple-400">
            <Server className="w-7 h-7" />
          </div>
          <div>
            <h2 className="text-2xl font-bold text-white">Connect Jellyfin</h2>
            <p className="text-sm text-zinc-400">
              Access all libraries, playlists, TV shows, music &amp; Live TV
            </p>
          </div>
        </div>

        <div className="mb-5">
          <label className="block text-sm font-medium text-zinc-300 mb-1.5">
            Jellyfin Server Address
          </label>
          <input
            type="text"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="jellyfin.yourdomain.com or 192.168.1.50:8096"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            className="w-full px-4 py-3.5 rounded-xl bg-zinc-950 border border-zinc-700 text-white placeholder-zinc-500 focus:outline-none focus:border-purple-500"
          />
        </div>

        {/* Auth method toggle */}
        <div className="grid grid-cols-2 gap-2 mb-5 p-1 rounded-xl bg-zinc-950 border border-zinc-800">
          <button
            type="button"
            onClick={() => {
              setLoginMode('password');
              setQcData(null);
            }}
            className={`py-2.5 rounded-lg text-sm font-semibold flex items-center justify-center gap-2 ${
              loginMode === 'password' ? 'bg-purple-600 text-white' : 'text-zinc-400'
            }`}
          >
            <KeyRound className="w-4 h-4" />
            Username &amp; Password
          </button>
          <button
            type="button"
            onClick={() => setLoginMode('quickconnect')}
            className={`py-2.5 rounded-lg text-sm font-semibold flex items-center justify-center gap-2 ${
              loginMode === 'quickconnect' ? 'bg-purple-600 text-white' : 'text-zinc-400'
            }`}
          >
            <QrCode className="w-4 h-4" />
            Quick Connect
          </button>
        </div>

        {authError && (
          <div className="mb-4 p-3 rounded-xl bg-red-950/60 border border-red-700/60 text-red-300 text-sm">
            {authError}
          </div>
        )}

        {loginMode === 'password' ? (
          <form onSubmit={handlePasswordLogin} className="space-y-4">
            <input
              type="text"
              placeholder="Username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              className="w-full px-4 py-3.5 rounded-xl bg-zinc-950 border border-zinc-700 text-white placeholder-zinc-500 focus:outline-none focus:border-purple-500"
            />
            <input
              type="password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-4 py-3.5 rounded-xl bg-zinc-950 border border-zinc-700 text-white placeholder-zinc-500 focus:outline-none focus:border-purple-500"
            />
            <button
              type="submit"
              disabled={authLoading || !serverUrl}
              className="w-full py-3.5 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-bold text-base flex items-center justify-center gap-2"
            >
              {authLoading && <Loader2 className="w-5 h-5 animate-spin" />}
              Sign In to Jellyfin
            </button>
          </form>
        ) : (
          <div className="space-y-4 text-center">
            {qcData ? (
              <div className="p-6 rounded-xl bg-zinc-950 border border-purple-500/40">
                <p className="text-sm text-zinc-400 mb-2">
                  Approve this code in Jellyfin on your phone (Settings → Quick Connect):
                </p>
                <div className="text-5xl font-mono font-bold tracking-widest text-purple-400 my-4">
                  {qcData.code}
                </div>
                <div className="flex items-center justify-center gap-2 text-xs text-zinc-400">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Waiting for approval...
                </div>
              </div>
            ) : (
              <button
                type="button"
                disabled={authLoading || !serverUrl}
                onClick={handleStartQuickConnect}
                className="w-full py-3.5 rounded-xl bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-bold text-base"
              >
                {authLoading ? 'Generating Code...' : 'Get Quick Connect Code'}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  const currentFolder = stack[stack.length - 1];

  const renderCard = (item, siblingList = null) => {
    const isContainer = isContainerType(item.Type);
    const isPlayed = Boolean(item.UserData?.Played);
    const imgUrl = jfImageUrl(auth, item.Id, 'Primary', 420);
    const pct =
      item.UserData?.PlayedPercentage ||
      (item.RunTimeTicks && item.UserData?.PlaybackPositionTicks
        ? (item.UserData.PlaybackPositionTicks / item.RunTimeTicks) * 100
        : 0);

    return (
      <div
        key={item.Id}
        onClick={() => handleItemClick(item, siblingList)}
        className="group cursor-pointer text-left rounded-2xl bg-zinc-900 border border-zinc-800/80 hover:border-purple-500/70 overflow-hidden transition flex flex-col"
      >
        <div className="relative aspect-video bg-zinc-950 overflow-hidden">
          <img
            src={imgUrl}
            alt={item.Name}
            loading="lazy"
            onError={(e) => {
              e.currentTarget.style.display = 'none';
            }}
            className="w-full h-full object-cover group-hover:scale-105 transition duration-300"
          />
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            {item.Type === 'Playlist' && (
              <ListMusic className="w-10 h-10 text-purple-400/50" />
            )}
          </div>
          <div className="absolute top-2 left-2 px-2 py-0.5 rounded bg-black/75 text-[11px] font-bold uppercase text-zinc-200">
            {item.Type === 'CollectionFolder' ? item.CollectionType || 'Library' : item.Type}
          </div>
          {!isContainer && item.Type !== 'TvChannel' && (
            <button
              type="button"
              onClick={(e) => handleTogglePlayed(e, item)}
              title={isPlayed ? 'Watched (tap to mark unwatched)' : 'Unwatched (tap to mark watched)'}
              className={`absolute top-2 right-2 p-1.5 rounded-full transition ${
                isPlayed
                  ? 'bg-emerald-600 text-white shadow'
                  : 'bg-black/65 text-zinc-400 hover:text-white'
              }`}
            >
              <CheckCircle2 className="w-4 h-4" />
            </button>
          )}
          {item.RunTimeTicks > 0 && !isContainer && (
            <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-black/80 text-xs font-mono text-zinc-200">
              {formatDuration(ticksToSeconds(item.RunTimeTicks))}
            </div>
          )}
          {(item.ChildCount > 0 || item.RecursiveItemCount > 0) && isContainer && (
            <div className="absolute bottom-2 right-2 px-2 py-0.5 rounded bg-purple-600/90 text-xs font-bold text-white">
              {item.RecursiveItemCount || item.ChildCount} items
            </div>
          )}
          {pct > 1 && pct < 98 && (
            <div className="absolute bottom-0 inset-x-0 h-1.5 bg-zinc-800">
              <div className="h-full bg-purple-500" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
        <div className="p-3 flex-1 flex flex-col justify-between">
          <div className="font-semibold text-sm text-white line-clamp-2">{item.Name}</div>
          <div className="text-xs text-zinc-400 mt-1 truncate">
            {item.Type === 'Episode'
              ? `${item.SeriesName || ''} S${item.ParentIndexNumber || 0}E${item.IndexNumber || 0}`
              : item.Artists?.length
                ? item.Artists.join(', ')
                : item.ProductionYear || ''}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5">
      {/* Jellyfin Sub-Nav & Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {[
            { id: 'home', label: 'Home', icon: Home },
            { id: 'playlists', label: `Playlists (${playlists.length})`, icon: ListMusic },
            { id: 'libraries', label: 'All Libraries', icon: Folder },
            { id: 'favorites', label: 'Favorites', icon: Heart },
            { id: 'livetv', label: 'Live TV', icon: Radio },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = section === tab.id && stack.length === 0;
            return (
              <button
                key={tab.id}
                onClick={() => loadSectionData(tab.id)}
                className={`px-4 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-2 transition ${
                  active
                    ? 'bg-purple-600 text-white'
                    : 'bg-zinc-900 border border-zinc-800 text-zinc-300 hover:bg-zinc-800'
                }`}
              >
                <Icon className="w-4 h-4" />
                {tab.label}
              </button>
            );
          })}
        </div>

        <form onSubmit={handleSearch} className="flex gap-2 flex-1 max-w-md min-w-[240px]">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search movies, shows, playlists, music..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-white placeholder-zinc-500 text-sm focus:outline-none focus:border-purple-500"
            />
          </div>
          <button
            type="submit"
            className="px-4 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-sm font-semibold"
          >
            Search
          </button>
        </form>
      </div>

      {/* Error Banner */}
      {browseError && (
        <div className="p-4 rounded-xl bg-red-950/60 border border-red-700/60 text-red-300 text-sm flex items-center justify-between gap-3">
          <span>{browseError}</span>
          <button
            onClick={() => loadHome()}
            className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-semibold shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Loading Indicator */}
      {loading && (
        <div className="flex items-center gap-2 text-zinc-400 py-4">
          <Loader2 className="w-5 h-5 animate-spin text-purple-400" />
          <span>Loading Jellyfin...</span>
        </div>
      )}

      {/* Drill-down Container View (Playlist / Library / Series / Season / BoxSet / Album) */}
      {currentFolder ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-zinc-800">
            <div className="flex items-center gap-3">
              <button
                onClick={() => setStack((prev) => prev.slice(0, -1))}
                className="px-3.5 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-white flex items-center gap-1.5 text-sm font-semibold"
              >
                <ChevronLeft className="w-5 h-5" />
                Back
              </button>
              <div>
                <h2 className="text-xl font-bold text-white">{currentFolder.title}</h2>
                <p className="text-xs text-zinc-400">{currentFolder.items.length} items</p>
              </div>
            </div>

            {currentFolder.items.some((x) => !isContainerType(x.Type)) && (
              <div className="flex items-center gap-2">
                <button
                  onClick={() => playContainerAll(currentFolder.items, false)}
                  className="px-5 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-semibold text-sm flex items-center gap-2"
                >
                  <Play className="w-4 h-4" />
                  Play All
                </button>
                <button
                  onClick={() => playContainerAll(currentFolder.items, true)}
                  className="px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-semibold text-sm flex items-center gap-2"
                >
                  <Shuffle className="w-4 h-4" />
                  Shuffle
                </button>
              </div>
            )}
          </div>

          {/* Playlist / Tracklist view for Playlists, Seasons, and Albums */}
          {['Playlist', 'Season', 'MusicAlbum'].includes(currentFolder.type) ? (
            <div className="space-y-2">
              {currentFolder.items.map((item, idx) => {
                const isPlayed = Boolean(item.UserData?.Played);
                return (
                  <div
                    key={item.Id}
                    onClick={() => handleItemClick(item, currentFolder.items)}
                    className="w-full cursor-pointer p-3 rounded-xl bg-zinc-900/90 hover:bg-zinc-800 border border-zinc-800/80 flex items-center gap-4 text-left transition"
                  >
                    <span className="text-sm font-mono text-zinc-500 w-7 text-right shrink-0">
                      {idx + 1}
                    </span>
                    <img
                      src={jfImageUrl(auth, item.Id, 'Primary', 200)}
                      alt=""
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                      className="w-24 h-14 rounded-lg object-cover bg-zinc-950 shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-white truncate flex items-center gap-2">
                        <span className="truncate">{item.Name}</span>
                        {isPlayed && (
                          <span className="px-2 py-0.5 rounded bg-emerald-600/20 text-emerald-400 text-[11px] font-bold shrink-0">
                            Watched
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-zinc-400 truncate mt-0.5">
                        {item.Type === 'Episode'
                          ? `${item.SeriesName || ''} • S${item.ParentIndexNumber || 0}E${item.IndexNumber || 0}`
                          : item.Artists?.length
                            ? `${item.Artists.join(', ')} • ${item.Album || ''}`
                            : item.Overview || item.Type}
                      </div>
                    </div>
                    <div className="text-sm font-mono text-zinc-400 shrink-0 flex items-center gap-3">
                      {item.MediaType === 'Audio' && <Music className="w-4 h-4 text-purple-400" />}
                      <span>{formatDuration(ticksToSeconds(item.RunTimeTicks))}</span>
                      <button
                        type="button"
                        onClick={(e) => handleTogglePlayed(e, item)}
                        title={isPlayed ? 'Watched (tap to mark unwatched)' : 'Mark watched'}
                        className={`p-2 rounded-full transition ${
                          isPlayed
                            ? 'bg-emerald-600/25 text-emerald-400 hover:bg-emerald-600/40'
                            : 'bg-zinc-800 text-zinc-400 hover:text-white'
                        }`}
                      >
                        <CheckCircle2 className="w-5 h-5" />
                      </button>
                    </div>
                  </div>
                );
              })}
              {currentFolder.items.length === 0 && !loading && (
                <p className="text-zinc-500 py-8 text-center">This folder is empty.</p>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
              {currentFolder.items.map((item) => renderCard(item, currentFolder.items))}
            </div>
          )}
        </div>
      ) : (
        <>
          {/* HOME SECTION */}
          {section === 'home' && (
            <div className="space-y-8">
              {/* Quick Library Bar */}
              {views.length > 0 && (
                <div>
                  <h3 className="text-base font-bold text-zinc-300 mb-3 flex items-center gap-2">
                    <Folder className="w-4 h-4 text-purple-400" />
                    Your Libraries
                  </h3>
                  <div className="flex flex-wrap gap-3">
                    {views.map((v) => (
                      <button
                        key={v.Id}
                        onClick={() => openContainer(v)}
                        className="px-5 py-3.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 hover:border-purple-500/60 text-white font-semibold text-sm flex items-center gap-2.5 transition"
                      >
                        {v.CollectionType === 'movies' ? (
                          <Film className="w-4 h-4 text-purple-400" />
                        ) : v.CollectionType === 'tvshows' ? (
                          <Tv className="w-4 h-4 text-purple-400" />
                        ) : v.CollectionType === 'playlists' ? (
                          <ListMusic className="w-4 h-4 text-purple-400" />
                        ) : v.CollectionType === 'music' ? (
                          <Music className="w-4 h-4 text-purple-400" />
                        ) : (
                          <Folder className="w-4 h-4 text-purple-400" />
                        )}
                        {v.Name}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Playlists Highlight Row */}
              {playlists.length > 0 && (
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <h3 className="text-base font-bold text-zinc-300 flex items-center gap-2">
                      <ListMusic className="w-4 h-4 text-purple-400" />
                      Your Playlists
                    </h3>
                    <button
                      onClick={() => loadSectionData('playlists')}
                      className="text-xs font-semibold text-purple-400 hover:text-purple-300"
                    >
                      View all →
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                    {playlists.slice(0, 10).map((pl) => renderCard(pl))}
                  </div>
                </div>
              )}

              {/* Continue Watching */}
              {resumeItems.length > 0 && (
                <div>
                  <h3 className="text-base font-bold text-zinc-300 mb-3 flex items-center gap-2">
                    <Clock className="w-4 h-4 text-purple-400" />
                    Continue Watching
                  </h3>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                    {resumeItems.map((item) => renderCard(item))}
                  </div>
                </div>
              )}

              {/* Next Up */}
              {nextUpItems.length > 0 && (
                <div>
                  <h3 className="text-base font-bold text-zinc-300 mb-3">Next Up</h3>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                    {nextUpItems.map((item) => renderCard(item))}
                  </div>
                </div>
              )}

              {/* Recently Added */}
              {latestItems.length > 0 && (
                <div>
                  <h3 className="text-base font-bold text-zinc-300 mb-3">Recently Added</h3>
                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                    {latestItems.map((item) => renderCard(item))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* PLAYLISTS SECTION */}
          {section === 'playlists' && (
            <div>
              <h3 className="text-lg font-bold text-white mb-4">
                All Jellyfin Playlists ({playlists.length})
              </h3>
              {playlists.length === 0 && !loading ? (
                <p className="text-zinc-500 py-8">No playlists found on your Jellyfin server.</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                  {playlists.map((pl) => renderCard(pl))}
                </div>
              )}
            </div>
          )}

          {/* ALL LIBRARIES SECTION */}
          {section === 'libraries' && (
            <div>
              <h3 className="text-lg font-bold text-white mb-4">All Libraries</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
                {views.map((v) => renderCard(v))}
              </div>
            </div>
          )}

          {/* FAVORITES SECTION */}
          {section === 'favorites' && (
            <div>
              <h3 className="text-lg font-bold text-white mb-4">Favorites</h3>
              {favorites.length === 0 && !loading ? (
                <p className="text-zinc-500 py-8">No favorites yet.</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                  {favorites.map((item) => renderCard(item, favorites))}
                </div>
              )}
            </div>
          )}

          {/* LIVE TV SECTION */}
          {section === 'livetv' && (
            <div>
              <h3 className="text-lg font-bold text-white mb-4">Live TV Channels</h3>
              {liveChannels.length === 0 && !loading ? (
                <p className="text-zinc-500 py-8">No Live TV channels configured on Jellyfin.</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                  {liveChannels.map((ch) => renderCard(ch))}
                </div>
              )}
            </div>
          )}

          {/* SEARCH RESULTS */}
          {section === 'search' && (
            <div>
              <h3 className="text-lg font-bold text-white mb-4">
                Search results for "{searchQuery}" ({searchResults.length})
              </h3>
              {searchResults.length === 0 && !loading ? (
                <p className="text-zinc-500 py-8">No matching items found.</p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
                  {searchResults.map((item) => renderCard(item, searchResults))}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
