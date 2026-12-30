/**
 * 四川麻将（血战到底）个人错题本 + 间隔重复重做引擎 + 6 大经典血战情景训练库
 *
 * 零 DOM 纯 ES 模块，提供：
 * 1. 个人错题本持久化（localStorage key: 'mahjong-paigan-mistakes-v1'，上限 40 条，含配额自适应降级）
 * 2. 自动采集对局中 0 号位关键失误（定缺 / 出牌 / 碰杠胡响应 / 自摸暗补杠）并去重入库
 * 3. 间隔重复重做记录（recordMistakeRedoResult：累计尝试、连对计数、掌握判定与下次复习建议）
 * 4. 6 道严格 108 张唯一牌 ID 守恒的四川血战经典实战情景（零断幺九、零门前清），
 *    可直接无缝接入重做测验、reEvaluateEpisodeWithStyle、runCounterfactual 与 buildForkState。
 */

import { SUITS, SUIT_META, createSichuanDeck, tileShortLabel, tileCode } from './tiles.js';
import {
  SEATS,
  CLOCKWISE_WALL_ORDER,
  computeOpeningWall,
  computeBreakPoint,
  evaluateWin,
  getVisibleTileCounts,
} from './rules.js';
import { normalizeSeed, createRng } from './rng.js';
import {
  evaluateVoidDecision,
  evaluateDiscardDecision,
  evaluateClaimDecision,
} from './evaluator.js';
import { resolveStyleProfile } from './style-profile.js';

const MISTAKES_STORAGE_KEY = 'mahjong-paigan-mistakes-v1';
const MAX_MISTAKES = 40;
const BRANCHABLE_STEP_TYPES = new Set(['PICK_VOID', 'DISCARD', 'CLAIM', 'SELF_ACTION']);

const CLAIM_LABELS = {
  hu: '胡牌',
  kong: '明杠',
  pong: '碰牌',
  pass: '过牌',
};

const SELF_ACTION_LABELS = {
  hu: '自摸胡',
  concealed_kong: '暗杠',
  add_kong: '补杠',
  discard: '继续出牌',
  skip: '继续出牌',
};

const STEP_TYPE_TITLES = {
  PICK_VOID: '开局定缺',
  DISCARD: '出牌决策',
  CLAIM: '碰杠胡响应',
  SELF_ACTION: '自摸/暗补杠',
};

// ---------- 基础纯工具 ----------

function getStorage() {
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

function cloneTile(t) {
  if (!t) return null;
  return {
    id: t.id,
    suit: t.suit,
    rank: t.rank,
    code: t.code || tileCode(t.suit, t.rank),
    copy: t.copy ?? 0,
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

function gradeFromScore(score) {
  if (score >= 94) return 'S';
  if (score >= 82) return 'A';
  if (score >= 68) return 'B';
  if (score >= 50) return 'C';
  return 'D';
}

function sanitizeFiniteScore(val, fallback = 0) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback;
}

function sanitizeNonNegInt(val, fallback = 0) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') {
    return fallback;
  }
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
}

function sanitizeLastResult(rawLast) {
  if (!rawLast || typeof rawLast !== 'object' || Array.isArray(rawLast)) return null;
  const rawScore = rawLast.score;
  if (rawScore === null || rawScore === undefined || rawScore === '' || typeof rawScore === 'boolean') {
    return null;
  }
  const n = Number(rawScore);
  if (!Number.isFinite(n)) return null;
  const score = Math.max(0, Math.min(100, Math.round(n)));
  return {
    passed: Boolean(rawLast.passed),
    chosenLabel: String(rawLast.chosenLabel || ''),
    score,
    grade: String(rawLast.grade || gradeFromScore(score)),
  };
}

function deriveEpisodeId(episode) {
  const explicit = episode?.id != null ? String(episode.id).trim() : '';
  if (explicit) return explicit;
  const seedPart = episode?.seedStr != null ? String(episode.seedStr).trim() : '';
  const createdPart = episode?.createdAt != null ? String(episode.createdAt).trim() : '';
  const firstStepSig =
    Array.isArray(episode?.steps) && episode.steps.length > 0
      ? `${episode.steps.length}-${episode.steps[0]?.type || 'S'}-${sanitizeNonNegInt(episode.steps[0]?.stepIndex, 0)}`
      : 'empty';
  if (seedPart || createdPart) {
    return `ep-${seedPart || 'noseed'}-${createdPart || firstStepSig}`;
  }
  return `ep-anon-${firstStepSig}`;
}

function normalizeMistakeRecord(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  const attempts = sanitizeNonNegInt(raw.attempts, 0);
  const correctStreak = sanitizeNonNegInt(raw.correctStreak, 0);
  const stepIndex = sanitizeNonNegInt(raw.stepIndex, 0);
  const turnNumber = sanitizeNonNegInt(raw.turnNumber, 0);
  const origScore = sanitizeFiniteScore(raw.originalEval?.score, 0);
  const lastResult = sanitizeLastResult(raw.lastResult);
  const mastered = Boolean(raw.mastered);
  return {
    id: String(raw.id),
    episodeId: raw.episodeId ? String(raw.episodeId) : '',
    seedStr: raw.seedStr ? String(raw.seedStr) : '',
    stepIndex,
    turnNumber,
    type: String(raw.type || 'DISCARD'),
    title: String(raw.title || '关键复盘错题'),
    createdAt: raw.createdAt || new Date().toISOString(),
    beforeSnapshot: raw.beforeSnapshot ? deepClonePlain(raw.beforeSnapshot) : null,
    actualActionLabel: String(raw.actualActionLabel || ''),
    actualAction: raw.actualAction ? deepClonePlain(raw.actualAction) : null,
    originalEval: {
      score: origScore,
      grade: String(raw.originalEval?.grade || gradeFromScore(origScore)),
      summary: String(raw.originalEval?.summary || ''),
      coachingTip: String(raw.originalEval?.coachingTip || ''),
      bestLabel: String(raw.originalEval?.bestLabel || ''),
    },
    styleModeUsed: String(raw.styleModeUsed || 'balanced'),
    attempts,
    correctStreak,
    mastered,
    lastResult,
    ...(raw.lastAttemptAt ? { lastAttemptAt: raw.lastAttemptAt } : {}),
    ...(raw.nextReviewAt ? { nextReviewAt: raw.nextReviewAt } : {}),
  };
}

// ---------- 1. 个人错题本与间隔重复重做引擎 ----------

/**
 * 读取本地个人错题本（最多 40 条，按最新优先）
 * @returns {Array<Object>}
 */
export function loadMistakes() {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(MISTAKES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeMistakeRecord)
      .filter(Boolean)
      .slice(0, MAX_MISTAKES);
  } catch {
    return [];
  }
}

/**
 * 保存错题列表至 localStorage（硬上限 40 条，遇配额不足时优先淘汰已掌握的旧题）
 * @param {Array<Object>} list
 */
