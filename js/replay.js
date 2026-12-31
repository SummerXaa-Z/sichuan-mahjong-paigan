/**
 * 四川麻将（血战到底）完整牌局轨迹记录器 & 平行宇宙反事实推演引擎
 *
 * 核心能力：
 * 1. 无耦合深度快照（createBoardSnapshot / restoreWallStateFromSnapshot）
 * 2. 完整单局轨迹记录（EpisodeRecorder）与 localStorage 历史持久化（配额自适应降级）
 * 3. 可分叉关键决策识别（定缺 / 出牌 / 碰杠胡响应 / 自摸与暗补杠）
 * 4. 平行宇宙双轨推演（runCounterfactual）：
 *    - 同牌山精确推演（Exact-Wall Parallel Universe）
 *    - 防结果论配对蒙特卡洛推演（Paired Common-Random-Numbers Monte Carlo）
 *    - 结果论 vs 牌技诊断（aligned_mistake / hindsight_trap / style_tradeoff / optimal_confirmed）
 * 5. 从任意历史节点分叉重开实战（buildForkState）
 *
 * 规则口径：严格采用正宗四川血战到底（平胡、对对胡/大对儿、暗七对/龙七对、清一色、金钩钓、
 * 根、杠上开花、杠上炮、抢杠胡、自摸；点杠/补杠刮风/暗杠下雨；流局查花猪与查大叫），
 * 不包含断幺九、门前清或其他小众变体番型。
 */

import { SUITS, SUIT_META, tileShortLabel, tileCode, parseTileCode } from './tiles.js';
import {
  SEATS,
  createWallState,
  drawFromHead,
  drawFromTail,
  getRemainingWallCount,
  evaluateWin,
  findWaitingTiles,
  hasVoidSuit,
  sortWinnersBySeatOrder,
  findQiangGangWinners,
  resolveZimoWinTile,
  recordKongPayout,
  applyCallTransfer,
  applyTaxRefund,
} from './rules.js';
import {
  chooseAiVoidSuit,
  chooseAiDiscard,
  shouldAiPong,
  shouldAiMingKong,
  findAiSelfKong,
  canAiHuOnDiscard,
} from './ai.js';
import { createRng } from './rng.js';
import {
  computeShanten,
  analyzeDiscardCandidates,
  evaluateSwapThreeDecision,
  evaluateDiscardDecision,
  evaluateVoidDecision,
  evaluateClaimDecision,
  evaluateSelfActionDecision,
  summarizeEpisodeEval,
} from './evaluator.js';
import {
  chooseAiSwapThree,
  executeSwapThree,
  evaluateSwapSuitChoices,
  pickSwapDirection,
} from './swap-three.js';
import { resolveStyleProfile } from './style-profile.js';

const EPISODE_HISTORY_KEY = 'mahjong-paigan-episodes-v1';
const MAX_HISTORY_EPISODES = 10;
const FULL_SNAPSHOT_KEEP = 5;
const MAX_SIM_LOOP_STEPS = 260;

const BRANCHABLE_STEP_TYPES = new Set(['SWAP_THREE', 'PICK_VOID', 'DISCARD', 'CLAIM', 'SELF_ACTION']);

// ---------- 本地无耦合深度克隆工具 ----------

function cloneTile(t) {
  if (!t || typeof t !== 'object') return null;
  return {
    id: t.id,
    suit: t.suit,
    rank: t.rank,
    code: t.code || (t.suit && t.rank ? tileCode(t.suit, t.rank) : ''),
    copy: t.copy ?? 0,
  };
}

function isValidTileObj(t) {
  return Boolean(
    t &&
      typeof t === 'object' &&
      typeof t.suit === 'string' &&
      SUITS.includes(t.suit) &&
      typeof t.rank === 'number' &&
      t.rank >= 1 &&
      t.rank <= 9,
  );
}

function sanitizeTiles(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const t of arr) {
    if (isValidTileObj(t)) {
      out.push(t.code ? t : { ...t, code: tileCode(t.suit, t.rank) });
    }
  }
  return out;
}

function sanitizeMelds(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue;
    const tiles = sanitizeTiles(m.tiles);
    if (tiles.length > 0) out.push({ ...m, tiles });
  }
  return out;
}

function cloneMeld(m) {
  return {
    type: m.type,
    tiles: Array.isArray(m.tiles) ? m.tiles.map(cloneTile) : [],
  };
}

function cloneWinRes(w) {
  if (!w) return null;
  return {
    canWin: Boolean(w.canWin),
    fan: Number(w.fan || 0),
    rawFan: Number(w.rawFan ?? w.fan ?? 0),
    multiplier: Number(w.multiplier || 1),
    patterns: Array.isArray(w.patterns) ? [...w.patterns] : [],
  };
}

function cloneHuRecord(r) {
  return {
    seat: r.seat,
    fromSeat: r.fromSeat,
    tile: cloneTile(r.tile),
    winRes: cloneWinRes(r.winRes),
    order: r.order,
  };
}

function cloneWallStack(s) {
  return {
    globalIndex: s.globalIndex,
    wallSeat: s.wallSeat,
    posInWall: s.posInWall,
    top: cloneTile(s.top),
    bottom: cloneTile(s.bottom),
    topTaken: Boolean(s.topTaken),
    bottomTaken: Boolean(s.bottomTaken),
  };
}

function cloneOpening(o) {
  if (!o) return null;
  return {
    dealerSeat: o.dealerSeat,
    d1: o.d1,
    d2: o.d2,
    sum: o.sum,
    minDie: o.minDie,
    wallSeat: o.wallSeat,
    steps: Array.isArray(o.steps) ? o.steps.map((st) => ({ count: st.count, seat: st.seat })) : [],
  };
}

function cloneBreakPoint(bp) {
  if (!bp) return null;
  return {
    wallSeat: bp.wallSeat,
    countRule: bp.countRule,
    leaveCount: bp.leaveCount,
    wallStartGlobal: bp.wallStartGlobal,
    startGlobalIndex: bp.startGlobalIndex,
    tailGlobalIndex: bp.tailGlobalIndex,
    startStack: bp.startStack ? cloneWallStack(bp.startStack) : null,
    tailStack: bp.tailStack ? cloneWallStack(bp.tailStack) : null,
    skippedIndices: Array.isArray(bp.skippedIndices) ? [...bp.skippedIndices] : [],
  };
}

function cloneLastDiscard(ld) {
  if (!ld) return null;
  return {
    seat: ld.seat,
    tile: cloneTile(ld.tile),
    wasAfterKong: Boolean(ld.wasAfterKong),
  };
}

function clonePendingClaim(pc) {
  if (!pc) return null;
  return {
    discardSeat: pc.discardSeat,
    tile: cloneTile(pc.tile),
    wasAfterKong: Boolean(pc.wasAfterKong),
    isQiangGang: Boolean(pc.isQiangGang),
    kongCode: typeof pc.kongCode === 'string' ? pc.kongCode : null,
    aiHuList: Array.isArray(pc.aiHuList)
      ? pc.aiHuList.map((item) => ({ seat: item.seat, winRes: cloneWinRes(item.winRes) }))
      : [],
    options: pc.options
      ? {
          hu: cloneWinRes(pc.options.hu),
          kong: Boolean(pc.options.kong),
          pong: Boolean(pc.options.pong),
        }
      : { hu: null, kong: false, pong: false },
  };
}

function deepClonePlain(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(deepClonePlain);
  const out = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (typeof v !== 'function' && typeof v !== 'undefined') {
      out[key] = deepClonePlain(v);
    }
  }
  return out;
}

function countRemainingInStacks(wallStacks) {
  let count = 0;
  for (const s of wallStacks) {
    if (!s.topTaken && s.top) count++;
    if (!s.bottomTaken && s.bottom) count++;
  }
  return count;
}

function countTakenInStacks(wallStacks) {
  let count = 0;
  for (const s of wallStacks) {
    if (s.topTaken) count++;
    if (s.bottomTaken) count++;
  }
  return count;
}

function buildRng(seedInt) {
  try {
    const r = createRng(seedInt >>> 0);
    if (typeof r === 'function') return r;
    if (r && typeof r.next === 'function') return () => r.next();
  } catch {
    // 兜底确定性 Mulberry32
  }
  let a = (Number(seedInt) >>> 0) || 0x811c9dc5;
  return function fallbackRng() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function normalizeStyleProfile(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    return resolveStyleProfile(null, input);
  }
  if (typeof input === 'object') {
    if (input.weights && typeof input.weights.speed === 'number') {
      return deepClonePlain(input);
    }
    if (input.habits || input.customWeights || input.mode) {
      return resolveStyleProfile(input);
    }
  }
  return null;
}

function getStyleWeights(styleProfile) {
  const w = styleProfile?.weights;
  const speed = typeof w?.speed === 'number' ? w.speed : 65;
  const bigHand = typeof w?.bigHand === 'number' ? w.bigHand : 55;
  const safety = typeof w?.safety === 'number' ? w.safety : 60;
  const shantenTolerance =
    typeof styleProfile?.shantenTolerance === 'number'
      ? styleProfile.shantenTolerance
      : bigHand >= 74 && bigHand - speed >= 18
        ? 1
        : 0;
  const callBias = typeof styleProfile?.callBias === 'number' ? styleProfile.callBias : 0;
  return {
    mode: styleProfile?.mode || 'balanced',
    name: styleProfile?.name || '均衡实效流',
    shortName: styleProfile?.shortName || styleProfile?.personaLabel || '均衡流',
    speed,
    bigHand,
    safety,
    shantenTolerance,
    callBias,
  };
}

function isBigHandStyle(styleProfile) {
  const w = getStyleWeights(styleProfile);
  return w.mode === 'big_hand' || (w.bigHand >= 74 && w.bigHand - w.speed >= 15);
}

function isFastSafeStyle(styleProfile) {
  const w = getStyleWeights(styleProfile);
  return w.mode === 'fast_safe' || (w.speed >= 76 && w.speed - w.bigHand >= 18);
}

function areDifferentStyles(a, b) {
  if (!a && !b) return false;
  if (!a || !b) return true;
  if (a.mode !== b.mode) return true;
  const wa = getStyleWeights(a);
  const wb = getStyleWeights(b);
  return (
    Math.abs(wa.speed - wb.speed) >= 5 ||
    Math.abs(wa.bigHand - wb.bigHand) >= 5 ||
    Math.abs(wa.safety - wb.safety) >= 5
  );
}

// ---------- 1. 牌桌深度快照与牌墙重建 ----------

/**
 * 创建干净、可 JSON 序列化的牌桌深度快照（与外部状态零引用共享）
 */
export function createBoardSnapshot(gameState) {
  const gs = gameState || {};
  const wallStacks = Array.isArray(gs.wallStacks) ? gs.wallStacks.map(cloneWallStack) : [];
  const wallStartGlobalIndex =
    typeof gs.wallState?.startGlobalIndex === 'number'
      ? gs.wallState.startGlobalIndex
      : typeof gs.wallStartGlobalIndex === 'number'
        ? gs.wallStartGlobalIndex
        : 0;
  const wallTotalDrawn =
    typeof gs.wallState?.totalDrawn === 'number'
      ? gs.wallState.totalDrawn
      : typeof gs.wallTotalDrawn === 'number'
        ? gs.wallTotalDrawn
        : countTakenInStacks(wallStacks);

  const hands = [0, 1, 2, 3].map((seat) =>
    Array.isArray(gs.hands?.[seat]) ? gs.hands[seat].map(cloneTile) : [],
  );
  const melds = [0, 1, 2, 3].map((seat) =>
    Array.isArray(gs.melds?.[seat]) ? gs.melds[seat].map(cloneMeld) : [],
  );
  const rivers = [0, 1, 2, 3].map((seat) =>
    Array.isArray(gs.rivers?.[seat]) ? gs.rivers[seat].map(cloneTile) : [],
  );
  const scores = Array.isArray(gs.scores) && gs.scores.length === 4 ? gs.scores.map(Number) : [100, 100, 100, 100];
  const voidSuits = [0, 1, 2, 3].map((seat) => gs.voidSuits?.[seat] ?? null);
  const huRecords = Array.isArray(gs.huRecords) ? gs.huRecords.map(cloneHuRecord) : [];

  return {
    phase: gs.phase ?? 'READY',
    gameMode: gs.gameMode ?? 'full',
    countRule: gs.countRule ?? 'sum',
    dealerSeat: gs.dealerSeat ?? 0,
    turnSeat: gs.turnSeat ?? 0,
    dice: {
      d1: gs.dice?.d1 ?? 1,
      d2: gs.dice?.d2 ?? 1,
    },
    opening: cloneOpening(gs.opening),
    breakPoint: cloneBreakPoint(gs.breakPoint),
    scores,
    hands,
    melds,
    rivers,
    voidSuits,
    huRecords,
    wallStacks,
    wallStartGlobalIndex,
    wallTotalDrawn,
    drawnTileId: gs.drawnTileId ?? null,
    pendingKongDraw: Boolean(gs.pendingKongDraw),
    lastActionWasKong: Boolean(gs.lastActionWasKong),
    lastDiscard: cloneLastDiscard(gs.lastDiscard),
    pendingClaim: clonePendingClaim(gs.pendingClaim),
    taxRefund: Boolean(gs.taxRefund),
    callTransfer: Boolean(gs.callTransfer),
    kongPayouts: Array.isArray(gs.kongPayouts) ? deepClonePlain(gs.kongPayouts) : [],
    remainingWall: countRemainingInStacks(wallStacks),
  };
}

/**
 * 从快照重建牌墙墩数组与 wallState（精确保留 topTaken / bottomTaken / totalDrawn）
 */
export function restoreWallStateFromSnapshot(snapshot) {
  const wallStacks = Array.isArray(snapshot?.wallStacks) ? snapshot.wallStacks.map(cloneWallStack) : [];
  const startIdx = typeof snapshot?.wallStartGlobalIndex === 'number' ? snapshot.wallStartGlobalIndex : 0;
  const wallState = createWallState(wallStacks, startIdx);
  wallState.totalDrawn =
    typeof snapshot?.wallTotalDrawn === 'number' ? snapshot.wallTotalDrawn : countTakenInStacks(wallStacks);
  return { wallStacks, wallState };
}

// ---------- 2. 完整单局轨迹记录器 ----------

export class EpisodeRecorder {
  constructor({
    seedStr = '',
    seedInt = 0,
    dealerSeat = 0,
    countRule = 'sum',
    gameMode = 'full',
    coachMode = 'coach',
    styleProfile = null,
  } = {}) {
    this.startedAt = Date.now();
    this.id = `ep-${this.startedAt}-${seedStr || '0'}`;
    this.createdAt = new Date(this.startedAt).toISOString();
    this.seedStr = seedStr;
    this.seedInt = Number(seedInt) || 0;
    this.dealerSeat = dealerSeat;
    this.countRule = countRule;
    this.gameMode = gameMode;
    this.coachMode = coachMode;
    this.styleProfile = normalizeStyleProfile(styleProfile);
    this.steps = [];
    this.turnCounter = 0;
    this._lastDrawSeat = null;
  }

  restoreRecordedSteps(steps = [], turnCounter = 0) {
    if (!Array.isArray(steps) || steps.length === 0) return;
    this.steps = [];
    for (const raw of steps) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      this.steps.push({
        stepIndex: this.steps.length,
        turnNumber: Number.isInteger(raw.turnNumber) && raw.turnNumber >= 0 ? raw.turnNumber : 0,
        type: String(raw.type || 'EVENT'),
        actorSeat: Number.isInteger(raw.actorSeat) ? raw.actorSeat : 0,
        label: String(raw.label || ''),
        detail: String(raw.detail || ''),
        tile: raw.tile ? cloneTile(raw.tile) : null,
        timestampMs: Number.isFinite(raw.timestampMs) && raw.timestampMs >= 0 ? raw.timestampMs : 0,
        beforeSnapshot: raw.beforeSnapshot ? deepClonePlain(raw.beforeSnapshot) : null,
        afterSnapshot: raw.afterSnapshot ? deepClonePlain(raw.afterSnapshot) : null,
        decisionEval: raw.decisionEval ? deepClonePlain(raw.decisionEval) : null,
      });
    }
    const maxStepTurn = this.steps.reduce((m, s) => Math.max(m, s.turnNumber || 0), 0);
    this.turnCounter = Math.max(
      Number.isInteger(turnCounter) && turnCounter >= 0 ? turnCounter : 0,
      maxStepTurn,
    );
    this._lastDrawSeat = null;
  }

  recordStep({
    type,
    actorSeat = 0,
    label = '',
    detail = '',
    tile = null,
    beforeSnapshot = null,
    afterSnapshot = null,
    decisionEval = null,
  }) {
    const normalizedType = String(type || 'EVENT');

    // 在摸牌/出牌轮次切换时合理递增 turnCounter（发牌/定缺等准备期保持 0）
    if (normalizedType === 'DRAW' || normalizedType === 'AI_DRAW') {
      this.turnCounter += 1;
      this._lastDrawSeat = actorSeat;
    } else if (normalizedType === 'DISCARD' || normalizedType === 'AI_DISCARD') {
      if (this.turnCounter === 0 || this._lastDrawSeat !== actorSeat) {
        this.turnCounter += 1;
      }
      this._lastDrawSeat = null;
    }

    const step = {
      stepIndex: this.steps.length,
      turnNumber: this.turnCounter,
      type: normalizedType,
      actorSeat,
      label,
      detail,
      tile: tile ? cloneTile(tile) : null,
      timestampMs: Math.max(0, Date.now() - this.startedAt),
      beforeSnapshot: beforeSnapshot ?? null,
      afterSnapshot: afterSnapshot ?? null,
      decisionEval: decisionEval ? deepClonePlain(decisionEval) : null,
    };

    this.steps.push(step);
    return step;
  }

  finalize({
    headline = '',
    finalScores = null,
    huRecords = null,
    roundMetrics = null,
    evalSummary = null,
    styleProfile = undefined,
  } = {}) {
    const lastAfter = this.steps.length > 0 ? this.steps[this.steps.length - 1].afterSnapshot : null;
    const resolvedScores = Array.isArray(finalScores)
      ? finalScores.map(Number)
      : Array.isArray(lastAfter?.scores)
        ? lastAfter.scores.map(Number)
        : [100, 100, 100, 100];
    const resolvedHu = Array.isArray(huRecords)
      ? huRecords.map(cloneHuRecord)
      : Array.isArray(lastAfter?.huRecords)
        ? lastAfter.huRecords.map(cloneHuRecord)
        : [];
    const resolvedStyle =
      styleProfile !== undefined ? normalizeStyleProfile(styleProfile) : deepClonePlain(this.styleProfile);

    return {
      id: this.id,
      createdAt: this.createdAt,
      durationMs: Math.max(0, Date.now() - this.startedAt),
      seedStr: this.seedStr,
      seedInt: this.seedInt,
      dealerSeat: this.dealerSeat,
      countRule: this.countRule,
      gameMode: this.gameMode,
      coachMode: this.coachMode,
      styleProfile: resolvedStyle,
      steps: this.steps,
      headline,
      finalScores: resolvedScores,
      huRecords: resolvedHu,
      roundMetrics: roundMetrics ? deepClonePlain(roundMetrics) : {},
      evalSummary: evalSummary ? deepClonePlain(evalSummary) : null,
    };
  }
}

