/**
 * 移动端 / 桌面端对局中自动存档与刷新恢复（纯函数 + 存储安全 ES 模块）
 *
 * 解决 iOS Safari / Android Chrome 后台切回重载导致半局血战进度丢失的问题：
 * - 仅读写专属键 `mahjong-paigan-live-session-v1`，绝不触碰历史战绩/设置/错题本等其他键
 * - 严格执行 108 张牌守恒与唯一 ID 校验，损坏或被篡改的数据一律安全返回 null
 */

import { SUITS, SUIT_META, tileCode } from './tiles.js';
import { TOTAL_STACKS, getRemainingWallCount } from './rules.js';

export const LIVE_SESSION_KEY = 'mahjong-paigan-live-session-v1';
export const LIVE_SESSION_VERSION = 1;
export const RESUMABLE_PHASES = new Set([
  'SWAP_THREE',
  'SORT_AND_VOID',
  'PLAY_DRAW',
  'PLAY_DISCARD',
  'CLAIM_PROMPT',
]);

const VALID_SUITS = new Set(SUITS);
const MULTI_HU_ID_RE = /^(.+)__hu([0-3])$/;
const TOTAL_TILES = TOTAL_STACKS * 2; // 108
const MAX_RECORDED_STEPS = 160;

export function isResumablePhase(phase) {
  return typeof phase === 'string' && RESUMABLE_PHASES.has(phase);
}

// ---------- 内部校验与深度克隆工具 ----------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidSeat(value) {
  return Number.isInteger(value) && value >= 0 && value <= 3;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function deepCloneJsonSafe(value, seen = new WeakSet()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => {
      const cloned = deepCloneJsonSafe(item, seen);
      return cloned === undefined ? null : cloned;
    });
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    const cloned = deepCloneJsonSafe(value[key], seen);
    if (cloned !== undefined) {
      out[key] = cloned;
    }
  }
  seen.delete(value);
  return out;
}

function cloneTileRaw(t) {
  if (!isPlainObject(t)) return null;
  const out = {
    id: t.id,
    suit: t.suit,
    rank: t.rank,
    code:
      typeof t.code === 'string'
        ? t.code
        : VALID_SUITS.has(t.suit) && Number.isInteger(t.rank)
          ? tileCode(t.suit, t.rank)
          : '',
  };
  if (Number.isInteger(t.copy)) {
    out.copy = t.copy;
  }
  return out;
}

function validateAndCloneTile(t) {
  if (!isPlainObject(t)) return null;
  if (typeof t.id !== 'string' || t.id.trim().length === 0) return null;
  if (typeof t.suit !== 'string' || !VALID_SUITS.has(t.suit)) return null;
  if (!Number.isInteger(t.rank) || t.rank < 1 || t.rank > 9) return null;
  const expectedCode = tileCode(t.suit, t.rank);
  if (t.code !== undefined && t.code !== expectedCode) return null;

  const cloned = {
    id: t.id,
    suit: t.suit,
    rank: t.rank,
    code: expectedCode,
  };
  if (Number.isInteger(t.copy)) {
    cloned.copy = t.copy;
  }
  return cloned;
}

function cloneMeldRaw(m) {
  if (!isPlainObject(m)) return null;
  const base = deepCloneJsonSafe(m);
  base.tiles = Array.isArray(m.tiles) ? m.tiles.map(cloneTileRaw) : [];
  return base;
}

function cloneWallStackRaw(s) {
  if (!isPlainObject(s)) return null;
  return {
    globalIndex: s.globalIndex,
    wallSeat: s.wallSeat,
    posInWall: s.posInWall,
    top: cloneTileRaw(s.top),
    bottom: cloneTileRaw(s.bottom),
    topTaken: Boolean(s.topTaken),
    bottomTaken: Boolean(s.bottomTaken),
  };
}

