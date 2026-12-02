/**
 * Hardware-accelerated H.264 + AAC Canvas Player powered by WebCodecs VideoDecoder + Web Audio API.
 * Uses AudioContext.decodeAudioData() on batched ADTS AAC frames so it works on 100% of Chromium/Tesla
 * builds (no AudioDecoder AAC codec dependency), with zero <video> elements.
 */

export function supportsWebCodecs() {
  return (
    typeof window !== 'undefined' &&
    typeof window.VideoDecoder !== 'undefined' &&
    typeof window.EncodedVideoChunk !== 'undefined'
  );
}

const DECODER_CANDIDATES = [
  { codec: 'avc1.42E028', hardwareAcceleration: 'no-preference', optimizeForLatency: true },
  { codec: 'avc1.42E028', hardwareAcceleration: 'prefer-software', optimizeForLatency: true },
  { codec: 'avc1.42001f', hardwareAcceleration: 'no-preference', optimizeForLatency: true },
  { codec: 'avc1.42001f', hardwareAcceleration: 'prefer-software', optimizeForLatency: true },
];

export class WebCodecsPlayer {
  constructor(
    wsUrl,
    { canvas, volume = 1, onReady, onEnded, onError, onDecoderError, onOpen, onData } = {}
  ) {
    this.wsUrl = wsUrl;
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: false, desynchronized: true }) : null;
    this.onReady = onReady;
    this.onEnded = onEnded;
    this.onError = onError;
    this.onDecoderError = onDecoderError;
    this.onOpen = onOpen;
    this.onData = onData;

    this.destroyed = false;
    this.paused = false;
    this.readyFired = false;
    this.gotKeyframe = false;
    this.decoderReady = false;
    this.pendingVideoChunks = [];

    this.videoQueue = [];
    this.rafId = null;
    this.lastDrawTimeMs = 0;

    // Web Audio setup (single clean AudioContext, all nodes tracked + GainNode swapped on flush)
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new AudioCtx({ sampleRate: 44100 });
    this.volume = Math.max(0, Math.min(1, volume));
    this.gainNode = this.audioCtx.createGain();
    this.gainNode.gain.value = this.volume;
    this.gainNode.connect(this.audioCtx.destination);
    this.activeSources = new Set();
    this.audioEpoch = 0;
    this.nextAudioTime = 0;
    this.audioStartCtxTime = null;
    this.firstAudioPtsSec = null;

    // Batch ADTS AAC frames (~8 frames = ~185ms) before calling decodeAudioData
    this.adtsBatch = [];
    this.adtsBatchPtsMs = 0;
    this.decodeChain = Promise.resolve();

    this.initVideoDecoder();
    this.connect();
    this.startRenderLoop();
  }

  async initVideoDecoder() {
    try {
      let chosenConfig = null;
      if (typeof window.VideoDecoder?.isConfigSupported === 'function') {
        for (const cfg of DECODER_CANDIDATES) {
          try {
            const support = await window.VideoDecoder.isConfigSupported(cfg);
            if (support?.supported) {
              chosenConfig = support.config || cfg;
              break;
            }
          } catch {
            // try next candidate
          }
        }
      } else {
        chosenConfig = DECODER_CANDIDATES[0];
      }

      if (this.destroyed) return;
      if (!chosenConfig) {
        this.onDecoderError?.('H.264 WebCodecs decoder not supported in this browser');
        return;
      }

      this.videoDecoder = new window.VideoDecoder({
        output: (frame) => {
          if (this.destroyed) {
            frame.close();
            return;
          }
          while (this.videoQueue.length > 120) {
            const old = this.videoQueue.shift();
            old?.close();
          }
          this.videoQueue.push(frame);
          if (!this.readyFired) {
            this.readyFired = true;
            this.onReady?.();
          }
        },
        error: (err) => {
          console.error('[WebCodecs VideoDecoder]', err);
          if (!this.destroyed) {
            this.onDecoderError?.(err?.message || 'VideoDecoder error');
          }
        },
      });

      this.videoDecoder.configure(chosenConfig);
      this.decoderReady = true;

      // Flush any video chunks that arrived while isConfigSupported was resolving
      if (this.pendingVideoChunks.length > 0) {
        const queued = this.pendingVideoChunks;
        this.pendingVideoChunks = [];
        for (const c of queued) {
          this.decodeVideoPacket(c.payload, c.isKey, c.ptsMs);
        }
      }
    } catch (err) {
      if (!this.destroyed) {
        this.onDecoderError?.(err?.message || 'VideoDecoder init failed');
      }
    }
  }

  decodeVideoPacket(payload, isKey, ptsMs) {
    if (!this.gotKeyframe) {
      if (!isKey) return;
      this.gotKeyframe = true;
    }
    if (this.videoDecoder && this.videoDecoder.state === 'configured') {
      try {
        this.videoDecoder.decode(
          new window.EncodedVideoChunk({
            type: isKey ? 'key' : 'delta',
            timestamp: ptsMs * 1000,
            data: payload,
          })
        );
      } catch (e) {
        console.error('[WebCodecs video decode]', e);
      }
    }
  }

  flushAudioSources() {
    this.audioEpoch++;
    for (const src of this.activeSources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {}
    }
    this.activeSources.clear();
    this.adtsBatch = [];
    // Swap to a brand-new GainNode so it is physically impossible for any old scheduled
    // AudioBufferSourceNode in Chromium's audio thread to bleed through and overlap.
    if (this.audioCtx && this.audioCtx.state !== 'closed') {
      try {
        if (this.gainNode) {
          this.gainNode.gain.value = 0;
          this.gainNode.disconnect();
        }
        this.gainNode = this.audioCtx.createGain();
        this.gainNode.gain.value = this.volume;
        this.gainNode.connect(this.audioCtx.destination);
      } catch {}
    }
  }

  enqueueAdtsFrame(adtsBytes, ptsMs) {
    if (this.paused) return;
    if (this.adtsBatch.length === 0) {
      this.adtsBatchPtsMs = ptsMs;
    }
    this.adtsBatch.push(adtsBytes);

    // Flush every 8 AAC frames (~185ms) for gapless, low-overhead decodeAudioData
    if (this.adtsBatch.length >= 8) {
      const totalLen = this.adtsBatch.reduce((acc, b) => acc + b.length, 0);
      const merged = new Uint8Array(totalLen);
      let off = 0;
      for (const b of this.adtsBatch) {
        merged.set(b, off);
        off += b.length;
      }
      const batchPtsSec = this.adtsBatchPtsMs / 1000;
      const epoch = this.audioEpoch;
      this.adtsBatch = [];

      // Serialize decodeAudioData calls in exact arrival order so chunks never overlap
      this.decodeChain = this.decodeChain
        .then(() => this.decodeAndSchedule(merged.buffer, batchPtsSec, epoch))
        .catch(() => {});
    }
  }

  async decodeAndSchedule(arrayBuffer, ptsSec, epoch) {
    if (
      this.destroyed ||
      this.paused ||
      epoch !== this.audioEpoch ||
      !this.audioCtx ||
      this.audioCtx.state === 'closed'
    ) {
      return;
    }
    let audioBuffer;
    try {
      audioBuffer = await this.audioCtx.decodeAudioData(arrayBuffer);
    } catch {
      return;
    }
    if (
      this.destroyed ||
      this.paused ||
      epoch !== this.audioEpoch ||
      !this.audioCtx ||
      this.audioCtx.state === 'closed'
    ) {
      return;
    }

    const now = this.audioCtx.currentTime;
    if (this.audioStartCtxTime === null) {
      // Smooth ~900ms startup pre-buffer
      this.nextAudioTime = now + 0.9;
      this.audioStartCtxTime = this.nextAudioTime;
      this.firstAudioPtsSec = ptsSec;
    } else if (this.nextAudioTime < now + 0.01) {
      // Minor mid-stream underrun: re-cushion gently by 180ms without overlapping
      const shift = now + 0.18 - this.nextAudioTime;
      this.nextAudioTime = now + 0.18;
      this.audioStartCtxTime += shift;
    } else if (this.nextAudioTime > now + 3.0) {
      // Burst after network lag: MUST stop all already-scheduled sources BEFORE resetting
      // nextAudioTime backwards, otherwise old & new audio play simultaneously (double audio)!
      this.flushAudioSources();
      this.nextAudioTime = now + 0.25;
      this.audioStartCtxTime = this.nextAudioTime;
      this.firstAudioPtsSec = ptsSec;
    }

    const src = this.audioCtx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.gainNode);
    this.activeSources.add(src);
    src.onended = () => this.activeSources.delete(src);

    src.start(this.nextAudioTime);
    this.nextAudioTime += audioBuffer.duration;
  }

  connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.binaryType = 'arraybuffer';

    this.ws.onopen = () => {
      if (!this.destroyed) this.onOpen?.();
    };

    this.ws.onmessage = (ev) => {
      if (this.destroyed || !(ev.data instanceof ArrayBuffer)) return;
      this.onData?.();
      const bytes = new Uint8Array(ev.data);
      if (bytes.length < 7) return;

      const type = bytes[0];
      const flags = bytes[1];
      const view = new DataView(ev.data);
      const ptsMs = view.getUint32(2, false);
      const payload = bytes.slice(6); // own copy for async decodeAudioData / VideoDecoder

      if (type === 1) {
        const isKey = (flags & 1) === 1;
        if (!this.decoderReady) {
          if (this.pendingVideoChunks.length < 60) {
            this.pendingVideoChunks.push({ payload, isKey, ptsMs });
          }
          return;
        }
        this.decodeVideoPacket(payload, isKey, ptsMs);
      } else if (type === 2) {
        this.enqueueAdtsFrame(payload, ptsMs);
      }
    };

    this.ws.onclose = (ev) => {
      if (this.destroyed) return;
      if (ev.code === 1000 && ev.reason === 'EOF') {
        this.onEnded?.();
      } else if (ev.code !== 1000) {
        this.onError?.(ev.reason || 'Stream disconnected.');
      }
    };

    this.ws.onerror = () => {};
  }

  startRenderLoop() {
    const tick = (nowMs) => {
      if (this.destroyed) return;
      this.rafId = requestAnimationFrame(tick);
      if (this.paused || !this.videoQueue.length || !this.ctx || !this.canvas) return;

      let frameToDraw = null;
      if (
        this.audioCtx?.state === 'running' &&
        this.audioStartCtxTime !== null &&
        this.firstAudioPtsSec !== null
      ) {
        const mediaClockSec =
          this.firstAudioPtsSec + (this.audioCtx.currentTime - this.audioStartCtxTime);
        while (this.videoQueue.length > 0) {
          const head = this.videoQueue[0];
          const frameSec = (head.timestamp || 0) / 1_000_000;
          if (frameSec <= mediaClockSec + 0.04) {
            if (frameToDraw) frameToDraw.close();
            frameToDraw = this.videoQueue.shift();
          } else {
            break;
          }
        }
      } else if (nowMs - this.lastDrawTimeMs >= 32) {
        // Audio context suspended (awaiting user gesture): pace video smoothly at ~30fps
        frameToDraw = this.videoQueue.shift();
        this.lastDrawTimeMs = nowMs;
      }

      if (frameToDraw) {
        const w = frameToDraw.displayWidth || frameToDraw.codedWidth;
        const h = frameToDraw.displayHeight || frameToDraw.codedHeight;
        if (w && h && (this.canvas.width !== w || this.canvas.height !== h)) {
          this.canvas.width = w;
          this.canvas.height = h;
        }
        this.ctx.drawImage(frameToDraw, 0, 0, this.canvas.width, this.canvas.height);
        frameToDraw.close();
      }
    };
    this.rafId = requestAnimationFrame(tick);
  }

  unlockAudio() {
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode) {
      this.gainNode.gain.value = this.volume;
    }
  }

  pause() {
    this.paused = true;
    if (this.audioCtx && this.audioCtx.state === 'running') {
      this.audioCtx.suspend().catch(() => {});
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'pause' }));
    }
  }

  play() {
    this.paused = false;
    this.unlockAudio();
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'resume' }));
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.pendingVideoChunks = [];
    for (const f of this.videoQueue) {
      try {
        f.close();
      } catch {}
    }
    this.videoQueue = [];
    this.flushAudioSources();
    this.adtsBatch = [];
    try {
      this.ws?.close();
    } catch {}
    try {
      if (this.videoDecoder?.state !== 'closed') this.videoDecoder?.close();
    } catch {}
    try {
      if (this.audioCtx?.state !== 'closed') this.audioCtx?.close();
    } catch {}
  }
}