// ---------- 3. 历史牌局 localStorage 持久化 ----------

function compactAndNormalizeSteps(steps) {
  if (!Array.isArray(steps)) return [];
  const compacted = [];
  for (const st of steps) {
    if (st && typeof st === 'object' && !Array.isArray(st)) {
      compacted.push({ ...st, stepIndex: compacted.length });
    }
  }
  return compacted;
}

function stripEpisodeSnapshots(episode, keepBranchableBefore = false) {
  const validSteps = compactAndNormalizeSteps(episode.steps);
  const steps = validSteps.map((st, idx) => {
    const isEdge = idx === 0 || idx === validSteps.length - 1;
    const keepBefore =
      keepBranchableBefore && (isEdge || (st.actorSeat === 0 && BRANCHABLE_STEP_TYPES.has(st.type)));
    return {
      ...st,
      stepIndex: idx,
      beforeSnapshot: keepBefore ? st.beforeSnapshot : null,
      afterSnapshot: isEdge && keepBranchableBefore ? st.afterSnapshot : null,
    };
  });
  return {
    ...episode,
    snapshotsTrimmed: true,
    steps,
  };
}

function tryPersistHistory(list) {
  if (typeof localStorage === 'undefined') return false;
  try {
    localStorage.setItem(EPISODE_HISTORY_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function loadEpisodeHistory() {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(EPISODE_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const clean = [];
    for (const ep of parsed) {
      if (!ep || typeof ep !== 'object' || Array.isArray(ep) || !Array.isArray(ep.steps)) continue;
      const steps = compactAndNormalizeSteps(ep.steps);
      clean.push({ ...ep, steps });
    }
    return clean;
  } catch {
    return [];
  }
}

export function clearEpisodeHistory() {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(EPISODE_HISTORY_KEY);
  } catch {
    // 忽略隐私模式异常
  }
}

/**
 * 保存完整牌局至本地历史（最多保留最近 10 局；触发配额上限时优先保最新 5 局完整快照，优雅降级裁剪旧局）
 */
export function saveEpisodeToHistory(episode) {
  if (!episode || typeof episode !== 'object' || Array.isArray(episode) || typeof localStorage === 'undefined') {
    return false;
  }

  const resolvedId = episode.id || `ep-${episode.seedStr || 'LOCAL'}-${episode.createdAt || 0}`;
  const cleanSteps = compactAndNormalizeSteps(episode.steps);
  const normalizedEpisode = {
    ...episode,
    id: resolvedId,
    steps: cleanSteps,
  };

  const existing = loadEpisodeHistory().filter((item) => item.id !== resolvedId);
  let list = [normalizedEpisode, ...existing].slice(0, MAX_HISTORY_EPISODES);

  // 第 1 档：全量保存
  if (tryPersistHistory(list)) return true;

  // 第 2 档：保持最新 5 局完整，第 6-10 局剥离大体积快照（保留轨迹摘要与评分）
  list = list.map((ep, idx) => (idx < FULL_SNAPSHOT_KEEP ? ep : stripEpisodeSnapshots(ep, false)));
  if (tryPersistHistory(list)) return true;

  // 第 3 档：逐个移除第 5 局之后的归档旧局，尽量保最新 5 局完整
  while (list.length > FULL_SNAPSHOT_KEEP) {
    list.pop();
    if (tryPersistHistory(list)) return true;
  }

  // 第 4 档：若最新 5 局全量仍超配额，对第 2-5 局仅保留可分叉步骤的 beforeSnapshot
  list = list.map((ep, idx) => (idx === 0 ? ep : stripEpisodeSnapshots(ep, true)));
  if (tryPersistHistory(list)) return true;

  // 第 5 档：继续裁剪旧局直至至少保存最新 1 局
  while (list.length > 1) {
    list.pop();
    if (tryPersistHistory(list)) return true;
  }

  // 第 6 档：极端配额兜底——对最新 1 局也仅保留关键分叉快照
  list[0] = stripEpisodeSnapshots(list[0], true);
  if (tryPersistHistory(list)) return true;

  list[0] = stripEpisodeSnapshots(list[0], false);
  return tryPersistHistory(list);
}

// ---------- 4. 本地四川向听数、可见牌统计与轻量 EV 策略 ----------

function computeVisibleTileCounts(stateObj, viewerSeat = 0) {
  const counts = new Map();
  const bump = (t) => {
    if (!isValidTileObj(t)) return;
    const c = t.code || tileCode(t.suit, t.rank);
    counts.set(c, (counts.get(c) || 0) + 1);
  };

  if (Array.isArray(stateObj?.hands?.[viewerSeat])) {
    for (const t of stateObj.hands[viewerSeat]) bump(t);
  }
  for (let s = 0; s < 4; s++) {
    if (Array.isArray(stateObj?.rivers?.[s])) {
      for (const t of stateObj.rivers[s]) bump(t);
    }
    if (Array.isArray(stateObj?.melds?.[s])) {
      for (const m of stateObj.melds[s]) {
        if (!m || typeof m !== 'object') continue;
        if (m.type === 'concealed_kong' && s !== viewerSeat) continue;
        for (const t of m.tiles || []) bump(t);
      }
    }
    // 已胡对手的亮牌也属桌面可见牌
    if (s !== viewerSeat && Array.isArray(stateObj?.huRecords) && stateObj.huRecords.some((r) => r?.seat === s)) {
      for (const t of stateObj?.hands?.[s] || []) bump(t);
    }
  }
  return counts;
}

function computeSafetyScore(tile, stateObj, viewerSeat = 0) {
  if (!tile) return 50;
  let score = 50;
  const code = tile.code || tileCode(tile.suit, tile.rank);

  // 桌面已见张数（越多越安全）
  let riverCopies = 0;
  let recentSafe = false;
  for (let s = 0; s < 4; s++) {
    const river = stateObj.rivers?.[s] || [];
    for (let i = 0; i < river.length; i++) {
      if (river[i].code === code) {
        riverCopies++;
        if (s !== viewerSeat && i >= river.length - 2) recentSafe = true;
      }
    }
    for (const m of stateObj.melds?.[s] || []) {
      if (m.type === 'concealed_kong' && s !== viewerSeat) continue;
      for (const mt of m.tiles || []) {
        if (mt.code === code) riverCopies++;
      }
    }
  }

  score += Math.min(30, riverCopies * 10);
  if (recentSafe) score += 14;

  // 四川血战关键防守信号：如果未胡对手的定缺正是该花色，绝不会点该对手的炮
  for (let s = 0; s < 4; s++) {
    if (s === viewerSeat) continue;
    if (stateObj.huRecords?.some((r) => r.seat === s)) continue;
    if (stateObj.voidSuits?.[s] === tile.suit) score += 12;
  }

  // 幺九边张相对中张更安全
  if (tile.rank === 1 || tile.rank === 9) score += 8;
  else if (tile.rank === 2 || tile.rank === 8) score += 3;
  else if (tile.rank >= 4 && tile.rank <= 6) score -= 6;

  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * 复用 evaluator.js 的统一四川麻将精确向听计算（含 5 张同牌幻影防线与缺门加法下界）
 */
function computeLocalShanten(handTiles, melds = [], voidSuit = null) {
  return computeShanten(handTiles, melds, voidSuit).shanten;
}

/**
 * 计算某 3k+1 手牌的实时有效进张数（降低向听或直接和牌的可见剩余总张数）
 */
function computeLiveAcceptance(handAfterDiscard, melds, voidSuit, visibleCounts, shantenAfter) {
  if (voidSuit && handAfterDiscard.some((t) => t.suit === voidSuit)) {
    return { totalAcceptance: 0, waitCount: 0, maxWaitMult: 0 };
  }

  if (shantenAfter === 0) {
    const waits = findWaitingTiles(handAfterDiscard, melds, voidSuit);
    let total = 0;
    let maxMult = 0;
    for (const w of waits) {
      const left = Math.max(0, 4 - (visibleCounts.get(w.code) || 0));
      total += left;
      if (w.multiplier > maxMult) maxMult = w.multiplier;
    }
    return { totalAcceptance: total, waitCount: waits.length, maxWaitMult: maxMult };
  }

  let total = 0;
  for (const suit of SUITS) {
    if (suit === voidSuit) continue;
    for (let rank = 1; rank <= 9; rank++) {
      const code = tileCode(suit, rank);
      const left = Math.max(0, 4 - (visibleCounts.get(code) || 0));
      if (left <= 0) continue;
      const nextSh = computeLocalShanten([...handAfterDiscard, { suit, rank, code }], melds, voidSuit);
      if (nextSh < shantenAfter) total += left;
    }
  }
  return { totalAcceptance: total, waitCount: 0, maxWaitMult: 0 };
}

/**
 * 计算正宗四川大番潜质分（仅清一色 / 对对胡 / 暗七对·龙七对 / 带根）
 */
function computeSichuanBigHandPotential(remaining, melds, voidSuit) {
  const nonVoid = remaining.filter((t) => !voidSuit || t.suit !== voidSuit);
  const allNonVoid = [
    ...nonVoid,
    ...melds.flatMap((m) => (m.tiles || []).filter((t) => !voidSuit || t.suit !== voidSuit)),
  ];
  if (allNonVoid.length === 0) return { score: 0, flushRatio: 0, pairs: 0, triplets: 0 };

  const suitCounts = { wan: 0, tiao: 0, tong: 0 };
  const codeCountsHand = new Map();
  const codeCountsAll = new Map();
  for (const t of allNonVoid) {
    suitCounts[t.suit]++;
    codeCountsAll.set(t.code, (codeCountsAll.get(t.code) || 0) + 1);
  }
  for (const t of nonVoid) {
    codeCountsHand.set(t.code, (codeCountsHand.get(t.code) || 0) + 1);
  }

  const meldSuits = new Set(melds.flatMap((m) => (m.tiles || []).map((t) => t.suit)));
  const maxSuitCnt = Math.max(suitCounts.wan, suitCounts.tiao, suitCounts.tong);
  const flushRatio = meldSuits.size <= 1 ? maxSuitCnt / allNonVoid.length : 0;

  let pairs = 0;
  let triplets = 0;
  let dragons = 0;
  for (const c of codeCountsHand.values()) {
    if (c === 4) {
      pairs += 2;
      dragons += 1;
      triplets += 1;
    } else if (c === 3) {
      triplets += 1;
      pairs += 1;
    } else if (c === 2) {
      pairs += 1;
    }
  }
  let genCount = 0;
  for (const c of codeCountsAll.values()) {
    if (c === 4) genCount++;
  }

  let score = 0;
  // 清一色潜质
  if (meldSuits.size <= 1) {
    if (flushRatio >= 0.99 && allNonVoid.length >= 6) score += 34;
    else if (flushRatio >= 0.84 && maxSuitCnt >= 9) score += 24;
    else if (flushRatio >= 0.72 && maxSuitCnt >= 8) score += 13;
  }
  // 暗七对 / 龙七对潜质
  if (melds.length === 0) {
    if (pairs >= 6) score += 30 + dragons * 10;
    else if (pairs === 5) score += 20 + dragons * 8;
    else if (pairs === 4) score += 10 + dragons * 5;
  }
  // 对对胡 / 金钩钓潜质
  const pongProgress = melds.length + triplets;
  if (pongProgress >= 3) score += 22;
  else if (pongProgress >= 2 && pairs >= 3) score += 14;
  else if (triplets + pairs >= 4 && melds.length >= 1) score += 9;
  // 根（4 张同牌）
  score += genCount * 7;

  return { score, flushRatio, pairs, triplets };
}

function computeLocalDiscardEval(hand, melds, voidSuit, tile, stateObj, visibleCounts, styleProfile = null) {
  const remaining = [];
  let removed = false;
  for (const t of hand) {
    if (!removed && (t.id === tile.id || (!tile.id && t.code === tile.code))) {
      removed = true;
      continue;
    }
    remaining.push(t);
  }
  if (!removed) {
    const idx = hand.findIndex((t) => t.code === tile.code);
    if (idx !== -1) remaining.splice(idx, 1);
  }

  const shantenAfter = computeLocalShanten(remaining, melds, voidSuit);
  const { totalAcceptance, maxWaitMult } = computeLiveAcceptance(
    remaining,
    melds,
    voidSuit,
    visibleCounts,
    shantenAfter,
  );
  const safetyScore = computeSafetyScore(tile, stateObj, 0);

  const w = getStyleWeights(styleProfile);
  const speedScale = 0.55 + (w.speed / 100) * 0.9;
  const bigScale = 0.35 + (w.bigHand / 100) * 1.45;
  const safeScale = 0.4 + (w.safety / 100) * 1.1;

  // 番型潜力加权（仅正宗四川番型：清一色 / 对对胡 / 暗七对·龙七对 / 根）
  const bigPot = computeSichuanBigHandPotential(remaining, melds, voidSuit);
  let fanBonus = bigPot.score * 0.65 * bigScale;
  if (shantenAfter === 0 && maxWaitMult > 1) {
    fanBonus += Math.min(34, Math.log2(maxWaitMult) * 9 * bigScale);
  }

  const score = Math.round(
    (8 - shantenAfter) * 26 * speedScale +
      totalAcceptance * 2.2 * speedScale +
      safetyScore * 0.24 * safeScale +
      fanBonus,
  );

  return {
    score,
    shantenAfter,
    totalAcceptance,
    safetyScore,
  };
}

/**
 * 调用 evaluator.js 的 analyzeDiscardCandidates（精准传入血战上下文与个人牌风），失败时退回本地精确计算
 */
function tryGetEvaluatorDiscardCandidates(hand, melds, voidSuit, visibleCounts, stateObj, styleProfile = null) {
  if (typeof analyzeDiscardCandidates !== 'function') return null;

  const optsObj = {
    handTiles: hand,
    melds,
    voidSuit,
    visibleCounts,
    remainingWall: stateObj.wallState ? getRemainingWallCount(stateObj.wallState) : stateObj.remainingWall ?? 0,
    rivers: stateObj.rivers || [[], [], [], []],
    opponentMelds: [stateObj.melds?.[1] || [], stateObj.melds?.[2] || [], stateObj.melds?.[3] || []],
    opponentVoids: [stateObj.voidSuits?.[1] ?? null, stateObj.voidSuits?.[2] ?? null, stateObj.voidSuits?.[3] ?? null],
    turnNumber: Math.max(1, (stateObj.rivers?.[0]?.length || 0) + 1),
    ...(styleProfile ? { styleProfile } : {}),
  };

  const hasVoid = Boolean(voidSuit && hand.some((t) => t.suit === voidSuit));
  const handCodes = new Set(hand.map((t) => t.code));

  try {
    const res = analyzeDiscardCandidates(optsObj);
    const list = Array.isArray(res) ? res : Array.isArray(res?.candidates) ? res.candidates : null;
    if (!list || list.length === 0) return null;

    const normalized = [];
    for (const c of list) {
      const code = c?.code || c?.tile?.code || c?.tileCode;
      if (!code || !handCodes.has(code)) continue;
      const suit = parseTileCode(code).suit;
      if (hasVoid && suit !== voidSuit) continue;
      normalized.push({
        code,
        tileId: c.tileId || c.tile?.id || null,
        score: Number(c.compositeScore ?? c.score ?? c.totalScore ?? c.evScore ?? 0),
        shantenAfter: Number(c.shantenAfter ?? c.shanten ?? 0),
        totalAcceptance: Number(c.totalAcceptance ?? c.acceptance ?? c.ukeire ?? 0),
        safetyScore: Number(c.safetyScore ?? c.safety ?? 50),
      });
    }
    if (normalized.length > 0) {
      normalized.sort((a, b) => b.score - a.score);
      return normalized;
    }
  } catch {
    // 退回本地计算
  }
  return null;
}

/**
 * 强 EV 选牌策略（用于精确牌山推演中的 Seat 0 后续决策，严格贴合 styleProfile 牌风）
 */
function chooseStrongSeat0Discard(sim, styleProfile = null) {
  const hand = sim.hands[0];
  const melds = sim.melds[0];
  const voidSuit = sim.voidSuits[0];
  if (!hand || hand.length === 0) return 0;

  // 1. 血战硬规则：有缺门先打缺门（结合牌风与安全度）
  const voidIndices = [];
  for (let i = 0; i < hand.length; i++) {
    if (voidSuit && hand[i].suit === voidSuit) voidIndices.push(i);
  }
  if (voidIndices.length > 0) {
    const w = getStyleWeights(styleProfile);
    const safeWeight = 0.5 + (w.safety / 100) * 0.9;
    let bestIdx = voidIndices[0];
    let bestScore = -Infinity;
    for (const idx of voidIndices) {
      const s = computeSafetyScore(hand[idx], sim, 0) * safeWeight + Math.abs(hand[idx].rank - 5) * 2;
      if (s > bestScore) {
        bestScore = s;
        bestIdx = idx;
      }
    }
    return bestIdx;
  }

  const visibleCounts = computeVisibleTileCounts(sim, 0);

  // 2. 优先使用 evaluator.js 的牌风感知候选评估结果
  const evalList = tryGetEvaluatorDiscardCandidates(hand, melds, voidSuit, visibleCounts, sim, styleProfile);
  if (evalList && evalList.length > 0) {
    const best = evalList[0];
    const idx = best.tileId
      ? hand.findIndex((t) => t.id === best.tileId)
      : hand.findIndex((t) => t.code === best.code);
    if (idx !== -1) return idx;
  }

  // 3. 本地精确向听 + 实时进张 + 牌风加权（速度 / 大牌 / 安全）
  const seenCodes = new Set();
  let bestIdx = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < hand.length; i++) {
    const t = hand[i];
    if (seenCodes.has(t.code)) continue;
    seenCodes.add(t.code);
    const ev = computeLocalDiscardEval(hand, melds, voidSuit, t, sim, visibleCounts, styleProfile);
    if (ev.score > bestScore) {
      bestScore = ev.score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * 极速牌风感知选牌策略（用于蒙特卡洛 40 局并行推演，兼顾牌风差异与 <200ms 延迟）
 */
function chooseFastEvSeat0Discard(sim, styleProfile = null) {
  const hand = sim.hands[0];
  const melds = sim.melds[0];
  const voidSuit = sim.voidSuits[0];
  if (!hand || hand.length === 0) return 0;

  const w = getStyleWeights(styleProfile);
  const bigMode = isBigHandStyle(styleProfile);
  const speedFocus = w.speed / 100;
  const bigFocus = w.bigHand / 100;
  const safeFocus = w.safety / 100;
  const remainingWall = getRemainingWallCount(sim.wallState);

  // 1. 缺门必先打
  const voidIndices = [];
  for (let i = 0; i < hand.length; i++) {
    if (voidSuit && hand[i].suit === voidSuit) voidIndices.push(i);
  }
  if (voidIndices.length > 0) {
    let bestIdx = voidIndices[0];
    let bestScore = -Infinity;
    for (const idx of voidIndices) {
      const s =
        safeFocus >= 0.7 || remainingWall < 28
          ? computeSafetyScore(hand[idx], sim, 0) + Math.abs(hand[idx].rank - 5) * 1.5
          : Math.abs(hand[idx].rank - 5) * 4 + computeSafetyScore(hand[idx], sim, 0) * 0.2;
      if (s > bestScore) {
        bestScore = s;
        bestIdx = idx;
      }
    }
    return bestIdx;
  }

  // 2. 枚举不同牌码：先检查能否直接听牌，按牌风权衡活叫宽度、大番倍率与出牌安全度
  const visibleCounts = computeVisibleTileCounts(sim, 0);
  const seenCodes = new Set();
  let bestWaitIdx = -1;
  let bestWaitScore = -Infinity;
  let bestWaitMaxFan = 0;

  for (let i = 0; i < hand.length; i++) {
    const code = hand[i].code;
    if (seenCodes.has(code)) continue;
    seenCodes.add(code);
    const remaining = hand.filter((_, idx) => idx !== i);
    const waits = findWaitingTiles(remaining, melds, voidSuit);
    if (waits.length > 0) {
      let waitScore = 0;
      let maxFan = 0;
      for (const wt of waits) {
        const left = Math.max(0, 4 - (visibleCounts.get(wt.code) || 0));
        if (wt.fan > maxFan) maxFan = wt.fan;
        const multWeight = wt.multiplier * (2 + 12 * bigFocus) + wt.fan * 12 * bigFocus;
        waitScore += left * (12 * speedFocus + multWeight) + (0.5 + wt.fan * bigFocus);
      }
      waitScore += computeSafetyScore(hand[i], sim, 0) * 0.25 * safeFocus;
      if (waitScore > bestWaitScore) {
        bestWaitScore = waitScore;
        bestWaitIdx = i;
        bestWaitMaxFan = maxFan;
      }
    }
  }

  // 极致大牌流特例：早中盘若仅有 0 番平胡听口，而拆一手仍能 1 向听冲清一色/七对/对对胡，则继续冲大牌
  let allowSkipBarePingHu = false;
  if (bestWaitIdx !== -1 && bigMode && w.shantenTolerance >= 1 && bestWaitMaxFan === 0 && remainingWall >= 22) {
    allowSkipBarePingHu = true;
  }
  if (bestWaitIdx !== -1 && !allowSkipBarePingHu) return bestWaitIdx;

  // 3. 未听牌（或极致大牌流冲大番）：微秒级向听 + 牌风三轴（速度 / 正宗四川大番潜质 / 安全）综合排序
  const candidates = [];
  let minShanten = 99;
  seenCodes.clear();
  for (let i = 0; i < hand.length; i++) {
    const code = hand[i].code;
    if (seenCodes.has(code)) continue;
    seenCodes.add(code);
    const remaining = hand.filter((_, idx) => idx !== i);
    const sh = computeLocalShanten(remaining, melds, voidSuit);
    if (sh < minShanten) minShanten = sh;
    candidates.push({ idx: i, tile: hand[i], remaining, sh });
  }

  const maxAllowedSh = minShanten + (bigMode && remainingWall >= 20 ? w.shantenTolerance : 0);
  const lateSafeBoost = remainingWall < 24 ? 1.5 : 1.0;

  let bestIdx = bestWaitIdx !== -1 ? bestWaitIdx : candidates[0]?.idx ?? 0;
  let bestScore = -Infinity;
  let foundStrongBigAlternative = false;

  for (const c of candidates) {
    if (c.sh > maxAllowedSh) continue;
    const bigPot = computeSichuanBigHandPotential(c.remaining, melds, voidSuit);
    if (allowSkipBarePingHu && c.sh <= 1 && bigPot.score >= 24) {
      foundStrongBigAlternative = true;
    }
    const safe = computeSafetyScore(c.tile, sim, 0);
    const shScore = (8 - c.sh) * (24 * speedFocus + 8);
    const bigScore = bigPot.score * (0.25 + 1.45 * bigFocus);
    const safeScore = safe * 0.35 * safeFocus * lateSafeBoost;
    const edgeBias = (c.tile.rank === 1 || c.tile.rank === 9 ? 2.5 : 0) * speedFocus;
    const total = shScore + bigScore + safeScore + edgeBias;
    if (total > bestScore) {
      bestScore = total;
      bestIdx = c.idx;
    }
  }

  if (allowSkipBarePingHu && !foundStrongBigAlternative && bestWaitIdx !== -1) {
    return bestWaitIdx;
  }
  return bestIdx;
}

// ---------- 5. 分叉动作枚举（getAlternativeActionsForStep） ----------

function extractActualVoidSuit(step) {
  if (step.afterSnapshot?.voidSuits?.[0]) return step.afterSnapshot.voidSuits[0];
  const ev = step.decisionEval;
  if (ev?.chosenVoid) return ev.chosenVoid;
  if (ev?.chosenSuit) return ev.chosenSuit;
  if (ev?.actualSuit) return ev.actualSuit;
  if (typeof ev?.chosen === 'string' && SUITS.includes(ev.chosen)) return ev.chosen;
  const text = `${step.label || ''} ${step.detail || ''}`;
  for (const s of SUITS) {
    if (text.includes(SUIT_META[s].name)) return s;
  }
  return null;
}

function extractActualDiscard(step) {
  if (isValidTileObj(step?.tile)) {
    const code = step.tile.code || tileCode(step.tile.suit, step.tile.rank);
    return { tileId: step.tile.id || null, code };
  }
  const ev = step?.decisionEval;
  if (ev?.chosenCode || ev?.actualCode) {
    return { tileId: ev.chosenTileId || ev.actualTileId || null, code: ev.chosenCode || ev.actualCode };
  }
  const beforeRiverLen = sanitizeTiles(step?.beforeSnapshot?.rivers?.[0]).length;
  const afterRiver = sanitizeTiles(step?.afterSnapshot?.rivers?.[0]);
  if (afterRiver.length > beforeRiverLen) {
    const last = afterRiver[afterRiver.length - 1];
    return { tileId: last.id || null, code: last.code };
  }
  // 对比手牌差集
  const beforeHand = sanitizeTiles(step?.beforeSnapshot?.hands?.[0]);
  const afterIds = new Set(sanitizeTiles(step?.afterSnapshot?.hands?.[0]).map((t) => t.id));
  const diff = beforeHand.find((t) => t.id && !afterIds.has(t.id));
  if (diff) return { tileId: diff.id, code: diff.code };
  return { tileId: null, code: null };
}

function extractActualClaim(step) {
  const ev = step.decisionEval;
  if (ev?.chosenAction) return ev.chosenAction;
  if (ev?.actualAction) return ev.actualAction;
  if (typeof ev?.chosen === 'string') return ev.chosen;

  const before = step.beforeSnapshot;
  const after = step.afterSnapshot;
  if (before && after) {
    const wonBefore = before.huRecords?.some((r) => r.seat === 0);
    const wonAfter = after.huRecords?.some((r) => r.seat === 0);
    if (!wonBefore && wonAfter) return 'hu';
    const meldsBefore = before.melds?.[0]?.length || 0;
    const meldsAfter = after.melds?.[0]?.length || 0;
    if (meldsAfter > meldsBefore) {
      const added = after.melds[0][meldsAfter - 1];
      return added?.type === 'pong' ? 'pong' : 'kong';
    }
    return 'pass';
  }

  const label = step.label || '';
  if (label.includes('胡')) return 'hu';
  if (label.includes('杠')) return 'kong';
  if (label.includes('碰')) return 'pong';
  return 'pass';
}

function extractActualSelfAction(step) {
  const ev = step.decisionEval;
  if (ev?.chosenAction || ev?.actualAction) {
    const rawAct = ev.chosenAction || ev.actualAction;
    return {
      action: rawAct === 'discard' || rawAct === 'pass' ? 'skip' : rawAct,
      code: ev.chosenCode || ev.actualCode || step.tile?.code || null,
    };
  }

  const before = step.beforeSnapshot;
  const after = step.afterSnapshot;
  if (before && after) {
    const wonBefore = before.huRecords?.some((r) => r.seat === 0);
    const wonAfter = after.huRecords?.some((r) => r.seat === 0);
    if (!wonBefore && wonAfter) return { action: 'hu', code: null };

    const bMelds = before.melds?.[0] || [];
    const aMelds = after.melds?.[0] || [];
    if (aMelds.length > bMelds.length) {
      const added = aMelds[aMelds.length - 1];
      if (added?.type === 'concealed_kong') {
        return { action: 'concealed_kong', code: added.tiles?.[0]?.code || null };
      }
    }
    for (let i = 0; i < Math.min(bMelds.length, aMelds.length); i++) {
      if (bMelds[i].type === 'pong' && aMelds[i].type === 'kong') {
        return { action: 'add_kong', code: aMelds[i].tiles?.[0]?.code || null };
      }
    }
  }

  const label = step.label || '';
  if (label.includes('自摸') || label.includes('胡')) return { action: 'hu', code: null };
  if (label.includes('暗杠')) return { action: 'concealed_kong', code: step.tile?.code || null };
  if (label.includes('补杠')) return { action: 'add_kong', code: step.tile?.code || null };
  return { action: 'skip', code: null };
}

function computeVoidSuitPower(hand, suit) {
  const tiles = hand.filter((t) => t.suit === suit);
  const ranks = tiles.map((t) => t.rank).sort((a, b) => a - b);
  let power = tiles.length * 10;
  for (let i = 1; i < ranks.length; i++) {
    const diff = ranks[i] - ranks[i - 1];
    if (diff === 0) power += 5;
    else if (diff === 1) power += 4;
    else if (diff === 2) power += 2;
  }
  return { count: tiles.length, power };
}

/**
 * 枚举指定步骤中玩家（0 号位）所有合法的可分叉替代动作
 */
export function getAlternativeActionsForStep(episode, stepIndex, styleProfile = null) {
  if (
    !episode ||
    typeof episode !== 'object' ||
    !Array.isArray(episode.steps) ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    stepIndex >= episode.steps.length
  ) {
    return [];
  }
  const step = episode.steps[stepIndex];
  if (
    !step ||
    typeof step !== 'object' ||
    !step.beforeSnapshot ||
    typeof step.beforeSnapshot !== 'object' ||
    step.actorSeat !== 0
  ) {
    return [];
  }
  if (!BRANCHABLE_STEP_TYPES.has(step.type)) return [];

  const before = step.beforeSnapshot;
  const ev = step.decisionEval || null;
  const activeStyle = normalizeStyleProfile(styleProfile) || normalizeStyleProfile(episode.styleProfile);

  // 0. 四川换三张分叉（各合法花色最优 3 张 + 玩家实选）
  if (step.type === 'SWAP_THREE') {
    const hand = sanitizeTiles(before.hands?.[0]);
    if (hand.length < 3) return [];
    const actualIds = Array.isArray(ev?.chosenIds) ? ev.chosenIds : [];
    const actualIdSet = new Set(actualIds);
    const evalOpts = Array.isArray(ev?.options) ? ev.options : [];
    const suitChoices = evaluateSwapSuitChoices(hand);

    const byIdsKey = new Map();
    const pushSwapOpt = (suit, tileIds, tiles, score, reason = '') => {
      if (!Array.isArray(tileIds) || tileIds.length !== 3) return;
      const validTiles = tileIds.map((id) => hand.find((t) => t.id === id)).filter(Boolean);
      if (validTiles.length !== 3) return;
      const key = tileIds.slice().sort().join(',');
      if (byIdsKey.has(key)) return;
      const isActual = actualIds.length === 3 && tileIds.every((id) => actualIdSet.has(id));
      const names = validTiles.map(tileShortLabel).join('·');
      byIdsKey.set(key, {
        id: `swap-${suit}-${validTiles.map((t) => t.rank).join('')}`,
        type: 'swap_three',
        suit,
        tileIds: validTiles.map((t) => t.id),
        label: `改换：3张${SUIT_META[suit].name}（${names}）`,
        isActual,
        evalPreview: {
          score: Number.isFinite(score) ? score : 80,
          reason,
        },
      });
    };

    for (const opt of evalOpts) {
      pushSwapOpt(opt.suit, opt.tileIds, opt.tiles, opt.score, opt.reason || '');
    }
    for (const sc of suitChoices) {
      pushSwapOpt(sc.suit, sc.tileIds, sc.tiles, Math.max(20, Math.min(100, Math.round(60 + sc.rawValue))), '');
    }
    if (actualIds.length === 3) {
      const actualTiles = actualIds.map((id) => hand.find((t) => t.id === id)).filter(Boolean);
      if (actualTiles.length === 3) {
        pushSwapOpt(actualTiles[0].suit, actualIds, actualTiles, ev?.score ?? 80, '');
      }
    }

    const actions = Array.from(byIdsKey.values());
    actions.sort((a, b) => (b.evalPreview?.score ?? 0) - (a.evalPreview?.score ?? 0));
    return actions;
  }

  // 1. 定缺分叉（万 / 条 / 筒）
  if (step.type === 'PICK_VOID') {
    const actualSuit = extractActualVoidSuit(step);
    const hand = sanitizeTiles(before.hands?.[0]);
    const evalCandidates = Array.isArray(ev?.candidates)
      ? ev.candidates
      : Array.isArray(ev?.options)
        ? ev.options
        : null;

    const actions = SUITS.map((suit) => {
      const { count, power } = computeVoidSuitPower(hand, suit);
      const fromEval = evalCandidates?.find((c) => c?.suit === suit) || ev?.suitScores?.[suit] || null;
      const score =
        typeof fromEval === 'number'
          ? fromEval
          : typeof fromEval?.score === 'number'
            ? fromEval.score
            : Math.max(0, Math.round(100 - power));

      return {
        id: `void-${suit}`,
        type: 'pick_void',
        suit,
        label: `改定缺：${SUIT_META[suit].name}`,
        isActual: suit === actualSuit,
        evalPreview: {
          score,
          count,
          suitPower: power,
          ...(fromEval && typeof fromEval === 'object' ? { reason: fromEval.reason || '' } : {}),
        },
      };
    });

    actions.sort((a, b) => (b.evalPreview?.score ?? 0) - (a.evalPreview?.score ?? 0));
    return actions;
  }

  // 2. 出牌分叉（遵守四川血战定缺先打规则，按牌码去重）
  if (step.type === 'DISCARD') {
    const hand = sanitizeTiles(before.hands?.[0]);
    const melds = sanitizeMelds(before.melds?.[0]);
    const voidSuit = before.voidSuits?.[0] || null;
    if (hand.length === 0) return [];

    const hasVoid = Boolean(voidSuit && hand.some((t) => t.suit === voidSuit));
    const legalTiles = hasVoid ? hand.filter((t) => t.suit === voidSuit) : hand;
    const actual = extractActualDiscard(step);

    // 按 code 去重，若该 code 包含实际打出的那张 tileId 则优先保留该张
    const byCode = new Map();
    for (const t of legalTiles) {
      if (!byCode.has(t.code)) {
        byCode.set(t.code, t);
      } else if (actual.tileId && t.id === actual.tileId) {
        byCode.set(t.code, t);
      }
    }

    const visibleCounts = computeVisibleTileCounts(before, 0);
    const evalCandidates =
      !styleProfile && Array.isArray(ev?.candidates) && ev.candidates.length > 0
        ? ev.candidates
        : !styleProfile && Array.isArray(ev?.allCandidates) && ev.allCandidates.length > 0
          ? ev.allCandidates
          : tryGetEvaluatorDiscardCandidates(hand, melds, voidSuit, visibleCounts, before, activeStyle);

    const evalByCode = new Map();
    if (Array.isArray(evalCandidates)) {
      for (const c of evalCandidates) {
        const code = c?.code || c?.tile?.code || c?.tileCode;
        if (code && !evalByCode.has(code)) evalByCode.set(code, c);
      }
    }

    const actions = [];
    for (const tile of byCode.values()) {
      const matched = evalByCode.get(tile.code);
      const localEv = computeLocalDiscardEval(hand, melds, voidSuit, tile, before, visibleCounts, activeStyle);
      const evalPreview = {
        score:
          typeof matched?.compositeScore === 'number'
            ? matched.compositeScore
            : typeof matched?.score === 'number'
              ? matched.score
              : typeof matched?.totalScore === 'number'
                ? matched.totalScore
                : localEv.score,
        shantenAfter:
          typeof matched?.shantenAfter === 'number'
            ? matched.shantenAfter
            : typeof matched?.shanten === 'number'
              ? matched.shanten
              : localEv.shantenAfter,
        totalAcceptance:
          typeof matched?.totalAcceptance === 'number'
            ? matched.totalAcceptance
            : typeof matched?.acceptance === 'number'
              ? matched.acceptance
              : localEv.totalAcceptance,
        safetyScore:
          typeof matched?.safetyScore === 'number'
            ? matched.safetyScore
            : typeof matched?.safety === 'number'
              ? matched.safety
              : localEv.safetyScore,
      };

      actions.push({
        id: `discard-${tile.id || tile.code}`,
        type: 'discard',
        tileId: tile.id || null,
        tile: cloneTile(tile),
        code: tile.code,
        label: `改打 ${tileShortLabel(tile)}`,
        isActual: actual.code === tile.code,
        evalPreview,
      });
    }

    actions.sort((a, b) => (b.evalPreview?.score ?? 0) - (a.evalPreview?.score ?? 0));
    return actions;
  }

  // 3. 碰/明杠/胡/过 响应分叉
  if (step.type === 'CLAIM') {
    const pc = before.pendingClaim;
    if (!pc || typeof pc !== 'object' || !pc.options || typeof pc.options !== 'object') return [];
    const actualClaim = extractActualClaim(step);
    const validClaimTile = isValidTileObj(pc.tile) ? pc.tile : null;
    const tileLabel = validClaimTile ? tileShortLabel(validClaimTile) : '';
    const evalMap = new Map();
    const claimEvalList = Array.isArray(ev?.options) ? ev.options : Array.isArray(ev?.candidates) ? ev.candidates : [];
    for (const c of claimEvalList) {
      const key = c?.action || c?.claim || c?.id;
      if (key) evalMap.set(key, c);
    }

    const actions = [];
    if (pc.options.hu) {
      const m = evalMap.get('hu');
      const huObj = typeof pc.options.hu === 'object' ? pc.options.hu : {};
      const huPatterns = Array.isArray(huObj.patterns) ? [...huObj.patterns] : ['平胡'];
      const huMult = Number(huObj.multiplier) > 0 ? Number(huObj.multiplier) : 1;
      actions.push({
        id: 'claim-hu',
        type: 'claim',
        claim: 'hu',
        tile: validClaimTile ? cloneTile(validClaimTile) : null,
        label: `改选：${pc.isQiangGang ? '抢杠胡' : '胡'} ${tileLabel}（${huPatterns.join('·')} ${huMult}倍）`,
        isActual: actualClaim === 'hu',
        evalPreview: {
          score: typeof m?.score === 'number' ? m.score : 100 + huMult * 10,
          multiplier: huMult,
          patterns: huPatterns,
        },
      });
    }
    if (pc.options.kong && (before.remainingWall ?? 0) > 0) {
      const m = evalMap.get('kong');
      actions.push({
        id: 'claim-kong',
        type: 'claim',
        claim: 'kong',
        tile: validClaimTile ? cloneTile(validClaimTile) : null,
        label: `改选：明杠 ${tileLabel}`,
        isActual: actualClaim === 'kong',
        evalPreview: {
          score: typeof m?.score === 'number' ? m.score : 78,
        },
      });
    }
    if (pc.options.pong) {
      const m = evalMap.get('pong');
      actions.push({
        id: 'claim-pong',
        type: 'claim',
        claim: 'pong',
        tile: validClaimTile ? cloneTile(validClaimTile) : null,
        label: `改选：碰 ${tileLabel}`,
        isActual: actualClaim === 'pong',
        evalPreview: {
          score: typeof m?.score === 'number' ? m.score : 65,
        },
      });
    }
    const passM = evalMap.get('pass');
    actions.push({
      id: 'claim-pass',
      type: 'claim',
      claim: 'pass',
      tile: validClaimTile ? cloneTile(validClaimTile) : null,
      label: '改选：过牌',
      isActual: actualClaim === 'pass',
      evalPreview: {
        score: typeof passM?.score === 'number' ? passM.score : 50,
      },
    });
    return actions;
  }

  // 4. 自摸 / 暗杠 / 补杠 / 暂不操作 分叉
  if (step.type === 'SELF_ACTION') {
    const hand = sanitizeTiles(before.hands?.[0]);
    const melds = sanitizeMelds(before.melds?.[0]);
    const voidSuit = before.voidSuits?.[0] || null;
    const actual = extractActualSelfAction(step);
    const selfEvalOptions = Array.isArray(ev?.options) ? ev.options : [];
    const findSelfEvalScore = (act, code = null, fallback = 50) => {
      const m = selfEvalOptions.find(
        (o) =>
          o &&
          (o.action === act || (act === 'skip' && o.action === 'discard')) &&
          (!code || !o.code || o.code === code),
      );
      return typeof m?.score === 'number' ? m.score : fallback;
    };
    const actions = [];

    const winRes =
      hand.length > 0
        ? evaluateWin(hand, melds, voidSuit, {
            isZimo: true,
            isGangShangHua: Boolean(before.lastActionWasKong),
          })
        : null;
    if (winRes) {
      const winPatterns = Array.isArray(winRes.patterns) ? [...winRes.patterns] : ['自摸'];
      const winMult = Number(winRes.multiplier) > 0 ? Number(winRes.multiplier) : 1;
      actions.push({
        id: 'self-hu',
        type: 'self_action',
        action: 'hu',
        code: null,
        label: `改选：自摸胡（${winPatterns.join('·')} ${winMult}倍）`,
        isActual: actual.action === 'hu',
        evalPreview: {
          score: findSelfEvalScore('hu', null, 100 + winMult * 10),
          multiplier: winMult,
          patterns: winPatterns,
        },
      });
    }

    if ((before.remainingWall ?? 0) > 0) {
      const codeCounts = new Map();
      for (const t of hand) {
        if (t.suit === voidSuit) continue;
        codeCounts.set(t.code, (codeCounts.get(t.code) || 0) + 1);
      }
      for (const [code, cnt] of codeCounts.entries()) {
        if (cnt === 4) {
          actions.push({
            id: `self-concealed_kong-${code}`,
            type: 'self_action',
            action: 'concealed_kong',
            code,
            label: `改选：暗杠 ${tileShortLabel(code)}`,
            isActual: actual.action === 'concealed_kong' && (!actual.code || actual.code === code),
            evalPreview: { score: findSelfEvalScore('concealed_kong', code, 82) },
          });
        }
      }

      for (const m of melds) {
        if (m.type === 'pong') {
          const lead = m.tiles?.[0];
          const code = lead?.code;
          if (code && lead.suit !== voidSuit && hand.some((t) => t.code === code)) {
            actions.push({
              id: `self-add_kong-${code}`,
              type: 'self_action',
              action: 'add_kong',
              code,
              label: `改选：补杠 ${tileShortLabel(code)}`,
              isActual: actual.action === 'add_kong' && (!actual.code || actual.code === code),
              evalPreview: { score: findSelfEvalScore('add_kong', code, 74) },
            });
          }
        }
      }
    }

    actions.push({
      id: 'self-skip',
      type: 'self_action',
      action: 'skip',
      code: null,
      label: '改选：暂不操作（继续出牌）',
      isActual: actual.action === 'skip',
      evalPreview: { score: findSelfEvalScore('skip', null, 50) },
    });

    return actions;
  }

  return [];
}

// ---------- 6. 无头四川血战到底模拟器与反事实平行宇宙引擎 ----------

function isSeatHu(sim, seat) {
  return sim.huRecords.some((r) => r.seat === seat);
}

function activePlayerCount(sim) {
  return 4 - sim.huRecords.length;
}

function nextActiveSeat(sim, fromSeat) {
  for (let step = 1; step <= 4; step++) {
    const s = (fromSeat + step) % 4;
    if (!isSeatHu(sim, s)) return s;
  }
  return -1;
}

function popTileFromRiver(river, tile) {
  if (!Array.isArray(river) || river.length === 0) return;
  if (tile?.id && river[river.length - 1]?.id === tile.id) {
    river.pop();
    return;
  }
  const idx = tile?.id
    ? river.findIndex((t) => t.id === tile.id)
    : river.findIndex((t) => t.code === tile?.code);
  if (idx !== -1) river.splice(idx, 1);
  else river.pop();
}

function settleConcealedKongPayout(sim, seat) {
  // 暗杠下雨：所有未胡他家各付 2 分
  const transfers = [];
  for (let s = 0; s < 4; s++) {
    if (s !== seat && !isSeatHu(sim, s)) {
      sim.scores[s] -= 2;
      sim.scores[seat] += 2;
      transfers.push({ from: s, amount: 2 });
    }
  }
  recordKongPayout(sim.kongPayouts, seat, 'concealed', transfers);
}

function settleAddKongPayout(sim, seat) {
  // 补杠刮风：所有未胡他家各付 1 分
  const transfers = [];
  for (let s = 0; s < 4; s++) {
    if (s !== seat && !isSeatHu(sim, s)) {
      sim.scores[s] -= 1;
      sim.scores[seat] += 1;
      transfers.push({ from: s, amount: 1 });
    }
  }
  recordKongPayout(sim.kongPayouts, seat, 'add', transfers);
}

function settlePointKongPayout(sim, winnerSeat, fromSeat) {
  // 点杠（明杠刮风）：放杠者付 2 分
  if (fromSeat !== winnerSeat) {
    sim.scores[fromSeat] -= 2;
    sim.scores[winnerSeat] += 2;
    recordKongPayout(sim.kongPayouts, winnerSeat, 'point', [{ from: fromSeat, amount: 2 }]);
  }
}

function checkQiangGangWinners(sim, kongSeat, tile) {
  return findQiangGangWinners(sim.hands, sim.melds, sim.voidSuits, sim.huRecords, kongSeat, tile);
}

function chooseSeat0ClaimInSim(sim, pendingClaim, styleProfile = null) {
  const { tile, options } = pendingClaim;
  const hand = sim.hands[0];
  const melds = sim.melds[0];
  const voidSuit = sim.voidSuits[0];
  const remainingWall = getRemainingWallCount(sim.wallState);
  const w = getStyleWeights(styleProfile);
  const bigMode = isBigHandStyle(styleProfile);
  const fastMode = isFastSafeStyle(styleProfile);

  if (options.hu) {
    // 极致大牌流特例：早中巡若仅点炮 0 番平胡，且手牌本身有高番听口（如清一色/大对儿/七对），允许放弃早巡小胡继续搏大牌
    if (bigMode && w.bigHand >= 90 && remainingWall >= 28 && (options.hu.fan || 0) === 0) {
      const curWaits = findWaitingTiles(hand, melds, voidSuit);
      if (curWaits.some((wt) => wt.fan >= 2)) {
        return 'pass';
      }
    }
    return 'hu';
  }

  const curShanten = computeLocalShanten(hand, melds, voidSuit);
  const curBigPot = computeSichuanBigHandPotential(hand, melds, voidSuit);

  if (options.kong && remainingWall > 0) {
    // 极致大牌流若正处于七对/龙七对 0-1 向听，不拆暗手明杠
    if (bigMode && melds.length === 0 && curBigPot.pairs >= 5) {
      return 'pass';
    }
    // 已经听牌时，确保明杠后不破坏听牌；未听牌时明杠兼顾 +2 分点杠与 1 根加番
    if (curShanten > 0) return 'kong';
    let removed = 0;
    const afterKong = hand.filter((t) => {
      if (t.code === tile.code && removed < 3) {
        removed++;
        return false;
      }
      return true;
    });
    const nextMelds = [...melds, { type: 'kong', tiles: [tile, tile, tile, tile] }];
    if (computeLocalShanten(afterKong, nextMelds, voidSuit) <= 1) return 'kong';
  }

  if (options.pong) {
    let removed = 0;
    const afterPong = hand.filter((t) => {
      if (t.code === tile.code && removed < 2) {
        removed++;
        return false;
      }
      return true;
    });
    const nextMelds = [...melds, { type: 'pong', tiles: [tile, tile, tile] }];

    // 极致大牌流：不破坏七对/清一色路线；若碰牌助推清一色或对对胡（大对儿）则积极碰
    if (bigMode && remainingWall >= 18) {
      if (melds.length === 0 && curBigPot.pairs >= 5) return 'pass';
      const nextPot = computeSichuanBigHandPotential(afterPong, nextMelds, voidSuit);
      const helpsFlush = nextPot.flushRatio >= 0.78 && tile.suit === (melds[0]?.tiles?.[0]?.suit || tile.suit);
      const helpsDuiDui = nextMelds.length + nextPot.triplets + nextPot.pairs >= 4;
      if (helpsFlush || helpsDuiDui) return 'pong';
      // 若不助大牌，仅在碰后直接能胡大番时才碰
      const seen = new Set();
      for (let i = 0; i < afterPong.length; i++) {
        if (seen.has(afterPong[i].code)) continue;
        seen.add(afterPong[i].code);
        const rem = afterPong.filter((_, idx) => idx !== i);
        const waits = findWaitingTiles(rem, nextMelds, voidSuit);
        if (waits.some((wt) => wt.fan >= 1)) return 'pong';
      }
      return 'pass';
    }

    if (shouldAiPong(hand, melds, voidSuit, tile, computeVisibleTileCounts(sim, 0))) return 'pong';

    // 稳健小胡流或一般牌风：碰后打出一张能严格推进向听则碰
    const seen = new Set();
    for (let i = 0; i < afterPong.length; i++) {
      if (seen.has(afterPong[i].code)) continue;
      seen.add(afterPong[i].code);
      const rem = afterPong.filter((_, idx) => idx !== i);
      const nextSh = computeLocalShanten(rem, nextMelds, voidSuit);
      if (nextSh < curShanten) return 'pong';
      if (fastMode && nextSh === 0 && curShanten <= 1) return 'pong';
    }
  }

  return 'pass';
}

function chooseSeat0SelfKongInSim(sim, styleProfile = null) {
  const remainingWall = getRemainingWallCount(sim.wallState);
  if (remainingWall <= 0) return null;
  const hand = sim.hands[0];
  const melds = sim.melds[0];
  const voidSuit = sim.voidSuits[0];
  const candidate = findAiSelfKong(hand, melds, voidSuit);
  if (!candidate) return null;

  const bigMode = isBigHandStyle(styleProfile);
  const fastMode = isFastSafeStyle(styleProfile);

  // 稳健小胡流：残局中张补杠防范被抢杠胡
  if (fastMode && candidate.type === 'add' && remainingWall < 16) {
    const r = parseTileCode(candidate.code).rank;
    if (r >= 3 && r <= 7) return null;
  }

  // 极致大牌流：保留龙七对结构（0 副露且 >= 5 对时，不轻易用暗杠拆龙七对）
  if (bigMode && candidate.type === 'concealed' && melds.length === 0) {
    const pot = computeSichuanBigHandPotential(hand, melds, voidSuit);
    if (pot.pairs >= 5) return null;
  }

  // 若补杠/暗杠不会让已听牌手牌退回未听牌，则执行
  const curSh = computeLocalShanten(hand, melds, voidSuit);
  if (curSh <= 0) {
    if (candidate.type === 'concealed') {
      const rem = hand.filter((t) => t.code !== candidate.code);
      const nextMelds = [...melds, { type: 'concealed_kong', tiles: hand.filter((t) => t.code === candidate.code) }];
      if (computeLocalShanten(rem, nextMelds, voidSuit) > 1) return null;
    } else {
      const idx = hand.findIndex((t) => t.code === candidate.code);
      const rem = hand.filter((_, i) => i !== idx);
      if (computeLocalShanten(rem, melds, voidSuit) > 1) return null;
    }
  }
  return candidate;
}

/**
 * 从任意棋盘快照无头推演整局四川血战到底（绝不修改入参 snapshot）
 */
export function simulateBranchFromSnapshot(snapshot, forcedSeat0Action = null, options = {}) {
  const {
    recordTimeline = false,
    useEvaluatorForSeat0 = false,
    startScores = null,
    baseSeat0Turn = null,
    priorTenpaiTurn = null,
    styleProfile = null,
  } = options;
  const activeStyle = normalizeStyleProfile(styleProfile);

  const snap = createBoardSnapshot(snapshot);
  const { wallStacks, wallState } = restoreWallStateFromSnapshot(snap);

  const sim = {
    phase: snap.phase,
    dealerSeat: snap.dealerSeat,
    turnSeat: snap.turnSeat,
    scores: [...snap.scores],
    hands: snap.hands,
    melds: snap.melds,
    rivers: snap.rivers,
    voidSuits: snap.voidSuits,
    huRecords: snap.huRecords,
    wallStacks,
    wallState,
    drawnTileId: snap.drawnTileId,
    pendingKongDraw: snap.pendingKongDraw,
    lastActionWasKong: snap.lastActionWasKong,
    lastDiscard: snap.lastDiscard,
    pendingClaim: snap.pendingClaim,
    taxRefund: Boolean(snap.taxRefund),
    callTransfer: Boolean(snap.callTransfer),
    kongPayouts: Array.isArray(snap.kongPayouts) ? deepClonePlain(snap.kongPayouts) : [],
    endReason: '',
    headline: '',
  };

  const refStartScores = Array.isArray(startScores) && startScores.length === 4 ? startScores : [...snap.scores];
  const timeline = [];
  let seat0TurnCount = typeof baseSeat0Turn === 'number' ? baseSeat0Turn : sim.rivers[0].length;
  let tenpaiTurn = priorTenpaiTurn ?? null;
  let skipSelfActionOnce = false;
  let simTurn = 0;

  function pushEvent(actorSeat, type, label, tile = null) {
    if (!recordTimeline) return;
    timeline.push({
      turn: simTurn,
      actorSeat,
      type,
      label,
      tile: tile ? cloneTile(tile) : null,
      scoreDelta0: sim.scores[0] - refStartScores[0],
    });
  }

  function updateTenpaiAfterSeat0Discard() {
    if (tenpaiTurn !== null) return;
    if (sim.voidSuits[0] && sim.hands[0].length % 3 === 1) {
      if (findWaitingTiles(sim.hands[0], sim.melds[0], sim.voidSuits[0]).length > 0) {
        tenpaiTurn = seat0TurnCount;
      }
    }
  }

  function finishByExhaustion() {
    const unhuSeats = [0, 1, 2, 3].filter((s) => !isSeatHu(sim, s));
    const statusBySeat = new Map();
    for (const s of unhuSeats) {
      const isHuaZhu = hasVoidSuit(sim.hands[s], sim.melds[s], sim.voidSuits[s]);
      const waits = isHuaZhu ? [] : findWaitingTiles(sim.hands[s], sim.melds[s], sim.voidSuits[s]);
      const maxMult = waits.reduce((m, w) => Math.max(m, w.multiplier), 0);
      statusBySeat.set(s, { isHuaZhu, hasWait: waits.length > 0, maxMult });
    }

    for (const s of unhuSeats) {
      const st = statusBySeat.get(s);
      if (st.isHuaZhu) {
        for (const other of unhuSeats) {
          if (other === s || statusBySeat.get(other).isHuaZhu) continue;
          sim.scores[s] -= 16;
          sim.scores[other] += 16;
        }
        pushEvent(s, 'AUDIT', `${SEATS[s].short} 查出花猪（赔未花猪各 16 分）`);
      } else if (!st.hasWait) {
        for (const other of unhuSeats) {
          const ost = statusBySeat.get(other);
          if (other !== s && ost.hasWait) {
            sim.scores[s] -= ost.maxMult;
            sim.scores[other] += ost.maxMult;
            pushEvent(s, 'AUDIT', `${SEATS[s].short} 未听牌被查大叫，赔 ${SEATS[other].short} ${ost.maxMult} 分`);
          }
        }
      }
    }

    if (sim.taxRefund) {
      const tr = applyTaxRefund(sim.scores, sim.kongPayouts, statusBySeat);
      for (const line of tr.lines) {
        pushEvent(sim.turnSeat, 'AUDIT', line);
      }
    }

    sim.phase = 'ROUND_END';
    sim.endReason = 'exhaustion';
    sim.headline = '牌墙摸空流局（已完成查花猪 / 查大叫）';
  }

  function advanceToNextDraw(afterSeat) {
    if (activePlayerCount(sim) <= 1) {
      sim.phase = 'ROUND_END';
      sim.endReason = 'blood_battle';
      sim.headline = '血战三家胡牌，本局结束';
      return;
    }
    if (getRemainingWallCount(sim.wallState) <= 0) {
      finishByExhaustion();
      return;
    }
    const next = nextActiveSeat(sim, afterSeat);
    if (next === -1) {
      sim.phase = 'ROUND_END';
      sim.endReason = 'blood_battle';
      sim.headline = '血战到底结束';
      return;
    }
    sim.turnSeat = next;
    sim.pendingKongDraw = false;
    sim.lastActionWasKong = false;
    sim.phase = 'PLAY_DRAW';
  }

  function recordZimoHu(winnerSeat, tile, winRes) {
    const order = sim.huRecords.length + 1;
    sim.huRecords.push({ seat: winnerSeat, fromSeat: winnerSeat, tile: cloneTile(tile), winRes: cloneWinRes(winRes), order });
    const base = winRes.multiplier;
    for (let s = 0; s < 4; s++) {
      if (s === winnerSeat || isSeatHu(sim, s)) continue;
      sim.scores[s] -= base;
      sim.scores[winnerSeat] += base;
    }
    if (winnerSeat === 0 && tenpaiTurn === null) {
      tenpaiTurn = seat0TurnCount + 1;
    }
    pushEvent(
      winnerSeat,
      'HU',
      `${SEATS[winnerSeat].short} 自摸胡！${winRes.patterns.join('·')}（${base}倍）`,
      tile,
    );
    advanceToNextDraw(winnerSeat);
  }

  function cloneWinningTileForWinner(tile, winnerIdx, seat) {
    const copy = cloneTile(tile);
    if (copy && winnerIdx > 0 && copy.id) {
      copy.id = `${copy.id}__hu${seat}`;
    }
    return copy;
  }

  function recordPointHu(fromSeat, tile, winners, isQiangGang = false, isGangShangPao = false) {
    const orderedWinners = sortWinnersBySeatOrder(fromSeat, winners);
    orderedWinners.forEach(({ seat, winRes }, idx) => {
      const order = sim.huRecords.length + 1;
      const winTile = cloneWinningTileForWinner(tile, idx, seat);
      sim.huRecords.push({ seat, fromSeat, tile: winTile, winRes: cloneWinRes(winRes), order });
      sim.scores[fromSeat] -= winRes.multiplier;
      sim.scores[seat] += winRes.multiplier;
      if (seat === 0 && tenpaiTurn === null) {
        tenpaiTurn = Math.max(1, seat0TurnCount);
      }
    });
    if (sim.callTransfer && !isQiangGang && isGangShangPao) {
      const ct = applyCallTransfer(sim.scores, sim.kongPayouts, fromSeat, orderedWinners);
      if (ct) {
        pushEvent(ct.recipientSeat, 'CALL_TRANSFER', ct.summaryLine, tile);
      }
    }
    const label =
      orderedWinners.length > 1
        ? `一炮多响！${orderedWinners.map((w) => `${SEATS[w.seat].short}(${w.winRes.patterns.join('·')})`).join(' / ')}`
        : `${SEATS[orderedWinners[0].seat].short} ${isQiangGang ? '抢杠胡' : '接炮胡'} ${SEATS[fromSeat].short}！${orderedWinners[0].winRes.patterns.join('·')}（${orderedWinners[0].winRes.multiplier}倍）`;
    pushEvent(orderedWinners[0].seat, 'HU', label, tile);
    const lastWinner = orderedWinners[orderedWinners.length - 1].seat;
    advanceToNextDraw(lastWinner);
  }

  function resolveDiscard(discardSeat, tile, wasAfterKong) {
    const aiHuList = [];
    let seat0Options = { hu: null, kong: false, pong: false };

    for (let offset = 1; offset <= 3; offset++) {
      const seat = (discardSeat + offset) % 4;
      if (isSeatHu(sim, seat)) continue;
      if (seat === 0) {
        const huRes = evaluateWin([...sim.hands[0], tile], sim.melds[0], sim.voidSuits[0], {
          isGangShangPao: wasAfterKong,
        });
        const sameCount = sim.hands[0].filter((t) => t.code === tile.code).length;
        const notVoid = tile.suit !== sim.voidSuits[0];
        seat0Options = {
          hu: huRes,
          kong: notVoid && sameCount >= 3 && getRemainingWallCount(sim.wallState) > 0,
          pong: notVoid && sameCount >= 2,
        };
      } else {
        const huRes = canAiHuOnDiscard(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], tile, {
          isGangShangPao: wasAfterKong,
        });
        if (huRes) aiHuList.push({ seat, winRes: huRes });
      }
    }

    const seat0CanAct =
      Boolean(seat0Options.hu) || (aiHuList.length === 0 && (seat0Options.kong || seat0Options.pong));
    if (seat0CanAct) {
      sim.pendingClaim = {
        discardSeat,
        tile: cloneTile(tile),
        wasAfterKong,
        aiHuList,
        options: aiHuList.length > 0 ? { hu: seat0Options.hu, kong: false, pong: false } : seat0Options,
      };
      sim.phase = 'CLAIM_PROMPT';
      return;
    }

    if (aiHuList.length > 0) {
      popTileFromRiver(sim.rivers[discardSeat], tile);
      aiHuList.forEach((item, idx) => {
        sim.hands[item.seat].push(cloneWinningTileForWinner(tile, idx, item.seat));
      });
      recordPointHu(discardSeat, tile, aiHuList, false, Boolean(wasAfterKong));
      return;
    }

    // 检查 AI 明杠（点杠）与碰牌
    if (getRemainingWallCount(sim.wallState) > 0) {
      for (let offset = 1; offset <= 3; offset++) {
        const seat = (discardSeat + offset) % 4;
        if (seat === 0 || isSeatHu(sim, seat)) continue;
        if (shouldAiMingKong(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], tile)) {
          popTileFromRiver(sim.rivers[discardSeat], tile);
          const taken = [];
          const rest = [];
          for (const t of sim.hands[seat]) {
            if (t.code === tile.code && taken.length < 3) taken.push(t);
            else rest.push(t);
          }
          sim.hands[seat] = rest;
          sim.melds[seat].push({ type: 'kong', tiles: [...taken, cloneTile(tile)] });
          settlePointKongPayout(sim, seat, discardSeat);
          sim.turnSeat = seat;
          sim.pendingKongDraw = true;
          sim.phase = 'PLAY_DRAW';
          pushEvent(seat, 'KONG', `${SEATS[seat].short} 明杠 ${tileShortLabel(tile)}（点杠 +2 分）`, tile);
          return;
        }
      }
    }

    for (let offset = 1; offset <= 3; offset++) {
      const seat = (discardSeat + offset) % 4;
      if (seat === 0 || isSeatHu(sim, seat)) continue;
      if (shouldAiPong(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], tile, computeVisibleTileCounts(sim, seat))) {
        popTileFromRiver(sim.rivers[discardSeat], tile);
        const taken = [];
        const rest = [];
        for (const t of sim.hands[seat]) {
          if (t.code === tile.code && taken.length < 2) taken.push(t);
          else rest.push(t);
        }
        sim.hands[seat] = rest;
        sim.melds[seat].push({ type: 'pong', tiles: [...taken, cloneTile(tile)] });
        sim.turnSeat = seat;
        sim.phase = 'PLAY_DISCARD';
        sim.lastActionWasKong = false;
        pushEvent(seat, 'PONG', `${SEATS[seat].short} 碰 ${tileShortLabel(tile)}`, tile);
        return;
      }
    }

    advanceToNextDraw(discardSeat);
  }

  function takeTileFromHand(hand, tile) {
    if (!Array.isArray(hand) || !tile) return null;
    let idx = tile.id ? hand.findIndex((t) => t.id === tile.id) : -1;
    if (idx === -1 && tile.code) idx = hand.findIndex((t) => t.code === tile.code);
    if (idx === -1) return null;
    return hand.splice(idx, 1)[0];
  }

  function executeSeat0Claim(claimType) {
    const pc = sim.pendingClaim;
    if (!pc) return;
    sim.pendingClaim = null;
    const { discardSeat, tile, wasAfterKong } = pc;
    const isQiangGang = Boolean(pc.isQiangGang);
    const huContext = isQiangGang ? { isQiangGang: true } : { isGangShangPao: wasAfterKong };

    // 基于当前手牌实时重算 AI 截胡（确保蒙特卡洛洗牌后的规则严格合法）
    const liveAiHuList = [];
    for (let offset = 1; offset <= 3; offset++) {
      const seat = (discardSeat + offset) % 4;
      if (seat === 0 || isSeatHu(sim, seat)) continue;
      const huRes = canAiHuOnDiscard(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], tile, huContext);
      if (huRes) liveAiHuList.push({ seat, winRes: huRes });
    }

    const seat0Hu = evaluateWin([...sim.hands[0], tile], sim.melds[0], sim.voidSuits[0], huContext);

    if (claimType === 'hu' && seat0Hu) {
      const claimedTile = isQiangGang
        ? takeTileFromHand(sim.hands[discardSeat], tile) || cloneTile(tile)
        : (popTileFromRiver(sim.rivers[discardSeat], tile), tile);
      const winners = sortWinnersBySeatOrder(discardSeat, [{ seat: 0, winRes: seat0Hu }, ...liveAiHuList]);
      winners.forEach((item, idx) => {
        sim.hands[item.seat].push(cloneWinningTileForWinner(claimedTile, idx, item.seat));
      });
      recordPointHu(discardSeat, claimedTile, winners, isQiangGang, Boolean(wasAfterKong));
      return;
    }

    if (isQiangGang) {
      if (claimType === 'pass') {
        pushEvent(0, 'PASS', `南家 放弃抢杠（${tileShortLabel(tile)}）`, tile);
      }
      if (liveAiHuList.length > 0) {
        const claimedTile = takeTileFromHand(sim.hands[discardSeat], tile) || cloneTile(tile);
        liveAiHuList.forEach((item, idx) => {
          sim.hands[item.seat].push(cloneWinningTileForWinner(claimedTile, idx, item.seat));
        });
        recordPointHu(discardSeat, claimedTile, liveAiHuList, true);
        return;
      }
      // 无人抢杠：完成原补杠者的补杠刮风并转入岭上补牌
      const kongCode = pc.kongCode || tile.code;
      const meld = sim.melds[discardSeat]?.find((m) => m.type === 'pong' && m.tiles[0]?.code === kongCode);
      const kongTile = meld ? takeTileFromHand(sim.hands[discardSeat], tile) : null;
      if (meld && kongTile && getRemainingWallCount(sim.wallState) > 0) {
        meld.type = 'kong';
        meld.tiles.push(kongTile);
        settleAddKongPayout(sim, discardSeat);
        sim.drawnTileId = null;
        sim.pendingKongDraw = true;
        sim.turnSeat = discardSeat;
        sim.phase = 'PLAY_DRAW';
        pushEvent(discardSeat, 'KONG', `${SEATS[discardSeat].short} 补杠 ${tileShortLabel(kongCode)}（刮风）`, kongTile);
        return;
      }
      advanceToNextDraw(discardSeat);
      return;
    }

    if (claimType === 'kong' && liveAiHuList.length === 0 && getRemainingWallCount(sim.wallState) > 0) {
      const sameCount = sim.hands[0].filter((t) => t.code === tile.code).length;
      if (sameCount >= 3 && tile.suit !== sim.voidSuits[0]) {
        popTileFromRiver(sim.rivers[discardSeat], tile);
        const taken = [];
        const rest = [];
        for (const t of sim.hands[0]) {
          if (t.code === tile.code && taken.length < 3) taken.push(t);
          else rest.push(t);
        }
        sim.hands[0] = rest;
        sim.melds[0].push({ type: 'kong', tiles: [...taken, cloneTile(tile)] });
        settlePointKongPayout(sim, 0, discardSeat);
        sim.turnSeat = 0;
        sim.pendingKongDraw = true;
        sim.phase = 'PLAY_DRAW';
        pushEvent(0, 'KONG', `南家 明杠 ${tileShortLabel(tile)}（点杠 +2 分）`, tile);
        return;
      }
    }

    if (claimType === 'pong' && liveAiHuList.length === 0) {
      const sameCount = sim.hands[0].filter((t) => t.code === tile.code).length;
      if (sameCount >= 2 && tile.suit !== sim.voidSuits[0]) {
        popTileFromRiver(sim.rivers[discardSeat], tile);
        const taken = [];
        const rest = [];
        for (const t of sim.hands[0]) {
          if (t.code === tile.code && taken.length < 2) taken.push(t);
          else rest.push(t);
        }
        sim.hands[0] = rest;
        sim.melds[0].push({ type: 'pong', tiles: [...taken, cloneTile(tile)] });
        sim.turnSeat = 0;
        sim.phase = 'PLAY_DISCARD';
        sim.lastActionWasKong = false;
        pushEvent(0, 'PONG', `南家 碰 ${tileShortLabel(tile)}`, tile);
        return;
      }
    }

    // 过牌（或无法碰杠被他家截胡）
    if (claimType === 'pass') {
      pushEvent(0, 'PASS', `南家 过牌（${tileShortLabel(tile)}）`, tile);
    }

    if (liveAiHuList.length > 0) {
      popTileFromRiver(sim.rivers[discardSeat], tile);
      liveAiHuList.forEach((item, idx) => {
        sim.hands[item.seat].push(cloneWinningTileForWinner(tile, idx, item.seat));
      });
      recordPointHu(discardSeat, tile, liveAiHuList, false, Boolean(wasAfterKong));
      return;
    }

    if (getRemainingWallCount(sim.wallState) > 0) {
      for (let offset = 1; offset <= 3; offset++) {
        const seat = (discardSeat + offset) % 4;
        if (seat === 0 || isSeatHu(sim, seat)) continue;
        if (shouldAiMingKong(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], tile)) {
          popTileFromRiver(sim.rivers[discardSeat], tile);
          const taken = [];
          const rest = [];
          for (const t of sim.hands[seat]) {
            if (t.code === tile.code && taken.length < 3) taken.push(t);
            else rest.push(t);
          }
          sim.hands[seat] = rest;
          sim.melds[seat].push({ type: 'kong', tiles: [...taken, cloneTile(tile)] });
          settlePointKongPayout(sim, seat, discardSeat);
          sim.turnSeat = seat;
          sim.pendingKongDraw = true;
          sim.phase = 'PLAY_DRAW';
          pushEvent(seat, 'KONG', `${SEATS[seat].short} 明杠 ${tileShortLabel(tile)}（点杠 +2 分）`, tile);
          return;
        }
      }
    }

    for (let offset = 1; offset <= 3; offset++) {
      const seat = (discardSeat + offset) % 4;
      if (seat === 0 || isSeatHu(sim, seat)) continue;
      if (shouldAiPong(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], tile, computeVisibleTileCounts(sim, seat))) {
        popTileFromRiver(sim.rivers[discardSeat], tile);
        const taken = [];
        const rest = [];
        for (const t of sim.hands[seat]) {
          if (t.code === tile.code && taken.length < 2) taken.push(t);
          else rest.push(t);
        }
        sim.hands[seat] = rest;
        sim.melds[seat].push({ type: 'pong', tiles: [...taken, cloneTile(tile)] });
        sim.turnSeat = seat;
        sim.phase = 'PLAY_DISCARD';
        sim.lastActionWasKong = false;
        pushEvent(seat, 'PONG', `${SEATS[seat].short} 碰 ${tileShortLabel(tile)}`, tile);
        return;
      }
    }

    advanceToNextDraw(discardSeat);
  }

  function executeSelfKong(seat, kongType, code) {
    if (getRemainingWallCount(sim.wallState) <= 0) return false;

    if (kongType === 'concealed' || kongType === 'concealed_kong') {
      const tiles = sim.hands[seat].filter((t) => t.code === code);
      if (tiles.length < 4) return false;
      sim.hands[seat] = sim.hands[seat].filter((t) => t.code !== code);
      sim.melds[seat].push({ type: 'concealed_kong', tiles });
      settleConcealedKongPayout(sim, seat);
      sim.drawnTileId = null;
      sim.pendingKongDraw = true;
      sim.turnSeat = seat;
      sim.phase = 'PLAY_DRAW';
      pushEvent(seat, 'KONG', `${SEATS[seat].short} 暗杠 ${tileShortLabel(code)}（下雨）`, tiles[0]);
      return true;
    }

    if (kongType === 'add' || kongType === 'add_kong') {
      const meld = sim.melds[seat].find((m) => m.type === 'pong' && m.tiles[0]?.code === code);
      const tileIdx = sim.hands[seat].findIndex((t) => t.code === code);
      if (!meld || tileIdx === -1) return false;
      const [tile] = sim.hands[seat].splice(tileIdx, 1);

      // 正宗四川血战：补杠可触发他家抢杠胡
      const qgWinners = checkQiangGangWinners(sim, seat, tile);
      if (qgWinners.length > 0) {
        qgWinners.forEach((item, idx) => {
          sim.hands[item.seat].push(cloneWinningTileForWinner(tile, idx, item.seat));
        });
        recordPointHu(seat, tile, qgWinners, true);
        return true;
      }

      meld.type = 'kong';
      meld.tiles.push(tile);
      settleAddKongPayout(sim, seat);
      sim.drawnTileId = null;
      sim.pendingKongDraw = true;
      sim.turnSeat = seat;
      sim.phase = 'PLAY_DRAW';
      pushEvent(seat, 'KONG', `${SEATS[seat].short} 补杠 ${tileShortLabel(code)}（刮风）`, tile);
      return true;
    }
    return false;
  }

  // ---- 应用强制的 Seat 0 反事实动作 ----
  if (forcedSeat0Action) {
    simTurn++;
    if (forcedSeat0Action.type === 'swap_three') {
      const dir = pickSwapDirection(snap.dice?.d1 || 1, snap.dice?.d2 || 1);
      const seat0Ids =
        Array.isArray(forcedSeat0Action.tileIds) && forcedSeat0Action.tileIds.length === 3
          ? forcedSeat0Action.tileIds
          : chooseAiSwapThree(sim.hands[0]).tileIds;
      const selections = [
        seat0Ids,
        chooseAiSwapThree(sim.hands[1]).tileIds,
        chooseAiSwapThree(sim.hands[2]).tileIds,
        chooseAiSwapThree(sim.hands[3]).tileIds,
      ];
      const swapRes = executeSwapThree(sim.hands, selections, dir);
      sim.hands = swapRes.nextHands;
      sim.phase = 'SORT_AND_VOID';
      pushEvent(
        0,
        'SWAP_THREE',
        `南家 改换三张（${dir.short}：${swapRes.givenBySeat[0].map(tileShortLabel).join('·')}）`,
      );
    } else if (forcedSeat0Action.type === 'pick_void') {
      const suit = SUITS.includes(forcedSeat0Action.suit) ? forcedSeat0Action.suit : chooseAiVoidSuit(sim.hands[0]);
      sim.voidSuits[0] = suit;
      for (let s = 1; s <= 3; s++) {
        if (!sim.voidSuits[s]) sim.voidSuits[s] = chooseAiVoidSuit(sim.hands[s]);
      }
      sim.turnSeat = sim.dealerSeat;
      sim.phase = 'PLAY_DISCARD';
      sim.pendingKongDraw = false;
      sim.lastActionWasKong = false;
      pushEvent(0, 'PICK_VOID', `南家 改定缺【${SUIT_META[suit].name}】`);
    } else if (forcedSeat0Action.type === 'discard') {
      const hand = sim.hands[0];
      const voidSuit = sim.voidSuits[0];
      const hasVoid = Boolean(voidSuit && hand.some((t) => t.suit === voidSuit));
      let idx = -1;
      if (forcedSeat0Action.tileId) {
        idx = hand.findIndex((t) => t.id === forcedSeat0Action.tileId);
      }
      if (idx === -1 && (forcedSeat0Action.code || forcedSeat0Action.tile?.code)) {
        const targetCode = forcedSeat0Action.code || forcedSeat0Action.tile.code;
        idx = hand.findIndex((t) => t.code === targetCode);
      }
      if (idx === -1 || (hasVoid && hand[idx].suit !== voidSuit)) {
        idx = chooseFastEvSeat0Discard(sim, activeStyle);
      }
      const [discarded] = hand.splice(idx, 1);
      const wasAfterKong = sim.lastActionWasKong;
      sim.drawnTileId = null;
      sim.rivers[0].push(discarded);
      sim.lastDiscard = { seat: 0, tile: cloneTile(discarded), wasAfterKong };
      sim.lastActionWasKong = false;
      seat0TurnCount++;

      // 若原先已听牌但改打后拆叫了，重置 tenpaiTurn 以便如实反映重新听牌速度
      if (tenpaiTurn !== null && sim.voidSuits[0] && sim.hands[0].length % 3 === 1) {
        if (findWaitingTiles(sim.hands[0], sim.melds[0], sim.voidSuits[0]).length === 0) {
          tenpaiTurn = null;
        }
      }
      updateTenpaiAfterSeat0Discard();
      pushEvent(0, 'DISCARD', `南家 打出 ${tileShortLabel(discarded)}`, discarded);
      resolveDiscard(0, discarded, wasAfterKong);
    } else if (forcedSeat0Action.type === 'claim') {
      executeSeat0Claim(forcedSeat0Action.claim || 'pass');
    } else if (forcedSeat0Action.type === 'self_action') {
      const act = forcedSeat0Action.action || 'skip';
      if (act === 'hu') {
        const winRes = evaluateWin(sim.hands[0], sim.melds[0], sim.voidSuits[0], {
          isZimo: true,
          isGangShangHua: sim.lastActionWasKong,
        });
        if (winRes) {
          recordZimoHu(0, resolveZimoWinTile(sim.hands[0], sim.drawnTileId), winRes);
        } else {
          skipSelfActionOnce = true;
        }
      } else if (act === 'concealed_kong' || act === 'add_kong') {
        const ok = executeSelfKong(0, act, forcedSeat0Action.code);
        if (!ok) skipSelfActionOnce = true;
      } else {
        // skip：明确跳过本次自摸/暗补杠，直接进入本巡正常出牌
        skipSelfActionOnce = true;
        pushEvent(0, 'SELF_SKIP', '南家 跳过自摸/杠牌，继续出牌');
      }
    }
  }

  // ---- 主血战循环（有步数护栏，绝不死循环） ----
  let loopSteps = 0;
  while (sim.phase !== 'ROUND_END' && loopSteps < MAX_SIM_LOOP_STEPS) {
    loopSteps++;
    if (activePlayerCount(sim) <= 1) {
      sim.phase = 'ROUND_END';
      sim.endReason = 'blood_battle';
      sim.headline = '血战三家胡牌，本局结束';
      break;
    }

    if (sim.phase === 'SWAP_THREE') {
      const dir = pickSwapDirection(snap.dice?.d1 || 1, snap.dice?.d2 || 1);
      const selections = [0, 1, 2, 3].map((s) => chooseAiSwapThree(sim.hands[s]).tileIds);
      const swapRes = executeSwapThree(sim.hands, selections, dir);
      sim.hands = swapRes.nextHands;
      sim.phase = 'SORT_AND_VOID';
      continue;
    }

    if (sim.phase === 'SORT_AND_VOID') {
      for (let s = 0; s < 4; s++) {
        if (!sim.voidSuits[s]) sim.voidSuits[s] = chooseAiVoidSuit(sim.hands[s]);
      }
      sim.turnSeat = sim.dealerSeat;
      sim.phase = 'PLAY_DISCARD';
      continue;
    }

    if (sim.phase === 'CLAIM_PROMPT') {
      if (!sim.pendingClaim) {
        advanceToNextDraw(sim.turnSeat);
        continue;
      }
      const chosen = chooseSeat0ClaimInSim(sim, sim.pendingClaim, activeStyle);
      executeSeat0Claim(chosen);
      continue;
    }

    if (sim.phase === 'PLAY_DRAW') {
      const seat = sim.turnSeat;
      if (isSeatHu(sim, seat)) {
        advanceToNextDraw(seat);
        continue;
      }
      if (getRemainingWallCount(sim.wallState) <= 0) {
        finishByExhaustion();
        break;
      }
      const fromTail = sim.pendingKongDraw;
      const drawnArr = fromTail ? drawFromTail(sim.wallState) : drawFromHead(sim.wallState, 1);
      const tile = drawnArr[0];
      if (!tile) {
        finishByExhaustion();
        break;
      }
      sim.pendingKongDraw = false;
      sim.lastActionWasKong = fromTail;
      sim.hands[seat].push(tile);
      sim.drawnTileId = seat === 0 ? tile.id : null;
      sim.phase = 'PLAY_DISCARD';
      simTurn++;
      continue;
    }

    if (sim.phase === 'PLAY_DISCARD') {
      const seat = sim.turnSeat;
      if (isSeatHu(sim, seat) || sim.hands[seat].length === 0) {
        advanceToNextDraw(seat);
        continue;
      }

      const allowSelfAction = !(seat === 0 && skipSelfActionOnce);
      if (seat === 0 && skipSelfActionOnce) {
        skipSelfActionOnce = false;
      }

      if (allowSelfAction) {
        // 1. 检查自摸胡
        const winRes = evaluateWin(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat], {
          isZimo: true,
          isGangShangHua: sim.lastActionWasKong,
        });
        if (winRes) {
          recordZimoHu(seat, resolveZimoWinTile(sim.hands[seat], seat === 0 ? sim.drawnTileId : null), winRes);
          continue;
        }

        // 2. 检查暗杠 / 补杠（带刮风下雨与抢杠胡结算）
        if (getRemainingWallCount(sim.wallState) > 0) {
          const kong =
            seat === 0
              ? chooseSeat0SelfKongInSim(sim, activeStyle)
              : findAiSelfKong(sim.hands[seat], sim.melds[seat], sim.voidSuits[seat]);
          if (kong) {
            const executed = executeSelfKong(seat, kong.type, kong.code);
            if (executed) continue;
          }
        }
      }

      // 3. 选牌打出
      const discardIdx =
        seat === 0
          ? useEvaluatorForSeat0
            ? chooseStrongSeat0Discard(sim, activeStyle)
            : chooseFastEvSeat0Discard(sim, activeStyle)
          : chooseAiDiscard(
              sim.hands[seat],
              sim.melds[seat],
              sim.voidSuits[seat],
              computeVisibleTileCounts(sim, seat),
              {
                remainingWall: getRemainingWallCount(sim.wallState),
                rivers: sim.rivers,
                opponentMelds: [1, 2, 3].map((off) => sim.melds[(seat + off) % 4]),
                opponentVoids: [1, 2, 3].map((off) => sim.voidSuits[(seat + off) % 4]),
              },
            );

      const safeIdx = discardIdx >= 0 && discardIdx < sim.hands[seat].length ? discardIdx : 0;
      const [discarded] = sim.hands[seat].splice(safeIdx, 1);
      const wasAfterKong = sim.lastActionWasKong;
      sim.rivers[seat].push(discarded);
      sim.lastDiscard = { seat, tile: cloneTile(discarded), wasAfterKong };
      sim.lastActionWasKong = false;
      if (seat === 0) {
        sim.drawnTileId = null;
        seat0TurnCount++;
        updateTenpaiAfterSeat0Discard();
      }
      pushEvent(seat, 'DISCARD', `${SEATS[seat].short} 打出 ${tileShortLabel(discarded)}`, discarded);
      resolveDiscard(seat, discarded, wasAfterKong);
      continue;
    }

    // 兜底：非预期阶段直接终止防止卡死
    break;
  }

  // 若触及循环上限仍未结束，按流局口径结算
  if (sim.phase !== 'ROUND_END') {
    finishByExhaustion();
  }

  const seat0Hu = sim.huRecords.find((r) => r.seat === 0) || null;
  const isHuaZhu = !seat0Hu && hasVoidSuit(sim.hands[0], sim.melds[0], sim.voidSuits[0]);

  return {
    won: Boolean(seat0Hu),
    huOrder: seat0Hu ? seat0Hu.order : null,
    isZimo: Boolean(seat0Hu && seat0Hu.fromSeat === 0),
    winPatterns: seat0Hu?.winRes?.patterns ? [...seat0Hu.winRes.patterns] : [],
    winMultiplier: seat0Hu?.winRes?.multiplier || 0,
    finalScores: [...sim.scores],
    seat0ScoreDelta: sim.scores[0] - refStartScores[0],
    tenpaiTurn,
    isHuaZhu,
    huRecords: sim.huRecords.map(cloneHuRecord),
    endReason: sim.endReason || 'blood_battle',
    headline: sim.headline || '模拟结束',
    timeline: recordTimeline ? timeline : [],
  };
}

