/**
 * Hardware-accelerated H.264 + Opus Canvas Player powered by:
 * - WebCodecs VideoDecoder (single-slice H.264 Annex-B -> HTML5 <canvas>)
 * - WebCodecs AudioDecoder (stateful 48kHz stereo Opus -> Float32 PCM)
 * - Single continuous AudioWorkletNode circular ring buffer (100% impossible to overlap/double-audio)
 */

export function supportsWebCodecs() {
  return (
    typeof window !== 'undefined' &&
    typeof window.VideoDecoder !== 'undefined' &&
    typeof window.EncodedVideoChunk !== 'undefined' &&
    typeof window.AudioDecoder !== 'undefined' &&
    typeof window.EncodedAudioChunk !== 'undefined' &&
    typeof window.AudioWorkletNode !== 'undefined'
  );
}

const VIDEO_DECODER_CANDIDATES = [
  { codec: 'avc1.42C028', hardwareAcceleration: 'no-preference', optimizeForLatency: true },
  { codec: 'avc1.42C028', hardwareAcceleration: 'prefer-software', optimizeForLatency: true },
  { codec: 'avc1.42E028', hardwareAcceleration: 'no-preference', optimizeForLatency: true },
  { codec: 'avc1.42001f', hardwareAcceleration: 'no-preference', optimizeForLatency: true },
  { codec: 'avc1.42001f', hardwareAcceleration: 'prefer-software', optimizeForLatency: true },
];