export function saveMistakes(list) {
  const storage = getStorage();
  if (!storage) return;
  const sanitized = Array.isArray(list)
    ? list.map(normalizeMistakeRecord).filter(Boolean).slice(0, MAX_MISTAKES)
    : [];

  let working = sanitized.slice();
  while (working.length > 0) {
    try {
      storage.setItem(MISTAKES_STORAGE_KEY, JSON.stringify(working));
      return;
    } catch {
      // 配额不足时先移除最旧的已掌握条目，否则移除最旧条目
      let removeIdx = -1;
      for (let i = working.length - 1; i >= 0; i--) {
        if (working[i].mastered) {
          removeIdx = i;
          break;
        }
      }
      if (removeIdx === -1) removeIdx = working.length - 1;
      working.splice(removeIdx, 1);
    }
  }
  try {
    storage.setItem(MISTAKES_STORAGE_KEY, '[]');
  } catch {
    // 忽略隐私模式或完全禁用存储
  }
}

/**
 * 清空个人错题本
 */
export function clearMistakes() {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(MISTAKES_STORAGE_KEY);
  } catch {
    // 忽略隐私模式异常
  }
}

function extractActualActionFromStep(step) {
  const ev = step.decisionEval || {};
  const before = step.beforeSnapshot || {};
  const after = step.afterSnapshot || null;

  if (step.type === 'PICK_VOID') {
    let suit =
      after?.voidSuits?.[0] ||
      ev.chosenVoid ||
      ev.chosenSuit ||
      ev.actualSuit ||
      null;
    if (!suit) {
      const text = `${step.label || ''} ${step.detail || ''}`;
      for (const s of SUITS) {
        if (text.includes(SUIT_META[s].name)) {
          suit = s;
          break;
        }
      }
    }
    const resolvedSuit = SUITS.includes(suit) ? suit : SUITS[0];
    const label = `定缺${SUIT_META[resolvedSuit].fullName}`;
    return {
      actualActionLabel: label,
      actualAction: {
        id: `void-${resolvedSuit}`,
        type: 'pick_void',
        suit: resolvedSuit,
        label: `定缺：${SUIT_META[resolvedSuit].name}`,
        isActual: true,
      },
    };
  }

  if (step.type === 'DISCARD') {
    const hand = before.hands?.[0] || [];
    const targetCode = step.tile?.code || ev.chosenCode || ev.actualCode || null;
    const targetId = step.tile?.id || ev.chosenTile?.id || ev.chosenTileId || null;
    const matchedTile =
      (targetId && hand.find((t) => t.id === targetId)) ||
      (targetCode && hand.find((t) => t.code === targetCode)) ||
      step.tile ||
      ev.chosenTile ||
      null;
    const code = matchedTile?.code || targetCode || null;
    const shortName = code ? tileShortLabel(code) : '未知牌';
    return {
      actualActionLabel: `打${shortName}`,
      actualAction: {
        id: `discard-${matchedTile?.id || code || 'unknown'}`,
        type: 'discard',
        tileId: matchedTile?.id || targetId || null,
        code,
        tile: matchedTile ? cloneTile(matchedTile) : null,
        label: `打出 ${shortName}`,
        isActual: true,
      },
    };
  }

  if (step.type === 'CLAIM') {
    const pcTile = before.pendingClaim?.tile || step.tile || null;
    let claim = ev.chosenAction || ev.actualAction || null;
    if (!claim) {
      const txt = step.label || '';
      if (txt.includes('胡')) claim = 'hu';
      else if (txt.includes('杠')) claim = 'kong';
      else if (txt.includes('碰')) claim = 'pong';
      else claim = 'pass';
    }
    const baseName = CLAIM_LABELS[claim] || '过牌';
    const fullLabel = claim === 'pass' || !pcTile ? baseName : `${baseName}${tileShortLabel(pcTile)}`;
    return {
      actualActionLabel: fullLabel,
      actualAction: {
        id: `claim-${claim}`,
        type: 'claim',
        claim,
        tile: pcTile ? cloneTile(pcTile) : null,
        label: fullLabel,
        isActual: true,
      },
    };
  }

  // SELF_ACTION
  const rawAct = ev.chosenAction || ev.actualAction || 'skip';
  const normalizedAct = rawAct === 'discard' || rawAct === 'pass' ? 'skip' : rawAct;
  const code = ev.chosenCode || ev.actualCode || step.tile?.code || null;
  const baseName = SELF_ACTION_LABELS[normalizedAct] || '继续出牌';
  const fullLabel =
    (normalizedAct === 'concealed_kong' || normalizedAct === 'add_kong') && code
      ? `${baseName}${tileShortLabel(code)}`
      : baseName;

  return {
    actualActionLabel: fullLabel,
    actualAction: {
      id: `self-${normalizedAct}${code ? `-${code}` : ''}`,
      type: 'self_action',
      action: normalizedAct,
      code,
      label: fullLabel,
      isActual: true,
    },
  };
}

function extractBestLabelFromEval(stepType, ev, beforeSnapshot) {
  if (!ev || typeof ev !== 'object') return '';

  if (stepType === 'PICK_VOID') {
    const bestSuit = ev.bestVoid || ev.options?.[0]?.suit || null;
    return bestSuit && SUIT_META[bestSuit] ? `定缺${SUIT_META[bestSuit].fullName}` : '';
  }

  if (stepType === 'DISCARD') {
    const bestCode = ev.bestCode || ev.bestTile?.code || ev.candidates?.[0]?.code || null;
    return bestCode ? `打${tileShortLabel(bestCode)}` : '';
  }

  if (stepType === 'CLAIM') {
    const bestAct = ev.bestAction || ev.options?.[0]?.action || null;
    if (!bestAct) return '';
    const pcTile = beforeSnapshot?.pendingClaim?.tile || null;
    const baseName = CLAIM_LABELS[bestAct] || bestAct;
    return bestAct === 'pass' || !pcTile ? baseName : `${baseName}${tileShortLabel(pcTile)}`;
  }

  if (stepType === 'SELF_ACTION') {
    const topOpt = ev.options?.[0];
    if (topOpt?.label) return topOpt.label;
    const bestAct = ev.bestAction || null;
    if (!bestAct) return '';
    const baseName = SELF_ACTION_LABELS[bestAct] || bestAct;
    const code = ev.bestCode || topOpt?.code || null;
    return (bestAct === 'concealed_kong' || bestAct === 'add_kong') && code
      ? `${baseName}${tileShortLabel(code)}`
      : baseName;
  }

  return '';
}

function buildMistakeTitle(step, ev) {
  const turnPrefix =
    step.type === 'PICK_VOID'
      ? '开局定缺'
      : `第 ${Math.max(1, Number(step.turnNumber) || 1)} 巡${STEP_TYPE_TITLES[step.type] || '决策'}`;

  const summary = String(ev?.summary || '').trim();
  if (summary) {
    const head = summary.split(/[：:]/)[0].trim();
    if (head && head.length <= 16) {
      return `${turnPrefix} · ${head}`;
    }
  }
  return `${turnPrefix} · 关键失误`;
}

/**
 * 判断错题条目是否包含可重做的有效牌桌快照
 * @param {Object} m
 * @returns {boolean}
 */
export function isRedoableMistake(m) {
  return Boolean(m && typeof m === 'object' && m.beforeSnapshot && typeof m.beforeSnapshot === 'object');
}

/**
 * 统计未掌握且可重做的错题数量（排除损坏或缺失快照的条目）
 * @param {Array<Object>} list
 * @returns {number}
 */
export function countUnmasteredMistakes(list) {
  return (Array.isArray(list) ? list : []).filter((m) => m && !m.mastered && isRedoableMistake(m)).length;
}