// ---------- 反事实对比辅助 ----------

function getEpisodeStartScores(episode) {
  const firstSnap = episode?.steps?.find((s) => Array.isArray(s?.beforeSnapshot?.scores))?.beforeSnapshot;
  if (firstSnap?.scores?.length === 4) return firstSnap.scores.map(Number);
  return [100, 100, 100, 100];
}

function inspectEpisodeTenpaiTimeline(episode, beforeStepIndex = null) {
  const steps = Array.isArray(episode?.steps) ? episode.steps : [];
  let seat0Discards = 0;
  let firstTenpaiTurn = null;
  let seat0DiscardsBeforeBranch = 0;
  let tenpaiBeforeBranch = null;

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (beforeStepIndex !== null && i === beforeStepIndex) {
      seat0DiscardsBeforeBranch = seat0Discards;
      tenpaiBeforeBranch = firstTenpaiTurn;
    }

    if (st.actorSeat === 0 && st.type === 'DISCARD') {
      seat0Discards++;
    }

    const snap = st.afterSnapshot;
    if (firstTenpaiTurn === null && snap) {
      const seat0Won = snap.huRecords?.some((r) => r.seat === 0);
      if (seat0Won) {
        firstTenpaiTurn = Math.max(1, seat0Discards);
      } else if (snap.voidSuits?.[0] && snap.hands?.[0]?.length % 3 === 1) {
        if (findWaitingTiles(snap.hands[0], snap.melds?.[0] || [], snap.voidSuits[0]).length > 0) {
          firstTenpaiTurn = Math.max(1, seat0Discards);
        }
      }
    }
  }

  if (beforeStepIndex !== null && beforeStepIndex >= steps.length) {
    seat0DiscardsBeforeBranch = seat0Discards;
    tenpaiBeforeBranch = firstTenpaiTurn;
  }

  return {
    actualTenpaiTurn: firstTenpaiTurn,
    seat0DiscardsBeforeBranch,
    tenpaiBeforeBranch,
  };
}