const AUDIO_WORKLET_CODE = `
class TeslaRingBufferProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 48000 * 5; // 5 seconds stereo @ 48kHz
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.buffered = 0;
    this.paused = false;
    this.started = false;
    this.prebufferSamples = Math.floor(48000 * 0.9); // 900ms LTE jitter cushion
    this.rebufferSamples = Math.floor(48000 * 0.65); // 650ms re-cushion after underrun
    this.maxBufferedSamples = Math.floor(48000 * 3.5);
    this.trimTargetSamples = Math.floor(48000 * 1.2);
    this.timelineSamples = 0;
    this.quantaCount = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === 'push') {
        if (this.paused) return;
        const l = msg.left;
        const r = msg.right;
        const len = l.length;
        // If a burst pushes us over maxBufferedSamples, advance readIdx cleanly (zero overlap!)
        if (this.buffered + len > this.maxBufferedSamples) {
          const drop = Math.max(0, this.buffered + len - this.trimTargetSamples);
          const actualDrop = Math.min(drop, this.buffered);
          this.readIdx = (this.readIdx + actualDrop) % this.capacity;
          this.buffered -= actualDrop;
          this.timelineSamples += actualDrop;
        }
        const toWrite = Math.min(len, this.capacity - this.buffered);
        for (let i = 0; i < toWrite; i++) {
          this.left[this.writeIdx] = l[i];
          this.right[this.writeIdx] = r[i];
          this.writeIdx = (this.writeIdx + 1) % this.capacity;
        }
        this.buffered += toWrite;
      } else if (msg.type === 'pause') {
        this.paused = Boolean(msg.value);
      } else if (msg.type === 'clear') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.buffered = 0;
        this.started = false;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const frames = outL.length;

    if (this.paused) {
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      return true;
    }

    if (!this.started) {
      if (this.buffered >= this.prebufferSamples) {
        this.started = true;
      } else {
        outL.fill(0);
        if (outR !== outL) outR.fill(0);
        return true;
      }
    }

    if (this.buffered < frames) {
      // Underrun: output silence and gently re-buffer before resuming (zero buzz/clicks)
      outL.fill(0);
      if (outR !== outL) outR.fill(0);
      this.started = false;
      this.prebufferSamples = this.rebufferSamples;
      return true;
    }

    for (let i = 0; i < frames; i++) {
      outL[i] = this.left[this.readIdx];
      if (outR !== outL) outR[i] = this.right[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
    }
    this.buffered -= frames;
    this.timelineSamples += frames;

    if (++this.quantaCount >= 30) {
      this.quantaCount = 0;
      this.port.postMessage({
        type: 'clock',
        timelineSamples: this.timelineSamples,
      });
    }
    return true;
  }
}
registerProcessor('tesla-ring-buffer', TeslaRingBufferProcessor);
`;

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
    this.drewFirstFrame = false;

    this.videoDecoderReady = false;
    this.audioDecoderReady = false;
    this.pendingVideoChunks = [];
    this.pendingAudioChunks = [];

    this.videoQueue = [];
    this.rafId = null;
    this.lastDrawTimeMs = 0;

    // AudioWorklet clock state (single source of truth for A/V sync)
    this.volume = Math.max(0, Math.min(1, volume));
    this.sampleRate = 48000;
    this.firstAudioPtsSec = null;
    this.videoClockOffsetSec = null;
    this.workletClockSec = null;
    this.workletClockUpdatedAtMs = 0;
    this.workletNode = null;
    this.audioCtx = null;
    this.gainNode = null;

    this.initDecodersAndAudio();
    this.connect();
    this.startRenderLoop();
  }

  async initDecodersAndAudio() {
    try {
      // 1. Probe H.264 VideoDecoder support
      let chosenVideoConfig = null;
      if (typeof window.VideoDecoder?.isConfigSupported === 'function') {
        for (const cfg of VIDEO_DECODER_CANDIDATES) {
          try {
            const support = await window.VideoDecoder.isConfigSupported(cfg);
            if (support?.supported) {
              chosenVideoConfig = support.config || cfg;
              break;
            }
          } catch {
            // try next candidate
          }
        }
      } else {
        chosenVideoConfig = VIDEO_DECODER_CANDIDATES[0];
      }

      // 2. Probe Opus AudioDecoder support
      const audioConfig = { codec: 'opus', sampleRate: this.sampleRate, numberOfChannels: 2 };
      let audioSupported = true;
      if (typeof window.AudioDecoder?.isConfigSupported === 'function') {
        try {
          const support = await window.AudioDecoder.isConfigSupported(audioConfig);
          audioSupported = Boolean(support?.supported);
        } catch {
          audioSupported = false;
        }
      }

      if (this.destroyed) return;
      if (!chosenVideoConfig || !audioSupported) {
        this.onDecoderError?.(
          !chosenVideoConfig
            ? 'H.264 WebCodecs decoder not supported in this browser'
            : 'Opus WebCodecs audio decoder not supported in this browser'
        );
        return;
      }

      // 3. Initialize single continuous AudioContext + AudioWorkletNode ring buffer
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioCtx({ sampleRate: this.sampleRate });
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.audioCtx.destination);

      const blob = new Blob([AUDIO_WORKLET_CODE], { type: 'application/javascript' });
      const workletUrl = URL.createObjectURL(blob);
      try {
        await this.audioCtx.audioWorklet.addModule(workletUrl);
      } finally {
        URL.revokeObjectURL(workletUrl);
      }
      if (this.destroyed) return;

      this.workletNode = new window.AudioWorkletNode(this.audioCtx, 'tesla-ring-buffer', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      this.workletNode.port.onmessage = (e) => {
        if (this.destroyed) return;
        const msg = e.data;
        if (msg?.type === 'clock') {
          this.workletClockSec = msg.timelineSamples / this.sampleRate;
          this.workletClockUpdatedAtMs = performance.now();
        }
      };
      this.workletNode.connect(this.gainNode);

      // 4. Configure VideoDecoder
      this.videoDecoder = new window.VideoDecoder({
        output: (frame) => {
          if (this.destroyed) {
            frame.close();
            return;
          }
          while (this.videoQueue.length > 150) {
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
      this.videoDecoder.configure(chosenVideoConfig);
      this.videoDecoderReady = true;

      // 5. Configure stateful Opus AudioDecoder
      this.audioDecoder = new window.AudioDecoder({
        output: (audioData) => {
          try {
            if (this.destroyed || this.paused || !this.workletNode) return;
            const frames = audioData.numberOfFrames;
            if (!frames) return;
            const left = new Float32Array(frames);
            const right = new Float32Array(frames);
            audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
            audioData.copyTo(right, {
              planeIndex: audioData.numberOfChannels > 1 ? 1 : 0,
              format: 'f32-planar',
            });
            if (this.firstAudioPtsSec === null) {
              this.firstAudioPtsSec = (audioData.timestamp || 0) / 1_000_000;
            }
            this.workletNode.port.postMessage({ type: 'push', left, right }, [
              left.buffer,
              right.buffer,
            ]);
          } catch (e) {
            console.error('[WebCodecs audio copy]', e);
          } finally {
            audioData.close();
          }
        },
        error: (err) => {
          console.error('[WebCodecs AudioDecoder]', err);
          if (!this.destroyed) {
            this.onDecoderError?.(err?.message || 'AudioDecoder error');
          }
        },
      });
      this.audioDecoder.configure(audioConfig);
      this.audioDecoderReady = true;

      // Flush packets that arrived while decoders & worklet were initializing
      if (this.pendingVideoChunks.length > 0) {
        const queuedV = this.pendingVideoChunks;
        this.pendingVideoChunks = [];
        for (const c of queuedV) {
          this.decodeVideoPacket(c.payload, c.isKey, c.ptsMs);
        }
      }
      if (this.pendingAudioChunks.length > 0) {
        const queuedA = this.pendingAudioChunks;
        this.pendingAudioChunks = [];
        for (const c of queuedA) {
          this.decodeAudioPacket(c.payload, c.ptsMs);
        }
      }
    } catch (err) {
      if (!this.destroyed) {
        this.onDecoderError?.(err?.message || 'WebCodecs initialization failed');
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

  decodeAudioPacket(payload, ptsMs) {
    if (this.paused) return;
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
      const payload = bytes.slice(6);

      if (type === 1) {
        const isKey = (flags & 1) === 1;
        if (!this.videoDecoderReady) {
          if (this.pendingVideoChunks.length < 60) {
            this.pendingVideoChunks.push({ payload, isKey, ptsMs });
          }
          return;
        }
        this.decodeVideoPacket(payload, isKey, ptsMs);
      } else if (type === 2) {
        if (!this.audioDecoderReady) {
          if (this.pendingAudioChunks.length < 120) {
            this.pendingAudioChunks.push({ payload, ptsMs });
          }
          return;
        }
        this.decodeAudioPacket(payload, ptsMs);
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
        this.workletClockSec !== null &&
        this.firstAudioPtsSec !== null
      ) {
        // Extrapolate smoothly between ~80ms worklet clock updates
        const extrapSec = Math.min(0.1, Math.max(0, (nowMs - this.workletClockUpdatedAtMs) / 1000));
        const mediaClockSec = this.firstAudioPtsSec + this.workletClockSec + extrapSec;

        const head = this.videoQueue[0];
        const rawHeadSec = (head.timestamp || 0) / 1_000_000;

        // If audio started slightly ahead of the first video frame (common on MKV -ss seeks),
        // anchor a one-time offset so video isn't permanently treated as "late" and dropped!
        if (this.videoClockOffsetSec === null) {
          const lag = mediaClockSec - rawHeadSec;
          this.videoClockOffsetSec = lag > 0.2 && lag < 2.5 ? lag : 0;
        }

        const headSec = rawHeadSec + this.videoClockOffsetSec;
        if (headSec <= mediaClockSec + 0.03) {
          // Only drop frames if a real backlog (>15 frames = 0.5s) has built up AND we are >0.4s behind
          if (this.videoQueue.length > 15 && mediaClockSec - headSec > 0.4) {
            let skipped = 0;
            while (this.videoQueue.length > 2 && skipped < 8) {
              const cur = this.videoQueue[0];
              const curSec = (cur.timestamp || 0) / 1_000_000 + this.videoClockOffsetSec;
              if (curSec <= mediaClockSec + 0.02) {
                if (frameToDraw) frameToDraw.close();
                frameToDraw = this.videoQueue.shift();
                skipped++;
              } else {
                break;
              }
            }
          } else {
            frameToDraw = this.videoQueue.shift();
          }
        }
      } else if (!this.drewFirstFrame) {
        // Draw the initial keyframe right away while audio pre-buffers
        frameToDraw = this.videoQueue.shift();
        this.drewFirstFrame = true;
        this.lastDrawTimeMs = nowMs;
      } else if (this.audioCtx?.state !== 'running' && nowMs - this.lastDrawTimeMs >= 33) {
        // AudioContext suspended (awaiting tap): pace smoothly at ~30fps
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
    this.workletNode?.port.postMessage({ type: 'pause', value: true });
    if (this.audioCtx && this.audioCtx.state === 'running') {
      this.audioCtx.suspend().catch(() => {});
    }
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'pause' }));
    }
  }

  play() {
    this.paused = false;
    this.workletNode?.port.postMessage({ type: 'pause', value: false });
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
    this.pendingAudioChunks = [];
    for (const f of this.videoQueue) {
      try {
        f.close();
      } catch {}
    }
    this.videoQueue = [];
    try {
      this.workletNode?.port.postMessage({ type: 'clear' });
      this.workletNode?.disconnect();
    } catch {}
    try {
      this.gainNode?.disconnect();
    } catch {}
    try {
      this.ws?.close();
    } catch {}
    try {
      if (this.videoDecoder?.state !== 'closed') this.videoDecoder?.close();
    } catch {}
    try {
      if (this.audioDecoder?.state !== 'closed') this.audioDecoder?.close();
    } catch {}
    try {
      if (this.audioCtx?.state !== 'closed') this.audioCtx?.close();
    } catch {}
  }
}