function cloneForkMeta(forkMeta) {
  if (!isPlainObject(forkMeta)) return null;
  const out = {};
  for (const key of Object.keys(forkMeta)) {
    if (key === 'sourceEpisode') {
      const ep = forkMeta.sourceEpisode;
      // 避免把包含完整历史快照的大体积 episode 嵌入实时存档触发移动端子配额限制
      if (isPlainObject(ep) && Array.isArray(ep.steps)) {
        if (out.sourceEpisodeId === undefined && forkMeta.sourceEpisodeId === undefined && typeof ep.id === 'string') {
          out.sourceEpisodeId = ep.id;
        }
        continue;
      }
    }
    const cloned = deepCloneJsonSafe(forkMeta[key]);
    if (cloned !== undefined) {
      out[key] = cloned;
    }
  }
  return out;
}

function sanitizeCompactRecordedStep(rawStep, index) {
  if (!isPlainObject(rawStep)) return null;
  if (typeof rawStep.type !== 'string' || rawStep.type.trim().length === 0) return null;
  const tile = rawStep.tile ? validateAndCloneTile(rawStep.tile) : null;
  return {
    stepIndex: index,
    turnNumber: Number.isInteger(rawStep.turnNumber) && rawStep.turnNumber >= 0 ? rawStep.turnNumber : 0,
    type: rawStep.type,
    actorSeat: isValidSeat(rawStep.actorSeat) ? rawStep.actorSeat : 0,
    label: typeof rawStep.label === 'string' ? rawStep.label : '',
    detail: typeof rawStep.detail === 'string' ? rawStep.detail : '',
    tile,
    timestampMs: isFiniteNumber(rawStep.timestampMs) && rawStep.timestampMs >= 0 ? rawStep.timestampMs : 0,
    // 不把每步重型 108 张快照塞进实时存档，仅保留核心轨迹与决策评分（避免移动端配额超限）
    beforeSnapshot: null,
    afterSnapshot: null,
    decisionEval: isPlainObject(rawStep.decisionEval) ? deepCloneJsonSafe(rawStep.decisionEval) : null,
  };
}

function serializeRecordedSteps(recorder) {
  const rawSteps = Array.isArray(recorder?.steps) ? recorder.steps : [];
  if (rawSteps.length === 0) return [];
  const sliced = rawSteps.slice(-MAX_RECORDED_STEPS);
  const out = [];
  for (const st of sliced) {
    const clean = sanitizeCompactRecordedStep(st, out.length);
    if (clean) out.push(clean);
  }
  return out;
}

function sanitizeKongPayouts(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const entry of rawList) {
    if (!isPlainObject(entry)) continue;
    if (!isValidSeat(entry.seat)) continue;
    if (!Array.isArray(entry.transfers)) continue;
    const transfers = [];
    for (const tr of entry.transfers) {
      if (!isPlainObject(tr) || !isValidSeat(tr.from) || !isFiniteNumber(tr.amount) || tr.amount <= 0) continue;
      transfers.push({ from: tr.from, amount: Number(tr.amount) });
    }
    if (transfers.length === 0) continue;
    const totalAmount = transfers.reduce((s, t) => s + t.amount, 0);
    out.push({
      seat: entry.seat,
      kongType: entry.kongType === 'concealed' || entry.kongType === 'add' ? entry.kongType : 'point',
      transfers,
      totalAmount,
      transferred: Boolean(entry.transferred),
      refunded: Boolean(entry.refunded),
    });
  }
  return out;
}

function sanitizeSwapReceivedIds(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.filter((id) => typeof id === 'string' && id.trim().length > 0).slice(0, 6);
}

function sanitizeScoreLedger(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList.slice(-120)) {
    if (!isPlainObject(item)) continue;
    if (!Array.isArray(item.deltas) || item.deltas.length !== 4) continue;
    const deltas = item.deltas.map((d) => Number(d));
    if (deltas.some((d) => !isFiniteNumber(d))) continue;
    if (deltas.every((d) => d === 0)) continue;
    out.push({
      reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim().slice(0, 120) : '积分变动',
      deltas,
    });
  }
  return out;
}

function countTakenSlots(stacks) {
  let taken = 0;
  for (const s of stacks) {
    if (s?.topTaken) taken++;
    if (s?.bottomTaken) taken++;
  }
  return taken;
}

function getDefaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

// ---------- 序列化 ----------

/**
 * 将当前进行中的全流程对局（含分叉接管局）序列化为 JSON 安全的深度克隆快照。
 * 非可恢复阶段、非 full 模式或缺少牌墙状态时返回 null。
 */
export function serializeLiveSession(state) {
  if (!isPlainObject(state)) return null;
  if (!isResumablePhase(state.phase)) return null;
  if (state.gameMode !== 'full') return null;
  if (!isPlainObject(state.wallState) || !Array.isArray(state.wallState.stacks)) return null;

  const wallStacks = state.wallState.stacks.map(cloneWallStackRaw);
  const scores = Array.isArray(state.scores) ? state.scores.map((v) => Number(v)) : [100, 100, 100, 100];
  const roundStartScores = Array.isArray(state.roundStartScores)
    ? state.roundStartScores.map((v) => Number(v))
    : scores.slice();

  const hands = [0, 1, 2, 3].map((seat) =>
    Array.isArray(state.hands?.[seat]) ? state.hands[seat].map(cloneTileRaw) : [],
  );
  const melds = [0, 1, 2, 3].map((seat) =>
    Array.isArray(state.melds?.[seat]) ? state.melds[seat].map(cloneMeldRaw) : [],
  );
  const rivers = [0, 1, 2, 3].map((seat) =>
    Array.isArray(state.rivers?.[seat]) ? state.rivers[seat].map(cloneTileRaw) : [],
  );
  const voidSuits = [0, 1, 2, 3].map((seat) => state.voidSuits?.[seat] ?? null);
  const huRecords = Array.isArray(state.huRecords) ? state.huRecords.map((r) => deepCloneJsonSafe(r)) : [];

  const wallStartGlobalIndex = state.wallState.startGlobalIndex;
  const wallTotalDrawn =
    typeof state.wallState.totalDrawn === 'number'
      ? state.wallState.totalDrawn
      : countTakenSlots(state.wallState.stacks);

  const remainingWall = getRemainingWallCount(state.wallState);
  const recordedSteps = serializeRecordedSteps(state.recorder);
  const recorderTurnCounter =
    Number.isInteger(state.recorder?.turnCounter) && state.recorder.turnCounter >= 0
      ? state.recorder.turnCounter
      : 0;

  return {
    version: LIVE_SESSION_VERSION,
    savedAt: Date.now(),
    seedStr: typeof state.seedStr === 'string' ? state.seedStr : '',
    seedInt: isFiniteNumber(state.seedInt) ? state.seedInt : 0,
    roundNo: Number.isInteger(state.roundNo) && state.roundNo >= 0 ? state.roundNo : 0,
    dealerSeat: state.dealerSeat,
    countRule: state.countRule === 'min' ? 'min' : 'sum',
    dealerRule: state.dealerRule === 'rotate' ? 'rotate' : 'self',
    gameMode: state.gameMode,
    coachMode: state.coachMode === 'strict' ? 'strict' : 'coach',
    swapThree: Boolean(state.swapThree),
    swapDone: Boolean(state.swapDone),
    swapSummary:
      typeof state.swapSummary === 'string'
        ? state.swapSummary || null
        : isPlainObject(state.swapSummary)
          ? deepCloneJsonSafe(state.swapSummary)
          : null,
    swapReceivedIds: sanitizeSwapReceivedIds(state.swapReceivedIds),
    taxRefund: Boolean(state.taxRefund),
    callTransfer: Boolean(state.callTransfer),
    kongPayouts: sanitizeKongPayouts(state.kongPayouts),
    scoreLedger: sanitizeScoreLedger(state.scoreLedger),
    phase: state.phase,
    turnSeat: state.turnSeat,
    turnCount: Number.isInteger(state.turnCount) && state.turnCount >= 0 ? state.turnCount : 0,
    dice: isPlainObject(state.dice)
      ? { d1: Number(state.dice.d1), d2: Number(state.dice.d2) }
      : { d1: 1, d2: 1 },
    opening: isPlainObject(state.opening) ? deepCloneJsonSafe(state.opening) : null,
    breakPoint: isPlainObject(state.breakPoint) ? deepCloneJsonSafe(state.breakPoint) : null,
    scores,
    roundStartScores,
    hands,
    melds,
    rivers,
    voidSuits,
    huRecords,
    wallStacks,
    wallStartGlobalIndex,
    wallTotalDrawn,
    remainingWall,
    drawnTileId: typeof state.drawnTileId === 'string' ? state.drawnTileId : null,
    pendingKongDraw: Boolean(state.pendingKongDraw),
    lastActionWasKong: Boolean(state.lastActionWasKong),
    lastDiscard: isPlainObject(state.lastDiscard) ? deepCloneJsonSafe(state.lastDiscard) : null,
    pendingClaim: isPlainObject(state.pendingClaim) ? deepCloneJsonSafe(state.pendingClaim) : null,
    roundMetrics: isPlainObject(state.roundMetrics) ? deepCloneJsonSafe(state.roundMetrics) : null,
    forkMeta: cloneForkMeta(state.forkMeta),
    recordedSteps,
    recorderTurnCounter,
  };
}