function buildRecordedActualOutcome(episode, stepIndex, startScores, actualTenpaiTurn) {
  const steps = episode.steps || [];
  const lastSnap = steps.length > 0 ? steps[steps.length - 1].afterSnapshot : null;
  const finalScores =
    Array.isArray(episode.finalScores) && episode.finalScores.length === 4
      ? episode.finalScores.map(Number)
      : Array.isArray(lastSnap?.scores)
        ? lastSnap.scores.map(Number)
        : [...startScores];

  const huRecords = Array.isArray(episode.huRecords)
    ? episode.huRecords.map(cloneHuRecord)
    : Array.isArray(lastSnap?.huRecords)
      ? lastSnap.huRecords.map(cloneHuRecord)
      : [];

  const seat0Hu = huRecords.find((r) => r.seat === 0) || null;
  const isHuaZhu =
    !seat0Hu && lastSnap ? hasVoidSuit(lastSnap.hands?.[0] || [], lastSnap.melds?.[0] || [], lastSnap.voidSuits?.[0]) : false;

  const timeline = steps.slice(stepIndex).map((st) => ({
    turn: st.turnNumber ?? 0,
    actorSeat: st.actorSeat ?? 0,
    type: st.type,
    label: st.label || '',
    tile: st.tile ? cloneTile(st.tile) : null,
    scoreDelta0:
      Array.isArray(st.afterSnapshot?.scores)
        ? st.afterSnapshot.scores[0] - startScores[0]
        : Array.isArray(st.beforeSnapshot?.scores)
          ? st.beforeSnapshot.scores[0] - startScores[0]
          : 0,
  }));

  return {
    won: Boolean(seat0Hu),
    huOrder: seat0Hu ? seat0Hu.order : null,
    isZimo: Boolean(seat0Hu && seat0Hu.fromSeat === 0),
    winPatterns: seat0Hu?.winRes?.patterns ? [...seat0Hu.winRes.patterns] : [],
    winMultiplier: seat0Hu?.winRes?.multiplier || 0,
    finalScores,
    seat0ScoreDelta: finalScores[0] - startScores[0],
    tenpaiTurn: actualTenpaiTurn,
    isHuaZhu,
    huRecords,
    endReason: 'recorded',
    headline: episode.headline || '实际对局记录',
    timeline,
  };
}