/**
 * 从一局完整轨迹中提取 0 号位全部关键失误并去重合并进个人错题本
 * @param {Object} episode
 * @returns {{ addedCount: number, totalCount: number, unmasteredCount: number }}
 */
export function captureMistakesFromEpisode(episode) {
  const existing = loadMistakes();
  if (!episode || !Array.isArray(episode.steps)) {
    return {
      addedCount: 0,
      totalCount: existing.length,
      unmasteredCount: countUnmasteredMistakes(existing),
    };
  }

  const episodeId = deriveEpisodeId(episode);
  const existingIds = new Set(existing.map((m) => m.id));
  const seenInEpisode = new Set();
  const newItems = [];

  for (const step of episode.steps) {
    if (!step || step.actorSeat !== 0) continue;
    if (!BRANCHABLE_STEP_TYPES.has(step.type)) continue;
    if (!step.beforeSnapshot) continue;

    const ev = step.decisionEval;
    if (!ev || typeof ev !== 'object') continue;

    const rawEvScore =
      ev.score === null || ev.score === undefined || ev.score === '' || typeof ev.score === 'boolean'
        ? NaN
        : Number(ev.score);
    const isMistake = Boolean(ev.isCriticalMistake) || (Number.isFinite(rawEvScore) && rawEvScore < 72);
    if (!isMistake) continue;

    const stepIndex = sanitizeNonNegInt(step.stepIndex, 0);
    const turnNumber = sanitizeNonNegInt(step.turnNumber, 0);
    const id = `${episodeId}:${stepIndex}`;
    if (existingIds.has(id) || seenInEpisode.has(id)) continue;
    seenInEpisode.add(id);

    const { actualActionLabel, actualAction } = extractActualActionFromStep(step);
    const bestLabel = extractBestLabelFromEval(step.type, ev, step.beforeSnapshot);
    const resolvedScore = sanitizeFiniteScore(ev.score, 0);

    newItems.push({
      id,
      episodeId,
      seedStr: episode.seedStr || '',
      stepIndex,
      turnNumber,
      type: step.type,
      title: buildMistakeTitle(step, ev),
      createdAt: episode.createdAt || new Date().toISOString(),
      beforeSnapshot: deepClonePlain(step.beforeSnapshot),
      actualActionLabel,
      actualAction,
      originalEval: {
        score: resolvedScore,
        grade: ev.grade || gradeFromScore(resolvedScore),
        summary: ev.summary || '',
        coachingTip: ev.coachingTip || '',
        bestLabel,
      },
      styleModeUsed: ev.styleUsed?.mode || episode.styleProfile?.mode || 'balanced',
      attempts: 0,
      correctStreak: 0,
      mastered: false,
      lastResult: null,
    });
  }

  const merged = [...newItems, ...existing].slice(0, MAX_MISTAKES);
  if (newItems.length > 0) {
    saveMistakes(merged);
  }

  return {
    addedCount: newItems.length,
    totalCount: merged.length,
    unmasteredCount: countUnmasteredMistakes(merged),
  };
}

/**
 * 记录某道错题的一次重做结果，更新间隔重复连对与掌握状态
 * @param {string} mistakeId
 * @param {{ passed: boolean, chosenLabel?: string, score?: number, grade?: string }} result
 * @returns {Object|null}
 */
export function recordMistakeRedoResult(mistakeId, { passed, chosenLabel = '', score = 0, grade = '' } = {}) {
  if (!mistakeId) return null;
  const list = loadMistakes();
  const idx = list.findIndex((m) => m.id === mistakeId);
  if (idx === -1) return null;

  const item = { ...list[idx] };
  const isPassed = Boolean(passed);
  const numScore = sanitizeFiniteScore(score, 0);
  const resolvedGrade = grade || gradeFromScore(numScore);
  const nowMs = Date.now();

  item.attempts = sanitizeNonNegInt(item.attempts, 0) + 1;
  item.correctStreak = isPassed ? sanitizeNonNegInt(item.correctStreak, 0) + 1 : 0;
  item.mastered = Boolean(item.correctStreak >= 2 || (isPassed && numScore >= 90));
  item.lastAttemptAt = new Date(nowMs).toISOString();
  item.lastResult = {
    passed: isPassed,
    chosenLabel: String(chosenLabel || ''),
    score: numScore,
    grade: resolvedGrade,
  };

  // 轻量间隔重复节奏：做错立即可再练，单次通过隔 1 天巩固，已掌握 7 天后回炉
  const intervalMs = !isPassed ? 0 : item.mastered ? 7 * 86400_000 : 86400_000;
  item.nextReviewAt = new Date(nowMs + intervalMs).toISOString();

  list[idx] = item;
  saveMistakes(list);
  return deepClonePlain(item);
}

// ---------- 2. 严格 108 张唯一牌 ID 守恒快照构建器 ----------

class DeckAllocator {
  constructor(seedInt) {
    this.pool = createSichuanDeck();
    this.rng = createRng(seedInt);
  }

  takeCode(code) {
    const idx = this.pool.findIndex((t) => t.code === code);
    if (idx === -1) {
      throw new Error(`DeckAllocator: tile code "${code}" exhausted in 108-tile deck`);
    }
    return this.pool.splice(idx, 1)[0];
  }

  takeCodes(codes) {
    return codes.map((c) => this.takeCode(c));
  }

  /**
   * 尝试按指定牌码列表抽取，若某牌已用完则从剩余牌池中按谓词补足
   */
  takePreferCodes(codes, fallbackPred = () => true) {
    const out = [];
    for (const c of codes) {
      const idx = this.pool.findIndex((t) => t.code === c);
      if (idx !== -1) {
        out.push(this.pool.splice(idx, 1)[0]);
      } else {
        out.push(this.takeOneMatching(fallbackPred));
      }
    }
    return out;
  }

  takeOneMatching(predicate) {
    const matchingIndices = [];
    for (let i = 0; i < this.pool.length; i++) {
      if (predicate(this.pool[i])) matchingIndices.push(i);
    }
    const source = matchingIndices.length > 0 ? matchingIndices : this.pool.map((_, i) => i);
    if (source.length === 0) {
      throw new Error('DeckAllocator: deck pool is empty');
    }
    const pickIdx = source[Math.floor(this.rng() * source.length)];
    return this.pool.splice(pickIdx, 1)[0];
  }

  takeMatching(count, predicate = () => true) {
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push(this.takeOneMatching(predicate));
    }
    return out;
  }

  drainRemainingShuffled(frontCodes = []) {
    const front = [];
    for (const c of frontCodes) {
      const idx = this.pool.findIndex((t) => t.code === c);
      if (idx !== -1) {
        front.push(this.pool.splice(idx, 1)[0]);
      }
    }
    const rest = this.pool.splice(0, this.pool.length);
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      [rest[i], rest[j]] = [rest[j], rest[i]];
    }
    return [...front, ...rest];
  }
}

/**
 * 构建 100% 满足四川血战 108 张唯一牌 ID 守恒与牌墙几何结构的标准快照
 */
