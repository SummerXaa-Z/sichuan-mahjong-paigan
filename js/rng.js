/**
 * 确定性伪随机数（Seeded PRNG）与可读种子码工具
 * 用于保证牌局发牌、掷骰与复盘重放完全可复现。
 */

// 32 个易读大写字符，避开易混淆字符 0/O/I/1（256 整除 32，无取模偏差）
const SEED_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const FNV1A_OFFSET_BASIS = 0x811c9dc5;
const FNV1A_PRIME = 0x01000193;

function generateRandomSeedStr() {
  let code = '';
  if (
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const bytes = new Uint8Array(6);
    globalThis.crypto.getRandomValues(bytes);
    for (let i = 0; i < 6; i++) {
      code += SEED_ALPHABET[bytes[i] % SEED_ALPHABET.length];
    }
  } else {
    for (let i = 0; i < 6; i++) {
      code += SEED_ALPHABET[Math.floor(Math.random() * SEED_ALPHABET.length)];
    }
  }
  return `SC-${code}`;
}

function hashFnv1a32(str) {
  let hash = FNV1A_OFFSET_BASIS;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, FNV1A_PRIME);
  }
  const unsigned = hash >>> 0;
  return unsigned === 0 ? FNV1A_OFFSET_BASIS : unsigned;
}

/**
 * 规范化种子输入并计算 FNV-1a 32 位无符号非零整数种子
 * - 若输入为空白，自动生成可读种子码 `SC-XXXXXX`
 * @param {string} [input='']
 * @returns {{ seedStr: string, seedInt: number }}
 */
export function normalizeSeed(input = '') {
  const trimmed = input == null ? '' : String(input).trim();
  const seedStr = trimmed ? trimmed.toUpperCase() : generateRandomSeedStr();
  const seedInt = hashFnv1a32(seedStr);
  return { seedStr, seedInt };
}

/**
 * Mulberry32 确定性伪随机数生成器，返回 [0, 1) 区间浮点数
 * @param {number} seedInt
 * @returns {() => number}
 */
export function createRng(seedInt) {
  let state =
    seedInt == null || Number.isNaN(Number(seedInt))
      ? FNV1A_OFFSET_BASIS
      : Number(seedInt) >>> 0;

  return function nextRandom() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 使用指定 PRNG 掷两颗六面骰
 * @param {() => number} [rng=Math.random]
 * @returns {{ d1: number, d2: number }}
 */
export function rollDiceWithRng(rng = Math.random) {
  return {
    d1: 1 + Math.floor(rng() * 6),
    d2: 1 + Math.floor(rng() * 6),
  };
}