function resolveActualAction(episode, stepIndex) {
  const alts = getAlternativeActionsForStep(episode, stepIndex);
  const found = alts.find((a) => a.isActual);
  if (found) return deepClonePlain(found);

  const step = episode.steps[stepIndex];
  if (step.type === 'SWAP_THREE') {
    const ids = Array.isArray(step.decisionEval?.chosenIds) ? step.decisionEval.chosenIds : [];
    const suit = step.decisionEval?.chosenSuit || SUITS[0];
    return { id: `swap-${suit}`, type: 'swap_three', suit, tileIds: ids, label: step.label || '换三张', isActual: true };
  }
  if (step.type === 'PICK_VOID') {
    const suit = extractActualVoidSuit(step) || SUITS[0];
    return { id: `void-${suit}`, type: 'pick_void', suit, label: `定缺：${SUIT_META[suit].name}`, isActual: true };
  }
  if (step.type === 'DISCARD') {
    const d = extractActualDiscard(step);
    return {
      id: `discard-${d.tileId || d.code}`,
      type: 'discard',
      tileId: d.tileId,
      code: d.code,
      tile: step.tile ? cloneTile(step.tile) : null,
      label: d.code ? `打出 ${tileShortLabel(d.code)}` : '原出牌',
      isActual: true,
    };
  }
  if (step.type === 'CLAIM') {
    const c = extractActualClaim(step);
    return { id: `claim-${c}`, type: 'claim', claim: c, label: `原响应：${c}`, isActual: true };
  }
  const sa = extractActualSelfAction(step);
  return {
    id: `self-${sa.action}`,
    type: 'self_action',
    action: sa.action,
    code: sa.code,
    label: `原操作：${sa.action}`,
    isActual: true,
  };
}

