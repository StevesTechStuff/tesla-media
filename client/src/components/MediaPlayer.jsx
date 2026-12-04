import React, { useEffect, useRef, useState, useCallback } from 'react';
import JSMpeg from '@cycjimmy/jsmpeg-player';
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  X,
  ListVideo,
  Shuffle,
  Monitor,
  Car,
  Loader2,
  Music,
  AlertCircle,
  CheckCircle2,
  Subtitles,
  Moon,
  Sun,
} from 'lucide-react';
import {
  api,
  buildNativeStreamUrl,
  buildWsStreamUrl,
  formatDuration,
  saveYtProgress,
} from '../lib/api.js';
import { WebCodecsPlayer, supportsWebCodecs } from '../lib/webcodecsPlayer.js';

export default function MediaPlayer({
  queue,
  currentIndex,
  onSelectIndex,
  onShuffleQueue,
  onClose,
  auth,
  settings,
  onUpdateSettings,
}) {
  const item = queue[currentIndex];
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const nativeRef = useRef(null);
  const jsmpegRef = useRef(null);
  const webcodecsRef = useRef(null);
  const hideTimerRef = useRef(null);
  const progressReportRef = useRef(null);
  const currentTimeRef = useRef(item?.resumeSeconds || 0);
  const playSessionIdRef = useRef(`teslamedia-${Date.now()}`);
  const markedPlayedRef = useRef(Boolean(item?.isPlayed));

  const [isPlaying, setIsPlaying] = useState(true);
  const [isPlayed, setIsPlayed] = useState(Boolean(item?.isPlayed));
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [currentTime, setCurrentTime] = useState(item?.resumeSeconds || 0);
  const [seekOffset, setSeekOffset] = useState(item?.resumeSeconds || 0);
  const [streamVersion, setStreamVersion] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [showHud, setShowHud] = useState(true);
  const [showQueue, setShowQueue] = useState(false);
  const [showTracks, setShowTracks] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [forceMpeg1, setForceMpeg1] = useState(false);
  const [dimLevel, setDimLevel] = useState(0); // 0 = 100%, 0.25 = 75%, 0.5 = 50% night dimmer
  const [speed, setSpeed] = useState(1); // 1 | 1.25 | 1.5 | 2
  const [upNextDismissed, setUpNextDismissed] = useState(false);
  const [doubleTapFeedback, setDoubleTapFeedback] = useState(null); // 'back' | 'forward' | null
  const lastTapRef = useRef({ time: 0, zone: null });
  const feedbackTimerRef = useRef(null);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const reconnectTimerRef = useRef(null);
  const reconnectCountRef = useRef(0);
  const lastDataAtRef = useRef(Date.now());
  const isScrubbingRef = useRef(false);
  const pausedAtRef = useRef(0);

  // Jellyfin Audio & Subtitle tracks
  const [audioTracks, setAudioTracks] = useState([]);
  const [subtitleTracks, setSubtitleTracks] = useState([]);
  const [selectedAudioIndex, setSelectedAudioIndex] = useState(item?.defaultAudioIndex ?? null);
  const [selectedSubtitleIndex, setSelectedSubtitleIndex] = useState(-1); // -1 = Off

  const mode = settings.playerMode; // 'canvas' | 'native'
  const quality = settings.quality; // '480p' | '720p' | '1080p'
  const duration = item?.durationSeconds || 0;
  const isAudioOnly = item?.mediaType === 'Audio';

  const canWebCodecs = supportsWebCodecs();
  const effectiveCodec =
    isAudioOnly || forceMpeg1 || settings.canvasCodec === 'mpeg1'
      ? 'mpeg1'
      : settings.canvasCodec === 'h264' || (settings.canvasCodec !== 'mpeg1' && canWebCodecs)
        ? 'h264'
        : 'mpeg1';

  const resetHudTimer = useCallback(() => {
    setShowHud(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    hideTimerRef.current = setTimeout(() => {
      if (!showQueue && !showTracks) setShowHud(false);
    }, 3500);
  }, [showQueue, showTracks]);

  // Always auto-hide HUD 3.5s after playback starts (fixes stuck center buttons on initial load)
  useEffect(() => {
    if (!isLoading && !error) {
      resetHudTimer();
    }
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [isLoading, error, resetHudTimer]);

  // Helper to unlock / resume WebAudio context (prevents silent audio after seek in Chrome/Tesla)
  const unlockAudio = useCallback((playerInstance) => {
    try {
      webcodecsRef.current?.unlockAudio?.();
      const p = playerInstance || jsmpegRef.current;
      p?.audioOut?.unlock?.();
      if (p?.audioOut?.context?.state === 'suspended') {
        p.audioOut.context.resume().catch(() => {});
      }
    } catch {
      // ignore
    }
  }, []);

  // Reset fallback flag when user explicitly changes Canvas Decoder setting
  useEffect(() => {
    setForceMpeg1(false);
  }, [settings.canvasCodec]);

  // Fetch Jellyfin audio & subtitle tracks when playing a Jellyfin video
  useEffect(() => {
    setAudioTracks([]);
    setSubtitleTracks([]);
    setSelectedAudioIndex(item?.defaultAudioIndex ?? null);
    setSelectedSubtitleIndex(-1);
    setShowTracks(false);
    setForceMpeg1(false);

    if (!item || item.source !== 'jellyfin' || !auth || isAudioOnly || item.isLive) return;
    let cancelled = false;
    api
      .jfItem(auth, item.id)
      .then((details) => {
        if (cancelled) return;
        const streams = details?.MediaSources?.[0]?.MediaStreams || details?.MediaStreams || [];
        const audios = streams.filter((s) => s.Type === 'Audio');
        const subs = streams.filter((s) => s.Type === 'Subtitle');
        setAudioTracks(audios);
        setSubtitleTracks(subs);
        // Auto-select Jellyfin's default or English audio track if not already chosen
        if (item?.defaultAudioIndex == null && audios.length > 0) {
          const preferred =
            audios.find((a) => a.IsDefault) ||
            audios.find((a) => /^(en|eng)/i.test(a.Language || '')) ||
            audios[0];
          if (preferred) setSelectedAudioIndex(preferred.Index);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [item?.id, item?.source, item?.defaultAudioIndex, auth, isAudioOnly, item?.isLive]);

  // Schedule silent auto-reconnect through cellular dead zones & cell->Wi-Fi handoffs (up to 10 tries)
  const triggerAutoReconnect = useCallback((fallbackMsg) => {
    if (reconnectCountRef.current >= 10) {
      setReconnectAttempt(0);
      setIsLoading(false);
      setError(fallbackMsg || 'Stream disconnected. Tap retry or switch quality.');
      return;
    }
    const attempt = reconnectCountRef.current + 1;
    reconnectCountRef.current = attempt;
    setReconnectAttempt(attempt);
    setError('');
    const delayMs = Math.min(1200 + attempt * 600, 4000);
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = setTimeout(() => {
      lastDataAtRef.current = Date.now();
      setSeekOffset(Math.floor(currentTimeRef.current));
      setStreamVersion((v) => v + 1);
    }, delayMs);
  }, []);

  useEffect(() => {
    return () => {
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    };
  }, []);

  // Stall watchdog + network change listener (fixes cell -> Wi-Fi handoff zombie WebSockets!)
  useEffect(() => {
    if (mode !== 'canvas' || !item) return;

    const handleNetworkShift = () => {
      // When switching from cellular to Wi-Fi (or coming back online), reconnect immediately if stalled
      if (isPlaying && !error && Date.now() - lastDataAtRef.current > 2000) {
        triggerAutoReconnect('Network changed — reconnecting...');
      }
    };

    window.addEventListener('online', handleNetworkShift);
    const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    conn?.addEventListener?.('change', handleNetworkShift);

    const watchdog = setInterval(() => {
      if (!isPlaying || isLoading || error || reconnectAttempt > 0) return;
      // If no binary WebSocket packets arrived for 6 seconds while playing, socket is a half-open zombie
      if (Date.now() - lastDataAtRef.current > 6000) {
        triggerAutoReconnect('Connection stalled — reconnecting...');
      }
    }, 2000);

    return () => {
      window.removeEventListener('online', handleNetworkShift);
      conn?.removeEventListener?.('change', handleNetworkShift);
      clearInterval(watchdog);
    };
  }, [mode, item?.id, isPlaying, isLoading, error, reconnectAttempt, triggerAutoReconnect]);

  // Keep ref in sync with latest currentTime so unmount/stop never reports stale 0
  useEffect(() => {
    currentTimeRef.current = currentTime;
  }, [currentTime]);

  // Reset position when switching tracks/videos (skip redundant bump on initial mount)
  const prevItemIdRef = useRef(item?.id);
  useEffect(() => {
    if (prevItemIdRef.current === item?.id) return;
    prevItemIdRef.current = item?.id;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectCountRef.current = 0;
    setReconnectAttempt(0);
    lastDataAtRef.current = Date.now();
    const startSec = item?.resumeSeconds || 0;
    playSessionIdRef.current = `teslamedia-${Date.now()}`;
    markedPlayedRef.current = Boolean(item?.isPlayed);
    setIsPlayed(Boolean(item?.isPlayed));
    setSeekOffset(startSec);
    setCurrentTime(startSec);
    currentTimeRef.current = startSec;
    setIsPlaying(true);
    setError('');
    setIsLoading(true);
    setUpNextDismissed(false);
    resetHudTimer();
  }, [item?.id, currentIndex, item?.resumeSeconds, item?.isPlayed, resetHudTimer]);

  const markJellyfinWatched = useCallback(
    async (played = true) => {
      if (!item || item.source !== 'jellyfin' || !auth) return;
      markedPlayedRef.current = played;
      setIsPlayed(played);
      try {
        await api.jfSetPlayed(auth, item.id, played);
      } catch {
        // non-fatal
      }
    },
    [item, auth]
  );

  const handleEnded = useCallback(() => {
    if (item?.source === 'jellyfin' && !item.isLive) {
      markJellyfinWatched(true);
    }
    if (settings.autoPlayNext && currentIndex < queue.length - 1) {
      onSelectIndex(currentIndex + 1);
    } else {
      setIsPlaying(false);
    }
  }, [item, markJellyfinWatched, settings.autoPlayNext, currentIndex, queue.length, onSelectIndex]);

  // Canvas Mode (WebCodecs H.264 hardware decoder OR JSMpeg MPEG-1 universal fallback — zero <video> tag)
  useEffect(() => {
    if (!item || mode !== 'canvas') return;

    let destroyed = false;
    setIsLoading(true);
    setError('');

    const wsUrl = buildWsStreamUrl({
      item,
      auth,
      start: seekOffset,
      quality,
      codec: effectiveCodec,
      speed,
      audioStreamIndex: selectedAudioIndex,
      subtitleStreamIndex: selectedSubtitleIndex,
    });

    if (effectiveCodec === 'h264') {
      let wcPlayer = null;
      try {
        wcPlayer = new WebCodecsPlayer(wsUrl, {
          canvas: canvasRef.current,
          volume: isMuted ? 0 : volume,
          onData: () => {
            lastDataAtRef.current = Date.now();
          },
          onOpen: () => {
            lastDataAtRef.current = Date.now();
            if (!destroyed && item.source === 'jellyfin') {
              api.jfProgress(auth, {
                event: 'start',
                itemId: item.id,
                mediaSourceId: item.mediaSourceId,
                playSessionId: playSessionIdRef.current,
                positionSeconds: seekOffset,
                isPaused: false,
              });
            }
          },
          onReady: () => {
            if (!destroyed) {
              reconnectCountRef.current = 0;
              setReconnectAttempt(0);
              setIsLoading(false);
              setIsPlaying(true);
            }
          },
          onEnded: () => {
            if (!destroyed) handleEnded();
          },
          onDecoderError: (msg) => {
            if (destroyed) return;
            fetch('/api/client-log', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                event: 'webcodecs-fallback',
                detail: `${msg} (ua=${navigator.userAgent.slice(0, 120)})`,
              }),
            }).catch(() => {});
            // True client-side WebCodecs decoder failure -> fall back to JSMpeg once
            if (settings.canvasCodec === 'auto' && !forceMpeg1) {
              console.warn('[WebCodecs] Decoder unsupported/failed, falling back to JSMpeg:', msg);
              setForceMpeg1(true);
              return;
            }
            setIsLoading(false);
            setError(msg || 'WebCodecs H.264 decoder failed.');
          },
          onError: (msg) => {
            if (destroyed) return;
            // Never blame WebCodecs for server/network errors; stop looping on fatal server errors
            if (/bot check|unavailable|Private video|Missing/i.test(msg || '')) {
              setReconnectAttempt(0);
              setIsLoading(false);
              setError(msg);
              return;
            }
            triggerAutoReconnect(msg || 'Stream disconnected.');
          },
        });
        webcodecsRef.current = wcPlayer;
      } catch (err) {
        if (settings.canvasCodec === 'auto' && !forceMpeg1) {
          setForceMpeg1(true);
        } else {
          setError(`WebCodecs error: ${err.message}`);
          setIsLoading(false);
        }
      }

      return () => {
        destroyed = true;
        if (item.source === 'jellyfin') {
          api.jfProgress(auth, {
            event: 'stop',
            itemId: item.id,
            mediaSourceId: item.mediaSourceId,
            playSessionId: playSessionIdRef.current,
            positionSeconds: currentTimeRef.current,
            isPaused: true,
          });
        }
        wcPlayer?.destroy();
        webcodecsRef.current = null;
      };
    }

    // JSMpeg (MPEG-1 + MP2) universal canvas fallback
    let player = null;
    let prebufferTimer = null;
    let startedPlayback = false;
    const jsmpegOpts = {
      canvas: canvasRef.current,
      audio: true,
      video: !isAudioOnly,
      autoplay: false,
      loop: false,
      disableGl: false,
      pauseWhenHidden: false,
      reconnectInterval: 0,
      videoBufferSize: 4 * 1024 * 1024,
      audioBufferSize: 1024 * 1024,
      maxAudioLag: 0.5,
      onVideoDecode: () => {
        if (!destroyed) setIsLoading(false);
      },
      onAudioDecode: () => {
        if (!destroyed && isAudioOnly) setIsLoading(false);
      },
    };
    try {
      try {
        player = new JSMpeg.Player(wsUrl, jsmpegOpts);
      } catch (glErr) {
        // Fallback to Canvas 2D renderer if WebGL context is unavailable
        console.warn('[JSMpeg] WebGL failed, falling back to Canvas 2D:', glErr.message);
        player = new JSMpeg.Player(wsUrl, { ...jsmpegOpts, disableGl: true });
      }
      player.volume = isMuted ? 0 : volume;
      jsmpegRef.current = player;

      const socket = player?.source?.socket;
      if (socket) {
        socket.addEventListener('open', () => {
          if (!destroyed && item.source === 'jellyfin') {
            api.jfProgress(auth, {
              event: 'start',
              itemId: item.id,
              mediaSourceId: item.mediaSourceId,
              playSessionId: playSessionIdRef.current,
              positionSeconds: seekOffset,
              isPaused: false,
            });
          }
        });
        socket.addEventListener('message', () => {
          lastDataAtRef.current = Date.now();
          if (destroyed || startedPlayback || prebufferTimer) return;
          prebufferTimer = setTimeout(() => {
            if (destroyed || !player) return;
            startedPlayback = true;
            reconnectCountRef.current = 0;
            setReconnectAttempt(0);
            unlockAudio(player);
            player.play();
            setIsPlaying(true);
            setIsLoading(false);
          }, 1500);
        });
        socket.addEventListener('close', (ev) => {
          if (destroyed) return;
          if (prebufferTimer) clearTimeout(prebufferTimer);
          if (ev.code === 1000 && ev.reason === 'EOF') {
            handleEnded();
          } else if (ev.code !== 1000 && ev.code !== 1005) {
            if (/bot check|unavailable|Private video|Missing/i.test(ev.reason || '')) {
              setReconnectAttempt(0);
              setIsLoading(false);
              setError(ev.reason);
              return;
            }
            triggerAutoReconnect(ev.reason || 'Stream disconnected.');
          }
        });
      }
    } catch (err) {
      setError(`Canvas player error: ${err.message}`);
      setIsLoading(false);
    }

    return () => {
      destroyed = true;
      if (prebufferTimer) clearTimeout(prebufferTimer);
      if (item.source === 'jellyfin') {
        api.jfProgress(auth, {
          event: 'stop',
          itemId: item.id,
          mediaSourceId: item.mediaSourceId,
          playSessionId: playSessionIdRef.current,
          positionSeconds: currentTimeRef.current,
          isPaused: true,
        });
      }
      if (player) {
        try {
          // Stop queued WebAudio nodes and let JSMpeg.Player.destroy() cleanly close
          // and reset WebAudioOut.CachedContext without leaving a stale closed context.
          player.pause?.();
          player.audioOut?.stop?.();
          player.destroy();
        } catch {
          // ignore
        }
      }
      jsmpegRef.current = null;
    };
  }, [
    item?.id,
    mode,
    effectiveCodec,
    seekOffset,
    quality,
    speed,
    streamVersion,
    isAudioOnly,
    selectedAudioIndex,
    selectedSubtitleIndex,
  ]);

  // Report start/stop for Native mode as well
  useEffect(() => {
    if (!item || mode !== 'native' || item.source !== 'jellyfin') return;
    api.jfProgress(auth, {
      event: 'start',
      itemId: item.id,
      mediaSourceId: item.mediaSourceId,
      playSessionId: playSessionIdRef.current,
      positionSeconds: currentTimeRef.current,
      isPaused: false,
    });
    return () => {
      api.jfProgress(auth, {
        event: 'stop',
        itemId: item.id,
        mediaSourceId: item.mediaSourceId,
        playSessionId: playSessionIdRef.current,
        positionSeconds: currentTimeRef.current,
        isPaused: true,
      });
    };
  }, [item?.id, mode, auth]);

  // Auto-mark watched on Jellyfin once >= 90% of duration has been watched
  useEffect(() => {
    if (
      !item ||
      item.source !== 'jellyfin' ||
      item.isLive ||
      !duration ||
      markedPlayedRef.current
    ) {
      return;
    }
    if (currentTime / duration >= 0.9) {
      markJellyfinWatched(true);
    }
  }, [item, currentTime, duration, markJellyfinWatched]);

  // Track elapsed time in Canvas mode (scaled by playback speed)
  useEffect(() => {
    if (mode !== 'canvas' || !isPlaying || isLoading) return;
    const interval = setInterval(() => {
      if (isScrubbingRef.current) return;
      setCurrentTime((t) => {
        const next = t + speed;
        return duration > 0 ? Math.min(next, duration) : next;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [mode, isPlaying, isLoading, duration, speed]);

  // Sync playback speed in Native mode
  useEffect(() => {
    if (mode === 'native' && nativeRef.current) {
      nativeRef.current.playbackRate = speed;
    }
  }, [mode, speed]);

  // Periodic progress reporting: Jellyfin (server) + YouTube (localStorage resume)
  useEffect(() => {
    if (!item || item.isLive) return;
    progressReportRef.current = setInterval(() => {
      if (item.source === 'jellyfin') {
        api.jfProgress(auth, {
          event: 'progress',
          itemId: item.id,
          mediaSourceId: item.mediaSourceId,
          playSessionId: playSessionIdRef.current,
          positionSeconds: currentTimeRef.current,
          isPaused: !isPlaying,
        });
      } else if (item.source === 'youtube') {
        saveYtProgress(item.id, currentTimeRef.current, duration);
      }
    }, 10000);
    return () => {
      clearInterval(progressReportRef.current);
      if (item.source === 'youtube') {
        saveYtProgress(item.id, currentTimeRef.current, duration);
      }
    };
  }, [item?.id, item?.source, item?.isLive, auth, isPlaying, duration]);

  // Sync volume
  useEffect(() => {
    const effective = isMuted ? 0 : volume;
    if (webcodecsRef.current) {
      webcodecsRef.current.setVolume(effective);
    }
    if (jsmpegRef.current) {
      jsmpegRef.current.volume = effective;
    }
    if (nativeRef.current) {
      nativeRef.current.volume = effective;
      nativeRef.current.muted = isMuted;
    }
  }, [volume, isMuted]);

  // Hook Tesla steering-wheel / browser Media Session controls (Play, Pause, Next, Prev, Seek)
  useEffect(() => {
    if (!item || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: item.title || 'TeslaMedia',
        artist: item.subtitle || (item.source === 'jellyfin' ? 'Jellyfin' : 'YouTube'),
        artwork: item.thumbnail
          ? [{ src: item.thumbnail, sizes: '512x512', type: 'image/jpeg' }]
          : [{ src: '/logo.png', sizes: '512x512', type: 'image/png' }],
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => {
        if (!isPlaying) togglePlayPause();
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (isPlaying) togglePlayPause();
      });
      navigator.mediaSession.setActionHandler(
        'previoustrack',
        currentIndex > 0 ? () => onSelectIndex(currentIndex - 1) : null
      );
      navigator.mediaSession.setActionHandler(
        'nexttrack',
        currentIndex < queue.length - 1 ? () => onSelectIndex(currentIndex + 1) : null
      );
      navigator.mediaSession.setActionHandler('seekbackward', () =>
        seekTo(currentTimeRef.current - 10)
      );
      navigator.mediaSession.setActionHandler('seekforward', () =>
        seekTo(currentTimeRef.current + 10)
      );
    } catch {
      // ignore unsupported MediaSession handlers
    }
  }, [item, isPlaying, currentIndex, queue.length]);

  const togglePlayPause = () => {
    resetHudTimer();
    unlockAudio();
    if (mode === 'canvas') {
      if (isPlaying) {
        pausedAtRef.current = Date.now();
        if (webcodecsRef.current) {
          webcodecsRef.current.pause();
        } else {
          const player = jsmpegRef.current;
          const socket = player?.source?.socket;
          player?.pause();
          if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'pause' }));
          }
        }
        setIsPlaying(false);
        return;
      }

      // Resuming from pause: reset stall watchdog timestamp immediately
      lastDataAtRef.current = Date.now();
      const pausedMs = pausedAtRef.current ? Date.now() - pausedAtRef.current : 0;
      pausedAtRef.current = 0;

      // Pausing ffmpeg -re via SIGSTOP for >1.5s causes a massive wall-clock catch-up burst
      // on SIGCONT (which triggers audio buffer overflow/overlap). Restarting cleanly at the
      // current timestamp hits our 0ms HLS cache / HTTP Range seek with zero burst or double audio!
      if (!item.isLive && pausedMs > 1500) {
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectCountRef.current = 0;
        setReconnectAttempt(0);
        setSeekOffset(Math.floor(currentTimeRef.current));
        setStreamVersion((v) => v + 1);
        setIsPlaying(true);
        return;
      }

      if (webcodecsRef.current) {
        webcodecsRef.current.play();
        setIsPlaying(true);
        return;
      }
      const player = jsmpegRef.current;
      const socket = player?.source?.socket;
      player?.play();
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'resume' }));
      }
      setIsPlaying(true);
    } else if (nativeRef.current) {
      if (nativeRef.current.paused) {
        nativeRef.current.play().catch(() => {});
        setIsPlaying(true);
      } else {
        nativeRef.current.pause();
        setIsPlaying(false);
      }
    }
  };

  const seekTo = (targetSec) => {
    const clamped = Math.max(0, duration > 0 ? Math.min(targetSec, duration - 1) : targetSec);
    resetHudTimer();
    unlockAudio();
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectCountRef.current = 0;
    setReconnectAttempt(0);
    setCurrentTime(clamped);
    currentTimeRef.current = clamped;
    if (mode === 'canvas') {
      setSeekOffset(Math.floor(clamped));
      // Always bump streamVersion so seeking back to 0:00 restarts even if seekOffset was already 0
      setStreamVersion((v) => v + 1);
      setIsPlaying(true);
    } else if (nativeRef.current) {
      nativeRef.current.currentTime = clamped;
    }
  };

  const toggleFullscreen = async () => {
    resetHudTimer();
    try {
      if (!document.fullscreenElement) {
        await containerRef.current?.requestFullscreen?.();
        setIsFullscreen(true);
      } else {
        await document.exitFullscreen?.();
        setIsFullscreen(false);
      }
    } catch {
      // Tesla browser may disallow standard fullscreen API
    }
  };

  if (!item) return null;

  const nativeUrl =
    mode === 'native'
      ? buildNativeStreamUrl({
          item,
          auth,
          quality,
          audioStreamIndex: selectedAudioIndex,
          subtitleStreamIndex: selectedSubtitleIndex,
        })
      : '';

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-50 bg-black flex flex-col select-none"
      onClick={(e) => {
        unlockAudio();
        const rect = e.currentTarget.getBoundingClientRect();
        const ratio = (e.clientX - rect.left) / (rect.width || 1);
        const zone = ratio < 0.33 ? 'left' : ratio > 0.67 ? 'right' : 'center';
        const now = Date.now();

        // Double-tap left/right third to seek -10s / +10s
        if (
          !item.isLive &&
          !error &&
          zone !== 'center' &&
          lastTapRef.current.zone === zone &&
          now - lastTapRef.current.time < 340
        ) {
          lastTapRef.current = { time: 0, zone: null };
          const delta = zone === 'left' ? -10 : 10;
          seekTo(currentTimeRef.current + delta);
          setDoubleTapFeedback(zone === 'left' ? 'back' : 'forward');
          if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
          feedbackTimerRef.current = setTimeout(() => setDoubleTapFeedback(null), 650);
          return;
        }
        lastTapRef.current = { time: now, zone };

        if (showHud && !showQueue && !showTracks && !isLoading && !error) {
          if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
          setShowHud(false);
        } else {
          resetHudTimer();
        }
      }}
      onMouseMove={resetHudTimer}
    >
      {/* Main Video / Canvas Surface */}
      <div className="relative flex-1 flex items-center justify-center overflow-hidden bg-black">
        {mode === 'canvas' ? (
          <>
            <canvas
              key={`${effectiveCodec}-${streamVersion}`}
              ref={canvasRef}
              className={`max-w-full max-h-full w-full h-full object-contain ${isAudioOnly ? 'hidden' : 'block'}`}
            />
            {isAudioOnly && (
              <div className="flex flex-col items-center gap-6 p-8 text-center">
                {item.thumbnail ? (
                  <img
                    src={item.thumbnail}
                    alt={item.title}
                    className="w-64 h-64 rounded-2xl object-cover shadow-2xl border border-zinc-800"
                  />
                ) : (
                  <div className="w-64 h-64 rounded-2xl bg-zinc-900 flex items-center justify-center border border-zinc-800">
                    <Music className="w-24 h-24 text-zinc-500" />
                  </div>
                )}
                <div>
                  <h2 className="text-2xl font-bold text-white">{item.title}</h2>
                  {item.subtitle && <p className="text-zinc-400 mt-1 text-lg">{item.subtitle}</p>}
                </div>
              </div>
            )}
          </>
        ) : isAudioOnly ? (
          <div className="flex flex-col items-center gap-6 p-8 text-center">
            {item.thumbnail ? (
              <img
                src={item.thumbnail}
                alt={item.title}
                className="w-64 h-64 rounded-2xl object-cover shadow-2xl border border-zinc-800"
              />
            ) : (
              <div className="w-64 h-64 rounded-2xl bg-zinc-900 flex items-center justify-center">
                <Music className="w-24 h-24 text-zinc-500" />
              </div>
            )}
            <h2 className="text-2xl font-bold text-white">{item.title}</h2>
            <audio
              ref={nativeRef}
              src={nativeUrl}
              autoPlay
              onLoadedData={() => {
                setIsLoading(false);
                if (seekOffset > 0 && nativeRef.current) {
                  nativeRef.current.currentTime = seekOffset;
                }
              }}
              onTimeUpdate={() => setCurrentTime(nativeRef.current?.currentTime || 0)}
              onEnded={handleEnded}
              onError={() => {
                setIsLoading(false);
                setError('Native audio playback failed.');
              }}
            />
          </div>
        ) : (
          <video
            ref={nativeRef}
            src={nativeUrl}
            autoPlay
            playsInline
            className="max-w-full max-h-full w-full h-full object-contain"
            onLoadedData={() => {
              setIsLoading(false);
              if (seekOffset > 0 && nativeRef.current) {
                nativeRef.current.currentTime = seekOffset;
              }
            }}
            onTimeUpdate={() => setCurrentTime(nativeRef.current?.currentTime || 0)}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={handleEnded}
            onError={() => {
              setIsLoading(false);
              setError('Native video playback failed. Try switching to Any Gear (Canvas) mode.');
            }}
          />
        )}

        {/* Night-Driving Screen Dimmer Overlay */}
        {dimLevel > 0 && (
          <div
            className="absolute inset-0 bg-black pointer-events-none transition-opacity duration-300"
            style={{ opacity: dimLevel }}
          />
        )}

        {/* "Up Next" Countdown Card (final 12 seconds when another item is queued) */}
        {!item.isLive &&
          !error &&
          !isLoading &&
          !upNextDismissed &&
          duration > 20 &&
          currentIndex < queue.length - 1 &&
          duration - currentTime <= 12 &&
          duration - currentTime > 0 && (
            <div
              className="absolute bottom-28 right-5 z-30 w-80 max-w-[90vw] p-3.5 rounded-2xl bg-zinc-950/95 border border-zinc-700/80 shadow-2xl backdrop-blur-md flex flex-col gap-3"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                  Up Next in {Math.max(1, Math.ceil(duration - currentTime))}s
                </span>
                <button
                  onClick={() => setUpNextDismissed(true)}
                  className="p-1 rounded-lg hover:bg-zinc-800 text-zinc-400"
                  title="Dismiss"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <div className="flex items-center gap-3">
                {queue[currentIndex + 1]?.thumbnail && (
                  <img
                    src={queue[currentIndex + 1].thumbnail}
                    alt=""
                    className="w-20 h-12 rounded-lg object-cover bg-zinc-900 shrink-0"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-bold text-white truncate">
                    {queue[currentIndex + 1]?.title}
                  </div>
                  {queue[currentIndex + 1]?.subtitle && (
                    <div className="text-xs text-zinc-400 truncate">
                      {queue[currentIndex + 1].subtitle}
                    </div>
                  )}
                </div>
              </div>
              <button
                onClick={() => onSelectIndex(currentIndex + 1)}
                className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white font-bold text-sm flex items-center justify-center gap-2"
              >
                <Play className="w-4 h-4 fill-white" />
                Play Now
              </button>
            </div>
          )}

        {/* Double-Tap Seek Ripple Feedback */}
        {doubleTapFeedback && (
          <div
            className={`absolute top-1/2 -translate-y-1/2 z-20 px-6 py-4 rounded-2xl bg-black/75 border border-white/20 text-white font-extrabold text-xl flex items-center gap-2 pointer-events-none shadow-2xl ${
              doubleTapFeedback === 'back' ? 'left-12' : 'right-12'
            }`}
          >
            {doubleTapFeedback === 'back' ? (
              <>
                <RotateCcw className="w-6 h-6" />
                -10s
              </>
            ) : (
              <>
                +10s
                <RotateCw className="w-6 h-6" />
              </>
            )}
          </div>
        )}

        {/* Silent Cellular / Wi-Fi Auto-Reconnect Pill */}
        {reconnectAttempt > 0 && !error && (
          <div className="absolute top-20 left-1/2 -translate-x-1/2 z-20 px-4 py-2 rounded-full bg-zinc-900/90 border border-amber-500/50 text-amber-300 text-sm font-semibold flex items-center gap-2 shadow-xl backdrop-blur-md">
            <Loader2 className="w-4 h-4 animate-spin" />
            Reconnecting ({reconnectAttempt}/10)...
          </div>
        )}

        {/* Loading Spinner */}
        {isLoading && !error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/60 pointer-events-none gap-3">
            <Loader2 className="w-12 h-12 text-red-500 animate-spin" />
            <p className="text-zinc-300 text-base font-medium">
              Starting{' '}
              {mode === 'canvas'
                ? effectiveCodec === 'h264'
                  ? 'H.264 Canvas'
                  : 'JSMpeg Canvas'
                : 'Native'}{' '}
              stream ({quality})...
            </p>
          </div>
        )}

        {/* Error Banner */}
        {error && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 p-6 text-center gap-4">
            <AlertCircle className="w-14 h-14 text-red-500" />
            <p className="text-lg text-white max-w-lg">{error}</p>
            <div className="flex gap-3">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
                  reconnectCountRef.current = 0;
                  setReconnectAttempt(0);
                  lastDataAtRef.current = Date.now();
                  setError('');
                  setIsLoading(true);
                  setStreamVersion((v) => v + 1);
                }}
                className="px-6 py-3 rounded-xl bg-red-600 hover:bg-red-500 text-white font-semibold"
              >
                Retry Stream
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onUpdateSettings({
                    ...settings,
                    playerMode: mode === 'canvas' ? 'native' : 'canvas',
                  });
                }}
                className="px-6 py-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white font-semibold"
              >
                Switch to {mode === 'canvas' ? 'Native (Park)' : 'Canvas (Any Gear)'}
              </button>
            </div>
          </div>
        )}

        {/* Top HUD Bar */}
        <div
          className={`absolute top-0 inset-x-0 bg-gradient-to-b from-black/95 via-black/60 to-transparent px-3 py-3 flex flex-wrap items-center justify-between gap-2 transition-opacity duration-300 ${
            showHud ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <button
              onClick={onClose}
              className="p-2.5 rounded-xl bg-zinc-900/85 hover:bg-zinc-800 text-white border border-zinc-700/60 shrink-0"
              title="Close player"
            >
              <X className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 text-[11px] font-bold uppercase rounded bg-red-600/90 text-white shrink-0">
                  {item.source}
                </span>
                {item.isLive && (
                  <span className="px-2 py-0.5 text-[11px] font-bold uppercase rounded bg-emerald-600 text-white shrink-0">
                    LIVE
                  </span>
                )}
                <h2 className="text-base font-bold text-white truncate">{item.title}</h2>
              </div>
              {item.subtitle && (
                <p className="text-xs text-zinc-400 truncate">{item.subtitle}</p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {/* Night Dimmer Toggle (100% -> 75% -> 50%) */}
            <button
              onClick={() =>
                setDimLevel((d) => (d === 0 ? 0.25 : d === 0.25 ? 0.5 : 0))
              }
              className={`px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1 border ${
                dimLevel > 0
                  ? 'bg-indigo-600/30 border-indigo-500/60 text-indigo-200'
                  : 'bg-zinc-900/80 border-zinc-700 text-zinc-300 hover:bg-zinc-800'
              }`}
              title="Night driving dimmer (100% / 75% / 50%)"
            >
              {dimLevel > 0 ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
              <span>{Math.round((1 - dimLevel) * 100)}%</span>
            </button>

            {/* Jellyfin Audio & Subtitles Picker */}
            {item.source === 'jellyfin' &&
              (audioTracks.length > 0 || subtitleTracks.length > 0) && (
                <button
                  onClick={() => {
                    setShowTracks((s) => !s);
                    setShowQueue(false);
                  }}
                  className={`px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1 border ${
                    showTracks || selectedSubtitleIndex >= 0
                      ? 'bg-purple-600/30 border-purple-500 text-purple-200'
                      : 'bg-zinc-900/80 border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                  }`}
                  title="Switch Audio Language & Subtitles"
                >
                  <Subtitles className="w-3.5 h-3.5" />
                  <span>Audio / CC</span>
                </button>
              )}

            {/* Jellyfin Watched Toggle */}
            {item.source === 'jellyfin' && !item.isLive && (
              <button
                onClick={() => markJellyfinWatched(!isPlayed)}
                className={`px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1 border ${
                  isPlayed
                    ? 'bg-emerald-600/20 border-emerald-500/50 text-emerald-300'
                    : 'bg-zinc-900/80 border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                }`}
                title="Toggle Watched status on Jellyfin"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {isPlayed ? 'Watched' : 'Mark'}
              </button>
            )}

            {/* Playback Speed Cycle (1x -> 1.25x -> 1.5x -> 2x) */}
            {!item.isLive && (
              <button
                onClick={() => {
                  const order = [1, 1.25, 1.5, 2];
                  const next = order[(order.indexOf(speed) + 1) % order.length];
                  if (mode === 'canvas') {
                    setSeekOffset(Math.floor(currentTimeRef.current));
                  }
                  setSpeed(next);
                }}
                className={`px-2.5 py-2 rounded-xl text-xs font-bold border ${
                  speed !== 1
                    ? 'bg-amber-600/25 border-amber-500/60 text-amber-200'
                    : 'bg-zinc-900/80 border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                }`}
                title="Playback speed (1x / 1.25x / 1.5x / 2x)"
              >
                {speed}x
              </button>
            )}

            {/* Mode Toggle: Any Gear (Canvas + active codec badge) vs Park Only (Native) */}
            <button
              onClick={() => {
                setSeekOffset(Math.floor(currentTimeRef.current));
                onUpdateSettings({
                  ...settings,
                  playerMode: mode === 'canvas' ? 'native' : 'canvas',
                });
              }}
              className={`px-2.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 border ${
                mode === 'canvas'
                  ? 'bg-emerald-600/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-zinc-900/80 border-zinc-700 text-zinc-300'
              }`}
              title="Toggle Canvas (Any Gear) vs Native (Park Only)"
            >
              {mode === 'canvas' ? <Car className="w-3.5 h-3.5" /> : <Monitor className="w-3.5 h-3.5" />}
              {mode === 'canvas'
                ? `${effectiveCodec === 'h264' ? 'H.264' : 'JSMpeg'}`
                : 'Park'}
            </button>

            {/* Quality Selector */}
            <div className="flex rounded-xl overflow-hidden border border-zinc-700 bg-zinc-900/80">
              {['480p', '720p', '1080p'].map((q) => (
                <button
                  key={q}
                  onClick={() => {
                    if (q === quality) return;
                    setSeekOffset(Math.floor(currentTimeRef.current));
                    onUpdateSettings({ ...settings, quality: q });
                  }}
                  className={`px-2.5 py-2 text-xs font-semibold ${
                    quality === q ? 'bg-red-600 text-white' : 'text-zinc-300 hover:bg-zinc-800'
                  }`}
                >
                  {q}
                </button>
              ))}
            </div>

            {/* Queue / Playlist Button */}
            {queue.length > 1 && (
              <button
                onClick={() => setShowQueue((s) => !s)}
                className={`px-3.5 py-2.5 rounded-xl text-sm font-semibold flex items-center gap-2 border ${
                  showQueue
                    ? 'bg-red-600 border-red-500 text-white'
                    : 'bg-zinc-900/80 border-zinc-700 text-zinc-200 hover:bg-zinc-800'
                }`}
              >
                <ListVideo className="w-5 h-5" />
                <span>
                  {currentIndex + 1}/{queue.length}
                </span>
              </button>
            )}
          </div>
        </div>

        {/* Center-of-Screen Touch Controls: Rewind 10s, Play/Pause, Fast Forward 10s */}
        {!error && !isLoading && (
          <div
            className={`absolute inset-0 flex items-center justify-center pointer-events-none transition-opacity duration-300 ${
              showHud ? 'opacity-100' : 'opacity-0'
            }`}
          >
            <div
              className={`flex items-center gap-10 ${showHud ? 'pointer-events-auto' : 'pointer-events-none'}`}
              onClick={(e) => e.stopPropagation()}
            >
              {!item.isLive && (
                <button
                  onClick={() => seekTo(currentTime - 10)}
                  className="w-20 h-20 rounded-full bg-black/65 hover:bg-black/85 border border-white/20 backdrop-blur-md text-white flex flex-col items-center justify-center gap-0.5 shadow-2xl active:scale-95 transition"
                  title="Rewind 10 seconds"
                >
                  <RotateCcw className="w-7 h-7" />
                  <span className="text-xs font-bold">10s</span>
                </button>
              )}

              <button
                onClick={togglePlayPause}
                className="w-24 h-24 rounded-full bg-red-600/90 hover:bg-red-500 border-2 border-white/25 backdrop-blur-md text-white flex items-center justify-center shadow-2xl active:scale-95 transition"
                title={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? (
                  <Pause className="w-11 h-11 fill-white" />
                ) : (
                  <Play className="w-11 h-11 fill-white ml-1" />
                )}
              </button>

              {!item.isLive && (
                <button
                  onClick={() => seekTo(currentTime + 10)}
                  className="w-20 h-20 rounded-full bg-black/65 hover:bg-black/85 border border-white/20 backdrop-blur-md text-white flex flex-col items-center justify-center gap-0.5 shadow-2xl active:scale-95 transition"
                  title="Fast forward 10 seconds"
                >
                  <RotateCw className="w-7 h-7" />
                  <span className="text-xs font-bold">10s</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Bottom HUD Controls */}
        <div
          className={`absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/95 via-black/70 to-transparent p-5 pt-10 transition-opacity duration-300 ${
            showHud ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Seek Bar */}
          {!item.isLive && duration > 0 && (
            <div className="flex items-center gap-4 mb-4">
              <span className="text-sm font-mono text-zinc-300 w-16 text-right">
                {formatDuration(currentTime)}
              </span>
              <input
                type="range"
                min={0}
                max={duration}
                value={Math.min(currentTime, duration)}
                onMouseDown={() => {
                  isScrubbingRef.current = true;
                }}
                onTouchStart={() => {
                  isScrubbingRef.current = true;
                }}
                onChange={(e) => setCurrentTime(Number(e.target.value))}
                onMouseUp={(e) => {
                  isScrubbingRef.current = false;
                  seekTo(Number(e.target.value));
                }}
                onTouchEnd={(e) => {
                  isScrubbingRef.current = false;
                  seekTo(Number(e.target.value));
                }}
                className="flex-1 h-2.5 accent-red-600 bg-zinc-700 rounded-lg cursor-pointer"
              />
              <span className="text-sm font-mono text-zinc-400 w-16">
                {formatDuration(duration)}
              </span>
            </div>
          )}

          {/* Control Buttons */}
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              {/* Previous */}
              <button
                disabled={currentIndex <= 0}
                onClick={() => onSelectIndex(currentIndex - 1)}
                className="p-3.5 rounded-xl bg-zinc-900/80 hover:bg-zinc-800 disabled:opacity-30 text-white"
                title="Previous"
              >
                <SkipBack className="w-6 h-6" />
              </button>

              {/* -15s */}
              {!item.isLive && (
                <button
                  onClick={() => seekTo(currentTime - 15)}
                  className="p-3.5 rounded-xl bg-zinc-900/80 hover:bg-zinc-800 text-white flex items-center gap-1"
                  title="Back 15s"
                >
                  <RotateCcw className="w-5 h-5" />
                  <span className="text-xs font-bold">15</span>
                </button>
              )}

              {/* Play / Pause */}
              <button
                onClick={togglePlayPause}
                className="p-4 rounded-2xl bg-red-600 hover:bg-red-500 text-white shadow-lg"
                title={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-7 h-7" /> : <Play className="w-7 h-7" />}
              </button>

              {/* +30s */}
              {!item.isLive && (
                <button
                  onClick={() => seekTo(currentTime + 30)}
                  className="p-3.5 rounded-xl bg-zinc-900/80 hover:bg-zinc-800 text-white flex items-center gap-1"
                  title="Forward 30s"
                >
                  <RotateCw className="w-5 h-5" />
                  <span className="text-xs font-bold">30</span>
                </button>
              )}

              {/* Next */}
              <button
                disabled={currentIndex >= queue.length - 1}
                onClick={() => onSelectIndex(currentIndex + 1)}
                className="p-3.5 rounded-xl bg-zinc-900/80 hover:bg-zinc-800 disabled:opacity-30 text-white"
                title="Next"
              >
                <SkipForward className="w-6 h-6" />
              </button>
            </div>

            {/* Volume + Fullscreen */}
            <div className="flex items-center gap-3">
              <button
                onClick={() => setIsMuted((m) => !m)}
                className="p-3 rounded-xl bg-zinc-900/80 hover:bg-zinc-800 text-white"
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="w-6 h-6" />
                ) : (
                  <Volume2 className="w-6 h-6" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => {
                  setIsMuted(false);
                  setVolume(Number(e.target.value));
                }}
                className="w-28 h-2 accent-red-600 bg-zinc-700 rounded-lg cursor-pointer"
              />
              <button
                onClick={toggleFullscreen}
                className="p-3 rounded-xl bg-zinc-900/80 hover:bg-zinc-800 text-white"
                title="Toggle Fullscreen"
              >
                {isFullscreen ? <Minimize className="w-6 h-6" /> : <Maximize className="w-6 h-6" />}
              </button>
            </div>
          </div>
        </div>

        {/* Slide-Over Audio & Subtitles Picker (Jellyfin) */}
        {showTracks && (
          <div
            className="absolute top-20 right-4 bottom-28 w-80 max-w-[90vw] bg-zinc-950/95 border border-zinc-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden backdrop-blur-md"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
              <h3 className="font-bold text-white flex items-center gap-2">
                <Subtitles className="w-5 h-5 text-purple-400" />
                Audio &amp; Subtitles
              </h3>
              <button
                onClick={() => setShowTracks(false)}
                className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-5">
              {audioTracks.length > 0 && (
                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-2">
                    Audio Track
                  </div>
                  <div className="space-y-1.5">
                    {audioTracks.map((tr) => {
                      const active = selectedAudioIndex === tr.Index;
                      return (
                        <button
                          key={tr.Index}
                          onClick={() => {
                            if (active) return;
                            setSeekOffset(Math.floor(currentTimeRef.current));
                            setSelectedAudioIndex(tr.Index);
                            setShowTracks(false);
                          }}
                          className={`w-full px-3 py-2.5 rounded-xl text-left text-sm font-medium transition ${
                            active
                              ? 'bg-purple-600 text-white'
                              : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                          }`}
                        >
                          {tr.DisplayTitle ||
                            [tr.Language?.toUpperCase(), tr.Codec?.toUpperCase(), tr.ChannelLayout]
                              .filter(Boolean)
                              .join(' • ') ||
                            `Track ${tr.Index}`}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <div className="text-xs font-bold uppercase tracking-wider text-zinc-400 mb-2">
                  Subtitles (Burn-in)
                </div>
                <div className="space-y-1.5">
                  <button
                    onClick={() => {
                      if (selectedSubtitleIndex === -1) return;
                      setSeekOffset(Math.floor(currentTimeRef.current));
                      setSelectedSubtitleIndex(-1);
                      setShowTracks(false);
                    }}
                    className={`w-full px-3 py-2.5 rounded-xl text-left text-sm font-medium transition ${
                      selectedSubtitleIndex === -1
                        ? 'bg-purple-600 text-white'
                        : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                    }`}
                  >
                    Off
                  </button>
                  {subtitleTracks.map((sub) => {
                    const active = selectedSubtitleIndex === sub.Index;
                    return (
                      <button
                        key={sub.Index}
                        onClick={() => {
                          if (active) return;
                          setSeekOffset(Math.floor(currentTimeRef.current));
                          setSelectedSubtitleIndex(sub.Index);
                          setShowTracks(false);
                        }}
                        className={`w-full px-3 py-2.5 rounded-xl text-left text-sm font-medium transition ${
                          active
                            ? 'bg-purple-600 text-white'
                            : 'bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
                        }`}
                      >
                        {sub.DisplayTitle ||
                          [sub.Language?.toUpperCase(), sub.Title, sub.Codec?.toUpperCase()]
                            .filter(Boolean)
                            .join(' • ') ||
                          `Subtitle ${sub.Index}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Slide-Over Queue / Playlist Drawer */}
        {showQueue && (
          <div
            className="absolute top-20 right-4 bottom-28 w-96 max-w-[90vw] bg-zinc-950/95 border border-zinc-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden backdrop-blur-md"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-zinc-800 flex items-center justify-between">
              <div>
                <h3 className="font-bold text-white">Up Next Queue</h3>
                <p className="text-xs text-zinc-400">
                  {currentIndex + 1} of {queue.length} items
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={onShuffleQueue}
                  className="px-3 py-2 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold flex items-center gap-1.5"
                >
                  <Shuffle className="w-4 h-4" />
                  Shuffle
                </button>
                <button
                  onClick={() => setShowQueue(false)}
                  className="p-2 rounded-lg hover:bg-zinc-800 text-zinc-400"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-zinc-900">
              {queue.map((qItem, idx) => {
                const active = idx === currentIndex;
                return (
                  <button
                    key={`${qItem.id}-${idx}`}
                    onClick={() => onSelectIndex(idx)}
                    className={`w-full p-3 flex items-center gap-3 text-left transition ${
                      active ? 'bg-red-600/20' : 'hover:bg-zinc-900'
                    }`}
                  >
                    <span className="text-xs font-mono text-zinc-500 w-6 text-right shrink-0">
                      {idx + 1}
                    </span>
                    {qItem.thumbnail ? (
                      <img
                        src={qItem.thumbnail}
                        alt=""
                        className="w-16 h-10 rounded object-cover bg-zinc-800 shrink-0"
                      />
                    ) : (
                      <div className="w-16 h-10 rounded bg-zinc-800 shrink-0" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p
                        className={`text-sm font-medium truncate ${
                          active ? 'text-red-400' : 'text-zinc-100'
                        }`}
                      >
                        {qItem.title}
                      </p>
                      <p className="text-xs text-zinc-500 truncate">
                        {qItem.subtitle || formatDuration(qItem.durationSeconds)}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
