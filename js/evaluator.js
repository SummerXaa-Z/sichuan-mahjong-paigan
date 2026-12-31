/**
 * 四川麻将（血战到底）Agent-Eval 级实战决策评估引擎
 *
 * 核心能力：
 * 1. 精确四川向听数（标准 4 面子 + 1 雀头 & 含龙七对的七对子，严格处理定缺代价）
 *    基于花色 5 进制编码的记忆化递归拆分，单次完整出牌候选评估 < 5ms
 * 2. 全量合法出牌候选分析（向听变化、有效进张/余张、听牌番型与均番、动态攻防安全度与危险原因）
 * 3. 定缺、出牌、碰杠胡响应、自摸/暗杠/补杠、开门定位、手动理牌六大决策单步评分与中文教练点评
 * 4. 整局 Episode 五维汇总复盘（开门理牌 / 定缺视野 / 牌效推进 / 碰杠纪律 / 攻防风控）
 */

import { SUITS, SUIT_META, parseTileCode, tileCode, tileShortLabel } from './tiles.js';
import { evaluateWin, findWaitingTiles, hasVoidSuit, evaluateHandTidiness } from './rules.js';
import {
  chooseAiSwapThree,
  evaluateSwapSuitChoices,
  scoreSwapCombo,
  pickSwapDirection,
} from './swap-three.js';

// ---------- 基础工具与常量 ----------

const SUIT_INDEX = { wan: 0, tiao: 1, tong: 2 };
const ZERO_SUIT_ARR = new Uint8Array(10);

const DEFAULT_STYLE_PROFILE = {
  mode: 'balanced',
  name: '均衡实效流',
  shortName: '均衡流',
  tagline: '速度、番型与安全均衡兼顾，稳中求进',
  weights: { speed: 65, bigHand: 55, safety: 60 },
  shantenTolerance: 0,
  callBias: 0,
  isLearned: false,
  habitConfidence: 0,
  personaLabel: '均衡实效流',
};

const PRESET_FAST_SAFE = {
  mode: 'fast_safe',
  name: '稳健小胡流',
  shortName: '快胡稳健',
  tagline: '讲究最快下叫、落袋为安与中后盘防点炮，不强追大牌',
  weights: { speed: 92, bigHand: 22, safety: 85 },
  shantenTolerance: 0,
  callBias: 6,
  isLearned: false,
  habitConfidence: 0,
  personaLabel: '稳健小胡流',
};

const PRESET_BIG_HAND = {
  mode: 'big_hand',
  name: '极致大牌流',
  shortName: '大牌狂热',
  tagline: '专攻清一色、大对儿、七对与杠根，不做大牌宁可输',
  weights: { speed: 32, bigHand: 96, safety: 30 },
  shantenTolerance: 1,
  callBias: -4,
  isLearned: false,
  habitConfidence: 0,
  personaLabel: '极致大牌流',
};

function normalizeStyleProfile(styleProfile) {
  if (!styleProfile || typeof styleProfile !== 'object') {
    return {
      ...DEFAULT_STYLE_PROFILE,
      weights: { ...DEFAULT_STYLE_PROFILE.weights },
    };
  }
  const rawW = styleProfile.weights || DEFAULT_STYLE_PROFILE.weights;
  const speed = clamp(Number(rawW.speed ?? DEFAULT_STYLE_PROFILE.weights.speed), 0, 100);
  const bigHand = clamp(Number(rawW.bigHand ?? DEFAULT_STYLE_PROFILE.weights.bigHand), 0, 100);
  const safety = clamp(Number(rawW.safety ?? DEFAULT_STYLE_PROFILE.weights.safety), 0, 100);
  const shantenTolerance =
    styleProfile.shantenTolerance !== undefined
      ? Number(styleProfile.shantenTolerance) || 0
      : bigHand >= 74 && bigHand - speed >= 18
      ? 1
      : 0;

  return {
    mode: styleProfile.mode || 'balanced',
    name: styleProfile.name || DEFAULT_STYLE_PROFILE.name,
    shortName: styleProfile.shortName || styleProfile.name || DEFAULT_STYLE_PROFILE.shortName,
    tagline: styleProfile.tagline || DEFAULT_STYLE_PROFILE.tagline,
    weights: { speed, bigHand, safety },
    shantenTolerance,
    callBias: Number(styleProfile.callBias ?? 0) || 0,
    isLearned: Boolean(styleProfile.isLearned),
    habitConfidence: clamp(Number(styleProfile.habitConfidence ?? 0) || 0, 0, 100),
    personaLabel: styleProfile.personaLabel || styleProfile.name || DEFAULT_STYLE_PROFILE.personaLabel,
  };
}