function buildConservedSnapshot({
  seedInt,
  phase,
  dealerSeat = 0,
  turnSeat = 0,
  d1 = 3,
  d2 = 4,
  hands,
  melds = [[], [], [], []],
  rivers = [[], [], [], []],
  voidSuits = [null, null, null, null],
  scores = [100, 100, 100, 100],
  remainingWallTiles,
  drawnTileId = null,
  lastDiscard = null,
  pendingClaim = null,
}) {
  const inPlayTiles = [];
  for (let s = 0; s < 4; s++) {
    for (const t of hands[s]) inPlayTiles.push(t);
    for (const m of melds[s]) {
      for (const t of m.tiles) inPlayTiles.push(t);
    }
    for (const t of rivers[s]) inPlayTiles.push(t);
  }

  if (inPlayTiles.length + remainingWallTiles.length !== 108) {
    throw new Error(
      `108-tile conservation violated: inPlay(${inPlayTiles.length}) + wall(${remainingWallTiles.length}) !== 108`,
    );
  }

  // 验证 108 张牌 ID 绝对唯一
  const idCheck = new Set();
  for (const t of inPlayTiles) {
    if (idCheck.has(t.id)) throw new Error(`Duplicate in-play tile id: ${t.id}`);
    idCheck.add(t.id);
  }
  for (const t of remainingWallTiles) {
    if (idCheck.has(t.id)) throw new Error(`Duplicate wall tile id: ${t.id}`);
    idCheck.add(t.id);
  }
  if (idCheck.size !== 108) {
    throw new Error(`Expected 108 unique tile IDs, got ${idCheck.size}`);
  }

  // 构建 54 墩物理牌墙骨架
  const wallStacks = [];
  let globalIndex = 0;
  for (const wallSeat of CLOCKWISE_WALL_ORDER) {
    const count = SEATS[wallSeat].stacks;
    for (let posInWall = 0; posInWall < count; posInWall++) {
      wallStacks.push({
        globalIndex,
        wallSeat,
        posInWall,
        top: null,
        bottom: null,
        topTaken: false,
        bottomTaken: false,
      });
      globalIndex++;
    }
  }

  const opening = computeOpeningWall(dealerSeat, d1, d2);
  const preliminaryBreak = computeBreakPoint(wallStacks, opening.wallSeat, d1, d2, 'sum');
  const startGlobalIndex = preliminaryBreak.startGlobalIndex;

  // 沿顺时针起抓序依次填入：前 inPlayTiles.length 槽位标记已摸，后 remainingWallTiles.length 槽位保留在牌墙中
  const orderedSlots = [];
  for (let i = 0; i < wallStacks.length; i++) {
    const stack = wallStacks[(startGlobalIndex + i) % wallStacks.length];
    orderedSlots.push({ stack, layer: 'top' });
    orderedSlots.push({ stack, layer: 'bottom' });
  }

  for (let idx = 0; idx < orderedSlots.length; idx++) {
    const { stack, layer } = orderedSlots[idx];
    const isTaken = idx < inPlayTiles.length;
    const tile = isTaken ? cloneTile(inPlayTiles[idx]) : cloneTile(remainingWallTiles[idx - inPlayTiles.length]);
    if (layer === 'top') {
      stack.top = tile;
      stack.topTaken = isTaken;
    } else {
      stack.bottom = tile;
      stack.bottomTaken = isTaken;
    }
  }

  const breakPoint = computeBreakPoint(wallStacks, opening.wallSeat, d1, d2, 'sum');

  return {
    phase,
    gameMode: 'full',
    countRule: 'sum',
    dealerSeat,
    turnSeat,
    dice: { d1, d2 },
    opening,
    breakPoint,
    scores: scores.map(Number),
    hands: hands.map((h) => h.map(cloneTile)),
    melds: melds.map((sm) => sm.map((m) => ({ type: m.type, tiles: m.tiles.map(cloneTile) }))),
    rivers: rivers.map((r) => r.map(cloneTile)),
    voidSuits: voidSuits.slice(),
    huRecords: [],
    wallStacks,
    wallStartGlobalIndex: startGlobalIndex,
    wallTotalDrawn: inPlayTiles.length,
    drawnTileId,
    pendingKongDraw: false,
    lastActionWasKong: false,
    lastDiscard: lastDiscard
      ? {
          seat: lastDiscard.seat,
          tile: cloneTile(lastDiscard.tile),
          wasAfterKong: Boolean(lastDiscard.wasAfterKong),
        }
      : null,
    pendingClaim: pendingClaim
      ? {
          discardSeat: pendingClaim.discardSeat,
          tile: cloneTile(pendingClaim.tile),
          wasAfterKong: Boolean(pendingClaim.wasAfterKong),
          aiHuList: [],
          options: {
            hu: pendingClaim.options?.hu || null,
            kong: Boolean(pendingClaim.options?.kong),
            pong: Boolean(pendingClaim.options?.pong),
          },
        }
      : null,
    remainingWall: remainingWallTiles.length,
  };
}

/**
 * 为非主角 AI 生成合法且在 CLAIM_PROMPT 下不会意外截胡的真实感暗手
 */
function dealSafeAiHand(alloc, count, voidSuit, avoidHuTile = null, melds = []) {
  // 尽量发该 AI 的非缺门牌，同时保留 0-1 张散牌避免意外成胡
  const hand = alloc.takeMatching(count, (t) => t.suit !== voidSuit);
  if (avoidHuTile && evaluateWin([...hand, avoidHuTile], melds, voidSuit, {})) {
    // 若极小概率刚好听牌截胡，把最后一张替换成任意不和牌的牌
    for (let i = 0; i < alloc.pool.length; i++) {
      const candidate = alloc.pool[i];
      const testHand = [...hand.slice(0, -1), candidate];
      if (!evaluateWin([...testHand, avoidHuTile], melds, voidSuit, {})) {
        const swappedOut = hand.pop();
        hand.push(alloc.pool.splice(i, 1)[0]);
        alloc.pool.push(swappedOut);
        break;
      }
    }
  }
  return hand;
}

