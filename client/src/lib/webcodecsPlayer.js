/**
 * Hardware-accelerated H.264 + AAC Canvas Player powered by WebCodecs + Web Audio API.
 * Uses zero <video> elements so it keeps playing in Tesla's browser out of Park,
 * at roughly half the cellular bandwidth and much sharper quality than MPEG-1/JSMpeg.
 */

export function supportsWebCodecs() {
  return (
    typeof window !== 'undefined' &&
    typeof window.VideoDecoder !== 'undefined' &&
    typeof window.AudioDecoder !== 'undefined' &&
    typeof window.EncodedVideoChunk !== 'undefined' &&
    typeof window.EncodedAudioChunk !== 'undefined'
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

    // Web Audio setup
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.audioCtx = new AudioCtx({ sampleRate: 44100 });
    this.gainNode = this.audioCtx.createGain();
    this.gainNode.gain.value = volume;
    this.gainNode.connect(this.audioCtx.destination);
    this.nextAudioTime = 0;
    this.audioStartCtxTime = null;
    this.firstAudioPtsSec = null;

    this.initDecoders();
    this.connect();
    this.startRenderLoop();
  }

  initDecoders() {
    this.videoDecoder = new window.VideoDecoder({
      output: (frame) => {
        if (this.destroyed) {
          frame.close();
          return;
        }
        // Keep queue bounded (max ~4s) so cellular jitter never overflows memory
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
      codec: 'avc1.42E028', // H.264 Baseline Profile Level 4.0 (matches libx264 baseline)
      optimizeForLatency: true,
    });

    this.audioDecoder = new window.AudioDecoder({
      output: (audioData) => {
        if (this.destroyed) {
          audioData.close();
          return;
        }
        this.scheduleAudio(audioData);
        audioData.close();
      },
      error: (err) => {
        console.error('[WebCodecs AudioDecoder]', err);
      },
    });

    this.audioDecoder.configure({
      codec: 'mp4a.40.2', // AAC-LC
      sampleRate: 44100,
      numberOfChannels: 2,
    });
  }

  scheduleAudio(audioData) {
    if (!this.audioCtx || this.audioCtx.state === 'closed') return;

    const numFrames = audioData.numberOfFrames;
    const numChannels = audioData.numberOfChannels;
    const sampleRate = audioData.sampleRate || 44100;
    const buffer = this.audioCtx.createBuffer(numChannels, numFrames, sampleRate);

    const isPlanar = audioData.format && audioData.format.includes('planar');
    if (isPlanar) {
      for (let ch = 0; ch < numChannels; ch++) {
        const channelData = buffer.getChannelData(ch);
        audioData.copyTo(channelData, { planeIndex: ch, format: 'f32-planar' });
      }
    } else {
      const interleaved = new Float32Array(numFrames * numChannels);
      audioData.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
      for (let ch = 0; ch < numChannels; ch++) {
        const channelData = buffer.getChannelData(ch);
        for (let i = 0; i < numFrames; i++) {
          channelData[i] = interleaved[i * numChannels + ch];
        }
      }
    }

    const src = this.audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.gainNode);

    const now = this.audioCtx.currentTime;
    const ptsSec = (audioData.timestamp || 0) / 1_000_000;
    if (this.audioStartCtxTime === null) {
      // Initial startup: build a smooth 900ms pre-buffer cushion
      this.nextAudioTime = now + 0.9;
      this.audioStartCtxTime = this.nextAudioTime;
      this.firstAudioPtsSec = ptsSec;
    } else if (this.nextAudioTime < now + 0.01) {
      // Minor mid-stream underrun: gently re-cushion by 150ms and shift clock anchor cleanly
      // (avoids large 900ms jumps that cause sudden video frame skips)
      const shift = now + 0.15 - this.nextAudioTime;
      this.nextAudioTime = now + 0.15;
      this.audioStartCtxTime += shift;
    } else if (this.nextAudioTime > now + 3.5) {
      this.nextAudioTime = now + 0.5;
      this.audioStartCtxTime = this.nextAudioTime;
      this.firstAudioPtsSec = ptsSec;
    }

    src.start(this.nextAudioTime);
    this.nextAudioTime += buffer.duration;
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
      const payload = bytes.subarray(6);

      if (type === 1) {
        // H.264 video access unit
        const isKey = (flags & 1) === 1;
        if (!this.gotKeyframe) {
          if (!isKey) return; // wait for first IDR keyframe
          this.gotKeyframe = true;
        }
        if (this.videoDecoder && this.videoDecoder.state === 'configured') {
          try {
            this.videoDecoder.decode(
              new window.EncodedVideoChunk({
                type: isKey ? 'key' : 'delta',
                timestamp: ptsMs * 1000, // microseconds
                data: payload,
              })
            );
          } catch (e) {
            console.error('[WebCodecs video decode]', e);
          }
        }
      } else if (type === 2) {
        // ADTS AAC audio frame
        if (this.audioDecoder && this.audioDecoder.state === 'configured') {
          try {
            this.audioDecoder.decode(
              new window.EncodedAudioChunk({
                type: 'key',
                timestamp: ptsMs * 1000,
                data: payload,
              })
            );
          } catch (e) {
            console.error('[WebCodecs audio decode]', e);
          }
        }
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

    this.ws.onerror = () => {
      // onclose handles reporting
    };
  }

  startRenderLoop() {
    const tick = () => {
      if (this.destroyed) return;
      this.rafId = requestAnimationFrame(tick);
      if (this.paused || !this.videoQueue.length || !this.ctx || !this.canvas) return;

      // Sync video frame presentation to the audio clock when running (fall back to direct pop if muted/suspended)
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
      } catch {
        // ignore
      }
    }
    this.videoQueue = [];
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    try {
      if (this.videoDecoder?.state !== 'closed') this.videoDecoder?.close();
    } catch {
      // ignore
    }
    try {
      if (this.audioDecoder?.state !== 'closed') this.audioDecoder?.close();
    } catch {
      // ignore
    }
    try {
      if (this.audioCtx?.state !== 'closed') this.audioCtx?.close();
    } catch {
      // ignore
    }
  }
}