/**
 * 构造配对蒙特卡洛试验快照：
 * 固定 hands[0]、全部 rivers、全部 melds、voidSuits 与已胡对手手牌，
 * 仅将未知牌池（未胡对手手牌 + 牌墙未摸牌）确定性洗牌并按原张数重新分配。
 */
function buildShuffledTrialSnapshot(beforeSnapshot, rng) {
  const snap = createBoardSnapshot(beforeSnapshot);
  const activeOppSeats = [1, 2, 3].filter((s) => !snap.huRecords.some((r) => r.seat === s));

  const unseenPool = [];
  const oppCounts = {};
  for (const s of activeOppSeats) {
    oppCounts[s] = snap.hands[s].length;
    for (const t of snap.hands[s]) unseenPool.push(t);
  }
  for (const st of snap.wallStacks) {
    if (!st.topTaken && st.top) unseenPool.push(st.top);
    if (!st.bottomTaken && st.bottom) unseenPool.push(st.bottom);
  }

  shuffleInPlace(unseenPool, rng);

  let cursor = 0;
  for (const s of activeOppSeats) {
    const len = oppCounts[s];
    snap.hands[s] = unseenPool.slice(cursor, cursor + len);
    cursor += len;
  }
  for (const st of snap.wallStacks) {
    if (!st.topTaken && st.top) st.top = unseenPool[cursor++];
    if (!st.bottomTaken && st.bottom) st.bottom = unseenPool[cursor++];
  }

  return snap;
}

