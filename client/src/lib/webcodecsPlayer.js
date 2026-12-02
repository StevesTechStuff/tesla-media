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

export class WebCodecsPlayer {
  constructor(wsUrl, { canvas, volume = 1, onReady, onEnded, onError, onOpen, onData } = {}) {
    this.wsUrl = wsUrl;
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: false, desynchronized: true }) : null;
    this.onReady = onReady;
    this.onEnded = onEnded;
    this.onError = onError;
    this.onOpen = onOpen;
    this.onData = onData;

    this.destroyed = false;
    this.paused = false;
    this.readyFired = false;
    this.gotKeyframe = false;

    this.videoQueue = [];
    this.rafId = null;

    // Web Audio setup (single clean AudioContext, all nodes tracked for clean stop on destroy)
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new AudioCtx({ sampleRate: 44100 });
    this.gainNode = this.audioCtx.createGain();
    this.gainNode.gain.value = volume;
    this.gainNode.connect(this.audioCtx.destination);
    this.activeSources = new Set();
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

  initVideoDecoder() {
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
        if (!this.destroyed) this.onError?.(err.message || 'VideoDecoder error');
      },
    });

    this.videoDecoder.configure({
      codec: 'avc1.42E028', // H.264 Baseline Profile Level 4.0
      optimizeForLatency: true,
    });
  }

  enqueueAdtsFrame(adtsBytes, ptsMs) {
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
      this.adtsBatch = [];

      // Serialize decodeAudioData calls in exact arrival order so chunks never overlap
      this.decodeChain = this.decodeChain
        .then(() => this.decodeAndSchedule(merged.buffer, batchPtsSec))
        .catch(() => {});
    }
  }

  async decodeAndSchedule(arrayBuffer, ptsSec) {
    if (this.destroyed || !this.audioCtx || this.audioCtx.state === 'closed') return;
    let audioBuffer;
    try {
      audioBuffer = await this.audioCtx.decodeAudioData(arrayBuffer);
    } catch {
      return;
    }
    if (this.destroyed || !this.audioCtx || this.audioCtx.state === 'closed') return;

    const src = this.audioCtx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.gainNode);
    this.activeSources.add(src);
    src.onended = () => this.activeSources.delete(src);

    const now = this.audioCtx.currentTime;
    if (this.audioStartCtxTime === null) {
      // Smooth ~900ms startup pre-buffer
      this.nextAudioTime = now + 0.9;
      this.audioStartCtxTime = this.nextAudioTime;
      this.firstAudioPtsSec = ptsSec;
    } else if (this.nextAudioTime < now + 0.01) {
      // Minor mid-stream underrun: re-cushion gently by 150ms without big clock jump
      const shift = now + 0.15 - this.nextAudioTime;
      this.nextAudioTime = now + 0.15;
      this.audioStartCtxTime += shift;
    } else if (this.nextAudioTime > now + 3.5) {
      this.nextAudioTime = now + 0.5;
      this.audioStartCtxTime = this.nextAudioTime;
      this.firstAudioPtsSec = ptsSec;
    }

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
    const tick = () => {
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
      } else {
        frameToDraw = this.videoQueue.shift();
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
    if (this.gainNode) {
      this.gainNode.gain.value = Math.max(0, Math.min(1, vol));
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
    for (const f of this.videoQueue) {
      try {
        f.close();
      } catch {}
    }
    this.videoQueue = [];
    for (const src of this.activeSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {}
    }
    this.activeSources.clear();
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