function toStyleUsed(profile) {
  return {
    mode: profile.mode,
    name: profile.name,
    shortName: profile.shortName,
    weights: { ...profile.weights },
    shantenTolerance: profile.shantenTolerance,
    personaLabel: profile.personaLabel,
    isLearned: profile.isLearned,
    habitConfidence: profile.habitConfidence,
  };
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function normalizeTile(tile) {
  if (!tile) return null;
  if (typeof tile === 'string') {
    const { suit, rank } = parseTileCode(tile);
    return { suit, rank, code: tileCode(suit, rank) };
  }
  const suit = tile.suit;
  const rank = tile.rank;
  return {
    ...tile,
    suit,
    rank,
    code: tile.code || tileCode(suit, rank),
  };
}

function formatShanten(shanten) {
  if (shanten <= -1) return '和牌';
  if (shanten === 0) return '听牌';
  return `${shanten}向听`;
}

function gradeFromScore(score) {
  if (score >= 94) return 'S';
  if (score >= 82) return 'A';
  if (score >= 68) return 'B';
  if (score >= 50) return 'C';
  return 'D';
}

function overallGradeFromScore(score) {
  if (score >= 95) return 'S+';
  if (score >= 88) return 'S';
  if (score >= 78) return 'A';
  if (score >= 68) return 'B';
  if (score >= 55) return 'C';
  return 'D';
}

function normalizeOpponentArray(arr, expected = 3) {
  if (!Array.isArray(arr)) return Array.from({ length: expected }, () => []);
  if (arr.length === 4 && expected === 3) return arr.slice(1, 4);
  const out = [];
  for (let i = 0; i < expected; i++) {
    out.push(arr[i] ?? null);
  }
  return out;
}

/**
 * 合并调用方传入的 visibleCounts 与牌面实际可见信息（手牌 + 副露 + 牌河 + 对手明副露），
 * 使用各牌种取最大值的方式避免重复累加，同时在调用方未填 visibleCounts 时自动兜底。
 */
function buildEffectiveVisibleCounts(visibleCounts, handTiles, melds, rivers, opponentMelds) {
  const merged = new Map();
  if (visibleCounts instanceof Map) {
    for (const [k, v] of visibleCounts.entries()) {
      if (v > 0) merged.set(k, Math.min(4, v));
    }
  } else if (visibleCounts && typeof visibleCounts === 'object') {
    for (const [k, v] of Object.entries(visibleCounts)) {
      if (v > 0) merged.set(k, Math.min(4, Number(v) || 0));
    }
  }

  const derived = new Map();
  const bump = (t) => {
    const nt = normalizeTile(t);
    if (!nt) return;
    derived.set(nt.code, (derived.get(nt.code) || 0) + 1);
  };

  for (const t of handTiles || []) bump(t);
  for (const m of melds || []) {
    for (const t of m?.tiles || []) bump(t);
  }
  for (const river of rivers || []) {
    for (const t of river || []) bump(t);
  }
  const oppMeldsList = normalizeOpponentArray(opponentMelds, 3);
  for (const om of oppMeldsList) {
    for (const m of om || []) {
      if (m?.type === 'concealed_kong') continue;
      for (const t of m?.tiles || []) bump(t);
    }
  }

  for (const [code, cnt] of derived.entries()) {
    const prev = merged.get(code) || 0;
    merged.set(code, Math.min(4, Math.max(prev, cnt)));
  }
  return merged;
}

// ---------- 记忆化单花色面子/搭子最优拆分引擎 ----------

export const MAX_SHANTEN_CACHE_SIZE = 20000;
const TAATSU_CACHE = new Map();
const SUIT_SOLVE_CACHE = new Map();

function encodeSuit(arr) {
  let key = 0;
  for (let r = 1; r <= 9; r++) {
    key = key * 5 + arr[r];
  }
  return key;
}

/**
 * 精确计算单花色剩余牌中可提取的最大搭子数（对子 / 两面边张 / 嵌张）
 */
function maxTaatsuInSuit(arr) {
  const key = encodeSuit(arr);
  const cached = TAATSU_CACHE.get(key);
  if (cached !== undefined) return cached;

  let i = 1;
  while (i <= 9 && arr[i] === 0) i++;
  if (i > 9) {
    TAATSU_CACHE.set(key, 0);
    return 0;
  }

  let best = -1;

  // 1. 对子搭子
  if (arr[i] >= 2) {
    arr[i] -= 2;
    const v = 1 + maxTaatsuInSuit(arr);
    arr[i] += 2;
    if (v > best) best = v;
  }
  // 2. 相邻搭子（两面/边张）
  if (i <= 8 && arr[i + 1] > 0) {
    arr[i]--;
    arr[i + 1]--;
    const v = 1 + maxTaatsuInSuit(arr);
    arr[i]++;
    arr[i + 1]++;
    if (v > best) best = v;
  }
  // 3. 嵌张搭子
  if (i <= 7 && arr[i + 2] > 0) {
    arr[i]--;
    arr[i + 2]--;
    const v = 1 + maxTaatsuInSuit(arr);
    arr[i]++;
    arr[i + 2]++;
    if (v > best) best = v;
  }

  // 仅当 arr[i] 无法与任何牌成搭时跳过（由交换论证可知其余情况必存在包含 arr[i] 的最优解）
  if (best === -1) {
    arr[i]--;
    best = maxTaatsuInSuit(arr);
    arr[i]++;
  }

  if (TAATSU_CACHE.size >= MAX_SHANTEN_CACHE_SIZE) TAATSU_CACHE.clear();
  TAATSU_CACHE.set(key, best);
  return best;
}

/**
 * 返回 Int8Array(5)：index = 面子数 m (0..4)，value = 同步可提取的最大搭子数（-1 表示不可达）
 */
function solveSuitTable(arr) {
  const key = encodeSuit(arr);
  const cached = SUIT_SOLVE_CACHE.get(key);
  if (cached) return cached;

  const result = new Int8Array(5);
  result.fill(-1);

  const dfs = (pos, meldsCount, allowTriplet) => {
    // 停止继续抽面子，将当前剩余全部交给搭子求解器
    const t = maxTaatsuInSuit(arr);
    if (t > result[meldsCount]) result[meldsCount] = t;

    if (meldsCount >= 4) return;

    let i = pos;
    while (i <= 9 && arr[i] === 0) i++;
    if (i > 9) return;

    const canTriplet = allowTriplet || i > pos;

    // 分支 A：在 i 处取刻子
    if (canTriplet && arr[i] >= 3) {
      arr[i] -= 3;
      dfs(i, meldsCount + 1, true);
      arr[i] += 3;
    }

    // 分支 B：以 i 为起点取顺子（后续同 i 不再取刻子，避免重复搜索）
    if (i <= 7 && arr[i] >= 1 && arr[i + 1] >= 1 && arr[i + 2] >= 1) {
      arr[i]--;
      arr[i + 1]--;
      arr[i + 2]--;
      dfs(i, meldsCount + 1, false);
      arr[i]++;
      arr[i + 1]++;
      arr[i + 2]++;
    }

    // 分支 C：不在 i 处新起面子，向后推进到下一张有牌点数
    dfs(i + 1, meldsCount, true);
  };

  dfs(1, 0, true);
  if (SUIT_SOLVE_CACHE.size >= MAX_SHANTEN_CACHE_SIZE) SUIT_SOLVE_CACHE.clear();
  SUIT_SOLVE_CACHE.set(key, result);
  return result;
}

function canSuitFormExactMelds(arr, tileCount) {
  if (tileCount === 0) return true;
  if (tileCount % 3 !== 0) return false;
  const need = tileCount / 3;
  if (need > 4) return false;
  return solveSuitTable(arr)[need] >= 0;
}

function isStandardWinCounts(countsBySuitIdx, needMelds) {
  let t0 = 0;
  let t1 = 0;
  let t2 = 0;
  const a0 = countsBySuitIdx[0];
  const a1 = countsBySuitIdx[1];
  const a2 = countsBySuitIdx[2];
  for (let r = 1; r <= 9; r++) {
    t0 += a0[r];
    t1 += a1[r];
    t2 += a2[r];
  }
  if (t0 + t1 + t2 !== needMelds * 3 + 2) return false;

  const totals = [t0, t1, t2];
  for (let ps = 0; ps < 3; ps++) {
    if (totals[ps] < 2 || (totals[ps] - 2) % 3 !== 0) continue;
    let othersOk = true;
    for (let os = 0; os < 3; os++) {
      if (os !== ps && !canSuitFormExactMelds(countsBySuitIdx[os], totals[os])) {
        othersOk = false;
        break;
      }
    }
    if (!othersOk) continue;

    const arr = countsBySuitIdx[ps];
    const remTotal = totals[ps] - 2;
    for (let r = 1; r <= 9; r++) {
      if (arr[r] >= 2) {
        arr[r] -= 2;
        const ok = canSuitFormExactMelds(arr, remTotal);
        arr[r] += 2;
        if (ok) return true;
      }
    }
  }
  return false;
}

function hasLegalStandardWait(countsBySuitIdx, ownedBySuitIdx, voidSuitIdx, needMelds) {
  for (let s = 0; s < 3; s++) {
    if (s === voidSuitIdx) continue;
    const arr = countsBySuitIdx[s];
    const own = ownedBySuitIdx[s];
    for (let r = 1; r <= 9; r++) {
      if (own[r] >= 4) continue;
      arr[r]++;
      const win = isStandardWinCounts(countsBySuitIdx, needMelds);
      arr[r]--;
      if (win) return true;
    }
  }
  return false;
}

function hasLegalStandardTenpaiDiscard(countsBySuitIdx, ownedBySuitIdx, voidSuitIdx, needMelds) {
  for (let s = 0; s < 3; s++) {
    const arr = countsBySuitIdx[s];
    const own = ownedBySuitIdx[s];
    for (let r = 1; r <= 9; r++) {
      if (arr[r] === 0) continue;
      arr[r]--;
      own[r]--;
      const ok = hasLegalStandardWait(countsBySuitIdx, ownedBySuitIdx, voidSuitIdx, needMelds);
      arr[r]++;
      own[r]++;
      if (ok) return true;
    }
  }
  return false;
}

/**
 * 内部高速向听计算（直接消费 3x10 counts 计数表，供有效进张循环零分配调用）
 * @param {Array<Uint8Array>} countsBySuitIdx 长度 3，每项长度 10（仅含非缺门手牌）
 * @param {number} fixedMelds 已明/暗副露数（0..4）
 * @param {number} voidCount 手牌及副露中含有的缺门牌总数
 * @param {number} nonVoidTotal 非缺门手牌总数
 * @param {Array<Uint8Array>|null} [ownedBySuitIdx=null] 手牌 + 副露合计张数（用于拦截不可能的“第5张牌”幽灵听牌）
 * @param {number} [voidSuitIdx=-1] 缺门花色索引（0/1/2 或 -1）
 */
function computeShantenFromCounts(
  countsBySuitIdx,
  fixedMelds,
  voidCount,
  nonVoidTotal,
  ownedBySuitIdx = null,
  voidSuitIdx = -1
) {
  const needMelds = Math.max(0, 4 - fixedMelds);

  // 1. 标准型（4 面子 + 1 雀头）精确向听
  const baseTables = [
    solveSuitTable(countsBySuitIdx[0]),
    solveSuitTable(countsBySuitIdx[1]),
    solveSuitTable(countsBySuitIdx[2]),
  ];

  let minDrawsStd = 99;

  const evalTables = (t0, t1, t2, hasPair) => {
    for (let m0 = 0; m0 <= needMelds; m0++) {
      const ta0 = t0[m0];
      if (ta0 < 0) continue;
      const rem1 = needMelds - m0;
      for (let m1 = 0; m1 <= rem1; m1++) {
        const ta1 = t1[m1];
        if (ta1 < 0) continue;
        const rem2 = rem1 - m1;
        for (let m2 = 0; m2 <= rem2; m2++) {
          const ta2 = t2[m2];
          if (ta2 < 0) continue;

          const M = m0 + m1 + m2;
          const T = Math.min(ta0 + ta1 + ta2, needMelds - M);
          const U = needMelds - M - T;
          const K = U + (1 - hasPair);
          const R = nonVoidTotal - 3 * M - 2 * hasPair - 2 * T;
          const drawsToWin = T + 3 * U + 2 * (1 - hasPair) - Math.min(R, K);
          if (drawsToWin < minDrawsStd) minDrawsStd = drawsToWin;
        }
      }
    }
  };

  // 无雀头情况
  evalTables(baseTables[0], baseTables[1], baseTables[2], 0);

  // 枚举所有可行雀头
  for (let s = 0; s < 3; s++) {
    const arr = countsBySuitIdx[s];
    for (let r = 1; r <= 9; r++) {
      if (arr[r] >= 2) {
        arr[r] -= 2;
        const pairTbl = solveSuitTable(arr);
        arr[r] += 2;
        if (s === 0) evalTables(pairTbl, baseTables[1], baseTables[2], 1);
        else if (s === 1) evalTables(baseTables[0], pairTbl, baseTables[2], 1);
        else evalTables(baseTables[0], baseTables[1], pairTbl, 1);
      }
    }
  }

  const baseStandard = minDrawsStd - 1;
  let standardShanten = voidCount > 0 ? Math.max(voidCount, baseStandard + voidCount) : baseStandard;

  // 拦截“第 5 张牌”幽灵听牌（仅当无缺门且存在已满 4 张的自持牌时触发，常规牌局零开销）
  if (voidCount === 0 && standardShanten === 0) {
    const own = ownedBySuitIdx || countsBySuitIdx;
    let hasFourOwned = false;
    outerFour: for (let s = 0; s < 3; s++) {
      const oArr = own[s];
      for (let r = 1; r <= 9; r++) {
        if (oArr[r] >= 4) {
          hasFourOwned = true;
          break outerFour;
        }
      }
    }
    if (hasFourOwned) {
      if (nonVoidTotal === needMelds * 3 + 1) {
        if (!hasLegalStandardWait(countsBySuitIdx, own, voidSuitIdx, needMelds)) {
          standardShanten = 1;
        }
      } else if (nonVoidTotal === needMelds * 3 + 2) {
        if (!hasLegalStandardTenpaiDiscard(countsBySuitIdx, own, voidSuitIdx, needMelds)) {
          standardShanten = 1;
        }
      }
    }
  }

  // 2. 四川七对子（仅 0 副露可用；4 张同牌按 2 对即龙七对计）
  let sevenPairsShanten = Infinity;
  if (fixedMelds === 0) {
    let pairs = 0;
    let singles = 0;
    let hasIllegalSingle = false;
    const own = ownedBySuitIdx || countsBySuitIdx;
    for (let s = 0; s < 3; s++) {
      const arr = countsBySuitIdx[s];
      for (let r = 1; r <= 9; r++) {
        const c = arr[r];
        if (c > 0) {
          pairs += c >> 1;
          if (c & 1) {
            singles += 1;
            if (own[s][r] >= 4) hasIllegalSingle = true;
          }
        }
      }
    }
    const needPairs = Math.max(0, 7 - pairs);
    const drawsToWin7 = needPairs * 2 - Math.min(singles, needPairs);
    const base7 = drawsToWin7 - 1;
    sevenPairsShanten = voidCount > 0 ? Math.max(voidCount, base7 + voidCount) : base7;
    if (voidCount === 0 && sevenPairsShanten === 0 && nonVoidTotal === 13 && singles === 1 && hasIllegalSingle) {
      sevenPairsShanten = 1;
    }
  }

  const shanten = Math.min(standardShanten, sevenPairsShanten);
  return { shanten, standardShanten, sevenPairsShanten, voidCount };
}

function buildNonVoidCounts(handTiles, melds = [], voidSuit = null) {
  const counts = [new Uint8Array(10), new Uint8Array(10), new Uint8Array(10)];
  const ownedCounts = [new Uint8Array(10), new Uint8Array(10), new Uint8Array(10)];
  let voidCount = 0;
  let nonVoidTotal = 0;

  for (const raw of handTiles || []) {
    const t = normalizeTile(raw);
    if (!t) continue;
    const sIdx = SUIT_INDEX[t.suit];
    ownedCounts[sIdx][t.rank]++;
    if (voidSuit && t.suit === voidSuit) {
      voidCount++;
    } else {
      counts[sIdx][t.rank]++;
      nonVoidTotal++;
    }
  }

  if (Array.isArray(melds)) {
    for (const m of melds) {
      for (const raw of m?.tiles || []) {
        const t = normalizeTile(raw);
        if (!t) continue;
        ownedCounts[SUIT_INDEX[t.suit]][t.rank]++;
        if (voidSuit && t.suit === voidSuit) voidCount++;
      }
    }
  }

  const voidSuitIdx = voidSuit && SUIT_INDEX[voidSuit] !== undefined ? SUIT_INDEX[voidSuit] : -1;
  return { counts, ownedCounts, voidCount, nonVoidTotal, voidSuitIdx };
}

// ---------- 1. computeShanten ----------

/**
 * 计算四川麻将（血战到底）精确向听数（标准型 + 七对子，含缺门代价与第 5 张牌防幽灵听牌校验）
 */
export function computeShanten(handTiles, melds = [], voidSuit = null) {
  const { counts, ownedCounts, voidCount, nonVoidTotal, voidSuitIdx } = buildNonVoidCounts(
    handTiles,
    melds,
    voidSuit
  );
  return computeShantenFromCounts(counts, melds.length, voidCount, nonVoidTotal, ownedCounts, voidSuitIdx);
}

// ---------- 内部牌型潜质与安全度分析 ----------

function computeEffectiveTilesFast(remainingTiles, melds, voidSuit, shantenAfter, effectiveVisible) {
  const { counts, ownedCounts, voidCount, nonVoidTotal, voidSuitIdx } = buildNonVoidCounts(
    remainingTiles,
    melds,
    voidSuit
  );

  if (shantenAfter === 0 && !hasVoidSuit(remainingTiles, melds, voidSuit)) {
    const rawWaits = findWaitingTiles(remainingTiles, melds, voidSuit).filter(
      (w) => ownedCounts[SUIT_INDEX[w.suit]][w.rank] < 4
    );
    const waits = rawWaits.map((w) => ({
      ...w,
      remaining: Math.max(0, 4 - (effectiveVisible.get(w.code) || 0)),
    }));
    const effectiveTiles = waits.map((w) => ({
      code: w.code,
      suit: w.suit,
      rank: w.rank,
      remaining: w.remaining,
    }));
    const totalAcceptance = waits.reduce((acc, w) => acc + w.remaining, 0);
    let avgWaitFan = 0;
    if (totalAcceptance > 0) {
      avgWaitFan = round1(waits.reduce((acc, w) => acc + w.fan * w.remaining, 0) / totalAcceptance);
    } else if (waits.length > 0) {
      avgWaitFan = round1(waits.reduce((acc, w) => acc + w.fan, 0) / waits.length);
    }
    return { effectiveTiles, totalAcceptance, waits, avgWaitFan };
  }

  const fixedMelds = melds.length;
  const effectiveTiles = [];
  let totalAcceptance = 0;

  for (let sIdx = 0; sIdx < 3; sIdx++) {
    const suit = SUITS[sIdx];
    if (suit === voidSuit) continue;
    const arr = counts[sIdx];
    const own = ownedCounts[sIdx];
    for (let rank = 1; rank <= 9; rank++) {
      // 108 张牌库每种最多 4 张，手牌 + 副露已集齐 4 张的牌不可能再摸到第 5 张
      if (own[rank] >= 4) continue;
      arr[rank]++;
      own[rank]++;
      const next = computeShantenFromCounts(
        counts,
        fixedMelds,
        voidCount,
        nonVoidTotal + 1,
        ownedCounts,
        voidSuitIdx
      );
      arr[rank]--;
      own[rank]--;
      if (next.shanten < shantenAfter) {
        const code = tileCode(suit, rank);
        const remaining = Math.max(0, 4 - (effectiveVisible.get(code) || 0));
        effectiveTiles.push({ code, suit, rank, remaining });
        totalAcceptance += remaining;
      }
    }
  }

  return { effectiveTiles, totalAcceptance, waits: [], avgWaitFan: 0 };
}

function analyzePotentialAndShape(remainingTiles, melds, voidSuit, shantenRes, waits, avgWaitFan = 0, totalAcceptance = 0) {
  const tags = [];
  const nonVoidRemaining = remainingTiles.filter((t) => !voidSuit || t.suit !== voidSuit);
  const allNonVoid = [
    ...nonVoidRemaining,
    ...melds.flatMap((m) => (m?.tiles || []).filter((t) => !voidSuit || t.suit !== voidSuit)),
  ];

  // 统计花色、对子、刻子、根、连接度（严格限定正宗四川核心番型）
  const suitCounts = { wan: 0, tiao: 0, tong: 0 };
  const meldSuitCounts = { wan: 0, tiao: 0, tong: 0 };
  const codeCountsAll = new Map();
  const handCounts = [new Uint8Array(10), new Uint8Array(10), new Uint8Array(10)];

  for (const t of nonVoidRemaining) {
    suitCounts[t.suit]++;
    codeCountsAll.set(t.code, (codeCountsAll.get(t.code) || 0) + 1);
    handCounts[SUIT_INDEX[t.suit]][t.rank]++;
  }
  for (const m of melds || []) {
    const mTiles = (m?.tiles || []).filter((t) => !voidSuit || t.suit !== voidSuit);
    if (mTiles.length > 0) {
      // 每副副露在清一色牌数尺度上按 3 张面子折算，保持手牌+副露总基准 = 13 张
      suitCounts[mTiles[0].suit] += 3;
      meldSuitCounts[mTiles[0].suit] += 1;
    }
    for (const t of mTiles) {
      codeCountsAll.set(t.code, (codeCountsAll.get(t.code) || 0) + 1);
    }
  }

  let genCount = 0;
  for (const c of codeCountsAll.values()) {
    if (c === 4) genCount++;
  }

  let pairs = 0;
  let triplets = 0;
  let handDragons = 0;
  let handThreeKinds = 0;
  let ryanmen = 0;
  let badTaatsu = 0;
  let centerTiles = 0;

  for (let s = 0; s < 3; s++) {
    const arr = handCounts[s];
    for (let r = 1; r <= 9; r++) {
      const c = arr[r];
      if (c === 4) {
        handDragons++;
        triplets++;
      } else if (c === 3) {
        handThreeKinds++;
        triplets++;
      } else if (c === 2) {
        pairs++;
      }
      if (c > 0 && r >= 3 && r <= 7) centerTiles += c;
    }
    for (let r = 1; r <= 8; r++) {
      if (arr[r] > 0 && arr[r + 1] > 0) {
        if (r >= 2 && r <= 7) ryanmen++;
        else badTaatsu++;
      }
    }
    for (let r = 1; r <= 7; r++) {
      if (arr[r] > 0 && arr[r + 1] === 0 && arr[r + 2] > 0) {
        badTaatsu += 0.6;
      }
    }
  }

  const totalCount = nonVoidRemaining.length + melds.length * 3;
  const meldsSuits = new Set(melds.flatMap((m) => (m?.tiles || []).map((t) => t.suit)));

  // 确定主攻花色与精确清一色向听数
  let dominantSuit = null;
  let domCount = 0;
  if (meldsSuits.size === 1) {
    dominantSuit = [...meldsSuits][0];
    domCount = suitCounts[dominantSuit];
  } else if (meldsSuits.size === 0) {
    for (const s of SUITS) {
      if (s === voidSuit) continue;
      if (suitCounts[s] > domCount) {
        domCount = suitCounts[s];
        dominantSuit = s;
      }
    }
  }

  const offSuitCount = dominantSuit ? Math.max(0, totalCount - domCount) : totalCount;
  let flushShanten = 9;
  let flushScore = 0;
  if (meldsSuits.size <= 1 && dominantSuit && domCount >= 7) {
    const domIdx = SUIT_INDEX[dominantSuit];
    const domArr = handCounts[domIdx];
    let domHandTotal = 0;
    for (let r = 1; r <= 9; r++) domHandTotal += domArr[r];
    const singleSuitCounts =
      domIdx === 0
        ? [domArr, ZERO_SUIT_ARR, ZERO_SUIT_ARR]
        : domIdx === 1
        ? [ZERO_SUIT_ARR, domArr, ZERO_SUIT_ARR]
        : [ZERO_SUIT_ARR, ZERO_SUIT_ARR, domArr];
    flushShanten = computeShantenFromCounts(singleSuitCounts, melds.length, 0, domHandTotal).shanten;

    if (offSuitCount === 0) {
      flushScore =
        flushShanten <= 0
          ? 98
          : flushShanten === 1
          ? 90
          : clamp(82 - (flushShanten - 2) * 8, 56, 82);
    } else if (offSuitCount === 1) {
      flushScore = flushShanten <= 1 ? 85 : flushShanten === 2 ? 75 : 62;
    } else if (offSuitCount === 2) {
      flushScore = flushShanten <= 1 ? 78 : flushShanten === 2 ? (domCount >= 11 ? 74 : 68) : 54;
    } else if (offSuitCount === 3) {
      flushScore = domCount >= 10 && flushShanten <= 2 ? 56 : domCount >= 10 ? 44 : 34;
    } else if (offSuitCount === 4 && domCount >= 9) {
      flushScore = flushShanten <= 2 ? 42 : 30;
    } else if (domCount >= 8) {
      flushScore = Math.max(0, (domCount - 6) * 10 - offSuitCount * 3);
    }
  }

  // 精确对对胡（大对儿）/ 金钩钓向听数与得分
  const needTriplets = Math.max(0, 4 - melds.length);
  const mDD = Math.min(triplets, needTriplets);
  const hasHeadDD = pairs > 0 ? 1 : 0;
  const tDD = pairs > 0 ? Math.min(pairs - 1, needTriplets - mDD) : 0;
  const uDD = needTriplets - mDD - tDD;
  const kDD = uDD + (1 - hasHeadDD);
  const rDD = Math.max(0, nonVoidRemaining.length - 3 * mDD - 2 * tDD - 2 * hasHeadDD);
  const duiduiShanten = tDD + 3 * uDD + 2 * (1 - hasHeadDD) - Math.min(rDD, kDD) - 1;

  let duiduiScore = 0;
  if (melds.length === 4) {
    duiduiScore = duiduiShanten <= 0 ? 90 : 76;
  } else if (duiduiShanten <= 0) {
    duiduiScore = 78;
  } else if (duiduiShanten === 1) {
    duiduiScore = 64 + (melds.length + triplets >= 2 ? 4 : 0);
  } else if (duiduiShanten === 2) {
    duiduiScore = 38;
  } else if (duiduiShanten === 3) {
    duiduiScore = 16;
  }

  // 暗七对 / 龙七对得分（仅 0 副露）
  let sevenPairsScore = 0;
  if (melds.length === 0) {
    const s7 = shantenRes.sevenPairsShanten;
    if (s7 <= 0) sevenPairsScore = 86 + Math.min(14, handDragons * 9 + handThreeKinds * 4);
    else if (s7 === 1) sevenPairsScore = 72 + Math.min(14, handDragons * 8 + handThreeKinds * 3);
    else if (s7 === 2) sevenPairsScore = 44 + Math.min(10, handDragons * 6);
    else if (s7 === 3) sevenPairsScore = 18;
  }

  // 杠/根加成
  const genBonus = Math.min(22, genCount * 11 + (shantenRes.shanten > 0 ? Math.min(6, handThreeKinds * 2.5) : 0));

  // 汇总大牌潜力总分 bigHandScore (0..100)
  const sortedRoutes = [flushScore, duiduiScore, sevenPairsScore].sort((a, b) => b - a);
  const routeCombined = clamp(sortedRoutes[0] + sortedRoutes[1] * 0.2 + genBonus, 0, 100);

  let bigHandScore;
  if (shantenRes.shanten === 0 && waits.length > 0 && totalAcceptance > 0) {
    // 已听牌时优先看实际听口均番（连续平滑映射，避免微小均番引发评分跳变）
    const tenpaiFanScore = Math.min(100, 12 + avgWaitFan * 36);
    bigHandScore = clamp(Math.round(tenpaiFanScore * 0.74 + routeCombined * 0.26), 0, 100);
  } else {
    const distScale = shantenRes.shanten >= 4 ? 0.85 : 1;
    bigHandScore = clamp(Math.round(routeCombined * distScale), 0, 100);
  }

  let fanBonus = 0;

  if (shantenRes.shanten === 0 && waits.length > 0) {
    tags.push('听牌');
  }

  const isQingPotential =
    totalCount > 0 &&
    meldsSuits.size <= 1 &&
    (offSuitCount === 0 ||
      (domCount >= 9 && offSuitCount <= 3) ||
      waits.some((w) => w.patterns.includes('清一色')));
  if (isQingPotential) {
    tags.push('清一色潜质');
    fanBonus += offSuitCount === 0 ? 5.5 : 3.2;
  }

  const isDuiDuiPotential =
    duiduiShanten <= 1 ||
    (melds.length + triplets + pairs >= 4 && (melds.length + triplets >= 2 || pairs >= 3)) ||
    waits.some((w) => w.patterns.some((p) => p.includes('对对胡') || p.includes('大对') || p.includes('金钩钓')));
  if (isDuiDuiPotential) {
    tags.push('对对胡潜质');
    fanBonus += 2.6;
  }

  if (melds.length === 4) {
    tags.push('金钩钓潜质');
    fanBonus += 3.0;
  }

  const isSevenPairsPotential =
    melds.length === 0 &&
    (shantenRes.sevenPairsShanten <= 1 ||
      (shantenRes.sevenPairsShanten <= shantenRes.standardShanten && pairs >= 4));
  if (isSevenPairsPotential) {
    tags.push('七对潜质');
    fanBonus += shantenRes.sevenPairsShanten <= 0 ? 4.5 : 2.2;
  }

  if (genCount > 0) {
    tags.push('带根');
    fanBonus += Math.min(4.5, genCount * 2.2);
  }

  // 牌形微调（用于同向听、同进张时的细粒度优劣区分：两面优、中间牌联结优、边嵌弱）
  const shapeTieBreak = clamp(ryanmen * 0.9 + centerTiles * 0.18 - badTaatsu * 0.45, -1.5, 4.5);

  return {
    potentialTags: tags,
    fanBonus: Math.min(9.5, fanBonus),
    shapeTieBreak,
    genCount,
    bigHandScore,
    flushScore,
    duiduiScore,
    sevenPairsScore,
    flushShanten,
    duiduiShanten,
    dominantSuit,
    domCount,
    offSuitCount,
  };
}

function evaluateTileSafety({
  tile,
  effectiveVisible,
  remainingWall,
  rivers,
  opponentMelds,
  opponentVoids,
  turnNumber,
}) {
  const oppRivers = normalizeOpponentArray(rivers, 3).map((r) => (Array.isArray(r) ? r : []));
  const oppMelds = normalizeOpponentArray(opponentMelds, 3).map((m) => (Array.isArray(m) ? m : []));
  const oppVoids = normalizeOpponentArray(opponentVoids, 3);
  const allRivers = Array.isArray(rivers) ? rivers.flat().filter(Boolean) : [];

  const code = tile.code;
  const suit = tile.suit;
  const rank = tile.rank;

  const wallProgress = clamp((55 - remainingWall) / 45, 0, 1);
  const oppMeldCounts = oppMelds.map((m) => m.length);
  const maxOppMelds = Math.max(0, ...oppMeldCounts);
  const totalOppMelds = oppMeldCounts.reduce((a, b) => a + b, 0);
  const pressure = clamp(
    wallProgress * 0.62 +
      (maxOppMelds >= 3 ? 0.38 : maxOppMelds === 2 ? 0.24 : totalOppMelds * 0.06) +
      (turnNumber >= 9 ? 0.08 : 0),
    0,
    1
  );

  let safety = 68;
  const dangerReasons = [];

  // 1. 统计各对手是否缺该花色、是否刚打出该牌、是否疑似清一色
  let voidMatchingOpps = 0;
  let activeThreatOpps = 0;
  let recentGenbutsuCount = 0;
  let flushThreatLevel = 0;

  for (let i = 0; i < 3; i++) {
    if (oppVoids[i] === suit) {
      voidMatchingOpps++;
      continue;
    }
    activeThreatOpps++;

    const river = oppRivers[i];
    const last3 = river.slice(-3);
    if (last3.some((t) => normalizeTile(t)?.code === code)) {
      recentGenbutsuCount++;
    }

    const meldsOfOpp = oppMelds[i];
    if (meldsOfOpp.length >= 2) {
      const meldSuits = new Set(meldsOfOpp.flatMap((m) => (m?.tiles || []).map((t) => normalizeTile(t)?.suit)).filter(Boolean));
      const sameSuitInRiver = river.filter((t) => normalizeTile(t)?.suit === suit).length;
      if (meldSuits.size === 1 && meldSuits.has(suit) && sameSuitInRiver <= 1) {
        flushThreatLevel = Math.max(flushThreatLevel, meldsOfOpp.length);
      }
    }
  }

  // 所有对手都缺这一门 -> 几乎绝对安全
  if (voidMatchingOpps >= 3) {
    return {
      safetyScore: 98,
      dangerReasons: [],
      pressure,
      maxOppMelds,
      seenInRivers: allRivers.filter((t) => normalizeTile(t)?.code === code).length,
    };
  }

  if (voidMatchingOpps > 0) {
    safety += voidMatchingOpps * 10;
  }

  // 2. 现物 / 牌河见张数 / 绝张
  const seenInRivers = allRivers.filter((t) => normalizeTile(t)?.code === code).length;
  let seenInTableMelds = 0;
  for (const om of oppMelds) {
    for (const m of om) {
      if (m?.type === 'concealed_kong') continue;
      for (const t of m?.tiles || []) {
        if (normalizeTile(t)?.code === code) seenInTableMelds++;
      }
    }
  }
  const seenOnTable = seenInRivers + seenInTableMelds;
  const totalVisible = effectiveVisible.get(code) || 0;

  if (recentGenbutsuCount > 0) {
    safety += 15 + Math.min(8, (recentGenbutsuCount - 1) * 5);
  }
  if (seenOnTable >= 3) {
    safety += 20; // 场上已见三张，绝张
  } else if (seenInRivers >= 2) {
    safety += 12; // 熟张
  } else if (seenInRivers === 1) {
    safety += 6;
  } else if (totalVisible >= 4) {
    safety += 10; // 含自手在内已见齐 4 张，无人可对倒
  }

  // 3. 壁（No-chance 屏障：可见 4 张某牌截断外侧顺子听口）
  const vis = (r) => (r >= 1 && r <= 9 ? effectiveVisible.get(tileCode(suit, r)) || 0 : 0);
  let hasWallProtection = false;
  if (rank === 1) {
    if (vis(2) >= 4) {
      safety += 16;
      hasWallProtection = true;
    } else if (vis(3) >= 4) {
      safety += 11;
      hasWallProtection = true;
    }
  } else if (rank === 2) {
    if (vis(3) >= 4) {
      safety += 14;
      hasWallProtection = true;
    }
  } else if (rank === 9) {
    if (vis(8) >= 4) {
      safety += 16;
      hasWallProtection = true;
    } else if (vis(7) >= 4) {
      safety += 11;
      hasWallProtection = true;
    }
  } else if (rank === 8) {
    if (vis(7) >= 4) {
      safety += 14;
      hasWallProtection = true;
    }
  } else {
    const leftWall = vis(rank - 1) >= 4;
    const rightWall = vis(rank + 1) >= 4;
    if (leftWall && rightWall) {
      safety += 18;
      hasWallProtection = true;
    } else if (leftWall || rightWall) {
      safety += 7;
    }
  }

  // 4. 危险扣分（中段生张、对手多副露、清一色警戒、残局高压）
  const isUnseenOnTable = seenOnTable === 0;
  const isCoreMiddle = rank >= 4 && rank <= 6;
  const isNearMiddle = rank === 3 || rank === 7;
  const isEdge28 = rank === 2 || rank === 8;

  if (isUnseenOnTable && activeThreatOpps > 0 && !hasWallProtection) {
    if (isCoreMiddle) {
      const pen = Math.round(11 + pressure * 21);
      safety -= pen;
      if (remainingWall < 32 || maxOppMelds >= 2 || pressure >= 0.4) {
        dangerReasons.push(`中段生张（${tileShortLabel(tile)}，4-6）易点两面或嵌张`);
      }
    } else if (isNearMiddle) {
      const pen = Math.round(8 + pressure * 16);
      safety -= pen;
      if (remainingWall < 28 || maxOppMelds >= 2) {
        dangerReasons.push(`3/7 生张（${tileShortLabel(tile)}）中后盘点炮风险偏高`);
      }
    } else if (isEdge28) {
      const pen = Math.round(4 + pressure * 10);
      safety -= pen;
      if (remainingWall < 20 && maxOppMelds >= 2) {
        dangerReasons.push(`残局生张 ${tileShortLabel(tile)} 仍有嵌张/对倒风险`);
      }
    } else {
      // 1/9 边张相对安全，仅轻微扣分
      safety += 5;
    }
  } else if (rank === 1 || rank === 9) {
    safety += 6;
  }

  // 对手清一色高度警戒
  if (flushThreatLevel >= 2) {
    const flushPen = flushThreatLevel >= 3 ? 30 : 22;
    safety -= flushPen;
    dangerReasons.push(`对手露 ${flushThreatLevel} 副${SUIT_META[suit].name}子副露，疑似清一色听牌`);
  }

  // 对手多副露未缺此花色且非现物
  if (maxOppMelds >= 2 && recentGenbutsuCount === 0 && seenOnTable < 3) {
    const meldPen = maxOppMelds >= 3 ? 15 : 8;
    safety -= meldPen;
    if (flushThreatLevel < 2 && (isUnseenOnTable || isCoreMiddle || isNearMiddle)) {
      dangerReasons.push(`对手已 ${maxOppMelds} 副碰杠逼听，非现物风险升高`);
    }
  }

  // 牌墙残局高压
  if (remainingWall < 20 && isUnseenOnTable && activeThreatOpps > 0 && recentGenbutsuCount === 0) {
    safety -= 9;
    dangerReasons.push(`余牌仅剩 ${remainingWall} 张，残局打生张极易放铳`);
  }

  return {
    safetyScore: clamp(Math.round(safety), 5, 99),
    dangerReasons,
    pressure,
    maxOppMelds,
    seenInRivers,
  };
}

function computeSpeedScore(shantenAfter, totalAcceptance, shapeTieBreak) {
  let raw;
  if (shantenAfter <= -1) {
    raw = 100;
  } else if (shantenAfter === 0) {
    if (totalAcceptance === 0) {
      // 空听/绝张听：显著落后于健康听牌与强 1 向听
      raw = 46;
    } else {
      raw = 78 + Math.min(20, totalAcceptance * 2.35) + shapeTieBreak * 0.35;
    }
  } else if (shantenAfter === 1) {
    raw = 52 + Math.min(24, totalAcceptance * 1.18) + shapeTieBreak * 0.7;
  } else if (shantenAfter === 2) {
    raw = 33 + Math.min(18, totalAcceptance * 0.70) + shapeTieBreak * 0.75;
  } else {
    raw = Math.max(5, 33 - (shantenAfter - 2) * 11) + Math.min(14, totalAcceptance * 0.45) + shapeTieBreak * 0.65;
  }
  return clamp(round1(raw), 0, 100);
}

function computeStyleWeightedCandidateScore(cand, profile, ctx) {
  const {
    minShantenAfter,
    bestTenpaiAcceptance,
    bestFastBigHandScore,
    sharedPressure,
    sharedMaxOppMelds,
    remainingWall,
    hasVoidInHand,
  } = ctx;

  const wSpeed = profile.weights.speed;
  const wBig = profile.weights.bigHand;
  const wSafety = profile.weights.safety;

  // 强制清缺时所有缺门牌速度/大牌分完全相同：早巡先清中段缺门，中后盘按防守权重安全优先
  if (hasVoidInHand) {
    const defW = sharedPressure < 0.25 ? clamp(0.18 + (wSafety / 100) * 0.14, 0.15, 0.35) : clamp(0.55 + (wSafety / 100) * 0.25, 0.55, 0.82);
    const centrality = 4 - Math.abs(cand.rank - 5);
    const earlyVoidAdj = sharedPressure < 0.25 ? centrality * (wSafety >= 80 ? 0.75 : 1.15) : 0;
    const baseOff = round1(cand.speedScore * 0.75 + cand.bigHandScore * 0.25);
    const compositeScore = clamp(round1(baseOff * (1 - defW) + cand.safetyScore * defW + earlyVoidAdj), 0, 100);
    return { offenseScore: baseOff, compositeScore, bigHandTolerated: false };
  }

  // 安全维度随局势压力动态放大
  let safetyStageScale = 0.18 + sharedPressure * 0.82;
  if (minShantenAfter === 0 && bestTenpaiAcceptance >= 3) {
    safetyStageScale *= 0.76;
  } else if (minShantenAfter >= 2 && (remainingWall < 22 || sharedMaxOppMelds >= 3)) {
    safetyStageScale = Math.min(1.28, safetyStageScale + 0.24);
  }

  // 大牌权重采用平滑幂曲线，保证低大牌权重不干扰快胡，高大牌权重（极致大牌流）真正主导路线
  const wallBigScale = remainingWall < 10 ? 0.52 : remainingWall < 18 ? 0.78 : 1.0;
  const effSpeed = Math.max(10, wSpeed);
  const effBig = Math.max(2, Math.pow(wBig / 100, 1.35) * 96) * wallBigScale;
  const effSafety = Math.max(3, wSafety) * safetyStageScale * 0.56;

  const offTotal = effSpeed + effBig;
  const offenseScore = clamp(
    round1((cand.speedScore * effSpeed + cand.bigHandScore * effBig) / offTotal),
    0,
    100
  );

  const totalW = effSpeed + effBig + effSafety;
  const rawBlend =
    (cand.speedScore * effSpeed + cand.bigHandScore * effBig + cand.safetyScore * effSafety) / totalW;

  // 向听纪律项：仅当 shantenTolerance >= 1（如极致大牌流/铁血大牌派）且残局前为强清一色/大对儿/七对舍 1 向听时免罚
  const shantenLossFromMin = Math.max(0, cand.shantenAfter - minShantenAfter);
  let shantenPenalty = 0;
  let bigHandTolerated = false;

  if (shantenLossFromMin === 1) {
    const bigHandGain = cand.bigHandScore - bestFastBigHandScore;
    if (profile.shantenTolerance >= 1 && remainingWall >= 18 && cand.bigHandScore >= 72 && bigHandGain >= 24) {
      bigHandTolerated = true;
      shantenPenalty = 0;
    } else {
      shantenPenalty = minShantenAfter === 0 && bestTenpaiAcceptance >= 3 ? 20 : 16;
    }
  } else if (shantenLossFromMin >= 2) {
    shantenPenalty = 24 + (shantenLossFromMin - 1) * 18;
  }

  const compositeScore = clamp(round1(rawBlend - shantenPenalty), 0, 100);
  return { offenseScore, compositeScore, bigHandTolerated };
}

function rankCandidatesForStyle(rawCandidates, profile, ctx) {
  const scored = rawCandidates.map((c) => {
    const { offenseScore, compositeScore, bigHandTolerated } = computeStyleWeightedCandidateScore(c, profile, ctx);
    return {
      ...c,
      offenseScore,
      compositeScore,
      _bigHandTolerated: bigHandTolerated,
    };
  });
  scored.sort((a, b) => {
    if (b.compositeScore !== a.compositeScore) return b.compositeScore - a.compositeScore;
    if (a.shantenAfter !== b.shantenAfter) return a.shantenAfter - b.shantenAfter;
    if (b.totalAcceptance !== a.totalAcceptance) return b.totalAcceptance - a.totalAcceptance;
    if (b.bigHandScore !== a.bigHandScore) return b.bigHandScore - a.bigHandScore;
    return b.safetyScore - a.safetyScore;
  });
  return scored;
}

// ---------- 2. analyzeDiscardCandidates ----------

/**
 * 分析当前手牌所有合法出牌候选（遵循血战定缺硬规则），按指定牌风权重计算综合分降序返回
 */
export function analyzeDiscardCandidates({
  handTiles = [],
  melds = [],
  voidSuit = null,
  visibleCounts = new Map(),
  remainingWall = 55,
  rivers = [[], [], [], []],
  opponentMelds = [[], [], []],
  opponentVoids = [null, null, null],
  turnNumber = 1,
  styleProfile = null,
}) {
  const profile = normalizeStyleProfile(styleProfile);
  const styleUsed = toStyleUsed(profile);
  const normalizedHand = handTiles.map(normalizeTile).filter(Boolean);
  if (normalizedHand.length === 0) {
    return { candidates: [], bestCandidate: null, styleAlternatives: null, styleUsed };
  }

  const effectiveVisible = buildEffectiveVisibleCounts(
    visibleCounts,
    normalizedHand,
    melds,
    rivers,
    opponentMelds
  );

  // 四川血战硬规则：手上有缺门牌时，仅缺门牌为合法出牌候选
  const hasVoidInHand = Boolean(voidSuit && normalizedHand.some((t) => t.suit === voidSuit));

  const seenCodes = new Set();
  const uniqueTiles = [];
  for (const t of normalizedHand) {
    if (hasVoidInHand && t.suit !== voidSuit) continue;
    if (seenCodes.has(t.code)) continue;
    seenCodes.add(t.code);
    uniqueTiles.push(t);
  }

  const rawCandidates = [];
  let minShantenAfter = Infinity;
  let bestTenpaiAcceptance = 0;
  let sharedPressure = 0;
  let sharedMaxOppMelds = 0;

  for (const tile of uniqueTiles) {
    // 移除一张代表牌
    let removed = false;
    const remaining = [];
    for (const h of normalizedHand) {
      if (!removed && (h.id ? h.id === tile.id : h.code === tile.code)) {
        removed = true;
        continue;
      }
      remaining.push(h);
    }

    const shantenRes = computeShanten(remaining, melds, voidSuit);
    const shantenAfter = shantenRes.shanten;
    if (shantenAfter < minShantenAfter) minShantenAfter = shantenAfter;

    const { effectiveTiles, totalAcceptance, waits, avgWaitFan } = computeEffectiveTilesFast(
      remaining,
      melds,
      voidSuit,
      shantenAfter,
      effectiveVisible
    );

    if (shantenAfter === 0 && totalAcceptance > bestTenpaiAcceptance) {
      bestTenpaiAcceptance = totalAcceptance;
    }

    const pot = analyzePotentialAndShape(
      remaining,
      melds,
      voidSuit,
      shantenRes,
      waits,
      avgWaitFan,
      totalAcceptance
    );

    const safetyInfo = evaluateTileSafety({
      tile,
      effectiveVisible,
      remainingWall,
      rivers,
      opponentMelds,
      opponentVoids,
      turnNumber,
    });
    sharedPressure = safetyInfo.pressure;
    sharedMaxOppMelds = safetyInfo.maxOppMelds;

    const speedScore = computeSpeedScore(shantenAfter, totalAcceptance, pot.shapeTieBreak);

    rawCandidates.push({
      tile,
      code: tile.code,
      suit: tile.suit,
      rank: tile.rank,
      label: tileShortLabel(tile),
      shantenAfter,
      standardShantenAfter: shantenRes.standardShanten,
      sevenPairsShantenAfter: shantenRes.sevenPairsShanten,
      effectiveTiles,
      totalAcceptance,
      waits,
      avgWaitFan,
      potentialTags: pot.potentialTags,
      safetyScore: safetyInfo.safetyScore,
      dangerReasons: safetyInfo.dangerReasons,
      speedScore,
      bigHandScore: pot.bigHandScore,
      _flushShanten: pot.flushShanten,
      _duiduiShanten: pot.duiduiShanten,
    });
  }

  // 找到最快向听候选中最高的大牌分，用于判断“退 1 向听追大牌”是否真正带来显著大牌跃升
  let bestFastBigHandScore = 0;
  for (const c of rawCandidates) {
    if (c.shantenAfter === minShantenAfter && c.bigHandScore > bestFastBigHandScore) {
      bestFastBigHandScore = c.bigHandScore;
    }
  }

  const styleCtx = {
    minShantenAfter,
    bestTenpaiAcceptance,
    bestFastBigHandScore,
    sharedPressure,
    sharedMaxOppMelds,
    remainingWall,
    hasVoidInHand,
  };

  const rankedActive = rankCandidatesForStyle(rawCandidates, profile, styleCtx);
  const rankedFast =
    profile.mode === 'fast_safe' ? rankedActive : rankCandidatesForStyle(rawCandidates, PRESET_FAST_SAFE, styleCtx);
  const rankedBig =
    profile.mode === 'big_hand' ? rankedActive : rankCandidatesForStyle(rawCandidates, PRESET_BIG_HAND, styleCtx);
  const rankedBal =
    profile.mode === 'balanced' ? rankedActive : rankCandidatesForStyle(rawCandidates, DEFAULT_STYLE_PROFILE, styleCtx);

  const candidates = rankedActive.map(({ _bigHandTolerated, _flushShanten, _duiduiShanten, ...clean }) => clean);
  const fastBest = rankedFast[0] || null;
  const bigBest = rankedBig[0] || null;
  const balBest = rankedBal[0] || null;

  const styleAlternatives =
    fastBest && bigBest
      ? {
          fastSafeCode: fastBest.code,
          fastSafeLabel: fastBest.label,
          fastSafeTopCodes: rankedFast
            .filter((c) => fastBest.compositeScore - c.compositeScore <= 3.5)
            .map((c) => c.code),
          bigHandCode: bigBest.code,
          bigHandLabel: bigBest.label,
          bigHandTopCodes: rankedBig
            .filter((c) => bigBest.compositeScore - c.compositeScore <= 3.5)
            .map((c) => c.code),
          balancedCode: balBest?.code || fastBest.code,
          balancedLabel: balBest?.label || fastBest.label,
        }
      : null;

  return {
    candidates,
    bestCandidate: candidates[0] || null,
    styleAlternatives,
    styleUsed,
  };
}

// ---------- 3. evaluateDiscardDecision ----------

/**
 * 评估玩家单步出牌决策，返回 0-100 得分、评级、跨风格柔性对照及精确到具体牌名的教练复盘
 */
export function evaluateDiscardDecision({
  handTiles = [],
  melds = [],
  voidSuit = null,
  chosenTile,
  visibleCounts = new Map(),
  remainingWall = 55,
  rivers = [[], [], [], []],
  opponentMelds = [[], [], []],
  opponentVoids = [null, null, null],
  turnNumber = 1,
  styleProfile = null,
}) {
  const profile = normalizeStyleProfile(styleProfile);
  const styleUsed = toStyleUsed(profile);
  const normChosen = normalizeTile(chosenTile);
  const analysis = analyzeDiscardCandidates({
    handTiles,
    melds,
    voidSuit,
    visibleCounts,
    remainingWall,
    rivers,
    opponentMelds,
    opponentVoids,
    turnNumber,
    styleProfile: profile,
  });

  const { candidates, bestCandidate, styleAlternatives } = analysis;
  if (!bestCandidate || !normChosen) {
    return {
      kind: 'discard',
      score: 80,
      grade: 'B',
      chosenCode: normChosen?.code || null,
      chosenTile: normChosen,
      chosenRank: 1,
      bestCode: bestCandidate?.code || null,
      bestTile: bestCandidate?.tile || null,
      scoreDelta: 0,
      acceptanceDelta: 0,
      shantenDelta: 0,
      candidates,
      styleAlternatives,
      styleUsed,
      crossStyleNote: null,
      summary: '当前手牌无足够候选可供评估',
      coachingTip: '请先确保手牌状态完整再进行出牌复盘。',
      isCriticalMistake: false,
    };
  }

  const chosenIdx = candidates.findIndex((c) => c.code === normChosen.code);

  // 兜底：若玩家传入了违反定缺硬规则的非缺门牌
  if (chosenIdx === -1) {
    const chosenLabel = tileShortLabel(normChosen);
    const bestLabel = bestCandidate.label;
    return {
      kind: 'discard',
      score: 15,
      grade: 'D',
      chosenCode: normChosen.code,
      chosenTile: normChosen,
      chosenRank: candidates.length + 1,
      bestCode: bestCandidate.code,
      bestTile: bestCandidate.tile,
      scoreDelta: -85,
      acceptanceDelta: -bestCandidate.totalAcceptance,
      shantenDelta: 1,
      candidates,
      styleAlternatives,
      styleUsed,
      crossStyleNote: null,
      summary: `违反定缺：手上仍有缺门，应先打${bestLabel}而非${chosenLabel}`,
      coachingTip: `血战到底规则要求有缺门必须优先清缺，留着缺门不仅无法听牌，流局还会被查花猪赔满番，应果断先打${bestLabel}。`,
      isCriticalMistake: true,
    };
  }

  const chosenCand = candidates[chosenIdx];
  const chosenRank = chosenIdx + 1;
  const gap = Math.max(0, round1(bestCandidate.compositeScore - chosenCand.compositeScore));
  const scoreDelta = round1(chosenCand.compositeScore - bestCandidate.compositeScore);
  const shantenDelta = chosenCand.shantenAfter - bestCandidate.shantenAfter;
  const acceptanceDelta = chosenCand.totalAcceptance - bestCandidate.totalAcceptance;
  const accLoss = Math.max(0, -acceptanceDelta);
  const safetyLoss = Math.max(0, bestCandidate.safetyScore - chosenCand.safetyScore);

  const oppMeldsList = normalizeOpponentArray(opponentMelds, 3);
  const maxOppMelds = Math.max(0, ...oppMeldsList.map((m) => (Array.isArray(m) ? m.length : 0)));
  const isLateOrHighPressure = remainingWall < 28 || maxOppMelds >= 2;
  const isSevereDangerBlunder =
    profile.weights.safety >= 45 &&
    isLateOrHighPressure &&
    chosenCand.safetyScore < 38 &&
    safetyLoss >= 22 &&
    gap > 6;

  // 识别是否为“跨风格合理取舍”（而非全风格公认的硬失误）
  const fastTopSet = new Set(styleAlternatives?.fastSafeTopCodes || (styleAlternatives ? [styleAlternatives.fastSafeCode] : []));
  const bigTopSet = new Set(styleAlternatives?.bigHandTopCodes || (styleAlternatives ? [styleAlternatives.bigHandCode] : []));
  const altDiffers = Boolean(
    styleAlternatives &&
      (!fastTopSet.has(styleAlternatives.bigHandCode) || !bigTopSet.has(styleAlternatives.fastSafeCode))
  );
  const chosenIsBigHandOpt = Boolean(
    altDiffers &&
      bigTopSet.has(chosenCand.code) &&
      !fastTopSet.has(chosenCand.code) &&
      chosenCand.bigHandScore >= 68
  );
  const chosenIsFastSafeOpt = Boolean(
    altDiffers && fastTopSet.has(chosenCand.code) && !bigTopSet.has(chosenCand.code)
  );
  const chosenAlignedWithActiveBest = chosenCand.code === bestCandidate.code || gap <= 1.5;
  const isCrossStyleChoice = !chosenAlignedWithActiveBest && (chosenIsBigHandOpt || chosenIsFastSafeOpt);

  // 0-100 分档映射（严格贴合当前 styleProfile，同时对合理跨风格取舍保持克制与尊重）
  let score;
  if (chosenCand.code === bestCandidate.code) {
    score = 100;
  } else if (isCrossStyleChoice && shantenDelta <= 1) {
    // 玩家站在另一派主流牌风的最优解上：按当前风格仍扣分，但不当成无脑恶手打 20 分
    if (shantenDelta > 0) {
      // 在快胡/均衡流下主动退 1 向听冲大牌：给出 C 档提示 + 跨风格对照
      score = clamp(Math.round(64 - Math.min(12, gap * 0.4)), 52, 66);
    } else if (gap <= 3) {
      score = clamp(Math.round(95 - gap * 1.5), 90, 95);
    } else {
      score = clamp(Math.round(84 - Math.min(20, gap * 0.75)), 62, 84);
    }
  } else if (shantenDelta > 0) {
    // 退向听或错失听牌 -> D 档恶手（15-49）
    const missedTenpai = bestCandidate.shantenAfter === 0 && chosenCand.shantenAfter > 0;
    const base = missedTenpai ? 40 : 46;
    score = clamp(Math.round(base - (shantenDelta - 1) * 14 - Math.min(20, gap * 0.55)), 15, missedTenpai ? 44 : 48);
  } else if (isSevereDangerBlunder) {
    score = clamp(Math.round(47 - (38 - chosenCand.safetyScore) * 0.6 - gap * 0.5), 18, 48);
  } else if (accLoss > 6 && gap > 6.5 && profile.weights.speed >= 50) {
    // 偏速度牌风下同向听丢失超过 6 张有效进张 -> D 档恶手（15-49）
    score = clamp(Math.round(48 - (accLoss - 6) * 2.2 - gap * 0.45), 18, 49);
  } else if (gap <= 1.5) {
    score = clamp(Math.round(100 - gap * 3.5), 94, 99);
  } else if (gap <= 5.5 && (accLoss <= 3 || profile.weights.bigHand >= 75)) {
    score = clamp(Math.round(93 - (gap - 1.5) * 2.75), 82, 93);
  } else if (gap <= 11) {
    score = clamp(Math.round(81 - (gap - 5.5) * 2.3), 68, 81);
  } else if (gap <= 18) {
    score = clamp(Math.round(67 - (gap - 11) * 2.4), 50, 67);
  } else {
    score = clamp(Math.round(49 - (gap - 18) * 1.4), 18, 49);
  }

  const grade = gradeFromScore(score);
  const isCriticalMistake = isCrossStyleChoice
    ? score < 55
    : score < 72 || shantenDelta > 0;

  // 生成跨风格柔性对照文案 crossStyleNote
  const chosenLabel = chosenCand.label;
  const bestLabel = bestCandidate.label;
  let crossStyleNote = null;

  if (altDiffers) {
    if (!chosenAlignedWithActiveBest && chosenIsBigHandOpt) {
      crossStyleNote = `按你的【${profile.name}】此手评 ${grade}；不过你打${chosenLabel}精准契合【极致大牌流】的冲番思路（大牌潜力 ${chosenCand.bigHandScore}），若想顺着大牌偏好评测可切大牌流或去平行宇宙对比两派收益。`;
    } else if (!chosenAlignedWithActiveBest && chosenIsFastSafeOpt) {
      crossStyleNote = `按你的【${profile.name}】此手评 ${grade}；但打${chosenLabel}其实是【稳健小胡流】的快进最优选（${formatShanten(chosenCand.shantenAfter)}/${chosenCand.totalAcceptance} 张进张），可按当前局势灵活取舍或去平行宇宙对照。`;
    } else if (chosenAlignedWithActiveBest) {
      if (bigTopSet.has(chosenCand.code) && !fastTopSet.has(chosenCand.code)) {
        crossStyleNote = `完全贴合你的【${profile.shortName}】！顺带一提，【稳健小胡流】视角会改打${styleAlternatives.fastSafeLabel}求快听，你也可以去平行宇宙对比两派收益。`;
      } else if (fastTopSet.has(chosenCand.code) && !bigTopSet.has(chosenCand.code)) {
        crossStyleNote = `完全贴合你的【${profile.shortName}】！若按【极致大牌流】视角，另一条冲番路线是改打${styleAlternatives.bigHandLabel}，可去平行宇宙对比收益。`;
      }
    }
  }

  // 生成针对性中文复盘总结与教练建议
  const hasVoidInHand = Boolean(voidSuit && handTiles.some((t) => normalizeTile(t)?.suit === voidSuit));
  const waitNames = (c) => c.waits.slice(0, 4).map((w) => tileShortLabel(w)).join('、');

  let summary = '';
  let coachingTip = '';

  if (grade === 'S') {
    if (chosenCand.shantenAfter === 0) {
      summary = `妙手听牌：打${chosenLabel}，听 ${chosenCand.waits.length} 口共 ${chosenCand.totalAcceptance} 张（均 ${chosenCand.avgWaitFan} 番）`;
      coachingTip = `精准上听！打出${chosenLabel}后叫${waitNames(chosenCand)}（余 ${chosenCand.totalAcceptance} 张），契合【${profile.shortName}】目标。`;
    } else if (hasVoidInHand) {
      summary = `清缺最优：先打${chosenLabel}（安全度 ${chosenCand.safetyScore}）`;
      coachingTip =
        remainingWall >= 35
          ? `早巡果断先清${chosenLabel}，把高风险缺门提前处理在安全期，牌感很老道。`
          : `中后盘优先打安全度 ${chosenCand.safetyScore} 的缺门${chosenLabel}，边清缺边防放铳。`;
    } else if (profile.weights.bigHand >= 75 && chosenCand.bigHandScore >= 70) {
      const tagHint = chosenCand.potentialTags.filter((t) => t !== '听牌').slice(0, 2).join('与') || '高番大牌结构';
      summary = `大牌妙手：打${chosenLabel}，全力锁定${tagHint}（大牌分 ${chosenCand.bigHandScore}）`;
      coachingTip = `非常有魄力的【${profile.shortName}】选牌！果断舍${chosenLabel}保留${tagHint}，不贪平胡小利、直奔高番。`;
    } else {
      const tagHint = chosenCand.potentialTags.length > 0 ? `，保留${chosenCand.potentialTags.slice(0, 2).join('与')}` : '';
      summary = `最优出牌：打${chosenLabel}，保持${formatShanten(chosenCand.shantenAfter)}（${chosenCand.totalAcceptance} 张进张）`;
      coachingTip = `契合【${profile.shortName}】思路！打${chosenLabel}保留 ${chosenCand.totalAcceptance} 张有效进张（安全度 ${chosenCand.safetyScore}）${tagHint}。`;
    }
  } else if (isCrossStyleChoice) {
    if (chosenIsBigHandOpt) {
      summary = `风格分岔：打${chosenLabel}偏冲大牌，按【${profile.shortName}】更推荐打${bestLabel}`;
      coachingTip = `打${chosenLabel}是在搏${chosenCand.potentialTags.slice(0, 2).join('、') || '高番大牌'}（大牌分 ${chosenCand.bigHandScore}）；但按当前【${profile.name}】视角，打${bestLabel}（${formatShanten(bestCandidate.shantenAfter)}/${bestCandidate.totalAcceptance} 张进张）更稳更快。`;
    } else {
      summary = `风格分岔：打${chosenLabel}偏稳健快胡，按【${profile.shortName}】更推荐打${bestLabel}冲番`;
      coachingTip = `打${chosenLabel}能保${formatShanten(chosenCand.shantenAfter)}（${chosenCand.totalAcceptance} 张进张），但按【${profile.name}】目标，打${bestLabel}保留${bestCandidate.potentialTags.slice(0, 2).join('、') || '大牌路线'}（大牌分 ${bestCandidate.bigHandScore}）更有翻倍爆发力。`;
    }
  } else if (shantenDelta > 0) {
    if (bestCandidate.shantenAfter === 0) {
      summary = `错失听牌：打${chosenLabel}停在${formatShanten(chosenCand.shantenAfter)}，应打${bestLabel}直接听牌`;
      coachingTip = `关键恶手！打${bestLabel}立刻听${waitNames(bestCandidate)}（共 ${bestCandidate.totalAcceptance} 张，均 ${bestCandidate.avgWaitFan} 番）；实战打${chosenLabel}拆坏成牌结构，硬生生慢了一手。`;
    } else {
      summary = `退向听失误：打${chosenLabel}退至${formatShanten(chosenCand.shantenAfter)}，最优打${bestLabel}`;
      coachingTip = `打${bestLabel}可维持${formatShanten(bestCandidate.shantenAfter)}（${bestCandidate.totalAcceptance} 张进张），而打${chosenLabel}退了 ${shantenDelta} 向听，切忌轻易拆掉完整搭子或核心对子。`;
    }
  } else if (isSevereDangerBlunder) {
    const reasonText = chosenCand.dangerReasons[0] || `安全度仅 ${chosenCand.safetyScore}`;
    summary = `后盘险张：打${chosenLabel}放铳风险高，建议改打${bestLabel}`;
    coachingTip = `${reasonText}；当前改打${bestLabel}（安全度 ${bestCandidate.safetyScore}，${formatShanten(bestCandidate.shantenAfter)}/${bestCandidate.totalAcceptance} 张进张）能在保形的同时显著降低点炮风险。`;
  } else if (bestCandidate.bigHandScore - chosenCand.bigHandScore >= 18 && profile.weights.bigHand >= 70) {
    summary = `大牌走偏：打${chosenLabel}削弱番型潜力，【${profile.shortName}】应打${bestLabel}`;
    coachingTip = `打${bestLabel}可将大牌潜力维持在 ${bestCandidate.bigHandScore}（${bestCandidate.potentialTags.slice(0, 2).join('、') || '高番结构'}），而打${chosenLabel}降至 ${chosenCand.bigHandScore}，偏离了大牌主线。`;
  } else if (accLoss >= 4) {
    summary =
      chosenCand.shantenAfter === 0
        ? `听口偏窄：打${chosenLabel}仅听 ${chosenCand.totalAcceptance} 张，打${bestLabel}可听 ${bestCandidate.totalAcceptance} 张`
        : `进张亏损：打${chosenLabel}少 ${accLoss} 张进张，最优打${bestLabel}`;
    coachingTip = `同为${formatShanten(chosenCand.shantenAfter)}，打${bestLabel}拥有 ${bestCandidate.totalAcceptance} 张有效进张，打${chosenLabel}仅剩 ${chosenCand.totalAcceptance} 张（损失 ${accLoss} 张）；中盘尽量保留两面搭子与高联络中间牌（3-7）。`;
  } else if (hasVoidInHand) {
    summary = `清缺次序可优化：打${chosenLabel}（安全度 ${chosenCand.safetyScore}），推荐先打${bestLabel}`;
    coachingTip = `两张同属缺门，但先打${bestLabel}（安全度 ${bestCandidate.safetyScore}）比${chosenLabel}更贴合当前牌局节奏（前盘先清中段缺门、后盘先打安全现物）。`;
  } else {
    const fanNote =
      bestCandidate.avgWaitFan > chosenCand.avgWaitFan
        ? `且均番更高（${bestCandidate.avgWaitFan} 番 vs ${chosenCand.avgWaitFan} 番）`
        : bestCandidate.safetyScore - chosenCand.safetyScore >= 12
        ? `且安全度更稳（${bestCandidate.safetyScore} vs ${chosenCand.safetyScore}）`
        : `牌形与进张（${bestCandidate.totalAcceptance} 张 vs ${chosenCand.totalAcceptance} 张）略胜一筹`;
    summary = `${grade === 'A' ? '佳手' : grade === 'B' ? '稳手' : '缓手'}：打${chosenLabel}（第 ${chosenRank} 选），最优为打${bestLabel}`;
    coachingTip = `方向基本正确，但改打${bestLabel}${fanNote}；实战中多留意剩余张数与后盘安全度细节。`;
  }

  return {
    kind: 'discard',
    score,
    grade,
    chosenCode: chosenCand.code,
    chosenTile: chosenCand.tile,
    chosenRank,
    bestCode: bestCandidate.code,
    bestTile: bestCandidate.tile,
    scoreDelta,
    acceptanceDelta,
    shantenDelta,
    candidates,
    styleAlternatives,
    styleUsed,
    crossStyleNote,
    summary,
    coachingTip,
    isCriticalMistake,
  };
}

/**
 * 评估四川「换三张」决策（按短门清空价值、本门结构保真与不送对手强搭综合评分）
 */
export function evaluateSwapThreeDecision({
  handTiles = [],
  chosenIds = [],
  direction = null,
  styleProfile = null,
} = {}) {
  const profile = normalizeStyleProfile(styleProfile);
  const styleUsed = toStyleUsed(profile);
  const dirInfo =
    direction && typeof direction === 'object'
      ? direction
      : typeof direction === 'string'
        ? { id: direction, short: direction === 'ccw' ? '逆时针' : direction === 'cw' ? '顺时针' : '对家换' }
        : pickSwapDirection(1, 2);

  const suitChoices = evaluateSwapSuitChoices(handTiles);
  const aiBest = suitChoices.length > 0 ? chooseAiSwapThree(handTiles) : null;
  const aiScored = aiBest ? scoreSwapCombo(handTiles, aiBest.tileIds) : null;
  const chosenScored = scoreSwapCombo(handTiles, chosenIds);

  if (!suitChoices.length || !chosenScored) {
    return {
      kind: 'swap_three',
      score: 80,
      grade: 'A',
      isCriticalMistake: false,
      chosenKey: '',
      bestKey: '',
      chosenSuit: null,
      bestSuit: null,
      chosenIds: Array.isArray(chosenIds) ? chosenIds.slice() : [],
      bestIds: [],
      chosenLabel: '换三张',
      bestLabel: '换三张',
      direction: dirInfo.id || 'ccw',
      options: [],
      summary: '换三张完成',
      coachingTip: '优先换出最短、最弱的一门 3 张散牌，方便顺势定缺并保留两门强结构。',
      styleUsed,
    };
  }

  const makeKey = (item) => `${item.suit}:${item.tiles.map((t) => t.rank).join('')}`;
  const makeLabel = (item) =>
    `换3张${SUIT_META[item.suit].name}（${item.tiles.map(tileShortLabel).join('·')}）`;

  // 合并每门最优候选 + AI 推荐 + 玩家实选，按牌型键去重
  const byKey = new Map();
  for (const item of suitChoices) {
    byKey.set(makeKey(item), item);
  }
  if (aiScored && !byKey.has(makeKey(aiScored))) {
    byKey.set(makeKey(aiScored), aiScored);
  }
  const chosenKey = makeKey(chosenScored);
  if (!byKey.has(chosenKey)) {
    byKey.set(chosenKey, chosenScored);
  }

  const rankedRaw = Array.from(byKey.values()).sort((a, b) => b.rawValue - a.rawValue);
  const bestItem = rankedRaw[0];
  const bestKey = makeKey(bestItem);
  const bestRaw = bestItem.rawValue;

  const toScore = (item) => {
    const gap = Math.max(0, bestRaw - item.rawValue);
    let s = Math.round(100 - gap * 1.15);
    if (item.breaksMeld && !bestItem.breaksMeld && s > 70) {
      s = Math.min(s, 68);
    }
    return clamp(s, 20, 100);
  };

  const buildReason = (item) => {
    const sName = SUIT_META[item.suit].name;
    if (item.remCount === 0) {
      return `${sName}子仅 ${item.suitCount} 张，换走后直接清空成天然缺门，极大加快定缺清缺速度`;
    }
    if (item.breaksMeld) {
      return `会拆散${sName}子已有成面子（损失结构分 ${item.structLoss}），还可能给对手送去强搭`;
    }
    if (item.remCount === 1) {
      return `${sName}子仅剩 1 张，易作后续定缺门，同时保住另两门核心搭子`;
    }
    return `${sName}子原持 ${item.suitCount} 张（换后余 ${item.remCount} 张），换出边散张减少结构损失`;
  };

  const options = rankedRaw.map((item, idx) => {
    const key = makeKey(item);
    return {
      key,
      rank: idx + 1,
      suit: item.suit,
      tileIds: item.tileIds.slice(),
      tiles: item.tiles.map((t) => ({ ...t })),
      label: makeLabel(item),
      score: toScore(item),
      isBest: key === bestKey,
      isActual: key === chosenKey,
      reason: buildReason(item),
    };
  });

  const chosenOpt = options.find((o) => o.key === chosenKey) || options[0];
  const bestOpt = options[0];
  const score = chosenOpt.score;
  const grade = gradeFromScore(score);
  const isCriticalMistake = score < 72 || (chosenScored.breaksMeld && !bestItem.breaksMeld && score < 80);

  let summary = '';
  let coachingTip = '';
  if (chosenKey === bestKey || score >= 95) {
    summary = `换三张最优：${chosenOpt.label}（${dirInfo.short || '换牌'}）`;
    coachingTip = `${chosenOpt.reason}，起手战略方向非常准确。`;
  } else if (chosenScored.suit === bestItem.suit) {
    summary = `花色选对但单张可优化：实选 ${chosenOpt.label}，更推荐 ${bestOpt.label}`;
    coachingTip = `选择换${SUIT_META[bestItem.suit].name}方向正确，但门内选牌尽量优先送出边张孤张，保留对子与中张连张（${bestOpt.label}）。`;
  } else if (isCriticalMistake) {
    summary = `换三张失误：${chosenOpt.label} 拆损主结构，建议改换 ${bestOpt.label}`;
    coachingTip = `${chosenOpt.reason}。更优解是 ${bestOpt.label}（${bestOpt.reason}）。`;
  } else {
    summary = `换三张次优：实选 ${chosenOpt.label}，略逊于 ${bestOpt.label}`;
    coachingTip = `${bestOpt.label} 更贴合“换走最短最弱门”的血战起手原则（${bestOpt.reason}）。`;
  }

  return {
    kind: 'swap_three',
    score,
    grade,
    isCriticalMistake,
    chosenKey,
    bestKey,
    chosenSuit: chosenScored.suit,
    bestSuit: bestItem.suit,
    chosenIds: chosenScored.tileIds.slice(),
    bestIds: bestItem.tileIds.slice(),
    chosenLabel: chosenOpt.label,
    bestLabel: bestOpt.label,
    direction: dirInfo.id || 'ccw',
    options,
    summary,
    coachingTip,
    styleUsed,
  };
}

// ---------- 4. evaluateVoidDecision ----------

function scoreVoidOptionForStyle(opt, profile) {
  const wSpeed = profile.weights.speed / 100;
  const wBig = profile.weights.bigHand / 100;

  // 稳健/快胡流更看重极少缺门张数与最快起手向听；极致大牌流愿为清一色/七对/龙七对/大对儿多清 1-2 张缺门
  const shantenWeight = 9.0 + wSpeed * 6.5;
  const tileCountWeight = 3.8 + wSpeed * 6.8 - wBig * 1.4;
  const accWeight = 0.22 + wSpeed * 0.20;
  const bigStructureBonus =
    (opt._flushDominance * 1.0 + opt._pairBigBonus * 1.0 + opt._dragonCount * 8) * (0.28 + Math.pow(wBig, 1.35) * 1.35);

  return (
    100 -
    opt.shantenAfter * shantenWeight -
    opt.tileCount * tileCountWeight +
    Math.min(22, opt.initialAcceptance * accWeight) +
    Math.min(18, opt._structureScore) +
    bigStructureBonus
  );
}

/**
 * 评估开局定缺决策（遍历万/条/筒三门，结合个人牌风权衡缺门张数、留牌向听、初始进张与清一色/七对/大对儿潜质）
 */
export function evaluateVoidDecision({ handTiles = [], chosenVoid, styleProfile = null }) {
  const profile = normalizeStyleProfile(styleProfile);
  const styleUsed = toStyleUsed(profile);
  const normalizedHand = handTiles.map(normalizeTile).filter(Boolean);
  const visibleInHand = new Map();
  for (const t of normalizedHand) {
    visibleInHand.set(t.code, (visibleInHand.get(t.code) || 0) + 1);
  }

  const baseOptions = SUITS.map((suit) => {
    const voidTiles = normalizedHand.filter((t) => t.suit === suit);
    const keptTiles = normalizedHand.filter((t) => t.suit !== suit);
    const tileCount = voidTiles.length;

    const keptShantenRes = computeShanten(keptTiles, [], suit);
    const shantenAfter = keptShantenRes.shanten;

    const { totalAcceptance: initialAcceptance } = computeEffectiveTilesFast(
      keptTiles,
      [],
      suit,
      shantenAfter,
      visibleInHand
    );

    const keptSuits = SUITS.filter((s) => s !== suit);
    const suitLens = keptSuits.map((s) => keptTiles.filter((t) => t.suit === s).length);
    const maxKeptSuitLen = Math.max(0, ...suitLens);
    const minKeptSuitLen = Math.min(...suitLens);

    let pairs = 0;
    let triplets = 0;
    let dragons = 0;
    let ryanmen = 0;
    let kanchan = 0;
    for (const ks of keptSuits) {
      const cnt = new Uint8Array(10);
      for (const t of keptTiles) {
        if (t.suit === ks) cnt[t.rank]++;
      }
      for (let r = 1; r <= 9; r++) {
        if (cnt[r] === 4) {
          dragons++;
          pairs += 2;
        } else if (cnt[r] === 3) {
          triplets++;
        } else if (cnt[r] === 2) {
          pairs++;
        }
        if (r <= 8 && cnt[r] > 0 && cnt[r + 1] > 0) ryanmen += r >= 2 && r <= 7 ? 1 : 0.5;
        if (r <= 7 && cnt[r] > 0 && cnt[r + 1] === 0 && cnt[r + 2] > 0) kanchan += 0.5;
      }
    }

    const totalPairEquiv = pairs + triplets;
    const potentialTags = [];
    if (tileCount <= 2) potentialTags.push('少门优势');
    if (maxKeptSuitLen >= 8 || (maxKeptSuitLen >= 7 && minKeptSuitLen <= 3)) {
      potentialTags.push('清一色机会');
    }
    if (keptShantenRes.sevenPairsShanten <= 2 || pairs >= 4) {
      potentialTags.push('七对倾向');
    }
    if ((triplets >= 1 || dragons >= 1) && totalPairEquiv >= 4) {
      potentialTags.push('对对胡倾向');
    }
    if (dragons >= 1) {
      potentialTags.push('起手带根');
    }
    if (ryanmen >= 2.5) {
      potentialTags.push('连张顺畅');
    }
    if (tileCount >= 5) {
      potentialTags.push('缺门偏多');
    }

    const structureScore = triplets * 4.2 + pairs * 2.4 + ryanmen * 2.2 + kanchan * 0.9;
    const flushDominance =
      maxKeptSuitLen >= 9
        ? 22
        : maxKeptSuitLen === 8
        ? 15 + (minKeptSuitLen <= 2 ? 4 : 0)
        : maxKeptSuitLen === 7 && minKeptSuitLen <= 3
        ? 10
        : 0;
    const pairBigBonus =
      pairs >= 5
        ? 22
        : pairs === 4
        ? 13
        : totalPairEquiv >= 4 && triplets >= 1
        ? 10
        : 0;

    const tagText = potentialTags.length > 0 ? `（${potentialTags.slice(0, 2).join('、')}）` : '';
    const reason = `缺${SUIT_META[suit].fullName}仅需清 ${tileCount} 张，留牌${formatShanten(shantenAfter)}、初始有效进张 ${initialAcceptance} 张${tagText}`;

    return {
      suit,
      suitName: SUIT_META[suit].fullName,
      tileCount,
      shantenAfter,
      initialAcceptance,
      potentialTags,
      reason,
      _structureScore: structureScore,
      _flushDominance: flushDominance,
      _pairBigBonus: pairBigBonus,
      _dragonCount: dragons,
    };
  });

  const rankedActive = baseOptions
    .map((o) => ({ ...o, rawUtility: scoreVoidOptionForStyle(o, profile) }))
    .sort((a, b) => b.rawUtility - a.rawUtility);
  const fastVoidBest = baseOptions
    .map((o) => ({ suit: o.suit, suitName: o.suitName, u: scoreVoidOptionForStyle(o, PRESET_FAST_SAFE) }))
    .sort((a, b) => b.u - a.u)[0];
  const bigVoidBest = baseOptions
    .map((o) => ({ suit: o.suit, suitName: o.suitName, u: scoreVoidOptionForStyle(o, PRESET_BIG_HAND) }))
    .sort((a, b) => b.u - a.u)[0];

  const bestRaw = rankedActive[0].rawUtility;
  const options = rankedActive.map((opt, idx) => {
    const gap = Math.max(0, bestRaw - opt.rawUtility);
    const score = idx === 0 ? 100 : clamp(Math.round(100 - gap * 2.05), 15, 98);
    const { rawUtility, _structureScore, _flushDominance, _pairBigBonus, _dragonCount, ...clean } = opt;
    return { ...clean, score };
  });

  const bestOpt = options[0];
  const chosenOpt = options.find((o) => o.suit === chosenVoid) || options[options.length - 1];
  const bestVoid = bestOpt.suit;

  const voidAltDiffers = fastVoidBest.suit !== bigVoidBest.suit;
  const chosenMatchesBigVoid = voidAltDiffers && chosenVoid === bigVoidBest.suit && chosenVoid !== bestVoid;
  const chosenMatchesFastVoid = voidAltDiffers && chosenVoid === fastVoidBest.suit && chosenVoid !== bestVoid;
  const isCrossStyleVoid = chosenMatchesBigVoid || chosenMatchesFastVoid;

  const score = isCrossStyleVoid ? Math.max(chosenOpt.score, 68) : chosenOpt.score;
  const grade = gradeFromScore(score);
  const isCriticalMistake = isCrossStyleVoid ? false : score < 72;

  let crossStyleNote = null;
  if (voidAltDiffers) {
    if (chosenMatchesBigVoid) {
      crossStyleNote = `按你的【${profile.name}】此定缺评 ${grade}；不过你弃${chosenOpt.suitName}留大牌骨架正是【极致大牌流】的最优定缺（冲${chosenOpt.potentialTags.slice(0, 2).join('、') || '高番'}）！`;
    } else if (chosenMatchesFastVoid) {
      crossStyleNote = `按你的【${profile.name}】此定缺评 ${grade}；不过缺${chosenOpt.suitName}是【稳健小胡流】最快清缺的最优解，两派各有侧重。`;
    } else if (chosenVoid === bestVoid) {
      const otherLabel = bestVoid === bigVoidBest.suit ? `【稳健小胡流】会优先缺${fastVoidBest.suitName}` : `【极致大牌流】会敢于缺${bigVoidBest.suitName}留大牌`;
      crossStyleNote = `完全贴合你的【${profile.shortName}】定缺思路！对照视角：${otherLabel}。`;
    }
  }

  let summary = '';
  let coachingTip = '';

  if (chosenVoid === bestVoid) {
    summary = `定缺最优：选缺${chosenOpt.suitName}（${chosenOpt.tileCount} 张，留牌${formatShanten(chosenOpt.shantenAfter)}）`;
    coachingTip = `${chosenOpt.reason}。完全贴合你的【${profile.shortName}】思路，开局定调很精准！`;
  } else if (isCrossStyleVoid) {
    summary = `定缺风格取舍：选缺${chosenOpt.suitName}（${chosenOpt.tileCount} 张），按【${profile.shortName}】更推荐缺${bestOpt.suitName}`;
    coachingTip = `${chosenOpt.reason}；而按当前【${profile.name}】目标，${bestOpt.reason}更契合你的主线策略。`;
  } else if (score >= 88) {
    summary = `定缺合理：选缺${chosenOpt.suitName}（${chosenOpt.tileCount} 张），与最优缺${bestOpt.suitName}相差极微`;
    coachingTip = `两门差距很小：缺${bestOpt.suitName}（${bestOpt.tileCount} 张、${formatShanten(bestOpt.shantenAfter)}）略占先机，但缺${chosenOpt.suitName}（${chosenOpt.tileCount} 张）同样顺手。`;
  } else {
    const extraVoid = chosenOpt.tileCount - bestOpt.tileCount;
    const extraVoidText =
      extraVoid > 0
        ? `多清 ${extraVoid} 张缺门`
        : chosenOpt.shantenAfter > bestOpt.shantenAfter
        ? `留牌慢了 ${chosenOpt.shantenAfter - bestOpt.shantenAfter} 向听`
        : `损失了更优的牌形与进张（${bestOpt.initialAcceptance} 张 vs ${chosenOpt.initialAcceptance} 张）`;
    summary = `定缺偏亏：选缺${chosenOpt.suitName}（${chosenOpt.tileCount} 张），最优应缺${bestOpt.suitName}（${bestOpt.tileCount} 张）`;
    coachingTip = `选缺${chosenOpt.suitName}比最优方案${extraVoidText}。定缺口诀：张数最少优先，张数相近时弃散张、保对子与完整面子。`;
  }

  return {
    kind: 'void',
    score,
    grade,
    chosenVoid,
    bestVoid,
    options,
    styleUsed,
    crossStyleNote,
    summary,
    coachingTip,
    isCriticalMistake,
  };
}

// ---------- 5. evaluateClaimDecision ----------

function normalizeClaimOptions(availableOptions) {
  const list = [];
  let huRes = null;
  if (Array.isArray(availableOptions)) {
    for (const item of availableOptions) {
      const action = typeof item === 'string' ? item : item?.action;
      if (action && !list.includes(action)) list.push(action);
      if (action === 'hu' && typeof item === 'object' && item.winRes) huRes = item.winRes;
    }
  } else if (availableOptions && typeof availableOptions === 'object') {
    if (availableOptions.hu) {
      list.push('hu');
      if (typeof availableOptions.hu === 'object') huRes = availableOptions.hu;
    }
    if (availableOptions.kong) list.push('kong');
    if (availableOptions.pong) list.push('pong');
    if (availableOptions.pass !== false) list.push('pass');
  }
  if (!list.includes('pass')) list.push('pass');
  return { availableList: list, huRes };
}

const CLAIM_ACTION_LABEL = {
  hu: '胡牌',
  kong: '明杠',
  pong: '碰牌',
  pass: '过牌',
};

/**
 * 评估对手打牌时的响应决策（胡 / 明杠 / 碰 / 过），按个人牌风权衡速度、大牌路线与防守余地
 */
export function evaluateClaimDecision({
  handTiles = [],
  melds = [],
  voidSuit = null,
  discardTile,
  availableOptions = {},
  chosenAction = 'pass',
  visibleCounts = new Map(),
  remainingWall = 55,
  rivers = [[], [], [], []],
  opponentMelds = [[], [], []],
  opponentVoids = [null, null, null],
  turnNumber = 1,
  styleProfile = null,
}) {
  const profile = normalizeStyleProfile(styleProfile);
  const styleUsed = toStyleUsed(profile);
  const normHand = handTiles.map(normalizeTile).filter(Boolean);
  const normDiscard = normalizeTile(discardTile);
  const { availableList, huRes: providedHuRes } = normalizeClaimOptions(availableOptions);

  const effectiveVisible = buildEffectiveVisibleCounts(
    visibleCounts,
    normHand,
    melds,
    rivers,
    opponentMelds
  );
  if (normDiscard) {
    effectiveVisible.set(normDiscard.code, Math.min(4, (effectiveVisible.get(normDiscard.code) || 0) + 1));
  }

  // 基准：过牌（保持当前手牌）
  const passShantenRes = computeShanten(normHand, melds, voidSuit);
  const passEff = computeEffectiveTilesFast(
    normHand,
    melds,
    voidSuit,
    passShantenRes.shanten,
    effectiveVisible
  );
  const passPot = analyzePotentialAndShape(
    normHand,
    melds,
    voidSuit,
    passShantenRes,
    passEff.waits,
    passEff.avgWaitFan,
    passEff.totalAcceptance
  );
  const passSpeed = computeSpeedScore(passShantenRes.shanten, passEff.totalAcceptance, passPot.shapeTieBreak);
  const passBig = passPot.bigHandScore;

  // 预计算碰与杠的结果，便于同时在当前牌风与对照牌风（快胡 vs 大牌）下评分
  let pongInfo = null;
  if (availableList.includes('pong') && normDiscard) {
    let removed = 0;
    const afterPong = [];
    for (const t of normHand) {
      if (t.code === normDiscard.code && removed < 2) {
        removed++;
        continue;
      }
      afterPong.push(t);
    }
    const nextMelds = [...melds, { type: 'pong', tiles: [normDiscard, normDiscard, normDiscard] }];
    const postAnalysis = analyzeDiscardCandidates({
      handTiles: afterPong,
      melds: nextMelds,
      voidSuit,
      visibleCounts: effectiveVisible,
      remainingWall,
      rivers,
      opponentMelds,
      opponentVoids,
      turnNumber,
      styleProfile: profile,
    });
    const bestPost = postAnalysis.bestCandidate;
    const pongShanten = bestPost ? bestPost.shantenAfter : passShantenRes.shanten;
    const pongAcc = bestPost ? bestPost.totalAcceptance : 0;
    const pongFan = bestPost ? bestPost.avgWaitFan : 0;
    const pongSpeed = bestPost ? bestPost.speedScore : passSpeed - 15;
    const pongBig = bestPost ? bestPost.bigHandScore : passBig - 15;
    const shantenGain = passShantenRes.shanten - pongShanten;
    const breaksFlush =
      passPot.dominantSuit &&
      passPot.domCount >= 9 &&
      normDiscard.suit !== passPot.dominantSuit;
    const advancesBigRoute =
      Boolean(bestPost?.potentialTags.includes('对对胡潜质') || bestPost?.potentialTags.includes('金钩钓潜质')) ||
      (Boolean(bestPost?.potentialTags.includes('清一色潜质')) && normDiscard.suit === passPot.dominantSuit);

    pongInfo = {
      bestPost,
      pongShanten,
      pongAcc,
      pongFan,
      pongSpeed,
      pongBig,
      shantenGain,
      breaksFlush,
      advancesBigRoute,
      nextMeldsLen: nextMelds.length,
    };
  }

  let kongInfo = null;
  if (availableList.includes('kong') && normDiscard) {
    let removed = 0;
    const afterKong = [];
    for (const t of normHand) {
      if (t.code === normDiscard.code && removed < 3) {
        removed++;
        continue;
      }
      afterKong.push(t);
    }
    const nextMelds = [
      ...melds,
      { type: 'kong', tiles: [normDiscard, normDiscard, normDiscard, normDiscard] },
    ];
    const kongShantenRes = computeShanten(afterKong, nextMelds, voidSuit);
    const kongEff = computeEffectiveTilesFast(
      afterKong,
      nextMelds,
      voidSuit,
      kongShantenRes.shanten,
      effectiveVisible
    );
    const kongPot = analyzePotentialAndShape(
      afterKong,
      nextMelds,
      voidSuit,
      kongShantenRes,
      kongEff.waits,
      kongEff.avgWaitFan,
      kongEff.totalAcceptance
    );
    const kongSpeed = computeSpeedScore(kongShantenRes.shanten, kongEff.totalAcceptance, kongPot.shapeTieBreak);
    const kongBig = kongPot.bigHandScore;
    const shantenDeltaKong = kongShantenRes.shanten - passShantenRes.shanten;
    const breaksFlush =
      passPot.dominantSuit &&
      passPot.domCount >= 9 &&
      normDiscard.suit !== passPot.dominantSuit;

    kongInfo = {
      kongShanten: kongShantenRes.shanten,
      kongAcc: kongEff.totalAcceptance,
      kongSpeed,
      kongBig,
      shantenDeltaKong,
      breaksFlush,
    };
  }

  const huWinRes = availableList.includes('hu')
    ? providedHuRes || evaluateWin([...normHand, normDiscard], melds, voidSuit, {})
    : null;

  const scoreClaimUtilities = (p) => {
    const wSp = Math.max(10, p.weights.speed);
    const wBg = Math.max(2, Math.pow(p.weights.bigHand / 100, 1.35) * 95);
    const blendSB = (sp, bg) => (sp * wSp + bg * wBg) / (wSp + wBg);
    const bigFocus = p.weights.bigHand / 100;
    const speedFocus = p.weights.speed / 100;
    const safetyFocus = p.weights.safety / 100;

    const passBase = blendSB(passSpeed, passBig);
    const sevenPairsPreserveBonus =
      melds.length === 0 && passShantenRes.sevenPairsShanten <= 1 ? 5 + bigFocus * 8 : 0;
    const flushPreserveBonus =
      passPot.flushScore >= 72 ? bigFocus * 7 : 0;

    const out = [];
    for (const action of availableList) {
      if (action === 'pass') {
        const util = passBase + sevenPairsPreserveBonus + flushPreserveBonus;
        out.push({
          action: 'pass',
          label: CLAIM_ACTION_LABEL.pass,
          shantenAfter: passShantenRes.shanten,
          totalAcceptance: passEff.totalAcceptance,
          rawUtility: util,
          reason: `过牌保持${formatShanten(passShantenRes.shanten)}（${passEff.totalAcceptance} 张进张），保留手牌变化空间与防守余地`,
        });
      } else if (action === 'hu') {
        const fan = huWinRes?.fan ?? 0;
        const mult = huWinRes?.multiplier ?? Math.pow(2, fan);
        const patterns = huWinRes?.patterns?.join('·') || '平胡';
        // 若是极致大牌流且早中巡遇到 0 番平胡、同时手牌仍有强清一色/龙七对/大对儿升级潜力，允许柔性考量过胡冲大牌
        const passBigUpgradePotential = Math.max(
          passBig,
          passPot.flushScore,
          passPot.duiduiScore,
          passPot.sevenPairsScore
        );
        const allowBigHandPassPingHu =
          p.shantenTolerance >= 1 &&
          fan === 0 &&
          remainingWall >= 22 &&
          passBigUpgradePotential >= 68;
        const util = allowBigHandPassPingHu
          ? Math.max(passBase + sevenPairsPreserveBonus + flushPreserveBonus + 5, 96)
          : 132 + fan * 6;
        out.push({
          action: 'hu',
          label: CLAIM_ACTION_LABEL.hu,
          shantenAfter: -1,
          totalAcceptance: 0,
          winRes: huWinRes,
          allowBigHandPassPingHu,
          rawUtility: util,
          reason: `立即胡牌（${patterns}，${mult} 倍），先落袋为安`,
        });
      } else if (action === 'pong' && pongInfo) {
        let util = blendSB(pongInfo.pongSpeed, pongInfo.pongBig) + p.callBias * 0.7;
        const { bestPost, pongShanten, pongAcc, pongFan, shantenGain, breaksFlush, advancesBigRoute, nextMeldsLen } = pongInfo;

        if (pongShanten === 0 && passShantenRes.shanten > 0 && pongAcc > 0) {
          // 碰听：稳健/快胡流极大加分；大牌流则看听口是否有番（平胡碰听不强推，大牌碰听极力推！）
          const tenpaiBoost = pongFan >= 1 || advancesBigRoute ? 16 : 6 + speedFocus * 12;
          util += tenpaiBoost;
        } else if (shantenGain >= 1) {
          util += (remainingWall < 35 ? 9 : 6) * (0.55 + speedFocus * 0.65);
        } else if (shantenGain === 0) {
          if (advancesBigRoute && bigFocus >= 0.65) {
            util += 6; // 虽未立减向听但显著推进大对儿/清一色/金钩钓
          } else if (pongAcc >= passEff.totalAcceptance + 5) {
            util += 2;
          } else if (advancesBigRoute) {
            util += 1.5;
          } else {
            util -= 8.5;
          }
        } else {
          util -= Math.abs(shantenGain) * 24;
        }

        // 大牌路线协同加分与破坏惩罚
        if (advancesBigRoute) {
          util += bigFocus * (nextMeldsLen >= 3 ? 11 : 7.5);
        }
        if (breaksFlush) {
          // 碰杂色牌直接断送清一色！
          util -= 6 + bigFocus * 22;
        }
        if (melds.length === 0 && passShantenRes.sevenPairsShanten <= 1 && pongShanten >= passShantenRes.sevenPairsShanten) {
          // 碰牌直接断送暗七对/龙七对！
          util -= 12 + bigFocus * 14;
        }
        if (passShantenRes.voidCount > 0 && bestPost?.suit === voidSuit) {
          util += passShantenRes.voidCount >= 3 && shantenGain <= 0 ? -3 : 3;
        }
        // 露牌缩手防守成本（防守权重高时略增加）
        util -= (remainingWall < 25 ? 1.5 : 3.0) * (0.65 + safetyFocus * 0.6);

        const bestDiscardName = bestPost ? `打${bestPost.label}` : '';
        const routeNote = advancesBigRoute && bigFocus >= 0.65 ? '且顺势冲刺高番牌型' : '';
        const reason =
          pongShanten === 0
            ? `碰${tileShortLabel(normDiscard)}后${bestDiscardName}直接听牌（${pongAcc} 张叫张，均 ${pongFan} 番）`
            : shantenGain > 0
            ? `碰${tileShortLabel(normDiscard)}后${bestDiscardName}推进至${formatShanten(pongShanten)}（${pongAcc} 张进张）${routeNote}`
            : breaksFlush
            ? `碰杂色${tileShortLabel(normDiscard)}会断送清一色路线，且压缩手牌防守空间`
            : `碰${tileShortLabel(normDiscard)}后仍为${formatShanten(pongShanten)}（${pongAcc} 张进张）${routeNote || '，未加速向听且压缩手牌空间'}`;

        out.push({
          action: 'pong',
          label: CLAIM_ACTION_LABEL.pong,
          shantenAfter: pongShanten,
          totalAcceptance: pongAcc,
          avgWaitFan: pongFan,
          recommendedDiscard: bestPost?.code || null,
          rawUtility: util,
          reason,
        });
      } else if (action === 'kong' && kongInfo) {
        const { kongShanten, kongAcc, kongSpeed, kongBig, shantenDeltaKong, breaksFlush } = kongInfo;
        // 血战明杠：立收刮风（+2底）+ 1根（+1番）+ 岭上补牌与杠上花机会（大牌流尤喜杠根加番！）
        let util = blendSB(kongSpeed, kongBig) + (remainingWall > 0 ? 14 + bigFocus * 6 : 8);
        if (shantenDeltaKong > 0) {
          util -= shantenDeltaKong * (passShantenRes.shanten === 0 ? 28 : 19);
        }
        if (melds.length === 0 && passShantenRes.sevenPairsShanten <= 0) {
          util -= 20 + bigFocus * 10; // 拆龙七对听牌
        }
        if (breaksFlush && passPot.flushShanten <= 1) {
          util -= 8 + bigFocus * 18;
        }

        const reason =
          shantenDeltaKong <= 0
            ? `明杠${tileShortLabel(normDiscard)}立收刮风钱 + 1 根 + 岭上补牌，且保持${formatShanten(kongShanten)}`
            : `明杠${tileShortLabel(normDiscard)}虽有刮风收益，但破坏牌形退至${formatShanten(kongShanten)}`;

        out.push({
          action: 'kong',
          label: CLAIM_ACTION_LABEL.kong,
          shantenAfter: kongShanten,
          totalAcceptance: kongAcc,
          rawUtility: util,
          reason,
        });
      }
    }

    out.sort((a, b) => b.rawUtility - a.rawUtility);
    return out;
  };

  const evalResults = scoreClaimUtilities(profile);
  const fastClaimBest = scoreClaimUtilities(PRESET_FAST_SAFE)[0];
  const bigClaimBest = scoreClaimUtilities(PRESET_BIG_HAND)[0];

  const bestRes = evalResults[0];
  const bestAction = bestRes.action;
  const claimAltDiffers = fastClaimBest && bigClaimBest && fastClaimBest.action !== bigClaimBest.action;

  const options = evalResults.map((opt, idx) => {
    const gap = Math.max(0, bestRes.rawUtility - opt.rawUtility);
    let score;
    if (idx === 0) {
      score = 100;
    } else if (bestAction === 'hu' && opt.action !== 'hu') {
      if (bestRes.allowBigHandPassPingHu && opt.action === 'pass') {
        // 极致大牌流早中巡放 0 番平胡继续搏大牌：温柔给分，不判成恶手
        score = 80;
      } else {
        score = clamp(Math.round(28 - (bestRes.winRes?.fan || 0) * 3), 15, 32);
      }
    } else {
      score = clamp(Math.round(100 - gap * 2.2), 18, 97);
    }
    const { rawUtility, allowBigHandPassPingHu, ...clean } = opt;
    return { ...clean, score };
  });

  const chosenOpt = options.find((o) => o.action === chosenAction) || options[options.length - 1];
  const chosenMatchesAltClaim =
    claimAltDiffers &&
    chosenAction !== bestAction &&
    (chosenAction === fastClaimBest.action || chosenAction === bigClaimBest.action);

  const score =
    chosenMatchesAltClaim && !(bestAction === 'hu' && !bestRes.allowBigHandPassPingHu)
      ? Math.max(chosenOpt.score, 66)
      : chosenOpt.score;
  const grade = gradeFromScore(score);
  const isCriticalMistake =
    bestAction === 'hu' && chosenAction !== 'hu'
      ? !bestRes.allowBigHandPassPingHu
      : chosenMatchesAltClaim
      ? false
      : score < 72;

  let crossStyleNote = null;
  if (claimAltDiffers) {
    if (chosenAction !== bestAction && chosenAction === bigClaimBest.action) {
      crossStyleNote = `按你的【${profile.name}】此响应评 ${grade}；不过选择${chosenOpt.label}完全符合【极致大牌流】的保大牌/冲番逻辑！`;
    } else if (chosenAction !== bestAction && chosenAction === fastClaimBest.action) {
      crossStyleNote = `按你的【${profile.name}】此响应评 ${grade}；不过选择${chosenOpt.label}正是【稳健小胡流】最快上岸的优选。`;
    } else if (chosenAction === bestAction) {
      const otherText =
        bestAction === bigClaimBest.action
          ? `【稳健小胡流】视角倾向${fastClaimBest.label}`
          : `【极致大牌流】视角倾向${bigClaimBest.label}`;
      crossStyleNote = `完全贴合你的【${profile.shortName}】响应纪律！对照参考：${otherText}。`;
    }
  } else if (bestAction === 'hu' && bestRes.allowBigHandPassPingHu && chosenAction === 'pass') {
    crossStyleNote = `按【稳健小胡流】见胡必胡，但理解你【${profile.shortName}】“不胡平胡宁搏大牌”的魄力（留意对手推进与牌墙余量）。`;
  }

  const tileName = normDiscard ? tileShortLabel(normDiscard) : '该牌';
  let summary = '';
  let coachingTip = '';

  if (chosenAction === bestAction) {
    summary = `响应最优：对${tileName}选择${chosenOpt.label}`;
    coachingTip = `${chosenOpt.reason}，非常契合【${profile.shortName}】节奏。`;
  } else if (bestAction === 'hu' && bestRes.allowBigHandPassPingHu && chosenAction === 'pass') {
    summary = `大牌过水：放弃 0 番平胡继续搏大牌`;
    coachingTip = `虽然按常规${options[0].reason}更稳，但你的牌仍有高番升级空间；按【${profile.shortName}】可接受主动过平胡冲大牌，记得控好后盘余牌。`;
  } else if (bestAction === 'hu') {
    summary = `严重漏胡：放过${tileName}胡牌机会（选择了${chosenOpt.label}）`;
    coachingTip = `血战到底中漏胡极其致命！${options[0].reason}，放弃现成胡牌不仅错失稳妥落袋，还可能反被对手自摸或流局查叫。`;
  } else if (chosenMatchesAltClaim) {
    summary = `风格取舍：对${tileName}选${chosenOpt.label}，按【${profile.shortName}】更倾向${options[0].label}`;
    coachingTip = `${chosenOpt.reason}；但按你当前【${profile.name}】目标，${options[0].reason}更顺手。`;
  } else if (bestAction === 'pass' && chosenAction === 'pong') {
    summary = `过度碰牌：碰${tileName}反而降效，建议过牌`;
    coachingTip = `${chosenOpt.reason}。而${options[0].reason}；无向听推进且非大番路线时，宁过勿乱碰！`;
  } else if (bestAction === 'pong' && chosenAction === 'pass') {
    summary = `偏于保守：错过碰${tileName}推进的时机`;
    coachingTip = `${options[0].reason}；实战选择过牌偏缓，符合当前牌风目标的碰牌应果断下手。`;
  } else if (bestAction === 'kong') {
    summary = `错失明杠：对${tileName}应果断明杠（选择了${chosenOpt.label}）`;
    coachingTip = `${options[0].reason}；明杠在不破坏牌形的前提下能直接赚取刮风现金收益与 1 根加番。`;
  } else {
    summary = `响应次优：对${tileName}选${chosenOpt.label}，最优为${options[0].label}`;
    coachingTip = `${options[0].reason}；相比之下${chosenOpt.reason}。`;
  }

  return {
    kind: 'claim',
    score,
    grade,
    chosenAction,
    bestAction,
    options,
    styleUsed,
    crossStyleNote,
    summary,
    coachingTip,
    isCriticalMistake,
  };
}

// ---------- 6. evaluateSelfActionDecision ----------

function normalizeSelfActions(availableActions, handTiles, melds, voidSuit) {
  const actions = [];
  const addUnique = (entry) => {
    if (!actions.some((a) => a.action === entry.action && a.code === entry.code)) {
      actions.push(entry);
    }
  };

  const detectConcealedKongCode = () => {
    const map = new Map();
    for (const t of handTiles) {
      if (voidSuit && t.suit === voidSuit) continue;
      map.set(t.code, (map.get(t.code) || 0) + 1);
    }
    for (const [code, cnt] of map.entries()) {
      if (cnt === 4) return code;
    }
    return null;
  };

  const detectAddKongCode = () => {
    for (const m of melds) {
      if (m?.type === 'pong' && m.tiles?.length) {
        const code = normalizeTile(m.tiles[0]).code;
        if (handTiles.some((t) => t.code === code) && (!voidSuit || parseTileCode(code).suit !== voidSuit)) {
          return code;
        }
      }
    }
    return null;
  };

  if (Array.isArray(availableActions)) {
    for (const item of availableActions) {
      if (typeof item === 'string') {
        const act = item === 'pass' ? 'discard' : item;
        if (act === 'concealed_kong') {
          addUnique({ action: 'concealed_kong', code: detectConcealedKongCode() });
        } else if (act === 'add_kong') {
          addUnique({ action: 'add_kong', code: detectAddKongCode() });
        } else {
          addUnique({ action: act, code: null });
        }
      } else if (item && typeof item === 'object') {
        const act = item.action === 'pass' ? 'discard' : item.action;
        const code =
          item.code ||
          (act === 'concealed_kong'
            ? detectConcealedKongCode()
            : act === 'add_kong'
            ? detectAddKongCode()
            : null);
        addUnique({ action: act, code, winRes: item.winRes || null });
      }
    }
  } else if (availableActions && typeof availableActions === 'object') {
    if (availableActions.hu) {
      addUnique({
        action: 'hu',
        code: null,
        winRes: typeof availableActions.hu === 'object' ? availableActions.hu : null,
      });
    }
    if (availableActions.concealed_kong) {
      const val = availableActions.concealed_kong;
      const codes = Array.isArray(val) ? val : typeof val === 'string' ? [val] : [detectConcealedKongCode()];
      for (const c of codes.filter(Boolean)) addUnique({ action: 'concealed_kong', code: c });
    }
    if (availableActions.add_kong) {
      const val = availableActions.add_kong;
      const codes = Array.isArray(val) ? val : typeof val === 'string' ? [val] : [detectAddKongCode()];
      for (const c of codes.filter(Boolean)) addUnique({ action: 'add_kong', code: c });
    }
  }

  if (!actions.some((a) => a.action === 'discard')) {
    actions.push({ action: 'discard', code: null });
  }
  return actions;
}

const SELF_ACTION_LABEL = {
  hu: '自摸胡',
  concealed_kong: '暗杠',
  add_kong: '补杠',
  discard: '继续出牌',
};

/**
 * 评估玩家自己回合内的特殊动作选择（自摸胡 / 暗杠 / 补杠 / 继续出牌），结合个人牌风加权
 */
export function evaluateSelfActionDecision({
  handTiles = [],
  melds = [],
  voidSuit = null,
  availableActions = [],
  chosenAction = 'discard',
  visibleCounts = new Map(),
  remainingWall = 55,
  styleProfile = null,
}) {
  const profile = normalizeStyleProfile(styleProfile);
  const styleUsed = toStyleUsed(profile);
  const normHand = handTiles.map(normalizeTile).filter(Boolean);
  const chosenActName =
    typeof chosenAction === 'string'
      ? chosenAction === 'pass'
        ? 'discard'
        : chosenAction
      : chosenAction?.action === 'pass'
      ? 'discard'
      : chosenAction?.action || 'discard';
  const chosenCode = typeof chosenAction === 'object' ? chosenAction?.code || null : null;

  const normalizedList = normalizeSelfActions(availableActions, normHand, melds, voidSuit);
  const effectiveVisible = buildEffectiveVisibleCounts(visibleCounts, normHand, melds, [], []);

  // 基准：继续出牌（取当前牌风下的最佳出牌候选）
  const discardAnalysis = analyzeDiscardCandidates({
    handTiles: normHand,
    melds,
    voidSuit,
    visibleCounts: effectiveVisible,
    remainingWall,
    styleProfile: profile,
  });
  const bestDiscard = discardAnalysis.bestCandidate;
  const discardShanten = bestDiscard ? bestDiscard.shantenAfter : computeShanten(normHand, melds, voidSuit).shanten;
  const discardAcc = bestDiscard ? bestDiscard.totalAcceptance : 0;
  const discardSpeed = bestDiscard ? bestDiscard.speedScore : 40;
  const discardBig = bestDiscard ? bestDiscard.bigHandScore : 20;
  const currentShantenAll = computeShanten(normHand, melds, voidSuit);

  const precomputed = normalizedList.map((item) => {
    if (item.action === 'hu') {
      const winRes = item.winRes || evaluateWin(normHand, melds, voidSuit, { isZimo: true });
      return { item, winRes };
    }
    if (item.action === 'discard') {
      return { item };
    }
    if (item.action === 'concealed_kong' && item.code) {
      const kongTiles = normHand.filter((t) => t.code === item.code).slice(0, 4);
      const afterHand = normHand.filter((t) => t.code !== item.code);
      const nextMelds = [...melds, { type: 'concealed_kong', tiles: kongTiles }];
      const kongShantenRes = computeShanten(afterHand, nextMelds, voidSuit);
      const kongEff = computeEffectiveTilesFast(
        afterHand,
        nextMelds,
        voidSuit,
        kongShantenRes.shanten,
        effectiveVisible
      );
      const kongPot = analyzePotentialAndShape(
        afterHand,
        nextMelds,
        voidSuit,
        kongShantenRes,
        kongEff.waits,
        kongEff.avgWaitFan,
        kongEff.totalAcceptance
      );
      const kongSpeed = computeSpeedScore(kongShantenRes.shanten, kongEff.totalAcceptance, kongPot.shapeTieBreak);
      const shantenLoss = kongShantenRes.shanten - discardShanten;
      const breaksSevenPairs =
        melds.length === 0 &&
        currentShantenAll.sevenPairsShanten <= 1 &&
        kongShantenRes.shanten > currentShantenAll.sevenPairsShanten;
      return { item, kongShantenRes, kongEff, kongPot, kongSpeed, shantenLoss, breaksSevenPairs };
    }
    if (item.action === 'add_kong' && item.code) {
      let removedOne = false;
      const afterHand = [];
      let addedTile = null;
      for (const t of normHand) {
        if (!removedOne && t.code === item.code) {
          removedOne = true;
          addedTile = t;
          continue;
        }
        afterHand.push(t);
      }
      const nextMelds = melds.map((m) =>
        m?.type === 'pong' && normalizeTile(m.tiles?.[0])?.code === item.code
          ? { ...m, type: 'kong', tiles: [...m.tiles, addedTile || normalizeTile(item.code)] }
          : m
      );
      const kongShantenRes = computeShanten(afterHand, nextMelds, voidSuit);
      const kongEff = computeEffectiveTilesFast(
        afterHand,
        nextMelds,
        voidSuit,
        kongShantenRes.shanten,
        effectiveVisible
      );
      const kongPot = analyzePotentialAndShape(
        afterHand,
        nextMelds,
        voidSuit,
        kongShantenRes,
        kongEff.waits,
        kongEff.avgWaitFan,
        kongEff.totalAcceptance
      );
      const kongSpeed = computeSpeedScore(kongShantenRes.shanten, kongEff.totalAcceptance, kongPot.shapeTieBreak);
      const shantenLoss = kongShantenRes.shanten - discardShanten;
      const parsed = parseTileCode(item.code);
      const isLateRobRisk = remainingWall < 22 && parsed.rank >= 3 && parsed.rank <= 7;
      return { item, kongShantenRes, kongEff, kongPot, kongSpeed, shantenLoss, isLateRobRisk };
    }
    return { item };
  });

  const scoreSelfUtilities = (p) => {
    const wSp = Math.max(10, p.weights.speed);
    const wBg = Math.max(2, Math.pow(p.weights.bigHand / 100, 1.35) * 95);
    const blendSB = (sp, bg) => (sp * wSp + bg * wBg) / (wSp + wBg);
    const bigFocus = p.weights.bigHand / 100;
    const safetyFocus = p.weights.safety / 100;

    const results = [];
    for (const entry of precomputed) {
      const { item } = entry;
      if (item.action === 'hu') {
        const winRes = entry.winRes;
        const fan = winRes?.fan ?? 1;
        const mult = winRes?.multiplier ?? Math.pow(2, fan);
        const patterns = winRes?.patterns?.join('·') || '自摸';
        results.push({
          action: 'hu',
          code: null,
          label: SELF_ACTION_LABEL.hu,
          shantenAfter: -1,
          totalAcceptance: 0,
          winRes,
          rawUtility: 140 + fan * 6,
          reason: `立即自摸（${patterns}，${mult} 倍），收三家加番不容错过`,
        });
      } else if (item.action === 'discard') {
        const bestLabel = bestDiscard ? bestDiscard.label : '';
        results.push({
          action: 'discard',
          code: bestDiscard?.code || null,
          label: SELF_ACTION_LABEL.discard,
          shantenAfter: discardShanten,
          totalAcceptance: discardAcc,
          rawUtility: blendSB(discardSpeed, discardBig),
          reason: bestDiscard
            ? `继续出牌（推荐打${bestLabel}），保持${formatShanten(discardShanten)}、${discardAcc} 张进张`
            : `继续正常出牌，保持${formatShanten(discardShanten)}`,
        });
      } else if (item.action === 'concealed_kong' && item.code) {
        const { kongShantenRes, kongEff, kongPot, kongSpeed, shantenLoss, breaksSevenPairs } = entry;
        // 血战暗杠（下雨）：立收未胡家 2 倍底分 + 1 根 + 岭上补牌；不损向听且未破七对时，暗杠后立刻补牌并可打掉杂张，不因尚未出牌而低估大牌潜力
        const effectiveKongBig =
          !breaksSevenPairs && shantenLoss <= 0
            ? Math.max(kongPot.bigHandScore, discardBig - 3)
            : kongPot.bigHandScore;
        let util = blendSB(kongSpeed, effectiveKongBig) + (remainingWall > 0 ? 15 + bigFocus * 6 : 0);
        if (shantenLoss > 0) util -= shantenLoss * 24;
        if (breaksSevenPairs) util -= 22 + bigFocus * 12;

        const tName = tileShortLabel(item.code);
        const reason = breaksSevenPairs
          ? `暗杠${tName}会拆掉高番龙七对听牌/1向听，得不偿失`
          : shantenLoss > 0
          ? `暗杠${tName}会破坏顺子或雀头导致退至${formatShanten(kongShantenRes.shanten)}`
          : `暗杠${tName}立收下雨三家 + 1 根 + 岭上补牌，且保持${formatShanten(kongShantenRes.shanten)}`;

        results.push({
          action: 'concealed_kong',
          code: item.code,
          label: `${SELF_ACTION_LABEL.concealed_kong} ${tName}`,
          shantenAfter: kongShantenRes.shanten,
          totalAcceptance: kongEff.totalAcceptance,
          rawUtility: util,
          reason,
        });
      } else if (item.action === 'add_kong' && item.code) {
        const { kongShantenRes, kongEff, kongPot, kongSpeed, shantenLoss, isLateRobRisk } = entry;
        const robPenalty = isLateRobRisk ? 4 + safetyFocus * 7 : 0;
        const effectiveAddBig =
          shantenLoss <= 0 ? Math.max(kongPot.bigHandScore, discardBig - 2) : kongPot.bigHandScore;
        // 血战补杠（刮风）：收三家 1 倍底分 + 1 根 + 补牌，高防守牌风残局更忌抢杠风险
        let util =
          blendSB(kongSpeed, effectiveAddBig) +
          (remainingWall > 0 ? 11 + bigFocus * 5 - robPenalty : 0);
        if (shantenLoss > 0) util -= shantenLoss * 22;

        const tName = tileShortLabel(item.code);
        const reason =
          shantenLoss > 0
            ? `补杠${tName}拆掉了有效顺子/对子，反而退至${formatShanten(kongShantenRes.shanten)}`
            : isLateRobRisk
            ? `补杠${tName}可收刮风与 1 根并补牌，但残局中段牌需留意抢杠风险`
            : `补杠${tName}可立即收刮风 + 1 根 + 岭上补牌，且不损牌形（${formatShanten(kongShantenRes.shanten)}）`;

        results.push({
          action: 'add_kong',
          code: item.code,
          label: `${SELF_ACTION_LABEL.add_kong} ${tName}`,
          shantenAfter: kongShantenRes.shanten,
          totalAcceptance: kongEff.totalAcceptance,
          rawUtility: util,
          reason,
        });
      }
    }
    results.sort((a, b) => b.rawUtility - a.rawUtility);
    return results;
  };

  const evalResults = scoreSelfUtilities(profile);
  const fastSelfBest = scoreSelfUtilities(PRESET_FAST_SAFE)[0];
  const bigSelfBest = scoreSelfUtilities(PRESET_BIG_HAND)[0];

  const bestRes = evalResults[0];
  const bestAction = bestRes.action;
  const selfAltDiffers = fastSelfBest && bigSelfBest && fastSelfBest.action !== bigSelfBest.action;

  const options = evalResults.map((opt, idx) => {
    const gap = Math.max(0, bestRes.rawUtility - opt.rawUtility);
    let score;
    if (idx === 0) {
      score = 100;
    } else if (bestAction === 'hu' && opt.action !== 'hu') {
      score = clamp(Math.round(22 - (bestRes.winRes?.fan || 0) * 2), 15, 28);
    } else {
      score = clamp(Math.round(100 - gap * 2.2), 18, 97);
    }
    const { rawUtility, ...clean } = opt;
    return { ...clean, score };
  });

  const chosenOpt =
    options.find((o) => o.action === chosenActName && (!chosenCode || !o.code || o.code === chosenCode)) ||
    options.find((o) => o.action === chosenActName) ||
    options[options.length - 1];

  const chosenMatchesAltSelf =
    selfAltDiffers &&
    chosenActName !== bestAction &&
    bestAction !== 'hu' &&
    (chosenActName === fastSelfBest.action || chosenActName === bigSelfBest.action);

  const score = chosenMatchesAltSelf ? Math.max(chosenOpt.score, 68) : chosenOpt.score;
  const grade = gradeFromScore(score);
  const isCriticalMistake =
    bestAction === 'hu' && chosenActName !== 'hu'
      ? true
      : chosenMatchesAltSelf
      ? false
      : score < 72;

  let crossStyleNote = null;
  if (selfAltDiffers && bestAction !== 'hu') {
    if (chosenActName !== bestAction && chosenActName === bigSelfBest.action) {
      crossStyleNote = `按你的【${profile.name}】此回合评 ${grade}；但选${chosenOpt.label}契合【极致大牌流】搏杠根/冲高番思路。`;
    } else if (chosenActName !== bestAction && chosenActName === fastSelfBest.action) {
      crossStyleNote = `按你的【${profile.name}】此回合评 ${grade}；但选${chosenOpt.label}符合【稳健小胡流】规避抢杠与稳步推进的选择。`;
    } else if (chosenActName === bestAction) {
      const otherText =
        bestAction === bigSelfBest.action
          ? `【稳健小胡流】会更偏向${fastSelfBest.label}`
          : `【极致大牌流】会更偏向${bigSelfBest.label}`;
      crossStyleNote = `贴合你的【${profile.shortName}】决策！对照参考：${otherText}。`;
    }
  }

  let summary = '';
  let coachingTip = '';

  if (chosenActName === bestAction) {
    summary = `回合决策最优：选择${chosenOpt.label}`;
    coachingTip = `${chosenOpt.reason}，契合【${profile.shortName}】判断！`;
  } else if (bestAction === 'hu') {
    summary = `严重漏自摸：放过自摸胡牌机会（选择了${chosenOpt.label}）`;
    coachingTip = `${options[0].reason}；自摸不仅立收三家且自带加番，任何时候都不应轻易放过自摸！`;
  } else if (chosenMatchesAltSelf) {
    summary = `风格取舍：选择${chosenOpt.label}，按【${profile.shortName}】更倾向${options[0].label}`;
    coachingTip = `${chosenOpt.reason}；若按你当前【${profile.name}】目标，${options[0].reason}更贴合。`;
  } else if (bestAction === 'discard') {
    summary = `不宜强杠：${chosenOpt.label}破坏牌形，建议继续出牌`;
    coachingTip = `${chosenOpt.reason}；改选${options[0].reason}更能保持胡牌速度与高番结构。`;
  } else {
    summary = `错失杠牌收益：未选${options[0].label}而选择${chosenOpt.label}`;
    coachingTip = `${options[0].reason}；血战到底中不损牌形的暗杠/补杠既能直接收现金，又能补牌冲杠上开花。`;
  }

  return {
    kind: 'self_action',
    score,
    grade,
    chosenAction: chosenActName,
    bestAction,
    options,
    styleUsed,
    crossStyleNote,
    summary,
    coachingTip,
    isCriticalMistake,
  };
}

// ---------- 7. evaluateOpeningDecision ----------

const WIND_NAMES = ['南墙', '东墙', '北墙', '西墙'];

/**
 * 评估开局掷骰定位开门墙 + 顺时针数墩留墩切口的准确度
 */
export function evaluateOpeningDecision({ wallMistakes = 0, stackMistakes = 0, opening = null, breakPoint = null } = {}) {
  const wErr = Math.max(0, Number(wallMistakes) || 0);
  const sErr = Math.max(0, Number(stackMistakes) || 0);
  const totalErr = wErr + sErr;
  const score = Math.max(20, 100 - totalErr * 20);
  const grade = gradeFromScore(score);
  const isCriticalMistake = score < 72;

  const diceNote =
    opening && typeof opening.sum === 'number'
      ? `（骰子 ${opening.d1}+${opening.d2}=${opening.sum}，开${WIND_NAMES[opening.wallSeat] || '目标墙'}）`
      : '';
  const leaveNote =
    breakPoint && typeof breakPoint.leaveCount === 'number'
      ? `（${breakPoint.countRule === 'min' ? '按小骰' : '按点数和'}留 ${breakPoint.leaveCount} 墩）`
      : '';

  let summary = '';
  let coachingTip = '';

  if (totalErr === 0) {
    summary = `开门切口一次命中${diceNote}`;
    coachingTip = `掷骰数方位与顺时针留墩一气呵成${leaveNote}，线下牌桌基本功非常扎实！`;
  } else if (wErr > 0 && sErr === 0) {
    summary = `开门方位误判 ${wErr} 次，切口数墩一次命中${diceNote}`;
    coachingTip = `口诀提醒：从庄家算 1 逆时针数到两骰之和${diceNote}（1/5/9 自己、2/6/10 下家、3/7/11 对家、4/8/12 上家），熟记余数口诀可秒定门！`;
  } else if (wErr === 0 && sErr > 0) {
    summary = `开门方位一次命中，数墩切口误点 ${sErr} 次${leaveNote}`;
    coachingTip = `数墩方向务必从开门墙「该面玩家最右侧」起沿顺时针留出 ${breakPoint?.leaveCount ?? '对应'} 墩，紧邻的下一墩才是起抓口（跨墙时直接顺延至下一面墙）。`;
  } else {
    summary = `开门方位误判 ${wErr} 次、切口数墩误点 ${sErr} 次`;
    coachingTip = `定门按「逆时针从庄算 1」，数墩按「顺时针从右往左留墩」${diceNote}${leaveNote}——记住「逆定门、顺留墩」六字诀即可告别失误。`;
  }

  return {
    kind: 'opening',
    score,
    grade,
    summary,
    coachingTip,
    isCriticalMistake,
  };
}

// ---------- 8. evaluateSortingDecision ----------

/**
 * 评估玩家开局手动理牌的整洁度与手速表现
 */
export function evaluateSortingDecision({ handTiles = [], voidSuit = null, sortElapsedMs = 0, reorderActions = 0 } = {}) {
  const tidiness = evaluateHandTidiness(handTiles, voidSuit);
  const elapsedMs = Math.max(0, Number(sortElapsedMs) || 0);
  const elapsedSec = round1(elapsedMs / 1000);

  let speedAdjust = 0;
  if (elapsedMs > 0) {
    if (elapsedMs <= 5000 && tidiness.score >= 80) speedAdjust = 8;
    else if (elapsedMs <= 9000 && tidiness.score >= 75) speedAdjust = 5;
    else if (elapsedMs <= 15000) speedAdjust = 0;
    else if (elapsedMs <= 25000) speedAdjust = -6;
    else speedAdjust = -12;
  }
  if (reorderActions > 18) {
    speedAdjust -= 3;
  }

  const score = clamp(Math.round(tidiness.score + speedAdjust), 15, 100);
  const grade = gradeFromScore(score);
  const isCriticalMistake = score < 72;

  const issues = [];
  if (tidiness.suitRuns > tidiness.idealRuns) {
    issues.push(`花色分散为 ${tidiness.suitRuns} 段（理想 ${tidiness.idealRuns} 段）`);
  }
  if (tidiness.inOrderRatio < 0.85) {
    issues.push('同花色内部点数尚有错序');
  }
  if (voidSuit && !tidiness.voidGrouped) {
    issues.push(`缺门「${SUIT_META[voidSuit].name}」未集中摆到边侧`);
  }
  if (elapsedMs > 15000) {
    issues.push(`理牌耗时 ${elapsedSec}s 偏慢`);
  }

  let summary = '';
  let coachingTip = '';

  if (grade === 'S') {
    summary = `理牌行云流水：整洁度 ${tidiness.score} 分${elapsedMs > 0 ? `，仅用 ${elapsedSec}s` : ''}`;
    coachingTip = '花色归类利落、点数顺滑、缺门靠边清晰，一眼就能扫出搭子与听口，极具高手牌感！';
  } else if (grade === 'A') {
    summary = `理牌整齐高效：整洁度 ${tidiness.score} 分${elapsedMs > 0 ? `（${elapsedSec}s）` : ''}`;
    coachingTip =
      issues.length > 0
        ? `整体很清晰，若能改进「${issues[0]}」，手速与读牌效率还能再上一层楼。`
        : '花色分区与顺逆序都很清楚，保持节奏即可在实战中快速抓出进张结构。';
  } else {
    summary = `理牌仍可提速规范：整洁度 ${tidiness.score} 分${elapsedMs > 0 ? `（${elapsedSec}s）` : ''}`;
    coachingTip =
      issues.length > 0
        ? `主要问题：${issues.join('；')}。建议按「先归花色、再排点数、缺门统一靠边」三步法整理，能大幅减少中盘漏看搭子与错打。`
        : '试着先将三门粗归块再微调顺序，减少来回拖拽次数，能明显缩短理牌时间。';
  }

  return {
    kind: 'sorting',
    score,
    grade,
    tidiness,
    sortElapsedMs: elapsedMs,
    summary,
    coachingTip,
    isCriticalMistake,
  };
}

// ---------- 9. summarizeEpisodeEval ----------

function unwrapDecisionEntry(entry, idx) {
  const ev = entry?.eval || entry?.decisionEval || entry || {};
  const kind = ev.kind || entry?.kind || 'unknown';
  const stepIndex = entry?.stepIndex ?? ev.stepIndex ?? idx + 1;
  const turnNumber = entry?.turnNumber ?? ev.turnNumber ?? null;
  return { ev, kind, stepIndex, turnNumber, rawLabel: entry?.label || ev.label || null };
}

function defaultStepLabel(kind, turnNumber) {
  switch (kind) {
    case 'opening':
      return '开局掷骰与切口';
    case 'sorting':
      return '手动理牌';
    case 'void':
      return '开局定缺';
    case 'discard':
      return turnNumber ? `第 ${turnNumber} 巡出牌` : '出牌决策';
    case 'claim':
      return turnNumber ? `第 ${turnNumber} 巡响应（碰/杠/胡）` : '碰杠胡响应';
    case 'self_action':
      return turnNumber ? `第 ${turnNumber} 巡回合动作` : '自摸/杠牌决策';
    default:
      return `第 ${turnNumber || '?'} 步决策`;
  }
}

function finiteScore(value, fallback = 80) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, 0, 100) : fallback;
}