// ---------- 严格校验器 ----------

function validateScoresArray(arr) {
  if (!Array.isArray(arr) || arr.length !== 4) return null;
  const out = [];
  for (let i = 0; i < 4; i++) {
    if (!isFiniteNumber(arr[i])) return null;
    out.push(arr[i]);
  }
  return out;
}

function validateHuRecords(rawRecords) {
  if (rawRecords === undefined) return [];
  if (!Array.isArray(rawRecords)) return null;
  const out = [];
  for (const r of rawRecords) {
    if (!isPlainObject(r)) return null;
    if (!isValidSeat(r.seat) || !isValidSeat(r.fromSeat)) return null;
    const tile = validateAndCloneTile(r.tile);
    if (!tile) return null;
    if (!isPlainObject(r.winRes)) return null;
    const cloned = deepCloneJsonSafe(r);
    cloned.tile = tile;
    out.push(cloned);
  }
  return out;
}

function isVerifiedMultiHuClone(entry, realTileById, huRecords) {
  const { seat, tile, baseId } = entry;
  const baseTile = realTileById.get(baseId);
  if (!baseTile || baseTile.suit !== tile.suit || baseTile.rank !== tile.rank) {
    return false;
  }
  const matchingRecords = huRecords.filter(
    (r) =>
      r.fromSeat !== r.seat &&
      r.tile.suit === tile.suit &&
      r.tile.rank === tile.rank &&
      (r.tile.id === baseId || r.tile.id === tile.id),
  );
  if (matchingRecords.length < 2) return false;
  const ownRecord = matchingRecords.find((r) => r.seat === seat);
  if (!ownRecord) return false;
  return matchingRecords.some((r) => r.seat !== seat && r.fromSeat === ownRecord.fromSeat);
}

/**
 * 严格校验并清洗对局存档对象；任一不变量不满足即返回 null（绝不抛异常）。
 */