function fmtSigned(num, digits = 1) {
  const rounded = Number(num.toFixed(digits));
  return rounded > 0 ? `+${rounded}` : `${rounded}`;
}

function fmtPct(ratio) {
  return `${Math.round(Math.abs(ratio) * 100)}%`;
}

function diagnoseHindsightVsSkill(exactWall, monteCarlo, { styleProfile = null, altStyleProfile = null } = {}) {
  const exactDiff = exactWall.scoreDeltaDiff;
  const mcScoreDiff = monteCarlo.avgScoreDiff;
  const mcWinDiff = monteCarlo.winRateDiff;
  const mcBigDiff = monteCarlo.bigWinRateDiff ?? 0;
  const runs = monteCarlo.runs;

  const activeStyle = altStyleProfile || styleProfile;
  const styleName = activeStyle?.shortName || activeStyle?.name || '均衡实效流';
  const bigMode = isBigHandStyle(activeStyle);
  const fastMode = isFastSafeStyle(activeStyle);
  const crossStyle = areDifferentStyles(styleProfile, altStyleProfile);

  const condScoreDiff =
    monteCarlo.altAvgWinScore != null && monteCarlo.actualAvgWinScore != null
      ? Number((monteCarlo.altAvgWinScore - monteCarlo.actualAvgWinScore).toFixed(1))
      : 0;

  // 跨牌风专项对照（同一步：对比不同后续牌风）
  if (crossStyle) {
    const baseName = styleProfile?.shortName || styleProfile?.name || '原牌风';
    const altName = altStyleProfile?.shortName || altStyleProfile?.name || '目标牌风';
    const bigNote =
      Math.abs(mcBigDiff) >= 0.05
        ? `，大番（≥2番）和牌率 ${mcBigDiff >= 0 ? '+' : '-'}${fmtPct(mcBigDiff)}`
        : '';
    const condNote =
      monteCarlo.altAvgWinScore != null && monteCarlo.actualAvgWinScore != null
        ? `（胡牌时均分 ${monteCarlo.altAvgWinScore} vs ${monteCarlo.actualAvgWinScore}）`
        : '';
    const warning =
      (exactDiff >= 3 && mcScoreDiff <= -1.5) || (exactDiff <= -3 && mcScoreDiff >= 1.5)
        ? 'hindsight_trap'
        : Math.abs(mcScoreDiff) < 2 && Math.abs(mcWinDiff) < 0.06
          ? 'style_tradeoff'
          : mcScoreDiff > 0
            ? 'aligned_mistake'
            : 'optimal_confirmed';

    return {
      hindsightWarning: warning,
      coachVerdict: `跨牌风推演【${baseName}】vs【${altName}】（${runs} 次未知牌池）：改走「${altName}」期望分差 ${fmtSigned(mcScoreDiff)} 分、胜率差 ${mcWinDiff >= 0 ? '+' : '-'}${fmtPct(mcWinDiff)}${bigNote}${condNote}。两种路线各有侧重，按你本局追求稳赢还是追大牌灵活抉择即可！`,
    };
  }

  // 极致大牌流 / 强追大牌倾向：尊重“宁可低胜率也要冲大番”的有目的高波动选择，不以小胡胜率机械苛责
  if (bigMode) {
    // 备选路线是大牌高波动线（胜率略低，但均分不亏或胡牌均分/大番率显著更高）
    if (mcWinDiff < -0.02 && (mcScoreDiff >= 0 || condScoreDiff >= 2.5 || mcBigDiff >= 0.05)) {
      const alignedBigWin = mcScoreDiff >= 2 && exactDiff >= 0;
      return {
        hindsightWarning: alignedBigWin ? 'aligned_mistake' : 'style_tradeoff',
        coachVerdict: `大牌流高波动抉择（贴合「${styleName}」）：备选路线虽然和牌率低 ${fmtPct(mcWinDiff)}，但${
          mcBigDiff >= 0.05 ? `大番（≥2番）和牌率高 ${fmtPct(mcBigDiff)}、` : ''
        }${condScoreDiff >= 2.5 ? `赢牌均分高 ${condScoreDiff} 分、` : ''}总体期望 ${fmtSigned(mcScoreDiff)} 分。若你想贯彻底层的清一色/大对儿/七对大牌目标，这是很有目的性的进取线！`,
      };
    }

    // 实战原打法是大牌高波动线，备选是稳健小胡线（胜率更高但番值上限更低）
    if (mcWinDiff > 0.02 && (condScoreDiff <= -2.5 || mcBigDiff <= -0.05) && mcScoreDiff < 3.5) {
      return {
        hindsightWarning: mcScoreDiff <= 0 && exactDiff <= 0 ? 'optimal_confirmed' : 'style_tradeoff',
        coachVerdict: `完全符合你的「${styleName}」性格：虽然备选快胡线胜率高 ${fmtPct(mcWinDiff)}，但你的实战打法保留了更高大番上限（${
          mcBigDiff <= -0.05 ? `大番和牌率高 ${fmtPct(mcBigDiff)}，` : ''
        }赢牌均分 ${monteCarlo.actualAvgWinScore ?? '--'} vs ${monteCarlo.altAvgWinScore ?? '--'}）。这不是技术硬伤，而是主动选择的高上限搏杀路线！`,
      };
    }
  }

  // 稳健小胡流：优先强调和牌率、听牌速度与落袋稳健度
  if (fastMode) {
    if (mcWinDiff >= 0.05 && exactDiff >= 0 && mcScoreDiff >= -0.5) {
      return {
        hindsightWarning: 'aligned_mistake',
        coachVerdict: `按你的「${styleName}」视角，备选打法更稳更顺：${runs} 次未知牌池胜率高 ${fmtPct(mcWinDiff)}、期望分差 ${fmtSigned(mcScoreDiff)} 分${
          monteCarlo.altAvgTenpaiTurn != null &&
          monteCarlo.actualAvgTenpaiTurn != null &&
          monteCarlo.actualAvgTenpaiTurn - monteCarlo.altAvgTenpaiTurn >= 0.3
            ? `，且平均早 ${(monteCarlo.actualAvgTenpaiTurn - monteCarlo.altAvgTenpaiTurn).toFixed(1)} 巡下叫`
            : ''
        }，更契合先手快胡落袋的节奏。`,
      };
    }
    if (mcWinDiff <= -0.05 && exactDiff <= 0 && mcScoreDiff <= 0.5) {
      return {
        hindsightWarning: 'optimal_confirmed',
        coachVerdict: `非常贴合你的「${styleName}」打法！你的原选择胜率领先 ${fmtPct(mcWinDiff)}，稳稳守住先手节奏，没有被高风险路线带偏。`,
      };
    }
  }

  const mcFavorsAlt = mcScoreDiff >= 1.5 || mcWinDiff >= 0.04;
  const mcFavorsActual = mcScoreDiff <= -1.5 || mcWinDiff <= -0.04;

  // 1. 结果论陷阱：同牌山走向与蒙特卡洛长期期望明显背离
  if (
    (exactDiff >= 2 && mcFavorsActual) ||
    (exactDiff >= 4 && mcScoreDiff <= -0.5)
  ) {
    return {
      hindsightWarning: 'hindsight_trap',
      coachVerdict: `警惕结果论陷阱：虽然按这副固定牌山换打法能多赢 ${Math.abs(exactDiff)} 分，但在 ${runs} 次未知牌池推演中，你原本的打法长期期望反而高 ${Math.abs(mcScoreDiff).toFixed(1)} 分（胜率高 ${fmtPct(mcWinDiff)}）。这副牌只是牌序凑巧顺了备选路线，坚持原判断更科学！`,
    };
  }

  if (
    (exactDiff <= -2 && mcFavorsAlt) ||
    (exactDiff <= -4 && mcScoreDiff >= 0.5)
  ) {
    return {
      hindsightWarning: 'hindsight_trap',
      coachVerdict: `警惕结果论陷阱：虽然原打法在这副牌里靠牌山走向多拿了 ${Math.abs(exactDiff)} 分，但 ${runs} 次未知牌池推演表明备选打法长期期望高 ${mcScoreDiff.toFixed(1)} 分（胜率高 ${fmtPct(mcWinDiff)}）。不要被一次好运气掩盖了效率更高的常规定式！`,
    };
  }

  // 2. 明确失分点：同牌山与蒙特卡洛一致支持备选打法
  if (mcFavorsAlt && exactDiff >= 0) {
    return {
      hindsightWarning: 'aligned_mistake',
      coachVerdict: `同牌山与 ${runs} 次未知牌池推演一致支持换打法：不仅这副牌${exactDiff > 0 ? `能多赢 ${exactDiff} 分` : '不亏分'}，长期期望也高 ${fmtSigned(mcScoreDiff)} 分（胜率 ${mcWinDiff >= 0 ? '+' : '-'}${fmtPct(mcWinDiff)}），属于明确可修正的牌技失分点。`,
    };
  }

  // 3. 原打法最优确认：同牌山与蒙特卡洛一致支持原打法
  if (mcFavorsActual && exactDiff <= 0) {
    return {
      hindsightWarning: 'optimal_confirmed',
      coachVerdict: `原打法扎实稳健！同牌山与 ${runs} 次未知牌池推演一致支持你的选择：长期期望领先备选方案 ${Math.abs(mcScoreDiff).toFixed(1)} 分（胜率优势 ${fmtPct(mcWinDiff)}），保持这份血战牌感！`,
    };
  }

  // 4. 风格权衡（长期 EV 差距极小：< 1.5 分且胜率差 < 4%）
  let detailHint = '两者长期期望非常接近，属于稳速听牌与追大番（如清一色/对对胡/七对）之间的风格权衡。';
  if (
    monteCarlo.altAvgTenpaiTurn != null &&
    monteCarlo.actualAvgTenpaiTurn != null &&
    Math.abs(monteCarlo.altAvgTenpaiTurn - monteCarlo.actualAvgTenpaiTurn) >= 0.4
  ) {
    const altFaster = monteCarlo.altAvgTenpaiTurn < monteCarlo.actualAvgTenpaiTurn;
    detailHint = altFaster
      ? `备选打法平均早 ${(monteCarlo.actualAvgTenpaiTurn - monteCarlo.altAvgTenpaiTurn).toFixed(1)} 巡听牌，偏重先手快胡；原打法更保留番型弹性。`
      : `原打法平均早 ${(monteCarlo.altAvgTenpaiTurn - monteCarlo.actualAvgTenpaiTurn).toFixed(1)} 巡听牌，节奏更紧凑；备选打法则偏向保留做大牌空间。`;
  }
  const luckNote =
    Math.abs(exactDiff) >= 4
      ? `（注：本副固定牌山的 ${fmtSigned(exactDiff, 0)} 分差距主要来自该局特定摸牌顺序，并非长期硬伤。）`
      : '';

  return {
    hindsightWarning: 'style_tradeoff',
    coachVerdict: `风格权衡手（${runs} 次推演期望差 ${fmtSigned(mcScoreDiff)} 分、胜率差 ${mcWinDiff >= 0 ? '+' : '-'}${fmtPct(mcWinDiff)}）：${detailHint}${luckNote}`,
  };
}

/**
 * 运行完整双轨反事实平行宇宙推演（同牌山精确推演 + 配对防结果论蒙特卡洛）
 * 支持 options.styleProfile（默认继承 episode.styleProfile）以及 options.altStyleProfile 跨牌风对照。
 * 绝不修改入参 episode 或其内部任何 snapshot。
 */