function computeSafetyDimension(discardEvals) {
  if (discardEvals.length === 0) return null;
  let weightedSum = 0;
  let totalWeight = 0;

  for (const ev of discardEvals) {
    const candidates = Array.isArray(ev.candidates) ? ev.candidates : [];
    const chosen = candidates.find((c) => c.code === ev.chosenCode);
    const best = candidates[0];
    if (!chosen || !best) {
      weightedSum += finiteScore(ev.score, 80);
      totalWeight += 1;
      continue;
    }

    const safetyLoss = Math.max(0, best.safetyScore - chosen.safetyScore);
    const hasDanger = (chosen.dangerReasons && chosen.dangerReasons.length > 0) || chosen.safetyScore < 55;
    const weight = hasDanger ? 2.2 : 1;

    let stepSafetyScore;
    if (chosen.code === best.code || safetyLoss <= 6) {
      stepSafetyScore = chosen.safetyScore < 40 && hasDanger ? 88 : 98;
    } else if (chosen.safetyScore >= 70) {
      stepSafetyScore = clamp(Math.round(96 - safetyLoss * 0.45), 78, 96);
    } else {
      const lowPenalty = chosen.safetyScore < 40 ? (40 - chosen.safetyScore) * 0.7 : 0;
      stepSafetyScore = clamp(Math.round(94 - safetyLoss * 1.35 - lowPenalty), 20, 94);
    }

    weightedSum += stepSafetyScore * weight;
    totalWeight += weight;
  }

  return totalWeight > 0 ? clamp(Math.round(weightedSum / totalWeight), 0, 100) : null;
}