export function validateLiveSession(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== LIVE_SESSION_VERSION) return null;
  if (!isResumablePhase(raw.phase)) return null;
  if (raw.gameMode !== 'full') return null;

  if (!isValidSeat(raw.dealerSeat) || !isValidSeat(raw.turnSeat)) return null;

  if (raw.savedAt !== undefined && (!isFiniteNumber(raw.savedAt) || raw.savedAt < 0)) return null;
  if (raw.seedStr !== undefined && typeof raw.seedStr !== 'string') return null;
  if (raw.seedInt !== undefined && !isFiniteNumber(raw.seedInt)) return null;
  if (raw.roundNo !== undefined && (!Number.isInteger(raw.roundNo) || raw.roundNo < 0)) return null;
  if (raw.turnCount !== undefined && (!Number.isInteger(raw.turnCount) || raw.turnCount < 0)) return null;
  if (raw.countRule !== undefined && raw.countRule !== 'sum' && raw.countRule !== 'min') return null;
  if (raw.dealerRule !== undefined && raw.dealerRule !== 'self' && raw.dealerRule !== 'rotate') return null;
  if (raw.coachMode !== undefined && raw.coachMode !== 'coach' && raw.coachMode !== 'strict') return null;

  const scores = validateScoresArray(raw.scores);
  if (!scores) return null;
  const roundStartScores =
    raw.roundStartScores === undefined || raw.roundStartScores === null
      ? scores.slice()
      : validateScoresArray(raw.roundStartScores);
  if (!roundStartScores) return null;

  let dice = { d1: 1, d2: 1 };
  if (raw.dice !== undefined && raw.dice !== null) {
    if (!isPlainObject(raw.dice)) return null;
    if (
      !Number.isInteger(raw.dice.d1) ||
      raw.dice.d1 < 1 ||
      raw.dice.d1 > 6 ||
      !Number.isInteger(raw.dice.d2) ||
      raw.dice.d2 < 1 ||
      raw.dice.d2 > 6
    ) {
      return null;
    }
    dice = { d1: raw.dice.d1, d2: raw.dice.d2 };
  }

  if (!Array.isArray(raw.hands) || raw.hands.length !== 4) return null;
  if (!Array.isArray(raw.melds) || raw.melds.length !== 4) return null;
  if (!Array.isArray(raw.rivers) || raw.rivers.length !== 4) return null;
  if (!Array.isArray(raw.voidSuits) || raw.voidSuits.length !== 4) return null;

  const voidSuits = [];
  for (let s = 0; s < 4; s++) {
    const v = raw.voidSuits[s];
    if (v !== null && (typeof v !== 'string' || !VALID_SUITS.has(v))) return null;
    voidSuits.push(v);
  }

  const huRecords = validateHuRecords(raw.huRecords);
  if (!huRecords) return null;

  // 牌墙结构校验
  if (!Array.isArray(raw.wallStacks) || raw.wallStacks.length !== TOTAL_STACKS) return null;
  if (
    !Number.isInteger(raw.wallStartGlobalIndex) ||
    raw.wallStartGlobalIndex < 0 ||
    raw.wallStartGlobalIndex >= TOTAL_STACKS
  ) {
    return null;
  }
  if (!Number.isInteger(raw.wallTotalDrawn) || raw.wallTotalDrawn < 0 || raw.wallTotalDrawn > TOTAL_TILES) {
    return null;
  }
  if (
    raw.remainingWall !== undefined &&
    (!Number.isInteger(raw.remainingWall) || raw.remainingWall < 0 || raw.remainingWall > TOTAL_TILES)
  ) {
    return null;
  }

  // 108 张牌守恒与唯一 ID 集合校验
  const allSeenIds = new Set();
  const realTileById = new Map();
  const syntheticMultiHuTiles = [];

  const registerTile = (rawTile, allowMultiHuSeat = -1) => {
    const tile = validateAndCloneTile(rawTile);
    if (!tile) return null;
    if (allSeenIds.has(tile.id)) return null;
    allSeenIds.add(tile.id);

    if (allowMultiHuSeat >= 0) {
      const m = MULTI_HU_ID_RE.exec(tile.id);
      if (m && Number(m[2]) === allowMultiHuSeat) {
        syntheticMultiHuTiles.push({ seat: allowMultiHuSeat, tile, baseId: m[1] });
        return tile;
      }
    }
    realTileById.set(tile.id, tile);
    return tile;
  };

  const hands = [];
  for (let s = 0; s < 4; s++) {
    if (!Array.isArray(raw.hands[s])) return null;
    const seatHand = [];
    for (const rawTile of raw.hands[s]) {
      const tile = registerTile(rawTile, s);
      if (!tile) return null;
      seatHand.push(tile);
    }
    hands.push(seatHand);
  }

  const melds = [];
  for (let s = 0; s < 4; s++) {
    if (!Array.isArray(raw.melds[s])) return null;
    const seatMelds = [];
    for (const rawMeld of raw.melds[s]) {
      if (!isPlainObject(rawMeld)) return null;
      if (typeof rawMeld.type !== 'string' || rawMeld.type.trim().length === 0) return null;
      if (!Array.isArray(rawMeld.tiles) || rawMeld.tiles.length === 0) return null;
      const clonedTiles = [];
      for (const rawTile of rawMeld.tiles) {
        const tile = registerTile(rawTile);
        if (!tile) return null;
        clonedTiles.push(tile);
      }
      const clonedMeld = deepCloneJsonSafe(rawMeld);
      clonedMeld.tiles = clonedTiles;
      seatMelds.push(clonedMeld);
    }
    melds.push(seatMelds);
  }

  const rivers = [];
  for (let s = 0; s < 4; s++) {
    if (!Array.isArray(raw.rivers[s])) return null;
    const seatRiver = [];
    for (const rawTile of raw.rivers[s]) {
      const tile = registerTile(rawTile);
      if (!tile) return null;
      seatRiver.push(tile);
    }
    rivers.push(seatRiver);
  }

  const wallStacks = [];
  for (let i = 0; i < TOTAL_STACKS; i++) {
    const st = raw.wallStacks[i];
    if (!isPlainObject(st)) return null;
    if (typeof st.topTaken !== 'boolean' || typeof st.bottomTaken !== 'boolean') return null;
    if (!Number.isInteger(st.globalIndex) || st.globalIndex !== i) return null;
    if (!isValidSeat(st.wallSeat)) return null;
    if (!Number.isInteger(st.posInWall) || st.posInWall < 0) return null;

    let top = null;
    if (!st.topTaken) {
      top = registerTile(st.top);
      if (!top) return null;
    } else if (st.top !== null && st.top !== undefined) {
      top = validateAndCloneTile(st.top);
      if (!top) return null;
    }

    let bottom = null;
    if (!st.bottomTaken) {
      bottom = registerTile(st.bottom);
      if (!bottom) return null;
    } else if (st.bottom !== null && st.bottom !== undefined) {
      bottom = validateAndCloneTile(st.bottom);
      if (!bottom) return null;
    }

    wallStacks.push({
      globalIndex: st.globalIndex,
      wallSeat: st.wallSeat,
      posInWall: st.posInWall,
      top,
      bottom,
      topTaken: st.topTaken,
      bottomTaken: st.bottomTaken,
    });
  }

  // 严格 108 张真实牌守恒检查
  if (realTileById.size !== TOTAL_TILES) return null;

  // 若存在一炮多响衍生牌，必须能与真实牌及 huRecords 严格互相印证
  for (const entry of syntheticMultiHuTiles) {
    if (!isVerifiedMultiHuClone(entry, realTileById, huRecords)) {
      return null;
    }
  }

  // CLAIM_PROMPT 强校验：必须包含合法 pendingClaim.tile 与 pendingClaim.options
  let pendingClaim = null;
  if (raw.phase === 'CLAIM_PROMPT') {
    if (!isPlainObject(raw.pendingClaim)) return null;
    const claimTile = validateAndCloneTile(raw.pendingClaim.tile);
    if (!claimTile) return null;
    if (!isPlainObject(raw.pendingClaim.options)) return null;
    if (raw.pendingClaim.discardSeat !== undefined && !isValidSeat(raw.pendingClaim.discardSeat)) return null;
    if (raw.pendingClaim.aiHuList !== undefined && !Array.isArray(raw.pendingClaim.aiHuList)) return null;
    pendingClaim = deepCloneJsonSafe(raw.pendingClaim);
    pendingClaim.tile = claimTile;
    if (raw.pendingClaim.isQiangGang !== undefined) {
      pendingClaim.isQiangGang = Boolean(raw.pendingClaim.isQiangGang);
    }
    if (raw.pendingClaim.kongCode !== undefined) {
      pendingClaim.kongCode = typeof raw.pendingClaim.kongCode === 'string' ? raw.pendingClaim.kongCode : null;
    }
  } else if (raw.pendingClaim !== null && raw.pendingClaim !== undefined) {
    if (!isPlainObject(raw.pendingClaim)) return null;
    pendingClaim = deepCloneJsonSafe(raw.pendingClaim);
  }

  // lastDiscard 校验
  let lastDiscard = null;
  if (raw.lastDiscard !== null && raw.lastDiscard !== undefined) {
    if (!isPlainObject(raw.lastDiscard)) return null;
    if (!isValidSeat(raw.lastDiscard.seat)) return null;
    const discTile = validateAndCloneTile(raw.lastDiscard.tile);
    if (!discTile) return null;
    lastDiscard = deepCloneJsonSafe(raw.lastDiscard);
    lastDiscard.tile = discTile;
  }

  if (raw.drawnTileId !== null && raw.drawnTileId !== undefined && typeof raw.drawnTileId !== 'string') {
    return null;
  }
  if (raw.opening !== null && raw.opening !== undefined && !isPlainObject(raw.opening)) return null;
  if (raw.breakPoint !== null && raw.breakPoint !== undefined && !isPlainObject(raw.breakPoint)) return null;
  if (
    raw.swapSummary !== null &&
    raw.swapSummary !== undefined &&
    typeof raw.swapSummary !== 'string' &&
    !isPlainObject(raw.swapSummary)
  ) {
    return null;
  }
  if (raw.roundMetrics !== null && raw.roundMetrics !== undefined && !isPlainObject(raw.roundMetrics)) return null;
  if (raw.forkMeta !== null && raw.forkMeta !== undefined && !isPlainObject(raw.forkMeta)) return null;

  const remainingWall = getRemainingWallCount({ stacks: wallStacks });
  const recordedSteps = [];
  if (Array.isArray(raw.recordedSteps)) {
    for (const rawStep of raw.recordedSteps.slice(-MAX_RECORDED_STEPS)) {
      const clean = sanitizeCompactRecordedStep(rawStep, recordedSteps.length);
      if (clean) recordedSteps.push(clean);
    }
  }
  const recorderTurnCounter =
    Number.isInteger(raw.recorderTurnCounter) && raw.recorderTurnCounter >= 0 ? raw.recorderTurnCounter : 0;

  return {
    version: LIVE_SESSION_VERSION,
    savedAt: raw.savedAt ?? 0,
    seedStr: raw.seedStr ?? '',
    seedInt: raw.seedInt ?? 0,
    roundNo: raw.roundNo ?? 0,
    dealerSeat: raw.dealerSeat,
    countRule: raw.countRule ?? 'sum',
    dealerRule: raw.dealerRule ?? 'self',
    gameMode: 'full',
    coachMode: raw.coachMode ?? 'coach',
    swapThree: Boolean(raw.swapThree),
    swapDone: Boolean(raw.swapDone),
    swapSummary:
      typeof raw.swapSummary === 'string'
        ? raw.swapSummary
        : isPlainObject(raw.swapSummary)
          ? deepCloneJsonSafe(raw.swapSummary)
          : null,
    swapReceivedIds: sanitizeSwapReceivedIds(raw.swapReceivedIds),
    taxRefund: Boolean(raw.taxRefund),
    callTransfer: Boolean(raw.callTransfer),
    kongPayouts: sanitizeKongPayouts(raw.kongPayouts),
    scoreLedger: sanitizeScoreLedger(raw.scoreLedger),
    phase: raw.phase,
    turnSeat: raw.turnSeat,
    turnCount: raw.turnCount ?? 0,
    dice,
    opening: raw.opening ? deepCloneJsonSafe(raw.opening) : null,
    breakPoint: raw.breakPoint ? deepCloneJsonSafe(raw.breakPoint) : null,
    scores,
    roundStartScores,
    hands,
    melds,
    rivers,
    voidSuits,
    huRecords,
    wallStacks,
    wallStartGlobalIndex: raw.wallStartGlobalIndex,
    wallTotalDrawn: raw.wallTotalDrawn,
    remainingWall,
    drawnTileId: raw.drawnTileId ?? null,
    pendingKongDraw: Boolean(raw.pendingKongDraw),
    lastActionWasKong: Boolean(raw.lastActionWasKong),
    lastDiscard,
    pendingClaim,
    roundMetrics: raw.roundMetrics ? deepCloneJsonSafe(raw.roundMetrics) : null,
    forkMeta: raw.forkMeta ? cloneForkMeta(raw.forkMeta) : null,
    recordedSteps,
    recorderTurnCounter,
  };
}