export async function runCounterfactual(episode, stepIndex, altAction, options = {}) {
  const INVALID_CF_MSG = '该步骤不可进行反事实推演（仅支持玩家决策步骤且须含完整牌桌快照）';
  if (
    !episode ||
    !Array.isArray(episode.steps) ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    stepIndex >= episode.steps.length
  ) {
    throw new Error(INVALID_CF_MSG);
  }
  const step = episode.steps[stepIndex];
  const beforeSnapshot = step?.beforeSnapshot;
  if (!step || !beforeSnapshot || step.actorSeat !== 0 || !BRANCHABLE_STEP_TYPES.has(step.type)) {
    throw new Error(INVALID_CF_MSG);
  }

  const monteCarloRuns = Math.max(1, Number(options.monteCarloRuns ?? 20));
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const baseStyleProfile =
    options.styleProfile !== undefined
      ? normalizeStyleProfile(options.styleProfile)
      : normalizeStyleProfile(episode.styleProfile);
  const altStyleProfile =
    options.altStyleProfile !== undefined
      ? normalizeStyleProfile(options.altStyleProfile)
      : baseStyleProfile;
  const isCrossStyleMode = areDifferentStyles(baseStyleProfile, altStyleProfile);

  const startScores = getEpisodeStartScores(episode);
  const actualAction = resolveActualAction(episode, stepIndex);
  const normalizedAlt = altAction ? deepClonePlain(altAction) : deepClonePlain(actualAction);

  const { actualTenpaiTurn, seat0DiscardsBeforeBranch, tenpaiBeforeBranch } =
    inspectEpisodeTenpaiTimeline(episode, stepIndex);

  // 1. 同牌山精确平行宇宙对比
  const hasRecordedCompletion =
    Array.isArray(episode.finalScores) &&
    episode.finalScores.length === 4 &&
    (Boolean(episode.headline) || episode.steps[episode.steps.length - 1]?.afterSnapshot?.phase === 'ROUND_END');

  // 若用户正在做「同一步跨牌风对比（如稳健小胡流 vs 极致大牌流）」，两侧均按各自牌风在同牌山推演以保持公平对照
  const useSimulatedActualForStyleCompare =
    isCrossStyleMode &&
    normalizedAlt.isActual &&
    areDifferentStyles(baseStyleProfile, normalizeStyleProfile(episode.styleProfile));

  const exactActual =
    hasRecordedCompletion && !useSimulatedActualForStyleCompare
      ? buildRecordedActualOutcome(episode, stepIndex, startScores, actualTenpaiTurn)
      : simulateBranchFromSnapshot(beforeSnapshot, actualAction, {
          recordTimeline: true,
          useEvaluatorForSeat0: true,
          startScores,
          baseSeat0Turn: seat0DiscardsBeforeBranch,
          priorTenpaiTurn: tenpaiBeforeBranch,
          styleProfile: baseStyleProfile,
        });

  const exactAlt = simulateBranchFromSnapshot(beforeSnapshot, normalizedAlt, {
    recordTimeline: true,
    useEvaluatorForSeat0: true,
    startScores,
    baseSeat0Turn: seat0DiscardsBeforeBranch,
    priorTenpaiTurn: tenpaiBeforeBranch,
    styleProfile: altStyleProfile,
  });

  const exactWall = {
    actual: exactActual,
    alt: exactAlt,
    scoreDeltaDiff: exactAlt.seat0ScoreDelta - exactActual.seat0ScoreDelta,
    tenpaiTurnDiff:
      exactAlt.tenpaiTurn != null && exactActual.tenpaiTurn != null
        ? exactAlt.tenpaiTurn - exactActual.tenpaiTurn
        : null,
    winChanged: exactAlt.won !== exactActual.won,
  };

  if (onProgress) onProgress(0, monteCarloRuns);

  // 2. 防结果论配对蒙特卡洛推演（每轮同未知牌池配对运行 actual vs alt，显著降低方差）
  let actualWins = 0;
  let altWins = 0;
  let actualBigWins = 0;
  let altBigWins = 0;
  let actualWinScoreSum = 0;
  let altWinScoreSum = 0;
  let actualScoreSum = 0;
  let altScoreSum = 0;
  let actualTenpaiSum = 0;
  let actualTenpaiCnt = 0;
  let altTenpaiSum = 0;
  let altTenpaiCnt = 0;
  let altBetterCount = 0;
  let actualBetterCount = 0;
  let tieCount = 0;

  const baseSeed = Number(episode.seedInt) || 1;
  const yieldBatchSize = 4;

  for (let k = 0; k < monteCarloRuns; k++) {
    const trialSeed = (baseSeed + 7919 * (k + 1) + stepIndex * 31) >>> 0;
    const rng = buildRng(trialSeed);
    const trialSnap = buildShuffledTrialSnapshot(beforeSnapshot, rng);

    const resActual = simulateBranchFromSnapshot(trialSnap, actualAction, {
      recordTimeline: false,
      useEvaluatorForSeat0: false,
      startScores,
      baseSeat0Turn: seat0DiscardsBeforeBranch,
      priorTenpaiTurn: tenpaiBeforeBranch,
      styleProfile: baseStyleProfile,
    });

    const resAlt = simulateBranchFromSnapshot(trialSnap, normalizedAlt, {
      recordTimeline: false,
      useEvaluatorForSeat0: false,
      startScores,
      baseSeat0Turn: seat0DiscardsBeforeBranch,
      priorTenpaiTurn: tenpaiBeforeBranch,
      styleProfile: altStyleProfile,
    });

    if (resActual.won) {
      actualWins++;
      actualWinScoreSum += resActual.seat0ScoreDelta;
      if (resActual.winMultiplier >= 4) actualBigWins++;
    }
    if (resAlt.won) {
      altWins++;
      altWinScoreSum += resAlt.seat0ScoreDelta;
      if (resAlt.winMultiplier >= 4) altBigWins++;
    }
    actualScoreSum += resActual.seat0ScoreDelta;
    altScoreSum += resAlt.seat0ScoreDelta;

    if (resActual.tenpaiTurn != null) {
      actualTenpaiSum += resActual.tenpaiTurn;
      actualTenpaiCnt++;
    }
    if (resAlt.tenpaiTurn != null) {
      altTenpaiSum += resAlt.tenpaiTurn;
      altTenpaiCnt++;
    }

    if (resAlt.seat0ScoreDelta > resActual.seat0ScoreDelta) altBetterCount++;
    else if (resAlt.seat0ScoreDelta < resActual.seat0ScoreDelta) actualBetterCount++;
    else tieCount++;

    if (onProgress) onProgress(k + 1, monteCarloRuns);

    // 定期让出主线程事件循环，保持 60fps UI 丝滑响应
    if ((k + 1) % yieldBatchSize === 0 && k + 1 < monteCarloRuns) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  const actualWinRate = actualWins / monteCarloRuns;
  const altWinRate = altWins / monteCarloRuns;
  const actualBigWinRate = actualBigWins / monteCarloRuns;
  const altBigWinRate = altBigWins / monteCarloRuns;
  const actualAvgScore = Number((actualScoreSum / monteCarloRuns).toFixed(2));
  const altAvgScore = Number((altScoreSum / monteCarloRuns).toFixed(2));
  const actualAvgWinScore = actualWins > 0 ? Number((actualWinScoreSum / actualWins).toFixed(1)) : null;
  const altAvgWinScore = altWins > 0 ? Number((altWinScoreSum / altWins).toFixed(1)) : null;
  const actualAvgTenpaiTurn = actualTenpaiCnt > 0 ? Number((actualTenpaiSum / actualTenpaiCnt).toFixed(1)) : null;
  const altAvgTenpaiTurn = altTenpaiCnt > 0 ? Number((altTenpaiSum / altTenpaiCnt).toFixed(1)) : null;

  const monteCarlo = {
    runs: monteCarloRuns,
    actualWinRate,
    altWinRate,
    winRateDiff: Number((altWinRate - actualWinRate).toFixed(4)),
    actualBigWinRate,
    altBigWinRate,
    bigWinRateDiff: Number((altBigWinRate - actualBigWinRate).toFixed(4)),
    actualAvgScore,
    altAvgScore,
    avgScoreDiff: Number((altAvgScore - actualAvgScore).toFixed(2)),
    actualAvgWinScore,
    altAvgWinScore,
    actualAvgTenpaiTurn,
    altAvgTenpaiTurn,
    actualTenpaiRate: actualTenpaiCnt / monteCarloRuns,
    altTenpaiRate: altTenpaiCnt / monteCarloRuns,
    actualWins,
    altWins,
    actualBigWins,
    altBigWins,
    altBetterCount,
    actualBetterCount,
    tieCount,
  };

  // 3. 结果论 vs 牌技综合诊断（尊重个人牌风目标与大牌高波动选择）
  const { hindsightWarning, coachVerdict } = diagnoseHindsightVsSkill(exactWall, monteCarlo, {
    styleProfile: baseStyleProfile,
    altStyleProfile,
  });

  return {
    stepIndex,
    stepType: step.type,
    actualAction,
    altAction: normalizedAlt,
    styleProfile: baseStyleProfile,
    altStyleProfile,
    startScores,
    exactWall,
    monteCarlo,
    hindsightWarning,
    coachVerdict,
  };
}

// ---------- 7. 按任意牌风视角无损重评历史对局（reEvaluateEpisodeWithStyle） ----------

function buildAvailableSelfActionsFromSnapshot(before) {
  const hand = sanitizeTiles(before?.hands?.[0]);
  const melds = sanitizeMelds(before?.melds?.[0]);
  const voidSuit = before?.voidSuits?.[0] || null;
  const remainingWall =
    typeof before?.remainingWall === 'number'
      ? before.remainingWall
      : Array.isArray(before?.wallStacks)
        ? countRemainingInStacks(before.wallStacks)
        : 0;

  const huRes =
    hand.length > 0
      ? evaluateWin(hand, melds, voidSuit, {
          isZimo: true,
          isGangShangHua: Boolean(before?.lastActionWasKong),
        })
      : null;

  const concealedCodes = [];
  const addCodes = [];
  if (remainingWall > 0) {
    const codeCounts = new Map();
    for (const t of hand) {
      if (voidSuit && t.suit === voidSuit) continue;
      codeCounts.set(t.code, (codeCounts.get(t.code) || 0) + 1);
    }
    for (const [code, cnt] of codeCounts.entries()) {
      if (cnt === 4) concealedCodes.push(code);
    }
    for (const m of melds) {
      if (m.type === 'pong') {
        const lead = m.tiles?.[0];
        const code = lead?.code;
        if (code && lead.suit !== voidSuit && hand.some((t) => t.code === code)) {
          addCodes.push(code);
        }
      }
    }
  }

  return {
    hu: huRes || false,
    concealed_kong: concealedCodes.length > 0 ? concealedCodes : false,
    add_kong: addCodes.length > 0 ? addCodes : false,
  };
}

/**
 * 在不修改原 episode 的前提下，按指定 styleProfile 实时重评整局所有玩家核心决策
 * （PICK_VOID / DISCARD / CLAIM / SELF_ACTION），保留 opening / sorting 评分并重算五维 evalSummary。
 */
export function reEvaluateEpisodeWithStyle(episode, styleProfile) {
  if (!episode || typeof episode !== 'object' || !Array.isArray(episode.steps)) {
    throw new Error('Invalid episode for reEvaluateEpisodeWithStyle');
  }

  const resolvedStyle =
    normalizeStyleProfile(styleProfile) ||
    normalizeStyleProfile(episode.styleProfile) ||
    resolveStyleProfile(null, 'balanced');

  const nextSteps = [];
  for (const step of episode.steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) continue;

    const clonedStep = {
      ...step,
      stepIndex: nextSteps.length,
      tile: isValidTileObj(step.tile) ? cloneTile(step.tile) : null,
      decisionEval:
        step.decisionEval && typeof step.decisionEval === 'object' ? deepClonePlain(step.decisionEval) : null,
    };

    if (
      step.actorSeat !== 0 ||
      !step.beforeSnapshot ||
      typeof step.beforeSnapshot !== 'object' ||
      !BRANCHABLE_STEP_TYPES.has(step.type)
    ) {
      nextSteps.push(clonedStep);
      continue;
    }

    const before = step.beforeSnapshot;
    const handTiles = sanitizeTiles(before.hands?.[0]);
    const melds = sanitizeMelds(before.melds?.[0]);
    const voidSuit = before.voidSuits?.[0] || null;
    const visibleCounts = computeVisibleTileCounts(before, 0);
    const remainingWall =
      typeof before.remainingWall === 'number'
        ? before.remainingWall
        : Array.isArray(before.wallStacks)
          ? countRemainingInStacks(before.wallStacks)
          : 0;
    const rivers = [0, 1, 2, 3].map((s) => sanitizeTiles(before.rivers?.[s]));
    const opponentMelds = [1, 2, 3].map((s) => sanitizeMelds(before.melds?.[s]));
    const opponentVoids = [1, 2, 3].map((s) => before.voidSuits?.[s] ?? null);
    const turnNumber = Math.max(1, Number(step.turnNumber) || rivers[0].length + 1);

    try {
      if (step.type === 'SWAP_THREE') {
        const chosenIds = Array.isArray(step.decisionEval?.chosenIds) ? step.decisionEval.chosenIds : [];
        if (chosenIds.length === 3 && handTiles.length >= 3) {
          clonedStep.decisionEval = evaluateSwapThreeDecision({
            handTiles,
            chosenIds,
            direction: step.decisionEval?.direction || pickSwapDirection(before.dice?.d1 || 1, before.dice?.d2 || 1).id,
            styleProfile: resolvedStyle,
          });
        }
      } else if (step.type === 'PICK_VOID') {
        const chosenVoid = extractActualVoidSuit(step);
        if (chosenVoid && handTiles.length > 0) {
          clonedStep.decisionEval = evaluateVoidDecision({
            handTiles,
            chosenVoid,
            styleProfile: resolvedStyle,
          });
        }
      } else if (step.type === 'DISCARD') {
        const actualDisc = extractActualDiscard(step);
        const chosenTile =
          (actualDisc.tileId && handTiles.find((t) => t.id === actualDisc.tileId)) ||
          (actualDisc.code && handTiles.find((t) => t.code === actualDisc.code)) ||
          (isValidTileObj(step.tile) ? step.tile : null);
        if (chosenTile && handTiles.length > 0) {
          clonedStep.decisionEval = evaluateDiscardDecision({
            handTiles,
            melds,
            voidSuit,
            chosenTile,
            visibleCounts,
            remainingWall,
            rivers,
            opponentMelds,
            opponentVoids,
            turnNumber,
            styleProfile: resolvedStyle,
          });
        }
      } else if (step.type === 'CLAIM') {
        const pc = before.pendingClaim && typeof before.pendingClaim === 'object' ? before.pendingClaim : null;
        const discardTile = isValidTileObj(pc?.tile)
          ? pc.tile
          : isValidTileObj(step.tile)
            ? step.tile
            : null;
        const rawOpts = pc?.options && typeof pc.options === 'object' ? pc.options : { pass: true };
        const availableOptions = {
          ...rawOpts,
          ...(rawOpts.hu && typeof rawOpts.hu === 'object'
            ? {
                hu: {
                  ...rawOpts.hu,
                  patterns: Array.isArray(rawOpts.hu.patterns) ? [...rawOpts.hu.patterns] : ['平胡'],
                  multiplier: Number(rawOpts.hu.multiplier) > 0 ? Number(rawOpts.hu.multiplier) : 1,
                },
              }
            : {}),
        };
        const chosenAction = extractActualClaim(step);
        if (discardTile && handTiles.length > 0) {
          clonedStep.decisionEval = evaluateClaimDecision({
            handTiles,
            melds,
            voidSuit,
            discardTile,
            availableOptions,
            chosenAction,
            visibleCounts,
            remainingWall,
            rivers,
            opponentMelds,
            opponentVoids,
            turnNumber,
            styleProfile: resolvedStyle,
          });
        }
      } else if (step.type === 'SELF_ACTION') {
        if (handTiles.length > 0) {
          const availableActions = buildAvailableSelfActionsFromSnapshot(before);
          const sa = extractActualSelfAction(step);
          const chosenAction =
            sa.action === 'skip'
              ? 'discard'
              : sa.code
                ? { action: sa.action, code: sa.code }
                : sa.action;
          clonedStep.decisionEval = evaluateSelfActionDecision({
            handTiles,
            melds,
            voidSuit,
            availableActions,
            chosenAction,
            visibleCounts,
            remainingWall,
            styleProfile: resolvedStyle,
          });
        }
      }
    } catch {
      // 快照残缺或损坏时安全保留原 decisionEval，不中断整局重评
    }

    nextSteps.push(clonedStep);
  }

  const decisionEntries = nextSteps
    .filter((st) => st.decisionEval && typeof st.decisionEval === 'object')
    .map((st) => ({
      stepIndex: st.stepIndex,
      turnNumber: st.turnNumber,
      label: st.label,
      eval: st.decisionEval,
    }));

  const lastSnap =
    nextSteps.length > 0
      ? nextSteps[nextSteps.length - 1].afterSnapshot || nextSteps[nextSteps.length - 1].beforeSnapshot
      : null;
  const huRecords = Array.isArray(episode.huRecords) ? episode.huRecords : Array.isArray(lastSnap?.huRecords) ? lastSnap.huRecords : [];
  const seat0Won = huRecords.some((r) => r?.seat === 0);
  const isHuaZhu =
    !seat0Won && lastSnap && typeof lastSnap === 'object'
      ? hasVoidSuit(sanitizeTiles(lastSnap.hands?.[0]), sanitizeMelds(lastSnap.melds?.[0]), lastSnap.voidSuits?.[0] || null)
      : false;

  const evalSummary = summarizeEpisodeEval(
    decisionEntries,
    {
      isHuaZhu,
      roundMetrics: episode.roundMetrics,
      styleProfile: resolvedStyle,
    },
    resolvedStyle,
  );

  return {
    ...episode,
    styleProfile: deepClonePlain(resolvedStyle),
    steps: nextSteps,
    evalSummary,
  };
}

// ---------- 8. 从历史步骤分叉重开实战（buildForkState） ----------

/**
 * 构建用于加载回 app.js 实战牌桌的分叉状态（绝不修改原 episode；若快照缺失或已裁剪则返回 null）
 */
export function buildForkState(episode, stepIndex, altAction = null) {
  if (
    !episode ||
    episode.snapshotsTrimmed ||
    !Array.isArray(episode.steps) ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    stepIndex >= episode.steps.length
  ) {
    return null;
  }
  const step = episode.steps[stepIndex];
  const sourceSnap = step?.beforeSnapshot;
  if (!sourceSnap || !Array.isArray(sourceSnap.wallStacks) || sourceSnap.wallStacks.length === 0) {
    return null;
  }

  const snapshot = createBoardSnapshot(sourceSnap);
  const { wallStacks, wallState } = restoreWallStateFromSnapshot(snapshot);
  const clonedAlt = altAction ? deepClonePlain(altAction) : null;

  return {
    snapshot,
    wallStacks,
    wallState,
    pendingAltAction: clonedAlt,
    forkMeta: {
      sourceEpisodeId: episode.id ?? null,
      sourceSeedStr: episode.seedStr ?? '',
      sourceSeedInt: episode.seedInt ?? 0,
      forkedFromStep: stepIndex,
      forkedStepType: step.type ?? null,
      forkedTurnNumber: step.turnNumber ?? 0,
      appliedAltAction: clonedAlt,
    },
  };
}