/**
 * 汇总整局全部决策评估，产出五维雷达、Top-1/Top-2 吻合率、关键转折点与贴合个人牌风的教练总评
 */
export function summarizeEpisodeEval(decisionEntries = [], roundMeta = {}) {
  const items = (Array.isArray(decisionEntries) ? decisionEntries : [])
    .filter(Boolean)
    .map((entry, idx) => unwrapDecisionEntry(entry, idx));

  const inferredStyle =
    roundMeta?.styleProfile ||
    items.find((x) => x.ev?.styleUsed)?.ev?.styleUsed ||
    null;
  const activeStyle = normalizeStyleProfile(inferredStyle);
  const styleUsed = toStyleUsed(activeStyle);

  const decisionCount = items.length;
  if (decisionCount === 0) {
    return {
      overallScore: 0,
      overallGrade: 'D',
      top1MatchRate: 0,
      top2MatchRate: 0,
      decisionCount: 0,
      mistakeCount: 0,
      dimensions: {
        opening: 0,
        voidChoice: 0,
        efficiency: 0,
        claimDiscipline: 0,
        safety: 0,
      },
      keyTurningPoints: [],
      strengths: [],
      weaknesses: ['暂无可复盘的决策记录'],
      verdict: '完成一局实战或速练后，系统将自动生成完整五维牌感复盘报告。',
      styleProfile: activeStyle,
      styleUsed,
    };
  }

  const byKind = {
    opening: [],
    sorting: [],
    swap_three: [],
    void: [],
    discard: [],
    claim: [],
    self_action: [],
  };

  let mistakeCount = 0;
  let styleDivergenceCount = 0;
  let matchEligible = 0;
  let top1Hits = 0;
  let top2Hits = 0;
  let backwardsShantenCount = 0;
  let missedHuCount = 0;
  let overPongCount = 0;

  for (const item of items) {
    const { ev, kind } = item;
    if (byKind[kind]) byKind[kind].push(ev);
    if (ev.isCriticalMistake) mistakeCount++;
    if (ev.crossStyleNote && !ev.isCriticalMistake && (ev.score ?? 100) < 94) {
      styleDivergenceCount++;
    }

    if (kind === 'discard') {
      matchEligible++;
      const rank = ev.chosenRank || (ev.chosenCode === ev.bestCode ? 1 : 99);
      if (rank === 1 || ev.chosenCode === ev.bestCode) top1Hits++;
      if (rank <= 2) top2Hits++;
      if ((ev.shantenDelta || 0) > 0 && ev.isCriticalMistake) backwardsShantenCount++;
    } else if (kind === 'swap_three') {
      matchEligible++;
      const opts = Array.isArray(ev.options) ? ev.options : [];
      const rankIdx = opts.findIndex((o) => o.key === ev.chosenKey);
      const rank = rankIdx >= 0 ? rankIdx + 1 : ev.chosenKey === ev.bestKey ? 1 : 3;
      if (rank === 1 || ev.chosenKey === ev.bestKey) top1Hits++;
      if (rank <= 2) top2Hits++;
    } else if (kind === 'void') {
      matchEligible++;
      const opts = Array.isArray(ev.options) ? ev.options : [];
      const rankIdx = opts.findIndex((o) => o.suit === ev.chosenVoid);
      const rank = rankIdx >= 0 ? rankIdx + 1 : ev.chosenVoid === ev.bestVoid ? 1 : 3;
      if (rank === 1 || ev.chosenVoid === ev.bestVoid) top1Hits++;
      if (rank <= 2) top2Hits++;
    } else if (kind === 'claim') {
      matchEligible++;
      const opts = Array.isArray(ev.options) ? ev.options : [];
      const rankIdx = opts.findIndex((o) => o.action === ev.chosenAction);
      const rank = rankIdx >= 0 ? rankIdx + 1 : ev.chosenAction === ev.bestAction ? 1 : 4;
      if (rank === 1 || ev.chosenAction === ev.bestAction) top1Hits++;
      if (rank <= 2) top2Hits++;
      if (ev.bestAction === 'hu' && ev.chosenAction !== 'hu' && ev.isCriticalMistake) missedHuCount++;
      if (ev.bestAction === 'pass' && ev.chosenAction === 'pong' && ev.isCriticalMistake) overPongCount++;
    } else if (kind === 'self_action') {
      if (ev.bestAction === 'hu' && ev.chosenAction !== 'hu' && ev.isCriticalMistake) missedHuCount++;
    }
  }

  const avg = (arr) =>
    arr.length === 0 ? null : Math.round(arr.reduce((s, e) => s + finiteScore(e.score, 0), 0) / arr.length);

  // 1. 计算五维原始得分（无样本的维度先标 null，避免拖累加权总分）
  const openAvg = avg(byKind.opening);
  const sortAvg = avg(byKind.sorting);
  let openingDim = null;
  if (openAvg !== null && sortAvg !== null) openingDim = Math.round(openAvg * 0.55 + sortAvg * 0.45);
  else if (openAvg !== null) openingDim = openAvg;
  else if (sortAvg !== null) openingDim = sortAvg;

  const voidDim = avg([...byKind.void, ...byKind.swap_three]);
  const efficiencyDim = avg(byKind.discard);
  const claimDim = avg([...byKind.claim, ...byKind.self_action]);
  const safetyDim = computeSafetyDimension(byKind.discard);

  // 依据个人牌风微调安全维度在总分中的权重（如大牌狂热流不因敢冲进攻而被安全维度过度拉分）
  const safetyDimWeight = activeStyle.weights.safety <= 40 ? 0.12 : activeStyle.weights.safety >= 78 ? 0.24 : 0.20;
  const effDimWeight = activeStyle.weights.bigHand >= 78 ? 0.41 : 0.35;
  const dimWeights = {
    opening: 0.12,
    voidChoice: 0.15,
    efficiency: effDimWeight,
    claimDiscipline: 0.18,
    safety: safetyDimWeight,
  };
  const rawDims = {
    opening: openingDim,
    voidChoice: voidDim,
    efficiency: efficiencyDim,
    claimDiscipline: claimDim,
    safety: safetyDim,
  };

  let weightedTotal = 0;
  let activeWeightSum = 0;
  for (const [k, w] of Object.entries(dimWeights)) {
    if (rawDims[k] !== null) {
      weightedTotal += rawDims[k] * w;
      activeWeightSum += w;
    }
  }

  const overallScore =
    activeWeightSum > 0
      ? clamp(Math.round(weightedTotal / activeWeightSum), 0, 100)
      : clamp(
          Math.round(
            items.reduce((s, x) => {
              const v = Number(x.ev?.score);
              return s + (Number.isFinite(v) ? v : 0);
            }, 0) / decisionCount,
          ),
          0,
          100,
        );
  const overallGrade = overallGradeFromScore(overallScore);

  // 缺失维度用整局基准分回填（保证 0-100 数值完备便于雷达图渲染）
  const dimensions = {
    opening: rawDims.opening ?? overallScore,
    voidChoice: rawDims.voidChoice ?? overallScore,
    efficiency: rawDims.efficiency ?? overallScore,
    claimDiscipline: rawDims.claimDiscipline ?? overallScore,
    safety: rawDims.safety ?? overallScore,
  };

  const top1MatchRate = matchEligible > 0 ? Math.round((top1Hits / matchEligible) * 100) : 100;
  const top2MatchRate = matchEligible > 0 ? Math.round((top2Hits / matchEligible) * 100) : 100;

  const KIND_PRIORITY = {
    claim: 5,
    self_action: 5,
    discard: 4,
    void: 3,
    opening: 2,
    sorting: 1,
  };

  // 2. 筛选 Top 3 关键转折点（优先突出同牌风内的真正硬失误）
  const scoredTurning = items.map((item) => {
    const { ev, kind, stepIndex, turnNumber, rawLabel } = item;
    const sc = finiteScore(ev.score, 80);
    let impact = 100 - sc;
    if (ev.isCriticalMistake) impact += 20;
    if (kind === 'discard' && (ev.shantenDelta || 0) > 0 && ev.isCriticalMistake) impact += 22;
    if ((kind === 'claim' || kind === 'self_action') && ev.bestAction === 'hu' && ev.chosenAction !== 'hu' && ev.isCriticalMistake) {
      impact += 40;
    }
    if (kind === 'void' && sc < 75 && ev.isCriticalMistake) impact += 12;

    return {
      impact,
      priority: KIND_PRIORITY[kind] || 0,
      point: {
        stepIndex,
        turnNumber,
        kind,
        label: rawLabel || defaultStepLabel(kind, turnNumber),
        score: sc,
        grade: ev.grade || gradeFromScore(sc),
        summary: ev.summary || '',
        coachingTip: ev.coachingTip || '',
        crossStyleNote: ev.crossStyleNote || null,
      },
    };
  });

  scoredTurning.sort((a, b) => {
    if (b.impact !== a.impact) return b.impact - a.impact;
    if (a.point.score !== b.point.score) return a.point.score - b.point.score;
    return b.priority - a.priority;
  });

  const keyTurningPoints = scoredTurning.slice(0, 3).map((x) => x.point);

  // 3. 按个人牌风提炼优势、同牌风内硬失误与一句话教练总评
  const strengths = [];
  const weaknesses = [];
  const isBigHandPersona =
    activeStyle.mode === 'big_hand' ||
    activeStyle.weights.bigHand >= 74 ||
    (activeStyle.personaLabel || '').includes('大牌');
  const isFastSafePersona =
    activeStyle.mode === 'fast_safe' ||
    (activeStyle.weights.speed >= 76 && activeStyle.weights.bigHand <= 45);
  const styleTag = `【${activeStyle.shortName}】`;

  if (rawDims.opening !== null && rawDims.opening >= 90) {
    strengths.push(`开门定位与手动理牌扎实（${rawDims.opening} 分），起手节奏流畅`);
  } else if (rawDims.opening !== null && rawDims.opening < 75) {
    weaknesses.push(`开门/理牌基本功偏慢或有误判（${rawDims.opening} 分），建议巩固「逆定门、顺留墩」与分色理牌`);
  }

  if (rawDims.voidChoice !== null && rawDims.voidChoice >= 92) {
    strengths.push(
      isBigHandPersona
        ? `开局定缺极具大牌眼光（${rawDims.voidChoice} 分），果断保住核心大牌骨架`
        : `开局定缺精准（${rawDims.voidChoice} 分），第一时间锁定最弱花色`
    );
  } else if (rawDims.voidChoice !== null && rawDims.voidChoice < 75) {
    weaknesses.push(
      isBigHandPersona
        ? `定缺未能最大化保留清一色/七对/大对儿主轴（${rawDims.voidChoice} 分）`
        : `定缺视野有偏差（${rawDims.voidChoice} 分），张数相近时应优先弃散张、保面子与对子`
    );
  }

  if (rawDims.efficiency !== null && rawDims.efficiency >= 88) {
    strengths.push(
      isBigHandPersona
        ? `大牌执行力出色（${rawDims.efficiency} 分，${styleTag} Top-1 吻合率 ${top1MatchRate}%），冲番方向清晰`
        : `牌效推进敏锐（${rawDims.efficiency} 分，${styleTag} Top-1 吻合率 ${top1MatchRate}%）`
    );
  } else if (rawDims.efficiency !== null && rawDims.efficiency < 75) {
    const extra = backwardsShantenCount > 0 ? `（出现 ${backwardsShantenCount} 次同牌风内硬退向听）` : '';
    weaknesses.push(
      isBigHandPersona
        ? `大牌主线推进有摇摆（${rawDims.efficiency} 分）${extra}，既已定调做大牌就要减少无收益的拆搭浪费`
        : `中盘牌效仍有提升空间（${rawDims.efficiency} 分）${extra}，优先保两面与高进张结构`
    );
  }

  if (rawDims.claimDiscipline !== null && rawDims.claimDiscipline >= 88) {
    strengths.push(`碰杠胡纪律严明（${rawDims.claimDiscipline} 分），出手完全贴合${styleTag}`);
  } else if (rawDims.claimDiscipline !== null && rawDims.claimDiscipline < 75) {
    if (missedHuCount > 0) {
      weaknesses.push(`出现 ${missedHuCount} 次漏胡/漏自摸，血战到底务必见胡果断落袋`);
    } else if (overPongCount > 0) {
      weaknesses.push(`存在 ${overPongCount} 次无效碰牌，未推进向听或目标大牌时切忌轻易缩手露牌`);
    } else {
      weaknesses.push(`碰杠节奏把控偏弱（${rawDims.claimDiscipline} 分），多权衡碰后向听推进与刮风下雨收益`);
    }
  }

  if (rawDims.safety !== null && rawDims.safety >= 88) {
    strengths.push(`后盘攻防意识出色（安全控制 ${rawDims.safety} 分），有效规避高危生张`);
  } else if (rawDims.safety !== null && rawDims.safety < 75 && activeStyle.weights.safety >= 45) {
    weaknesses.push(`中后盘风控偏激进（安全控制 ${rawDims.safety} 分），对手多副露或残局时应优先现物/绝张/壁牌`);
  }

  if (styleDivergenceCount > 0) {
    strengths.push(`本局有 ${styleDivergenceCount} 处体现了鲜明的个人性格取舍（非硬失误），可去平行宇宙对比不同牌风收益`);
  }

  if (roundMeta?.isHuaZhu) {
    weaknesses.push('本局流局查出花猪，定缺后务必优先清光缺门牌');
  }

  if (strengths.length === 0) {
    strengths.push(
      top2MatchRate >= 75
        ? `多数回合思路贴合${styleTag}（Top-2 吻合率 ${top2MatchRate}%）`
        : '全流程坚持手操完成复盘采样，已积累宝贵实战样本'
    );
  }
  if (weaknesses.length === 0) {
    weaknesses.push(
      isBigHandPersona
        ? '在你的大牌目标下整局无明显硬伤，可继续打磨清一色/七对转张时机与杠根节奏'
        : '在当前牌风下整局无明显硬伤，可继续在细节听口番数与残局弃和上精雕细琢'
    );
  }

  const adaptiveNote =
    activeStyle.isLearned && activeStyle.habitConfidence >= 25
      ? `（已按你 ${activeStyle.habitConfidence}% 习惯贴合度评定）`
      : '';

  let verdict = '';
  if (overallScore >= 95) {
    verdict = `${styleTag}大师级发挥（${overallGrade}，${overallScore} 分）${adaptiveNote}：完全打出你的个人牌风精髓，Top-1 吻合率高达 ${top1MatchRate}%！`;
  } else if (overallScore >= 88) {
    verdict = `${styleTag}高水准发挥（${overallGrade}，${overallScore} 分）${adaptiveNote}：顺着你的打法思路推进流畅，仅个别细节可更极致。`;
  } else if (overallScore >= 78) {
    verdict = `${styleTag}稳健进阶局（${overallGrade}，${overallScore} 分）${adaptiveNote}：主线清晰，复盘下方 ${Math.min(3, Math.max(1, mistakeCount))} 个同牌风内关键转折点即可冲刺 S 档。`;
  } else if (overallScore >= 68) {
    verdict = `${styleTag}仍有打磨空间（${overallGrade}，${overallScore} 分）${adaptiveNote}：本局出现 ${mistakeCount} 处硬失误（已区分个人风格取舍），补强最薄弱维度将立竿见影。`;
  } else {
    verdict = `${styleTag}宝贵复盘局（${overallGrade}，${overallScore} 分）${adaptiveNote}：共出现 ${mistakeCount} 处硬失误，建议逐条对照关键转折点并在平行宇宙验证更优路线。`;
  }

  return {
    overallScore,
    overallGrade,
    top1MatchRate,
    top2MatchRate,
    decisionCount,
    mistakeCount,
    dimensions,
    keyTurningPoints,
    strengths,
    weaknesses,
    verdict,
    styleProfile: activeStyle,
    styleUsed,
  };
}
