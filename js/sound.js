/**
 * Web Audio API 物理拟真麻将音效引擎（零外部音频依赖）
 * 合成：骰子落碗、牌墙抓牌、理牌插牌咔哒、出牌脆响、碰/杠/胡提示音、选错提醒
 */

const SOUND_STORAGE_KEY = 'mahjong-paigan-sound-v1';

function getStorage() {
  try {
    const storage = typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
    if (
      storage &&
      typeof storage.getItem === 'function' &&
      typeof storage.setItem === 'function'
    ) {
      return storage;
    }
  } catch {
    // 忽略无痕模式或受限环境的 localStorage 访问异常
  }
  return null;
}

function loadMutedPref() {
  try {
    const storage = getStorage();
    if (!storage) return false;
    const raw = storage.getItem(SOUND_STORAGE_KEY);
    if (raw == null) return false;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'boolean') return parsed;
    if (parsed && typeof parsed === 'object' && typeof parsed.muted === 'boolean') {
      return parsed.muted;
    }
  } catch {
    // 忽略损坏数据或受限存储读取异常
  }
  return false;
}

function saveMutedPref(muted) {
  try {
    const storage = getStorage();
    if (!storage) return;
    storage.setItem(SOUND_STORAGE_KEY, JSON.stringify({ muted: Boolean(muted) }));
  } catch {
    // 忽略配额不足或无痕模式写入异常
  }
}

export class MahjongSound {
  constructor() {
    this.ctx = null;
    this.muted = loadMutedPref();
    this._unlocked = false;
  }

  ensureContext() {
    if (this.muted) return null;
    if (!this.ctx) {
      try {
        const win = typeof globalThis !== 'undefined' ? (globalThis.window || globalThis) : null;
        const AudioCtx = win && (win.AudioContext || win.webkitAudioContext);
        if (!AudioCtx) return null;
        this.ctx = new AudioCtx();
      } catch {
        return null;
      }
    }
    if (this.ctx.state !== 'running' && typeof this.ctx.resume === 'function') {
      try {
        const res = this.ctx.resume();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      } catch {
        // 忽略受限状态下的 resume 异常（含 iOS Safari 'interrupted' 状态）
      }
    }
    return this.ctx;
  }

  /**
   * 首次用户手势时解锁 Web Audio（特别针对 iOS Safari 自动挂起/中断限制）
   */
  unlock() {
    const ctx = this.ensureContext();
    if (!ctx) return null;

    if (!this._unlocked) {
      try {
        if (
          typeof ctx.createBuffer === 'function' &&
          typeof ctx.createBufferSource === 'function' &&
          ctx.destination
        ) {
          const silent = ctx.createBuffer(1, 1, 22050);
          const source = ctx.createBufferSource();
          source.buffer = silent;
          source.connect(ctx.destination);
          source.start(0);
        }
        this._unlocked = true;
      } catch {
        // 忽略无法播放静音解锁缓冲的环境
      }
    }

    return ctx;
  }

  /**
   * 轻触觉反馈（静音时跳过；在 iOS / 桌面端等不支持环境安全降级不抛错）
   */
  vibrate(pattern = 12) {
    if (this.muted) return false;
    try {
      const nav = typeof globalThis !== 'undefined' ? globalThis.navigator : null;
      if (nav && typeof nav.vibrate === 'function') {
        return Boolean(nav.vibrate(pattern));
      }
    } catch {
      // 忽略受限环境的震动调用异常
    }
    return false;
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    saveMutedPref(this.muted);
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