// ---------- 安全存储读写 ----------

/**
 * 序列化并校验当前对局状态后写入 LIVE_SESSION_KEY。
 * 绝不触碰任何无关存储键；配额不足时优先剥离轨迹保留 108 张核心牌局，遇不可恢复异常安全返回 false。
 */
export function saveLiveSession(state, storage = getDefaultStorage()) {
  try {
    const payload = serializeLiveSession(state);
    if (!payload) return false;
    const valid = validateLiveSession(payload);
    if (!valid) return false;
    if (!storage || typeof storage.setItem !== 'function') return false;
    try {
      storage.setItem(LIVE_SESSION_KEY, JSON.stringify(valid));
      return true;
    } catch {
      if (Array.isArray(valid.recordedSteps) && valid.recordedSteps.length > 0) {
        const lean = { ...valid, recordedSteps: [], recorderTurnCounter: 0 };
        storage.setItem(LIVE_SESSION_KEY, JSON.stringify(lean));
        return true;
      }
      return false;
    }
  } catch {
    return false;
  }
}

/**
 * 读取并严格校验 LIVE_SESSION_KEY。
 * 永不抛异常、永不修改或删除任何存储键。
 */
export function loadLiveSession(storage = getDefaultStorage()) {
  try {
    if (!storage || typeof storage.getItem !== 'function') return null;
    const rawText = storage.getItem(LIVE_SESSION_KEY);
    if (typeof rawText !== 'string' || rawText.length === 0) return null;
    const parsed = JSON.parse(rawText);
    return validateLiveSession(parsed);
  } catch {
    return null;
  }
}

