/**
 * Web Audio API 物理拟真麻将音效引擎（零外部音频依赖）
 * 合成：骰子落碗、牌墙抓牌、理牌插牌咔哒、出牌脆响、碰/杠/胡提示音、选错提醒
 */

class MahjongSound {
  constructor() {
    this.ctx = null;
    this.muted = false;
  }

  ensureContext() {
    if (this.muted) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
  }

  /**
   * 合成一次短促高频木/骨牌碰撞声
   */
  clack(delay = 0, pitch = 1400, gainPeak = 0.22, duration = 0.055) {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime + delay;

    // 1. 短噪声脉冲（模拟骨牌碰撞瞬态）
    const bufferSize = Math.floor(ctx.sampleRate * duration);
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufferSize * 0.2));
    }

    const noise = ctx.createBufferSource();
    noise.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(pitch, now);
    filter.Q.setValueAtTime(3.2, now);

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    noise.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    noise.start(now);
    noise.stop(now + duration);

    // 2. 共鸣泛音（模拟实心麻将牌腔体）
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(pitch * 0.62, now);
    osc.frequency.exponentialRampToValueAtTime(pitch * 0.42, now + duration);

    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(gainPeak * 0.45, now);
    oscGain.gain.exponentialRampToValueAtTime(0.001, now + duration * 0.85);

    osc.connect(oscGain);
    oscGain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration);
  }

  playDiceRoll() {
    const delays = [0, 0.06, 0.13, 0.22, 0.33, 0.47];
    delays.forEach((d, i) => {
      this.clack(d, 2100 + (i % 3) * 240, 0.16 - i * 0.015, 0.045);
    });
  }

  playAutoShuffle() {
    // 模拟自动麻将机升降牌墙的连串清脆碰撞声
    const delays = [0, 0.045, 0.09, 0.14, 0.195, 0.255];
    delays.forEach((d, i) => {
      this.clack(d, 1080 + (i % 4) * 145, 0.13, 0.042);
    });
  }

  playGrabWall(count = 4) {
    const n = Math.min(count, 4);
    for (let i = 0; i < n; i++) {
      this.clack(i * 0.042, 1320 + i * 110, 0.18, 0.05);
    }
  }

  playReorderSnap() {
    this.clack(0, 1750, 0.16, 0.042);
  }

  playTileLift() {
    this.clack(0, 2200, 0.09, 0.03);
  }

  playDiscard() {
    this.clack(0, 1180, 0.28, 0.075);
  }

  playCorrect() {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    [523.25, 659.25, 783.99].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + i * 0.07);
      gain.gain.setValueAtTime(0.001, now + i * 0.07);
      gain.gain.exponentialRampToValueAtTime(0.11, now + i * 0.07 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.07 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.07);
      osc.stop(now + i * 0.07 + 0.24);
    });
  }

  playWrong() {
    const ctx = this.ensureContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    [240, 195].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(freq, now + i * 0.11);
      gain.gain.setValueAtTime(0.08, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.11 + 0.13);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.14);
    });
  }

  playClaim(kind = 'pong') {
    if (kind === 'hu') {
      const ctx = this.ensureContext();
      if (!ctx) return;
      const now = ctx.currentTime;
      [523.25, 659.25, 783.99, 1046.5].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + i * 0.08);
        gain.gain.setValueAtTime(0.15, now + i * 0.08);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.08 + 0.36);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.08);
        osc.stop(now + i * 0.08 + 0.38);
      });
      return;
    }
    this.clack(0, 960, 0.3, 0.09);
    this.clack(0.06, 1320, 0.24, 0.07);
  }
}

export const sound = new MahjongSound();