function buildCuratedEpisode({
  scenarioId,
  seedStr,
  seedInt,
  dealerSeat = 0,
  stepType,
  turnNumber,
  label,
  detail,
  tile = null,
  beforeSnapshot,
  decisionEval,
}) {
  const defaultStyle = resolveStyleProfile(null, 'balanced');
  return {
    id: `curated-${scenarioId}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    durationMs: 0,
    seedStr,
    seedInt,
    dealerSeat,
    countRule: 'sum',
    gameMode: 'full',
    coachMode: 'coach',
    isCurated: true,
    styleProfile: defaultStyle,
    steps: [
      {
        stepIndex: 0,
        turnNumber,
        type: stepType,
        actorSeat: 0,
        label,
        detail,
        tile: tile ? cloneTile(tile) : null,
        timestampMs: 0,
        beforeSnapshot,
        afterSnapshot: null,
        decisionEval,
      },
    ],
    // 故意留空 headline 与 finalScores，让 runCounterfactual 在同牌山上对实际/替代两路均完整推演
    headline: '',
    finalScores: null,
    huRecords: [],
    roundMetrics: {},
    evalSummary: null,
  };
}

// ---------- 3. 6 大经典四川血战情景构造函数 ----------

/**
 * 情景 1：定缺十字路口（3张连张 vs 4张散牌）
 */
function buildScenarioVoidTrap() {
  const { seedStr, seedInt } = normalizeSeed('SCN-VOID-01');
  const alloc = new DeckAllocator(seedInt);

  // 7 万（强骨架：234万成顺 + 66万、88万双对）+ 3 条（456条现成顺子）+ 4 筒（1/4/7/9筒全散废牌）
  const hand0 = alloc.takeCodes([
    'wan-2', 'wan-3', 'wan-4', 'wan-6', 'wan-6', 'wan-8', 'wan-8',
    'tiao-4', 'tiao-5', 'tiao-6',
    'tong-1', 'tong-4', 'tong-7', 'tong-9',
  ]);
  const hand1 = alloc.takeMatching(13);
  const hand2 = alloc.takeMatching(13);
  const hand3 = alloc.takeMatching(13);
  const remainingWallTiles = alloc.drainRemainingShuffled([
    'wan-6', 'wan-8', 'tiao-3', 'wan-5', 'tiao-7',
  ]);

  const beforeSnapshot = buildConservedSnapshot({
    seedInt,
    phase: 'SORT_AND_VOID',
    dealerSeat: 0,
    turnSeat: 0,
    d1: 4,
    d2: 3,
    hands: [hand0, hand1, hand2, hand3],
    melds: [[], [], [], []],
    rivers: [[], [], [], []],
    voidSuits: [null, null, null, null],
    remainingWallTiles,
    drawnTileId: null,
  });

  const decisionEval = evaluateVoidDecision({
    handTiles: beforeSnapshot.hands[0],
    chosenVoid: 'tiao',
    styleProfile: resolveStyleProfile(null, 'balanced'),
  });

  return {
    id: 'scn-void-trap',
    title: '定缺十字路口：3张连张 vs 4张散牌',
    category: '定缺视野',
    difficulty: '实战',
    description:
      '起手 14 张（庄家）：7 张强万子（二三四万 + 六六八八双对）、3 张现成顺子（四五六条）、4 张毫无联系的散筒（一、四、七、九筒）。考验是否盲目遵循“少门必缺”而拆掉成顺。',
    questionPrompt:
      '条子只有 3 张却是现成顺子「四五六条」，筒子有 4 张却全是孤张「一四七九筒」。开局这一手你定缺哪一门？',
    type: 'PICK_VOID',
    stepIndex: 0,
    episode: buildCuratedEpisode({
      scenarioId: 'scn-void-trap',
      seedStr,
      seedInt,
      dealerSeat: 0,
      stepType: 'PICK_VOID',
      turnNumber: 0,
      label: '定缺：条',
      detail: '按“哪门最少缺哪门”的惯性选缺条子，拆掉现成四五六条顺子',
      tile: null,
      beforeSnapshot,
      decisionEval,
    }),
  };
}

/**
 * 情景 2：清一色 vs 稳健快胡的分水岭（跨牌风分岔教科书）
 */
function buildScenarioQingYiSeVsSpeed() {
  const { seedStr, seedInt } = normalizeSeed('SCN-QINGYISE-02');
  const alloc = new DeckAllocator(seedInt);

  // 缺筒，手握 10 万（含四张五万带根）+ 4 条（四五六七条四连）
  // 稳健快胡流：打八万 -> 39 张超大进张 1 向听平胡/带根快胡
  // 极致大牌流：打七条 -> 切条奔清一色带根（3番起跳！）
  const hand0 = alloc.takeCodes([
    'wan-2', 'wan-2', 'wan-3', 'wan-4', 'wan-4', 'wan-5', 'wan-5', 'wan-5', 'wan-5', 'wan-8',
    'tiao-4', 'tiao-5', 'tiao-6', 'tiao-7',
  ]);
  const melds = [[], [], [], []];
  const voidSuits = ['tong', 'wan', 'tiao', 'tong'];

  const river0 = alloc.takeCodes(['tong-1', 'tong-3', 'tong-8', 'tong-9']);
  const river1 = alloc.takeCodes(['wan-1', 'wan-9', 'wan-7', 'tiao-9']);
  const river2 = alloc.takeCodes(['tiao-1', 'tiao-2', 'tiao-9', 'tong-5']);
  const river3 = alloc.takeCodes(['tong-2', 'tong-6', 'tong-7', 'tiao-8']);
  const rivers = [river0, river1, river2, river3];

  const hand1 = dealSafeAiHand(alloc, 13, voidSuits[1]);
  const hand2 = dealSafeAiHand(alloc, 13, voidSuits[2]);
  const hand3 = dealSafeAiHand(alloc, 13, voidSuits[3]);

  const remainingWallTiles = alloc.drainRemainingShuffled([
    'wan-3', 'tong-4', 'wan-6', 'tiao-3', 'wan-7', 'wan-1', 'tiao-8', 'wan-4',
  ]);

  const beforeSnapshot = buildConservedSnapshot({
    seedInt,
    phase: 'PLAY_DISCARD',
    dealerSeat: 0,
    turnSeat: 0,
    d1: 5,
    d2: 2,
    hands: [hand0, hand1, hand2, hand3],
    melds,
    rivers,
    voidSuits,
    remainingWallTiles,
    drawnTileId: hand0[hand0.length - 1].id,
    lastDiscard: { seat: 3, tile: river3[river3.length - 1], wasAfterKong: false },
  });

  const baselineTile = beforeSnapshot.hands[0].find((t) => t.code === 'wan-8');
  const visibleCounts = getVisibleTileCounts(beforeSnapshot.hands, beforeSnapshot.melds, beforeSnapshot.rivers, 0);
  const decisionEval = evaluateDiscardDecision({
    handTiles: beforeSnapshot.hands[0],
    melds: beforeSnapshot.melds[0],
    voidSuit: beforeSnapshot.voidSuits[0],
    chosenTile: baselineTile,
    visibleCounts,
    remainingWall: beforeSnapshot.remainingWall,
    rivers: beforeSnapshot.rivers,
    opponentMelds: [beforeSnapshot.melds[1], beforeSnapshot.melds[2], beforeSnapshot.melds[3]],
    opponentVoids: [beforeSnapshot.voidSuits[1], beforeSnapshot.voidSuits[2], beforeSnapshot.voidSuits[3]],
    turnNumber: 5,
    styleProfile: resolveStyleProfile(null, 'balanced'),
  });

  return {
    id: 'scn-qingyise-vs-speed',
    title: '清一色 vs 稳健快胡的分水岭',
    category: '大牌与速度',
    difficulty: '进阶',
    description:
      '第 5 巡（缺筒，牌墙余 39 张）：手握 10 张万子（含四张五万暗根！）与 4 张连条（四五六七条）。打八万可享 39 张极宽进张稳健快胡；改打七条则主动向万子清一色带根进发，两派牌风在此彻底分道扬镳。',
    questionPrompt:
      '稳健小胡流倾向打八万保 39 张宽进张快胡，极致大牌流则主张打七条冲清一色带根。这一手你打哪张？',
    type: 'DISCARD',
    stepIndex: 0,
    episode: buildCuratedEpisode({
      scenarioId: 'scn-qingyise-vs-speed',
      seedStr,
      seedInt,
      dealerSeat: 0,
      stepType: 'DISCARD',
      turnNumber: 5,
      label: '打出 八万',
      detail: '稳健快胡路线：打八万保留四五六七条，维持 39 张宽进张 1 向听',
      tile: baselineTile,
      beforeSnapshot,
      decisionEval,
    }),
  };
}

/**
 * 情景 3：碰大对儿还是留暗七对/龙七对？
 */
function buildScenarioQiduiVsPong() {
  const { seedStr, seedInt } = normalizeSeed('SCN-QIDUI-03');
  const alloc = new DeckAllocator(seedInt);

  // 缺万，0 副露 13 张暗手：5 对 + 1 刻（22条 44条 777条 33筒 66筒 88筒），已听 3 番 8 倍龙七对（叫七条）！
  const hand0 = alloc.takeCodes([
    'tiao-2', 'tiao-2', 'tiao-4', 'tiao-4', 'tiao-7', 'tiao-7', 'tiao-7',
    'tong-3', 'tong-3', 'tong-6', 'tong-6', 'tong-8', 'tong-8',
  ]);
  const melds = [[], [], [], []];
  const voidSuits = ['wan', 'tiao', 'tong', 'wan'];

  // 下家（东家 Seat 1）刚打出三筒，触发玩家碰/过响应
  const claimTile = alloc.takeCode('tong-3');
  const river0 = alloc.takeCodes(['wan-1', 'wan-4', 'wan-7', 'wan-9', 'wan-2']);
  const river1 = [...alloc.takeCodes(['tiao-1', 'tiao-5', 'tiao-9', 'wan-6']), claimTile];
  const river2 = alloc.takeCodes(['tong-1', 'tong-4', 'tong-9', 'tiao-8']);
  const river3 = alloc.takeCodes(['wan-3', 'wan-5', 'wan-8', 'tiao-3']);
  const rivers = [river0, river1, river2, river3];

  const hand1 = dealSafeAiHand(alloc, 13, voidSuits[1]);
  const hand2 = dealSafeAiHand(alloc, 13, voidSuits[2], claimTile);
  const hand3 = dealSafeAiHand(alloc, 13, voidSuits[3], claimTile);

  // 把剩余的第 4 张七条安排在合理中前段牌墙中，让同牌山平行宇宙对决充满实战张力
  const remainingWallTiles = alloc.drainRemainingShuffled([
    'wan-6', 'tiao-6', 'tong-2', 'tiao-1', 'tiao-7', 'tong-5', 'tiao-9', 'tong-4',
  ]);

  const beforeSnapshot = buildConservedSnapshot({
    seedInt,
    phase: 'CLAIM_PROMPT',
    dealerSeat: 1,
    turnSeat: 1,
    d1: 2,
    d2: 6,
    hands: [hand0, hand1, hand2, hand3],
    melds,
    rivers,
    voidSuits,
    remainingWallTiles,
    drawnTileId: null,
    lastDiscard: { seat: 1, tile: claimTile, wasAfterKong: false },
    pendingClaim: {
      discardSeat: 1,
      tile: claimTile,
      wasAfterKong: false,
      options: { hu: null, kong: false, pong: true },
    },
  });

  const visibleCounts = getVisibleTileCounts(beforeSnapshot.hands, beforeSnapshot.melds, beforeSnapshot.rivers, 0);
  const decisionEval = evaluateClaimDecision({
    handTiles: beforeSnapshot.hands[0],
    melds: beforeSnapshot.melds[0],
    voidSuit: beforeSnapshot.voidSuits[0],
    discardTile: beforeSnapshot.pendingClaim.tile,
    availableOptions: beforeSnapshot.pendingClaim.options,
    chosenAction: 'pong',
    visibleCounts,
    remainingWall: beforeSnapshot.remainingWall,
    rivers: beforeSnapshot.rivers,
    opponentMelds: [beforeSnapshot.melds[1], beforeSnapshot.melds[2], beforeSnapshot.melds[3]],
    opponentVoids: [beforeSnapshot.voidSuits[1], beforeSnapshot.voidSuits[2], beforeSnapshot.voidSuits[3]],
    turnNumber: 6,
  });

  return {
    id: 'scn-qidui-vs-pong',
    title: '碰大对儿还是留暗七对/龙七对？',
    category: '七对与碰牌',
    difficulty: '进阶',
    description:
      '第 6 巡（缺万，暗手 0 副露）：手牌为「二二四四七七七条 + 三三六六八八筒」，其实已经稳稳下叫 3 番 8 倍龙七对（听七条），且摸任一中张还可灵活换暗七对听口。此时东家打出三筒，你会忍不住碰出来打大对儿吗？',
    questionPrompt:
      '东家打出「三筒」，碰牌转大对儿（1 番）还是果断过牌守住 3 番 8 倍龙七对听牌？',
    type: 'CLAIM',
    stepIndex: 0,
    episode: buildCuratedEpisode({
      scenarioId: 'scn-qidui-vs-pong',
      seedStr,
      seedInt,
      dealerSeat: 1,
      stepType: 'CLAIM',
      turnNumber: 6,
      label: '碰 三筒',
      detail: '见对子就碰的常见误区：碰三筒毁掉龙七对听牌并倒退回 1 向听对对胡',
      tile: claimTile,
      beforeSnapshot,
      decisionEval,
    }),
  };
}

/**
 * 情景 4：残局防点炮（对家双碰清一色警戒）
 */
function buildScenarioLateDefense() {
  const { seedStr, seedInt } = normalizeSeed('SCN-DEFENSE-04');
  const alloc = new DeckAllocator(seedInt);

  // 玩家（缺筒）1 向听，手里既有危险中张生张「五万」，又有对家与上家刚打出的现物安全牌「八条」
  const hand0 = alloc.takeCodes([
    'tiao-2', 'tiao-3', 'tiao-4', 'tiao-5', 'tiao-6', 'tiao-8', 'tiao-9', 'tiao-9',
    'wan-1', 'wan-2', 'wan-3', 'wan-5', 'wan-7', 'wan-7',
  ]);

  // 对家（北家 Seat 2，缺筒）两副明碰万子，且手牌正是万子清一色听二/五万（打五万立刻点清一色炮！）
  const northMeld1 = { type: 'pong', tiles: alloc.takeCodes(['wan-2', 'wan-2', 'wan-2']) };
  const northMeld2 = { type: 'pong', tiles: alloc.takeCodes(['wan-8', 'wan-8', 'wan-8']) };
  const hand2 = alloc.takeCodes(['wan-3', 'wan-4', 'wan-6', 'wan-6', 'wan-6', 'wan-9', 'wan-9']);

  // 下家（东家）1 副条子碰
  const eastMeld1 = { type: 'pong', tiles: alloc.takeCodes(['tiao-1', 'tiao-1', 'tiao-1']) };

  const melds = [[], [eastMeld1], [northMeld1, northMeld2], []];
  const voidSuits = ['tong', 'wan', 'tong', 'tong'];

  // 四家牌河：全盘五万一张未见（纯生张！），而北家/东家/西家近期均刚打过八条（铁现物！）
  // 总牌河张数精心控制，使剩余牌墙 remainingWall === 16 张（经典残局高压）
  const river0 = alloc.takeCodes([
    'tong-1', 'tong-3', 'tong-5', 'tong-8', 'tong-9', 'wan-9', 'tiao-1', 'tiao-7', 'tong-6', 'tong-4',
  ]);
  const river1 = alloc.takeCodes([
    'wan-1', 'wan-4', 'wan-9', 'tong-2', 'tong-6', 'tong-7', 'tiao-3', 'tiao-5', 'tiao-8',
  ]);
  const river2 = alloc.takeCodes([
    'tong-1', 'tong-2', 'tong-4', 'tong-6', 'tong-8', 'tiao-2', 'tiao-4', 'tiao-6', 'tiao-7', 'tiao-8',
  ]);
  const river3 = alloc.takeCodes([
    'tong-3', 'tong-5', 'tong-7', 'tong-9', 'wan-1', 'wan-4', 'tiao-3', 'tiao-6', 'tiao-8',
  ]);
  const rivers = [river0, river1, river2, river3];

  const hand1 = dealSafeAiHand(alloc, 10, voidSuits[1]);
  const hand3 = dealSafeAiHand(alloc, 13, voidSuits[3]);

  // 给西家再多放 1 张非五万/非万子河牌，凑满 39 张河牌、92 张在场，牌墙精确剩余 16 张
  river3.unshift(alloc.takeOneMatching((t) => t.code !== 'wan-5' && t.suit !== 'wan'));

  // 牌墙前段顺序（依次由东/北/西/南摸入）：避开五万后，南家下一巡摸入六万将五万消化进五六七万并安全上听！
  const remainingWallTiles = alloc.drainRemainingShuffled([
    'tong-9', 'tiao-5', 'tong-4', 'wan-6', 'tong-2', 'tiao-6', 'tong-7', 'tiao-4',
  ]);

  const beforeSnapshot = buildConservedSnapshot({
    seedInt,
    phase: 'PLAY_DISCARD',
    dealerSeat: 2,
    turnSeat: 0,
    d1: 6,
    d2: 5,
    hands: [hand0, hand1, hand2, hand3],
    melds,
    rivers,
    voidSuits,
    remainingWallTiles,
    drawnTileId: hand0.find((t) => t.code === 'wan-5').id,
    lastDiscard: { seat: 3, tile: river3[river3.length - 1], wasAfterKong: false },
  });

  const baselineTile = beforeSnapshot.hands[0].find((t) => t.code === 'wan-5');
  const visibleCounts = getVisibleTileCounts(beforeSnapshot.hands, beforeSnapshot.melds, beforeSnapshot.rivers, 0);
  const decisionEval = evaluateDiscardDecision({
    handTiles: beforeSnapshot.hands[0],
    melds: beforeSnapshot.melds[0],
    voidSuit: beforeSnapshot.voidSuits[0],
    chosenTile: baselineTile,
    visibleCounts,
    remainingWall: beforeSnapshot.remainingWall,
    rivers: beforeSnapshot.rivers,
    opponentMelds: [beforeSnapshot.melds[1], beforeSnapshot.melds[2], beforeSnapshot.melds[3]],
    opponentVoids: [beforeSnapshot.voidSuits[1], beforeSnapshot.voidSuits[2], beforeSnapshot.voidSuits[3]],
    turnNumber: 12,
    styleProfile: resolveStyleProfile(null, 'balanced'),
  });

  return {
    id: 'scn-late-defense',
    title: '残局防点炮：对家双碰清一色警戒',
    category: '残局防守',
    difficulty: '高手',
    description:
      '残局第 12 巡（牌墙仅剩 16 张）：对家（北家）已亮出「二万、八万」两副明碰且牌河全程清筒清条、一张万子未舍，万子清一色听牌警报拉满！你 1 向听摸到全场未见的生张「五万」，手里同时有刚见现物的安全牌「八条」。',
    questionPrompt:
      '牌墙只剩 16 张，对家双碰万子明显在做清一色。手里同时有生张「五万」和三家现物「八条」，你敢切五万吗？',
    type: 'DISCARD',
    stepIndex: 0,
    episode: buildCuratedEpisode({
      scenarioId: 'scn-late-defense',
      seedStr,
      seedInt,
      dealerSeat: 2,
      stepType: 'DISCARD',
      turnNumber: 12,
      label: '打出 五万',
      detail: '忽视对家两副万子清一色警戒，残局硬打全场未见中段生张五万',
      tile: baselineTile,
      beforeSnapshot,
      decisionEval,
    }),
  };
}

/**
 * 情景 5：明杠下雨的诱惑（拆听还是开杠？）
 */
function buildScenarioKongDilemma() {
  const { seedStr, seedInt } = normalizeSeed('SCN-KONG-05');
  const alloc = new DeckAllocator(seedInt);

  // 缺筒，已稳稳听牌：三四五六七万（二、五、八万三面宽听！）+ 三四五条 + 七八九条 + 四四条雀头
  // 手里有 3 张四条（其中 1 张参与三四五条顺子、2 张做雀头）；上家打出第 4 张四条！
  // 明杠虽收点杠刮风 +1 根，但会瞬间拆碎三四五条顺子与雀头，把 11 张三面听活生生拆回 1 向听！
  const hand0 = alloc.takeCodes([
    'wan-3', 'wan-4', 'wan-5', 'wan-6', 'wan-7',
    'tiao-3', 'tiao-4', 'tiao-4', 'tiao-4', 'tiao-5', 'tiao-7', 'tiao-8', 'tiao-9',
  ]);
  const melds = [[], [], [], []];
  const voidSuits = ['tong', 'wan', 'tiao', 'tong'];

  // 上家（西家 Seat 3）刚打出第 4 张四条
  const claimTile = alloc.takeCode('tiao-4');
  const river0 = alloc.takeCodes(['tong-1', 'tong-3', 'tong-6', 'tong-8', 'tong-9', 'tiao-1']);
  const river1 = alloc.takeCodes(['wan-1', 'wan-9', 'wan-9', 'tong-2', 'tong-7', 'tiao-2']);
  const river2 = alloc.takeCodes(['tiao-1', 'tiao-2', 'tiao-6', 'tiao-9', 'tong-4', 'wan-1']);
  const river3 = [...alloc.takeCodes(['tong-2', 'tong-5', 'tong-7', 'tong-8', 'wan-9']), claimTile];
  const rivers = [river0, river1, river2, river3];

  const hand1 = dealSafeAiHand(alloc, 13, voidSuits[1], claimTile);
  const hand2 = dealSafeAiHand(alloc, 13, voidSuits[2], claimTile);
  const hand3 = dealSafeAiHand(alloc, 13, voidSuits[3]);

  // 确保二/五/八万在牌墙中保持健康活口，让守听与拆听在平行宇宙形成鲜明反差
  const remainingWallTiles = alloc.drainRemainingShuffled([
    'wan-5', 'tong-3', 'tiao-8', 'wan-2', 'wan-8', 'tong-6',
  ]);

  const beforeSnapshot = buildConservedSnapshot({
    seedInt,
    phase: 'CLAIM_PROMPT',
    dealerSeat: 3,
    turnSeat: 3,
    d1: 3,
    d2: 3,
    hands: [hand0, hand1, hand2, hand3],
    melds,
    rivers,
    voidSuits,
    remainingWallTiles,
    drawnTileId: null,
    lastDiscard: { seat: 3, tile: claimTile, wasAfterKong: false },
    pendingClaim: {
      discardSeat: 3,
      tile: claimTile,
      wasAfterKong: false,
      options: { hu: null, kong: true, pong: true },
    },
  });

  const visibleCounts = getVisibleTileCounts(beforeSnapshot.hands, beforeSnapshot.melds, beforeSnapshot.rivers, 0);
  const decisionEval = evaluateClaimDecision({
    handTiles: beforeSnapshot.hands[0],
    melds: beforeSnapshot.melds[0],
    voidSuit: beforeSnapshot.voidSuits[0],
    discardTile: beforeSnapshot.pendingClaim.tile,
    availableOptions: beforeSnapshot.pendingClaim.options,
    chosenAction: 'kong',
    visibleCounts,
    remainingWall: beforeSnapshot.remainingWall,
    rivers: beforeSnapshot.rivers,
    opponentMelds: [beforeSnapshot.melds[1], beforeSnapshot.melds[2], beforeSnapshot.melds[3]],
    opponentVoids: [beforeSnapshot.voidSuits[1], beforeSnapshot.voidSuits[2], beforeSnapshot.voidSuits[3]],
    turnNumber: 8,
  });

  return {
    id: 'scn-kong-dilemma',
    title: '明杠下雨的诱惑：拆听还是开杠？',
    category: '开杠纪律',
    difficulty: '实战',
    description:
      '第 8 巡（缺筒，牌墙余 32 张）：你已稳稳听牌「二万、五万、八万」三面宽听（11 张活叫），其中三张四条身兼顺子（三四五条）与雀头（四四条）两职。上家此时打出第 4 张四条，明杠虽有刮风 +1 根与岭上补牌诱惑，却会当场拆碎听口退回 1 向听。',
    questionPrompt:
      '手里已经听「二、五、八万」三面宽叫，上家打出第四张「四条」。你是贪杠钱明杠，还是果断过牌稳守三面听？',
    type: 'CLAIM',
    stepIndex: 0,
    episode: buildCuratedEpisode({
      scenarioId: 'scn-kong-dilemma',
      seedStr,
      seedInt,
      dealerSeat: 3,
      stepType: 'CLAIM',
      turnNumber: 8,
      label: '明杠 四条',
      detail: '贪图刮风与加根选择明杠四条，结果拆碎顺子与雀头从三面听倒退回 1 向听',
      tile: claimTile,
      beforeSnapshot,
      decisionEval,
    }),
  };
}

/**
 * 情景 6：起手四对半：冲大对儿还是稳打平胡？
 */
function buildScenarioDaDuiErPivot() {
  const { seedStr, seedInt } = normalizeSeed('SCN-DADUIER-06');
  const alloc = new DeckAllocator(seedInt);

  // 缺筒，中前盘第 5 巡：已碰一口九万，暗手 11 张持有 1 刻（二二二万）+ 3 对（五五万、三三条、六六条）+ 中张连接牌（四万、四条）
  // 稳健快胡流（fast_safe）：打三条 -> 拆对留顺子连张，20 张高效顺子进张速胡平胡
  // 极致大牌流（big_hand）：打四条 -> 切掉连接张锁定对对胡（大对儿，1 番起跳 + 高碰牌加速！）
  const seat0Pong = { type: 'pong', tiles: alloc.takeCodes(['wan-9', 'wan-9', 'wan-9']) };
  const hand0 = alloc.takeCodes([
    'wan-2', 'wan-2', 'wan-2', 'wan-4', 'wan-5', 'wan-5',
    'tiao-3', 'tiao-3', 'tiao-4', 'tiao-6', 'tiao-6',
  ]);
  const melds = [[seat0Pong], [], [], []];
  const voidSuits = ['tong', 'tiao', 'wan', 'tong'];

  const river0 = alloc.takeCodes(['tong-1', 'tong-4', 'tong-8', 'tong-9']);
  const river1 = alloc.takeCodes(['tiao-1', 'tiao-8', 'tiao-9', 'wan-1']);
  const river2 = alloc.takeCodes(['wan-1', 'wan-7', 'wan-8', 'tong-3']);
  const river3 = alloc.takeCodes(['tong-2', 'tong-5', 'tong-7', 'tiao-9']);
  const rivers = [river0, river1, river2, river3];

  const hand1 = dealSafeAiHand(alloc, 13, voidSuits[1]);
  const hand2 = dealSafeAiHand(alloc, 13, voidSuits[2]);
  const hand3 = dealSafeAiHand(alloc, 13, voidSuits[3]);

  const remainingWallTiles = alloc.drainRemainingShuffled([
    'wan-5', 'tiao-5', 'tiao-6', 'wan-3', 'tiao-3', 'wan-6', 'tiao-2',
  ]);

  const beforeSnapshot = buildConservedSnapshot({
    seedInt,
    phase: 'PLAY_DISCARD',
    dealerSeat: 0,
    turnSeat: 0,
    d1: 2,
    d2: 4,
    hands: [hand0, hand1, hand2, hand3],
    melds,
    rivers,
    voidSuits,
    remainingWallTiles,
    drawnTileId: hand0.find((t) => t.code === 'tiao-4').id,
    lastDiscard: { seat: 3, tile: river3[river3.length - 1], wasAfterKong: false },
  });

  const baselineTile = beforeSnapshot.hands[0].find((t) => t.code === 'tiao-3');
  const visibleCounts = getVisibleTileCounts(beforeSnapshot.hands, beforeSnapshot.melds, beforeSnapshot.rivers, 0);
  const decisionEval = evaluateDiscardDecision({
    handTiles: beforeSnapshot.hands[0],
    melds: beforeSnapshot.melds[0],
    voidSuit: beforeSnapshot.voidSuits[0],
    chosenTile: baselineTile,
    visibleCounts,
    remainingWall: beforeSnapshot.remainingWall,
    rivers: beforeSnapshot.rivers,
    opponentMelds: [beforeSnapshot.melds[1], beforeSnapshot.melds[2], beforeSnapshot.melds[3]],
    opponentVoids: [beforeSnapshot.voidSuits[1], beforeSnapshot.voidSuits[2], beforeSnapshot.voidSuits[3]],
    turnNumber: 5,
    styleProfile: resolveStyleProfile(null, 'balanced'),
  });

  return {
    id: 'scn-daduier-pivot',
    title: '起手四对半：冲大对儿还是稳打平胡？',
    category: '大对儿转折',
    difficulty: '高手',
    description:
      '中前盘第 5 巡（缺筒，已碰九万）：暗手握有一刻（二二二万）、三对（五五万、三三条、六六条）及两张中张连接牌（四万、四条）。拆对打三条可获 20 张顺子高进张稳打平胡；果断切掉连接牌四条则全力锁定对对胡（大对儿）。',
    questionPrompt:
      '四对半的牌型十字路口：拆对子打「三条」走 20 张顺子高进张平胡，还是果断切「四条」锁死大对儿路线？',
    type: 'DISCARD',
    stepIndex: 0,
    episode: buildCuratedEpisode({
      scenarioId: 'scn-daduier-pivot',
      seedStr,
      seedInt,
      dealerSeat: 0,
      stepType: 'DISCARD',
      turnNumber: 5,
      label: '打出 三条',
      detail: '稳健顺子路线：拆掉三三条对子保留三四条与四五万双面搭子，换取 20 张顺子高进张',
      tile: baselineTile,
      beforeSnapshot,
      decisionEval,
    }),
  };
}

/**
 * 返回 6 道经典四川血战到底精选训练情景（每次调用返回独立完整对象，防止外部引用污染）
 * @returns {Array<Object>}
 */
export function getCuratedScenarios() {
  return [
    buildScenarioVoidTrap(),
    buildScenarioQingYiSeVsSpeed(),
    buildScenarioQiduiVsPong(),
    buildScenarioLateDefense(),
    buildScenarioKongDilemma(),
    buildScenarioDaDuiErPivot(),
  ];
}