/**
 * 仅移除 LIVE_SESSION_KEY，绝不触碰任何其他存储键。
 */
export function clearLiveSession(storage = getDefaultStorage()) {
  try {
    if (!storage || typeof storage.removeItem !== 'function') return false;
    storage.removeItem(LIVE_SESSION_KEY);
    return true;
  } catch {
    return false;
  }
}

// ---------- 摘要展示 ----------

/**
 * 生成简洁的中文恢复提示文案，例如：`第 2 局 · 余 41 张 · 缺条 · 108分`。
 * 对缺失或异常字段完全容错。
 */
export function summarizeLiveSession(session) {
  if (!isPlainObject(session)) {
    return '第 1 局 · 余 0 张 · 100分';
  }
  const roundNo = Number.isInteger(session.roundNo) && session.roundNo > 0 ? session.roundNo : 1;

  let remainingWall = 0;
  if (isFiniteNumber(session.remainingWall) && session.remainingWall >= 0) {
    remainingWall = Math.floor(session.remainingWall);
  } else if (Array.isArray(session.wallStacks)) {
    try {
      remainingWall = getRemainingWallCount({ stacks: session.wallStacks });
    } catch {
      remainingWall = 0;
    }
  }

  const voidSuit = Array.isArray(session.voidSuits) ? session.voidSuits[0] : null;
  let voidLabel = '';
  if (typeof voidSuit === 'string' && SUIT_META[voidSuit]) {
    voidLabel = ` · 缺${SUIT_META[voidSuit].name}`;
  } else if (session.phase === 'SWAP_THREE') {
    voidLabel = ' · 换三张';
  } else if (session.phase === 'SORT_AND_VOID') {
    voidLabel = ' · 待定缺';
  }

  const score0 =
    Array.isArray(session.scores) && isFiniteNumber(session.scores[0]) ? session.scores[0] : 100;

  return `第 ${roundNo} 局 · 余 ${remainingWall} 张${voidLabel} · ${score0}分`;
}
