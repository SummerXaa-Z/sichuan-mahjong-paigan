/**
 * 牌感 · Agent-Eval 级复盘与反事实推演室 UI 控制器
 *
 * 提供五标签页复盘工作室（总评与雷达 / 逐手回放与牌桌镜面 / 反事实平行宇宙 / 历史牌局档案 / 错题与残局）
 * 以及对局中的实时教练决策徽章渲染。
 */

import { SUIT_META, tileShortLabel, renderTileFaceSvg } from './tiles.js';
import { SEATS, getVisibleTileCounts, evaluateWin } from './rules.js';
import {
  evaluateVoidDecision,
  evaluateDiscardDecision,
  evaluateClaimDecision,
  evaluateSelfActionDecision,
} from './evaluator.js';
import {
  getAlternativeActionsForStep,
  runCounterfactual,
  loadEpisodeHistory,
  clearEpisodeHistory,
} from './replay.js';
import * as replayModule from './replay.js';
import {
  PLAYSTYLE_PRESETS,
  createDefaultStyleState,
  loadStyleState,
  resolveStyleProfile,
} from './style-profile.js';
import {
  loadMistakes,
  clearMistakes,
  recordMistakeRedoResult,
  getCuratedScenarios,
} from './mistake-bank.js';
import * as mistakeBankModule from './mistake-bank.js';

function isRedoableMistakeSafe(m) {
  if (typeof mistakeBankModule.isRedoableMistake === 'function') {
    return Boolean(mistakeBankModule.isRedoableMistake(m));
  }
  return Boolean(m?.beforeSnapshot && typeof m.beforeSnapshot === 'object');
}

function countUnmasteredMistakesSafe(list) {
  if (typeof mistakeBankModule.countUnmasteredMistakes === 'function') {
    return mistakeBankModule.countUnmasteredMistakes(list);
  }
  if (!Array.isArray(list)) return 0;
  return list.filter((m) => m && !m.mastered && isRedoableMistakeSafe(m)).length;
}

const LENS_MODES = [
  { id: 'adaptive', label: '顺我习惯', icon: '✦' },
  { id: 'fast_safe', label: '稳健小胡流', icon: '🛡' },
  { id: 'big_hand', label: '极致大牌流', icon: '🔥' },
  { id: 'balanced', label: '均衡实效流', icon: '⚖' },
];

const TABS = [
  { id: 'overview', label: '总评与雷达', shortLabel: '总评' },
  { id: 'replay', label: '逐手回放与牌桌镜面', shortLabel: '回放' },
  { id: 'whatif', label: '反事实推演（What-If）', shortLabel: '推演' },
  { id: 'history', label: '历史牌局档案', shortLabel: '档案' },
  { id: 'drillbank', label: '错题与残局', shortLabel: '特训' },
];

const DRILL_TYPE_LABELS = {
  PICK_VOID: '开局定缺',
  DISCARD: '出牌决策',
  CLAIM: '碰杠胡响应',
  SELF_ACTION: '自摸/暗补杠',
};

const SUIT_SORT_ORDER = { wan: 0, tiao: 1, tong: 2 };
const CLAIM_SORT_ORDER = { hu: 0, kong: 1, pong: 2, pass: 3 };
const SELF_SORT_ORDER = { zimo: 0, hu: 0, concealed_kong: 1, add_kong: 2, skip: 3, discard: 3 };

const RADAR_AXES = [
  {
    key: 'opening',
    label: '开局牌感',
    aliases: ['opening', 'paigan', 'openingPaigan', 'openingSense', 'mechanics', 'start'],
  },
  {
    key: 'void',
    label: '定缺眼光',
    aliases: ['void', 'voidChoice', 'voidSuit', 'dingque', 'missingSuit'],
  },
  {
    key: 'efficiency',
    label: '牌效进张',
    aliases: ['efficiency', 'tileEfficiency', 'discard', 'jinzhang', 'shanten', 'ukeire'],
  },
  {
    key: 'claim',
    label: '鸣牌纪律',
    aliases: ['claim', 'claimDiscipline', 'meld', 'meldDiscipline', 'mingpai', 'callDiscipline'],
  },
  {
    key: 'defense',
    label: '攻守安全',
    aliases: ['defense', 'safety', 'attackDefense', 'offenseDefense', 'risk', 'guard'],
  },
];

const VERDICT_META = {
  aligned_mistake: {
    pill: '实打实失误',
    tone: 'danger',
    defaultDesc: '无论在同牌山结局还是未知牌池期望下，替代打法均显著更优，这是一手值得铭记的改进点。',
  },
  hindsight_trap: {
    pill: '警惕结果论！',
    tone: 'warning',
    defaultDesc: '同牌山碰巧走顺了，但在大量未知牌池采样中并非更优期望——高手按期望打牌，不为小概率运气动摇。',
  },
  style_tradeoff: {
    pill: '风格取舍',
    tone: 'info',
    defaultDesc: '两种打法在速度与番型/安全度上各有侧重，期望差距不大，可根据分差与场上局势灵活选择。',
  },
  optimal_confirmed: {
    pill: '原选择更优！',
    tone: 'success',
    defaultDesc: '推演验证了你的实战选择具备更高的综合期望与局势掌控力，保持这种牌感！',
  },
};

const MC_OPTIONS = [
  { count: 12, label: '12局快速' },
  { count: 20, label: '20局标准' },
  { count: 36, label: '36局深度' },
];

const STYLE_ELEMENT_ID = 'review-studio-fallback-styles';

// ---------- 基础转义与格式化工具 ----------

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function clamp(num, min, max) {
  return Math.min(max, Math.max(min, num));
}

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function toNum(v, fallback = null) {
  if (isFiniteNum(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function parseTileObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const parts = raw.split('-');
    if (parts.length === 2 && SUIT_META[parts[0]]) {
      const rank = Number(parts[1]);
      if (rank >= 1 && rank <= 9) {
        return { suit: parts[0], rank, code: `${parts[0]}-${rank}`, id: raw };
      }
    }
    return null;
  }
  if (typeof raw === 'object') {
    if (raw.suit && raw.rank && SUIT_META[raw.suit]) {
      const rank = Number(raw.rank);
      return {
        id: raw.id ?? `${raw.suit}-${rank}`,
        suit: raw.suit,
        rank,
        code: raw.code ?? `${raw.suit}-${rank}`,
      };
    }
    if (typeof raw.code === 'string') {
      const parsed = parseTileObj(raw.code);
      if (parsed) return { ...parsed, id: raw.id ?? parsed.id };
    }
    if (raw.tile) return parseTileObj(raw.tile);
  }
  return null;
}

function safeTileShortLabel(raw) {
  const tile = parseTileObj(raw);
  if (tile) return tileShortLabel(tile);
  if (typeof raw === 'string') return raw;
  return '';
}

function suitName(suit, full = false) {
  if (!suit || !SUIT_META[suit]) return '';
  return full ? SUIT_META[suit].fullName : SUIT_META[suit].name;
}

function scoreToGrade(score) {
  const s = toNum(score, 0);
  if (s >= 95) return 'S+';
  if (s >= 88) return 'S';
  if (s >= 78) return 'A';
  if (s >= 68) return 'B';
  if (s >= 55) return 'C';
  return 'D';
}

function gradeToQualityLabel(grade, score) {
  const g = grade || scoreToGrade(score);
  switch (g) {
    case 'S+':
      return '妙手';
    case 'S':
      return '佳手';
    case 'A':
      return '好手';
    case 'B':
      return '稳手';
    case 'C':
      return '缓手';
    case 'D':
      return '失误';
    default:
      return score >= 80 ? '佳手' : score >= 65 ? '缓手' : '失误';
  }
}

function gradeTier(grade) {
  const g = String(grade || 'B').toUpperCase();
  if (g === 'S+' || g === 'S') return 's';
  if (g === 'A') return 'a';
  if (g === 'B') return 'b';
  if (g === 'C') return 'c';
  return 'd';
}

function scoreTone(score) {
  const s = toNum(score, 70);
  if (s >= 80) return 'good';
  if (s >= 60) return 'mid';
  return 'bad';
}

function normalizeRatePercent(val, explicitPct = null, { assumeRatio = false } = {}) {
  const pct = toNum(explicitPct, null);
  if (pct !== null) return clamp(Math.round(pct), 0, 100);
  const raw = toNum(val, null);
  if (raw === null) return null;
  if (assumeRatio ? raw >= 0 && raw <= 1 : raw > 0 && raw < 1) {
    return clamp(Math.round(raw * 100), 0, 100);
  }
  return clamp(Math.round(raw), 0, 100);
}

function formatScoreDelta(delta) {
  const n = toNum(delta, null);
  if (n === null) return '—';
  const rounded = Math.round(n * 10) / 10;
  if (rounded > 0) return `+${rounded}分`;
  if (rounded < 0) return `${rounded}分`;
  return '0分';
}

function deltaClass(delta) {
  const n = toNum(delta, 0);
  if (n > 0) return 'is-pos';
  if (n < 0) return 'is-neg';
  return 'is-zero';
}

function formatShanten(v) {
  const n = toNum(v, null);
  if (n === null) return '—';
  if (n <= -1) return '胡牌';
  if (n === 0) return '听牌';
  return `${n}向听`;
}

function formatSafety(v) {
  if (typeof v === 'string' && v.trim()) return v;
  const n = toNum(v, null);
  if (n === null) return '—';
  if (n >= 0 && n <= 1) return `${Math.round(n * 100)}`;
  return `${Math.round(n)}`;
}

function formatSeedTag(episode) {
  const raw =
    episode?.seedStr ??
    episode?.seedCode ??
    episode?.seedLabel ??
    episode?.seed ??
    episode?.meta?.seedStr ??
    episode?.meta?.seed;
  if (raw === null || raw === undefined || raw === '') return 'SC-LOCAL';
  const str = String(raw).trim();
  if (/^SC-/i.test(str)) return str.toUpperCase();
  return `SC-${str.toUpperCase()}`;
}

function formatModeLabel(mode) {
  if (mode === 'drill' || mode === 'opening_drill') return '开局速练';
  return '完整血战局';
}

function formatCoachLabel(coachMode) {
  return coachMode === 'strict' ? '严苛实战' : '教练模式';
}

function formatDateTime(ts) {
  if (!ts) return '刚刚';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function prefersReducedMotion() {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

// ---------- 数据适配与规范化（兼容兄弟模块多种字段命名） ----------

function getStepEval(step) {
  if (!step || typeof step !== 'object') return null;
  return step.decisionEval ?? step.eval ?? step.evaluation ?? null;
}

function getStepIndex(step, fallbackIdx) {
  const idx = toNum(step?.stepIndex ?? step?.index, null);
  return idx !== null ? idx : fallbackIdx;
}

function getStepSeat(step) {
  const s = toNum(step?.seat ?? step?.actorSeat ?? step?.playerSeat, null);
  return s !== null && s >= 0 && s <= 3 ? s : null;
}

function getStepType(step) {
  return String(step?.type ?? step?.actionType ?? step?.kind ?? step?.eventType ?? step?.phase ?? '').toLowerCase();
}

function isPlayerDecisionStep(step) {
  if (!step || typeof step !== 'object') return false;
  if (typeof step.isPlayerDecision === 'boolean') return step.isPlayerDecision;
  if (typeof step.isDecision === 'boolean') return step.isDecision;
  if (getStepEval(step)) return true;
  const seat = getStepSeat(step);
  const type = getStepType(step);
  if (seat === 0) {
    return [
      'swap_three',
      'void',
      'pick_void',
      'choose_void',
      'select_void',
      'discard',
      'claim',
      'claim_decision',
      'claim_response',
      'self_action',
      'pong',
      'kong',
      'self_kong',
      'hu',
      'zimo',
      'pass',
    ].includes(type);
  }
  return false;
}

function isMistakeStep(step) {
  const ev = getStepEval(step);
  if (!ev) return false;
  if (typeof ev.isCriticalMistake === 'boolean') return ev.isCriticalMistake;
  if (typeof ev.isMistake === 'boolean') return ev.isMistake;
  if (typeof ev.isBlunder === 'boolean' && ev.isBlunder) return true;
  const score = toNum(ev.score ?? ev.decisionScore, null);
  if (score !== null && score < 72) return true;
  const grade = String(ev.grade || '').toUpperCase();
  return grade === 'D' || grade === 'C';
}

function formatActionLabel(actionObj, fallbackTile = null) {
  if (!actionObj && !fallbackTile) return '动作';
  if (typeof actionObj === 'string') {
    const t = parseTileObj(actionObj);
    if (t) return `打【${tileShortLabel(t)}】`;
    if (SUIT_META[actionObj]) return `定缺【${SUIT_META[actionObj].fullName}】`;
    return actionObj;
  }
  if (actionObj?.label) return actionObj.label;
  if (actionObj?.actionLabel) return actionObj.actionLabel;
  if (actionObj?.name) return actionObj.name;

  const type = String(actionObj?.type ?? actionObj?.actionType ?? '').toLowerCase();
  const tile = parseTileObj(actionObj?.tile ?? actionObj?.code ?? fallbackTile);
  const tileText = tile ? `【${tileShortLabel(tile)}】` : '';
  const suit = actionObj?.suit ?? actionObj?.voidSuit;

  if (type.includes('void') || suit) {
    return `定缺【${suitName(suit, true) || suit || '花色'}】`;
  }
  if (type.includes('discard') || type === 'play') {
    return tile ? `出牌${tileText}` : '出牌';
  }
  if (type.includes('zimo')) return `自摸胡牌${tileText}`;
  if (type.includes('hu') || type.includes('win')) return `胡牌${tileText}`;
  if (type.includes('kong') || type.includes('gang')) {
    if (type.includes('concealed') || type.includes('an')) return `暗杠${tileText}`;
    if (type.includes('add') || type.includes('bu')) return `补杠${tileText}`;
    return `杠${tileText}`;
  }
  if (type.includes('pong') || type.includes('peng')) return `碰${tileText}`;
  if (type.includes('pass') || type.includes('skip')) return '过牌不鸣';
  if (tile) return `打${tileText}`;
  return type || '决策';
}

function getStepHeadline(step, idx) {
  if (!step) return `第 ${idx + 1} 步`;
  const turn = toNum(step.turnNumber ?? step.turn ?? step.turnNo ?? step.roundTurn, null);
  const rawLabel = step.headline ?? step.title ?? step.label ?? step.description ?? '';
  if (rawLabel) {
    if (turn !== null && turn > 0 && !String(rawLabel).startsWith('第')) {
      return `第 ${turn} 巡 · ${rawLabel}`;
    }
    return String(rawLabel);
  }

  const seat = getStepSeat(step);
  const seatName = seat !== null ? (seat === 0 ? '自己' : SEATS[seat]?.short || `座位${seat}`) : '牌局';
  const type = getStepType(step);
  const tile = parseTileObj(step.tile ?? step.actionTile ?? step.discardTile ?? step.drawnTile ?? step.action?.tile);
  const tileStr = tile ? `【${tileShortLabel(tile)}】` : '';
  const suit = step.suit ?? step.voidSuit ?? step.action?.suit;
  const turnPrefix = turn !== null && turn > 0 ? `第 ${turn} 巡 · ` : `步骤 #${idx + 1} · `;

  if (type.includes('opening') || type.includes('dice') || type.includes('wall') || type.includes('stack')) {
    return `${turnPrefix}开局定门与牌墙切口`;
  }
  if (type.includes('deal')) return `${turnPrefix}抓牌发牌`;
  if (type.includes('sort')) return `${turnPrefix}手动理牌`;
  if (type.includes('swap')) return `${turnPrefix}${seatName}换三张`;
  if (type.includes('void')) return `${turnPrefix}${seatName}定缺【${suitName(suit, true) || '花色'}】`;
  if (type.includes('draw')) return `${turnPrefix}${seatName}摸牌${seat === 0 ? tileStr : ''}`;
  if (type.includes('discard')) return `${turnPrefix}${seatName}出牌${tileStr}`;
  if (type.includes('pong')) return `${turnPrefix}${seatName}碰${tileStr}`;
  if (type.includes('kong') || type.includes('gang')) return `${turnPrefix}${seatName}杠${tileStr}`;
  if (type.includes('zimo')) return `${turnPrefix}${seatName}自摸胡牌${tileStr}`;
  if (type.includes('hu')) return `${turnPrefix}${seatName}胡牌${tileStr}`;
  if (type.includes('pass')) return `${turnPrefix}${seatName}选择过牌`;
  if (type.includes('end')) return `本局结算`;
  return `${turnPrefix}${seatName}${formatActionLabel(step.action, tile)}`;
}

function normalizeSnapshotFromRaw(snap, step, episode) {
  if (!snap) {
    return {
      hands: [[], [], [], []],
      rivers: [[], [], [], []],
      melds: [[], [], [], []],
      voidSuits: [null, null, null, null],
      scores: [100, 100, 100, 100],
      huSeats: new Set(),
      dealerSeat: toNum(episode?.dealerSeat ?? episode?.meta?.dealerSeat, 0),
      turnSeat: getStepSeat(step) ?? 0,
      remainingWall: null,
      lastDiscard: null,
      drawnTileId: null,
      highlightCode: null,
      highlightTileId: null,
      highlightSeat: getStepSeat(step),
      hasData: false,
    };
  }

  const players = Array.isArray(snap.players) ? snap.players : null;
  const hands = [0, 1, 2, 3].map((s) => {
    const raw = snap.hands?.[s] ?? players?.[s]?.hand ?? players?.[s]?.handTiles ?? [];
    return Array.isArray(raw) ? raw.map(parseTileObj).filter(Boolean) : [];
  });
  const rivers = [0, 1, 2, 3].map((s) => {
    const raw = snap.rivers?.[s] ?? snap.discards?.[s] ?? players?.[s]?.river ?? players?.[s]?.discards ?? [];
    return Array.isArray(raw) ? raw.map(parseTileObj).filter(Boolean) : [];
  });
  const melds = [0, 1, 2, 3].map((s) => {
    const raw = snap.melds?.[s] ?? players?.[s]?.melds ?? [];
    if (!Array.isArray(raw)) return [];
    return raw.map((m) => ({
      type: m.type ?? 'pong',
      tiles: Array.isArray(m.tiles) ? m.tiles.map(parseTileObj).filter(Boolean) : [],
    }));
  });
  const voidSuits = [0, 1, 2, 3].map(
    (s) => snap.voidSuits?.[s] ?? snap.voids?.[s] ?? players?.[s]?.voidSuit ?? null
  );
  const scores = [0, 1, 2, 3].map((s) => toNum(snap.scores?.[s] ?? players?.[s]?.score, 100));

  const huSeats = new Set();
  const huRecords = snap.huRecords ?? snap.winners ?? [];
  if (Array.isArray(huRecords)) {
    for (const r of huRecords) {
      if (typeof r === 'number') huSeats.add(r);
      else if (r && isFiniteNum(r.seat)) huSeats.add(r.seat);
    }
  }
  if (Array.isArray(snap.huSeats)) {
    snap.huSeats.forEach((v, idx) => {
      if (typeof v === 'boolean' && v) huSeats.add(idx);
      else if (typeof v === 'number') huSeats.add(v);
    });
  }
  if (players) {
    players.forEach((p, idx) => {
      if (p?.hasHu || p?.won || p?.hu) huSeats.add(idx);
    });
  }

  let remainingWall = toNum(
    snap.remainingWall ?? snap.wallRemaining ?? snap.remainingTiles ?? snap.wallCount,
    null
  );
  if (remainingWall === null && Array.isArray(snap.wall)) remainingWall = snap.wall.length;
  if (remainingWall === null && Array.isArray(snap.wallTiles)) remainingWall = snap.wallTiles.length;
  if (remainingWall === null && Array.isArray(snap.wallStacks)) {
    remainingWall = snap.wallStacks.reduce(
      (acc, st) => acc + (!st.topTaken && st.top ? 1 : 0) + (!st.bottomTaken && st.bottom ? 1 : 0),
      0
    );
  }

  const stepTile = parseTileObj(
    step?.tile ??
      step?.actionTile ??
      step?.discardTile ??
      step?.drawnTile ??
      step?.action?.tile ??
      snap.lastDiscard?.tile
  );

  return {
    hands,
    rivers,
    melds,
    voidSuits,
    scores,
    huSeats,
    dealerSeat: toNum(snap.dealerSeat ?? snap.dealer ?? episode?.dealerSeat, 0),
    turnSeat: toNum(snap.turnSeat ?? snap.activeSeat ?? getStepSeat(step), 0),
    remainingWall,
    lastDiscard: snap.lastDiscard ?? null,
    drawnTileId: snap.drawnTileId ?? step?.drawnTile?.id ?? null,
    highlightCode: stepTile?.code ?? null,
    highlightTileId: stepTile?.id ?? null,
    highlightSeat: getStepSeat(step),
    hasData: true,
  };
}

function normalizeSnapshot(step, episode) {
  const snap =
    step?.afterSnapshot ??
    step?.beforeSnapshot ??
    step?.snapshot ??
    step?.state ??
    step?.boardState ??
    step?.tableState ??
    null;
  return normalizeSnapshotFromRaw(snap, step, episode);
}

/**
 * 基于分叉前的 beforeSnapshot 与平行宇宙 timeline 事件轻量重演，生成可步进浏览的微型复盘桌快照
 */
function buildTimelinePreviewSnapshot(branchStep, timeline, targetIdx, startScores, episode) {
  const targetEvent = timeline?.[targetIdx] || null;
  if (targetEvent?.afterSnapshot || targetEvent?.beforeSnapshot || targetEvent?.snapshot) {
    return normalizeSnapshot(targetEvent, episode);
  }

  const baseRaw = branchStep?.beforeSnapshot ?? branchStep?.afterSnapshot ?? null;
  if (!baseRaw) return normalizeSnapshot(targetEvent, episode);

  const preview = normalizeSnapshotFromRaw(baseRaw, targetEvent, episode);
  const baseScore0 = toNum(startScores?.[0], 100);

  const removeOneFromHand = (seat, tile) => {
    if (!tile || seat === null || seat < 0 || seat > 3) return;
    const hand = preview.hands[seat];
    let idx = tile.id ? hand.findIndex((t) => t.id === tile.id) : -1;
    if (idx === -1) idx = hand.findIndex((t) => t.code === tile.code);
    if (idx >= 0) hand.splice(idx, 1);
  };

  for (let i = 0; i <= targetIdx && i < timeline.length; i++) {
    const ev = timeline[i];
    if (!ev) continue;
    const seat = getStepSeat(ev);
    const type = String(ev.type || '').toUpperCase();
    const tile = parseTileObj(ev.tile);

    if (seat !== null) preview.turnSeat = seat;

    if (type === 'PICK_VOID' && seat !== null) {
      const lbl = String(ev.label || '');
      if (lbl.includes('万')) preview.voidSuits[seat] = 'wan';
      else if (lbl.includes('条')) preview.voidSuits[seat] = 'tiao';
      else if (lbl.includes('筒')) preview.voidSuits[seat] = 'tong';
    } else if ((type === 'DRAW' || type === 'AI_DRAW' || type === 'KONG_DRAW') && seat !== null) {
      if (tile) {
        preview.hands[seat].push(tile);
        if (seat === 0) preview.drawnTileId = tile.id;
      }
      if (preview.remainingWall !== null && preview.remainingWall > 0) {
        preview.remainingWall--;
      }
    } else if ((type === 'DISCARD' || type === 'AI_DISCARD') && seat !== null && tile) {
      removeOneFromHand(seat, tile);
      preview.rivers[seat].push(tile);
      preview.lastDiscard = { seat, tile };
    } else if (type === 'PONG' && seat !== null && tile) {
      removeOneFromHand(seat, tile);
      removeOneFromHand(seat, tile);
      preview.melds[seat].push({ type: 'pong', tiles: [tile, tile, tile] });
    } else if ((type === 'KONG' || type === 'SELF_KONG' || type === 'CONCEALED_KONG' || type === 'ADD_KONG') && seat !== null && tile) {
      for (let r = 0; r < 3; r++) removeOneFromHand(seat, tile);
      preview.melds[seat].push({ type: 'kong', tiles: [tile, tile, tile, tile] });
    } else if (type === 'HU' || type === 'ZIMO' || type === 'AI_HU') {
      if (seat !== null) preview.huSeats.add(seat);
    }

    if (isFiniteNum(ev.scoreDelta0)) {
      preview.scores[0] = baseScore0 + ev.scoreDelta0;
    }

    if (i === targetIdx) {
      preview.highlightCode = tile?.code ?? null;
      preview.highlightTileId = tile?.id ?? null;
      preview.highlightSeat = seat;
    }
  }

  return preview;
}

function normalizeCandidates(ev) {
  if (!ev) return [];
  const raw = ev.candidates ?? ev.rankedCandidates ?? ev.topCandidates ?? ev.options ?? [];
  if (!Array.isArray(raw)) return [];

  const chosenKey =
    ev.chosenCode ?? ev.chosenVoid ?? ev.chosenAction ?? ev.chosenKey ?? ev.actualKey ?? ev.actualCode ?? null;
  const bestKey =
    ev.bestCode ?? ev.bestVoid ?? ev.bestAction ?? ev.bestKey ?? ev.optimalKey ?? ev.optimalCode ?? null;

  return raw.map((c, idx) => {
    const tile = parseTileObj(c.tile ?? c.code ?? c.action?.tile ?? c.action?.code);
    const actKey = typeof c.action === 'string' ? c.action : c.action?.type ?? null;
    const key = c.code ?? c.suit ?? actKey ?? c.key ?? c.id ?? tile?.code ?? String(idx);
    const isBest =
      typeof c.isBest === 'boolean'
        ? c.isBest
        : typeof c.isOptimal === 'boolean'
          ? c.isOptimal
          : bestKey !== null
            ? key === bestKey
            : idx === 0;
    const isActual =
      typeof c.isActual === 'boolean'
        ? c.isActual
        : typeof c.isChosen === 'boolean'
          ? c.isChosen
          : typeof c.isPlayerChoice === 'boolean'
            ? c.isPlayerChoice
            : chosenKey !== null
              ? key === chosenKey
              : false;

    const score = toNum(c.compositeScore ?? c.score ?? c.totalScore ?? c.ev ?? c.value, null);
    const shanten = toNum(c.shantenAfter ?? c.shanten ?? c.xiangting, null);
    const acceptance = toNum(
      c.totalAcceptance ??
        c.initialAcceptance ??
        c.acceptance ??
        c.ukeire ??
        c.effectiveTiles ??
        c.jinzhang ??
        c.validDraws ??
        c.waitCount,
      null
    );
    const safety = c.safetyScore ?? c.safety ?? c.defenseScore ?? null;
    const bigHandScore = toNum(c.bigHandScore ?? c.bigScore, null);
    const speedScore = toNum(c.speedScore ?? c.offenseSpeedScore, null);

    let label = c.label ?? c.actionLabel ?? '';
    if (!label) {
      if (c.suit && (c.suitName || SUIT_META[c.suit])) {
        const sName = c.suitName || SUIT_META[c.suit].fullName;
        label = isFiniteNum(c.tileCount) ? `定缺${sName}（${c.tileCount}张）` : `定缺${sName}`;
      } else {
        label = formatActionLabel(c.action ?? c, tile);
      }
    }

    return {
      key,
      rank: toNum(c.rank, idx + 1),
      label,
      tile,
      suit: c.suit ?? c.action?.suit ?? null,
      shanten,
      acceptance,
      safety,
      bigHandScore,
      speedScore,
      score,
      isBest,
      isActual,
      note: c.note ?? c.reason ?? c.tag ?? '',
      raw: c,
    };
  });
}

function normalizeEpisodeReport(episode) {
  const steps = Array.isArray(episode?.steps)
    ? episode.steps.filter((s) => s && typeof s === 'object')
    : [];
  const rawCandidate =
    episode?.evalSummary ??
    episode?.report ??
    episode?.evalReport ??
    episode?.evaluation ??
    episode?.summary ??
    null;
  const rawReport = rawCandidate && typeof rawCandidate === 'object' ? rawCandidate : {};

  const evaluatedSteps = steps
    .map((s, idx) => ({ step: s, idx, ev: getStepEval(s) }))
    .filter((item) => item.ev !== null);

  const avgStepScore =
    evaluatedSteps.length > 0
      ? Math.round(
          evaluatedSteps.reduce((acc, x) => acc + toNum(x.ev.score ?? x.ev.decisionScore, 75), 0) /
            evaluatedSteps.length
        )
      : null;

  const overallScore = clamp(
    Math.round(
      toNum(
        rawReport.overallScore ?? rawReport.totalScore ?? rawReport.score ?? episode?.overallScore,
        avgStepScore ?? 80
      )
    ),
    0,
    100
  );
  const overallGrade =
    rawReport.overallGrade ?? rawReport.grade ?? rawReport.rank ?? episode?.grade ?? scoreToGrade(overallScore);

  // Top-1 / Top-2 一致率（evaluator.js 的 top1MatchRate/top2MatchRate 已是 0-100 整数）
  let top1Rate = normalizeRatePercent(
    rawReport.top1MatchRate ?? rawReport.top1Rate ?? rawReport.optimalMatchRate ?? rawReport.top1Agreement,
    rawReport.top1Pct,
    { assumeRatio: false }
  );
  let top2Rate = normalizeRatePercent(
    rawReport.top2MatchRate ?? rawReport.top2Rate ?? rawReport.top2Agreement,
    rawReport.top2Pct,
    { assumeRatio: false }
  );

  if (top1Rate === null && evaluatedSteps.length > 0) {
    let hits1 = 0;
    let hits2 = 0;
    let countable = 0;
    for (const { ev } of evaluatedSteps) {
      const rank = toNum(ev.chosenRank ?? ev.rank ?? ev.playerRank, null);
      if (rank !== null) {
        countable++;
        if (rank <= 1) hits1++;
        if (rank <= 2) hits2++;
      } else if (typeof ev.isTop1 === 'boolean') {
        countable++;
        if (ev.isTop1) hits1++;
        if (ev.isTop1 || ev.isTop2) hits2++;
      }
    }
    if (countable > 0) {
      top1Rate = Math.round((hits1 / countable) * 100);
      if (top2Rate === null) top2Rate = Math.round((hits2 / countable) * 100);
    }
  }

  let mistakeCount = toNum(
    rawReport.mistakeCount ?? rawReport.mistakesCount ?? rawReport.blunderCount ?? rawReport.errorCount,
    null
  );
  if (mistakeCount === null) {
    mistakeCount = evaluatedSteps.filter((x) => isMistakeStep(x.step)).length;
  }

  // 最终积分变化
  let finalScoreDelta = toNum(
    rawReport.finalScoreDelta ??
      rawReport.scoreDelta ??
      episode?.finalScoreDelta ??
      episode?.scoreDelta ??
      episode?.playerScoreDelta,
    null
  );
  if (finalScoreDelta === null) {
    const firstSnapScores = steps[0]?.beforeSnapshot?.scores ?? steps[0]?.afterSnapshot?.scores;
    const startScores = episode?.initialScores ?? episode?.startScores ?? firstSnapScores ?? [100, 100, 100, 100];
    const endScores =
      episode?.finalScores ??
      episode?.endScores ??
      (steps.length > 0 ? normalizeSnapshot(steps[steps.length - 1], episode).scores : null);
    if (Array.isArray(endScores) && isFiniteNum(endScores[0])) {
      finalScoreDelta = endScores[0] - toNum(startScores?.[0], 100);
    }
  }

  // 五维能力雷达数据
  const dimSource =
    rawReport.dimensions ??
    rawReport.radar ??
    rawReport.axes ??
    rawReport.subscores ??
    rawReport.dimensionScores ??
    null;

  const dimensions = RADAR_AXES.map((axis) => {
    let val = null;
    if (Array.isArray(dimSource)) {
      const found = dimSource.find((d) => {
        const k = String(d?.key ?? d?.id ?? '').toLowerCase();
        const name = String(d?.label ?? d?.name ?? '');
        return axis.aliases.some((a) => a.toLowerCase() === k) || name.includes(axis.label.slice(0, 2));
      });
      if (found) val = toNum(found.score ?? found.value, null);
    } else if (dimSource && typeof dimSource === 'object') {
      for (const alias of axis.aliases) {
        if (dimSource[alias] !== undefined && dimSource[alias] !== null) {
          val =
            typeof dimSource[alias] === 'object'
              ? toNum(dimSource[alias].score ?? dimSource[alias].value, null)
              : toNum(dimSource[alias], null);
          break;
        }
      }
      if (val === null && dimSource[axis.label] !== undefined) {
        val = toNum(dimSource[axis.label], null);
      }
    }
    return {
      key: axis.key,
      label: axis.label,
      score: val !== null ? clamp(Math.round(val), 0, 100) : null,
    };
  });

  // 三大关键转折 / 失分手（优先读取 evaluator.js 的 keyTurningPoints，过滤损坏/空条目）
  const rawMoments =
    rawReport.keyTurningPoints ??
    rawReport.keyMoments ??
    rawReport.turningPoints ??
    rawReport.topMistakes ??
    rawReport.criticalMistakes ??
    rawReport.criticalSteps ??
    null;

  const validMoments = Array.isArray(rawMoments)
    ? rawMoments.filter((m) => m && typeof m === 'object')
    : [];

  let keyMoments = [];
  if (validMoments.length > 0) {
    keyMoments = validMoments.slice(0, 3).map((m, i) => {
      const sIdx = toNum(m.stepIndex ?? m.index, 0);
      const refStep = steps.find((s, idx) => getStepIndex(s, idx) === sIdx) ?? steps[sIdx] ?? null;
      const refEv = getStepEval(refStep);
      const refCands = normalizeCandidates(refEv);
      const bestCand = refCands.find((c) => c.isBest) ?? refCands[0] ?? null;
      const actualCand = refCands.find((c) => c.isActual) ?? null;

      const score = toNum(m.score ?? m.decisionScore ?? refEv?.score, 60);
      const rawDelta = toNum(
        m.scoreDelta ?? m.delta ?? m.loss ?? m.scoreLoss ?? m.evLoss ?? refEv?.scoreDelta,
        null
      );
      const delta = rawDelta !== null ? -Math.abs(Math.round(rawDelta)) : score < 100 ? score - 100 : 0;

      const chosenTile = parseTileObj(
        m.actualTile ?? m.chosenTile ?? actualCand?.tile ?? refEv?.chosenTile ?? refEv?.chosenCode ?? refStep?.tile
      );
      const bestTile = parseTileObj(
        m.bestTile ?? m.optimalTile ?? bestCand?.tile ?? refEv?.bestTile ?? refEv?.bestCode
      );

      return {
        rank: i + 1,
        stepIndex: sIdx,
        turn: toNum(m.turnNumber ?? m.turn ?? m.turnNo ?? refStep?.turnNumber ?? refStep?.turn, null),
        headline: m.summary || m.headline || m.title || m.label || getStepHeadline(refStep, sIdx),
        actualLabel:
          m.actualLabel ??
          m.chosenLabel ??
          m.playerActionLabel ??
          actualCand?.label ??
          (refEv?.chosenVoid ? `定缺${suitName(refEv.chosenVoid, true)}` : null) ??
          (m.actual ? formatActionLabel(m.actual) : formatActionLabel(refStep?.action, chosenTile)),
        bestLabel:
          m.bestLabel ??
          m.optimalLabel ??
          m.recommendedLabel ??
          bestCand?.label ??
          (refEv?.bestVoid ? `定缺${suitName(refEv.bestVoid, true)}` : null) ??
          (m.best ? formatActionLabel(m.best) : m.optimal ? formatActionLabel(m.optimal) : '推荐最优打法'),
        actualTile: chosenTile,
        bestTile,
        score,
        delta,
        tip:
          m.coachingTip ||
          m.tip ||
          m.diagnosis ||
          m.reason ||
          m.explanation ||
          refEv?.coachingTip ||
          refEv?.diagnosis ||
          m.summary ||
          '此处存在更优进张或安全选择，建议进入推演对比后续走向。',
      };
    });
  } else if (evaluatedSteps.length > 0) {
    // 自动从已评测步骤中提取最值得复盘的前 3 步（分数偏低者优先）
    const sorted = [...evaluatedSteps]
      .filter((x) => toNum(x.ev.score ?? x.ev.decisionScore, 100) < 90 || isMistakeStep(x.step))
      .sort(
        (a, b) =>
          toNum(a.ev.score ?? a.ev.decisionScore, 100) - toNum(b.ev.score ?? b.ev.decisionScore, 100)
      )
      .slice(0, 3);

    keyMoments = sorted.map(({ step, idx, ev }, i) => {
      const cands = normalizeCandidates(ev);
      const best = cands.find((c) => c.isBest) ?? cands[0] ?? null;
      const actual = cands.find((c) => c.isActual) ?? null;
      const score = toNum(ev.score ?? ev.decisionScore, 65);
      const bestScore = toNum(best?.score, 100);
      const actualScore = toNum(actual?.score, score);
      return {
        rank: i + 1,
        stepIndex: getStepIndex(step, idx),
        turn: toNum(step.turnNumber ?? step.turn ?? step.turnNo, null),
        headline: ev.summary || getStepHeadline(step, idx),
        actualLabel: actual?.label ?? formatActionLabel(step.action, step.tile),
        bestLabel: best?.label ?? '最优候选',
        actualTile: actual?.tile ?? parseTileObj(step.tile),
        bestTile: best?.tile ?? null,
        score,
        delta: isFiniteNum(bestScore) && isFiniteNum(actualScore) ? Math.round(actualScore - bestScore) : score - 100,
        tip: ev.coachingTip ?? ev.diagnosis ?? ev.reason ?? ev.explanation ?? '点击进入反事实推演查看换打法后的期望变化。',
      };
    });
  }

  // 优势与短板
  let strengths = Array.isArray(rawReport.strengths ?? rawReport.highlights ?? rawReport.pros)
    ? [...(rawReport.strengths ?? rawReport.highlights ?? rawReport.pros)]
    : [];
  let weaknesses = Array.isArray(
    rawReport.weaknesses ?? rawReport.improvements ?? rawReport.cons ?? rawReport.areasToImprove
  )
    ? [...(rawReport.weaknesses ?? rawReport.improvements ?? rawReport.cons ?? rawReport.areasToImprove)]
    : [];

  const validDims = dimensions.filter((d) => d.score !== null);
  if (strengths.length === 0 && validDims.length > 0) {
    const topDims = [...validDims].sort((a, b) => b.score - a.score).slice(0, 2);
    for (const d of topDims) {
      if (d.score >= 75) strengths.push(`${d.label}表现突出（${d.score}分），节奏掌控稳定。`);
    }
    if (strengths.length === 0) strengths.push('完整记录了牌局关键节点，便于针对性拆解复盘。');
  }
  if (weaknesses.length === 0 && validDims.length > 0) {
    const lowDims = [...validDims].sort((a, b) => a.score - b.score).slice(0, 2);
    for (const d of lowDims) {
      if (d.score < 82) weaknesses.push(`${d.label}仍有提升空间（${d.score}分），建议重点复看相关巡目。`);
    }
    if (weaknesses.length === 0) weaknesses.push('整体决策质量已很高，可尝试在严苛模式下冲击更高连对与番型上限。');
  }

  const verdict =
    rawReport.coachVerdict ??
    rawReport.verdict ??
    rawReport.summary ??
    rawReport.comment ??
    (overallScore >= 88
      ? '大局观与进张效率俱佳，关键巡目的节奏把控已达实战高段水准。'
      : overallScore >= 75
        ? '基本功扎实，大部分决策与最优解吻合；把几处缓手打磨掉即可明显涨分。'
        : '本局在部分关键节点出现进张损耗或攻守偏差，建议逐手回放并用反事实推演验证不同打法。');

  return {
    overallScore,
    overallGrade,
    top1Rate,
    top2Rate,
    mistakeCount,
    decisionCount: toNum(rawReport.decisionCount, evaluatedSteps.length),
    finalScoreDelta,
    dimensions,
    keyMoments,
    strengths,
    weaknesses,
    verdict,
    evaluatedSteps,
  };
}

function normalizeAlternativesResult(rawResult, stepEval) {
  const list = Array.isArray(rawResult)
    ? rawResult
    : Array.isArray(rawResult?.alternatives)
      ? rawResult.alternatives
      : Array.isArray(rawResult?.actions)
        ? rawResult.actions
        : [];

  const evalCands = normalizeCandidates(stepEval);

  const mapped = list.map((item, idx) => {
    const actionPayload = item?.type ? item : item?.action ?? item;
    const ep = item?.evalPreview || {};
    const tile = parseTileObj(item?.tile ?? item?.code ?? actionPayload?.tile ?? actionPayload?.code);
    const suit = item?.suit ?? item?.voidSuit ?? actionPayload?.suit ?? actionPayload?.voidSuit ?? null;
    const claimOrSelf = item?.claim ?? (typeof item?.action === 'string' ? item.action : null);
    const key =
      item?.id ??
      item?.key ??
      (tile
        ? `${actionPayload?.type || 'discard'}:${tile.code}`
        : suit
          ? `void:${suit}`
          : claimOrSelf
            ? `${actionPayload?.type || 'act'}:${claimOrSelf}`
            : `${actionPayload?.type || 'act'}:${idx}`);

    // 尝试匹配静态评测中的候选预览分
    const matchedCand = evalCands.find((c) => {
      if (tile && c.tile && c.tile.code === tile.code) return true;
      if (suit && c.suit && c.suit === suit) return true;
      if (claimOrSelf && c.key === claimOrSelf) return true;
      if (c.key && item?.key && c.key === item.key) return true;
      return false;
    });

    const isActual = Boolean(
      item?.isActual ?? item?.isChosen ?? item?.isPlayerChoice ?? matchedCand?.isActual ?? false
    );
    const isBestExplicit = item?.isBest ?? item?.isOptimal ?? item?.recommended ?? matchedCand?.isBest ?? null;

    const previewScore = toNum(
      ep.score ?? item?.evalScore ?? item?.score ?? item?.previewScore ?? item?.staticScore ?? matchedCand?.score,
      null
    );
    const shanten = toNum(ep.shantenAfter ?? item?.shanten ?? item?.shantenAfter ?? matchedCand?.shanten, null);
    const acceptance = toNum(
      ep.totalAcceptance ??
        item?.acceptance ??
        item?.ukeire ??
        item?.effectiveTiles ??
        item?.jinzhang ??
        matchedCand?.acceptance,
      null
    );
    const safetyScore = toNum(ep.safetyScore ?? item?.safetyScore ?? matchedCand?.safety, null);

    return {
      key,
      label: item?.label ?? item?.actionLabel ?? formatActionLabel(actionPayload, tile),
      tile,
      suit,
      type: String(actionPayload?.type ?? item?.type ?? '').toLowerCase(),
      isActual,
      isBest: Boolean(isBestExplicit),
      _hasExplicitBest: isBestExplicit === true,
      previewScore,
      shanten,
      acceptance,
      safetyScore,
      note: ep.reason ?? item?.note ?? item?.reason ?? matchedCand?.note ?? '',
      // 保留原始对象以便原样传回 runCounterfactual 和 onForkToLive
      rawAction: item?.type ? item : item?.action ?? item,
    };
  });

  // 若 replay.js 已按 evalPreview.score 降序排列但未标 isBest，则标分数最高项为 AI 推荐
  if (mapped.length > 0 && !mapped.some((m) => m._hasExplicitBest)) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    mapped.forEach((m, i) => {
      if (m.previewScore !== null && m.previewScore > bestVal) {
        bestVal = m.previewScore;
        bestIdx = i;
      }
    });
    if (bestVal > -Infinity) mapped[bestIdx].isBest = true;
  }

  return mapped;
}

function normalizeCounterfactualResult(res) {
  if (!res) return null;

  // 1. Verdict（兼容 replay.js 的 hindsightWarning + coachVerdict）
  const rawVerdict = res.verdict ?? null;
  const verdictCode =
    res.hindsightWarning ??
    (typeof rawVerdict === 'string'
      ? rawVerdict
      : rawVerdict?.code ?? rawVerdict?.type ?? rawVerdict?.id) ??
    res.verdictCode ??
    res.verdictType ??
    res.category ??
    'style_tradeoff';
  const vMeta = VERDICT_META[verdictCode] ?? VERDICT_META.style_tradeoff;
  const verdictTitle =
    (typeof rawVerdict === 'object' && rawVerdict ? rawVerdict.title ?? rawVerdict.label : null) ??
    res.verdictTitle ??
    res.verdictLabel ??
    vMeta.pill;
  const verdictSummary =
    (typeof res.coachVerdict === 'string' ? res.coachVerdict : res.coachVerdict?.summary) ??
    (typeof rawVerdict === 'object' && rawVerdict
      ? rawVerdict.description ?? rawVerdict.summary ?? rawVerdict.reason ?? rawVerdict.message
      : null) ??
    res.verdictSummary ??
    res.verdictText ??
    res.explanation ??
    res.coachComment ??
    vMeta.defaultDesc;

  // 2. Exact Same Wall（兼容 replay.js 的 exactWall.actual / alt）
  const sw = res.exactWall ?? res.sameWall ?? res.deterministic ?? res.exact ?? {};
  const normalizeBranchSide = (side) => {
    if (!side) {
      return {
        scoreDelta: null,
        tenpaiTurn: null,
        huTurn: null,
        won: false,
        isZimo: false,
        isHuaZhu: false,
        patterns: [],
        fan: null,
        multiplier: null,
        outcomeLabel: '—',
        timeline: [],
      };
    }
    const rawPatterns = side.winPatterns ?? side.patterns ?? side.huPatterns ?? side.fanPatterns ?? [];
    const patterns = Array.isArray(rawPatterns)
      ? rawPatterns
      : typeof rawPatterns === 'string' && rawPatterns
        ? [rawPatterns]
        : [];
    const timeline = Array.isArray(side.timeline ?? side.steps ?? side.keyEvents ?? side.trace)
      ? side.timeline ?? side.steps ?? side.keyEvents ?? side.trace
      : [];
    const won = Boolean(side.won ?? side.isWin ?? side.hu ?? patterns.length > 0);
    const mult = toNum(side.winMultiplier ?? side.multiplier, null);
    const patternDisplay = patterns.length
      ? `${patterns.join(' · ')}${mult ? `（${mult}倍）` : ''}`
      : null;

    return {
      scoreDelta: toNum(
        side.seat0ScoreDelta ?? side.scoreDelta ?? side.netScore ?? side.delta ?? side.finalScoreDelta ?? side.points,
        null
      ),
      tenpaiTurn: toNum(side.tenpaiTurn ?? side.readyTurn ?? side.tingTurn ?? side.waitTurn, null),
      huTurn: toNum(side.huTurn ?? side.winTurn, null),
      won,
      isZimo: Boolean(side.isZimo),
      isHuaZhu: Boolean(side.isHuaZhu),
      patterns,
      fan: toNum(side.fan ?? side.totalFan, null),
      multiplier: mult,
      outcomeLabel:
        patternDisplay ??
        (side.isHuaZhu ? '查出花猪' : null) ??
        side.outcomeLabel ??
        side.resultLabel ??
        side.headline ??
        side.summary ??
        (won ? '胡牌' : '未胡 / 流局查叫'),
      timeline,
    };
  };

  const swActual = normalizeBranchSide(sw.actual ?? sw.baseline ?? sw.original ?? res.actualBranch);
  const swAlt = normalizeBranchSide(sw.alt ?? sw.counterfactual ?? sw.alternative ?? sw.branch ?? res.altBranch);

  const sharedTimeline = Array.isArray(sw.timeline ?? sw.keySteps ?? sw.branchSteps ?? res.timeline)
    ? sw.timeline ?? sw.keySteps ?? sw.branchSteps ?? res.timeline
    : [];
  if (swAlt.timeline.length === 0 && sharedTimeline.length > 0) {
    swAlt.timeline = sharedTimeline;
  }

  const swScoreDiff =
    toNum(sw.scoreDeltaDiff ?? sw.scoreDiff ?? sw.deltaDiff ?? sw.netDiff, null) ??
    (swAlt.scoreDelta !== null && swActual.scoreDelta !== null ? swAlt.scoreDelta - swActual.scoreDelta : null);

  // 3. Monte Carlo（同时支持 replay.js 扁平结构与嵌套 actual/alt 结构）
  const mc = res.monteCarlo ?? res.mc ?? res.expected ?? res.rollouts ?? res.stochastic ?? {};
  const isFlatMc =
    mc.actualWinRate !== undefined || mc.altWinRate !== undefined || mc.actualAvgScore !== undefined;

  const normalizeMcSide = (side) => {
    if (!side) {
      return { winRate: null, avgScore: null, avgTenpaiTurn: null, tenpaiRate: null, dealInRate: null };
    }
    return {
      winRate: normalizeRatePercent(side.winRate ?? side.huRate, side.winRatePct, { assumeRatio: true }),
      avgScore: toNum(
        side.avgScore ?? side.meanScore ?? side.avgScoreDelta ?? side.meanScoreDelta ?? side.ev ?? side.expectedScore,
        null
      ),
      avgTenpaiTurn: toNum(side.avgTenpaiTurn ?? side.meanTenpaiTurn ?? side.avgReadyTurn ?? side.meanTingTurn, null),
      tenpaiRate: normalizeRatePercent(side.tenpaiRate ?? side.readyRate, side.tenpaiRatePct, { assumeRatio: true }),
      dealInRate: normalizeRatePercent(side.dealInRate ?? side.dianpaoRate, side.dealInRatePct, { assumeRatio: true }),
    };
  };

  const mcActual = isFlatMc
    ? {
        winRate: normalizeRatePercent(mc.actualWinRate, null, { assumeRatio: true }),
        bigWinRate: normalizeRatePercent(mc.actualBigWinRate, null, { assumeRatio: true }),
        avgScore: toNum(mc.actualAvgScore, null),
        avgWinScore: toNum(mc.actualAvgWinScore, null),
        avgTenpaiTurn: toNum(mc.actualAvgTenpaiTurn, null),
        tenpaiRate: normalizeRatePercent(mc.actualTenpaiRate, null, { assumeRatio: true }),
        dealInRate: null,
      }
    : normalizeMcSide(mc.actual ?? mc.baseline ?? mc.original);

  const mcAlt = isFlatMc
    ? {
        winRate: normalizeRatePercent(mc.altWinRate, null, { assumeRatio: true }),
        bigWinRate: normalizeRatePercent(mc.altBigWinRate, null, { assumeRatio: true }),
        avgScore: toNum(mc.altAvgScore, null),
        avgWinScore: toNum(mc.altAvgWinScore, null),
        avgTenpaiTurn: toNum(mc.altAvgTenpaiTurn, null),
        tenpaiRate: normalizeRatePercent(mc.altTenpaiRate, null, { assumeRatio: true }),
        dealInRate: null,
      }
    : normalizeMcSide(mc.alt ?? mc.counterfactual ?? mc.alternative);

  const samples = toNum(mc.runs ?? mc.samples ?? mc.count ?? mc.rollouts ?? mc.trials ?? mc.n ?? res.samples, 20);

  return {
    startScores: Array.isArray(res.startScores) ? res.startScores : null,
    styleProfile: res.styleProfile ?? null,
    altStyleProfile: res.altStyleProfile ?? null,
    verdictCode,
    verdictTone: vMeta.tone,
    verdictTitle,
    verdictSummary,
    sameWall: {
      actual: swActual,
      alt: swAlt,
      scoreDiff: swScoreDiff,
    },
    monteCarlo: {
      samples,
      actual: mcActual,
      alt: mcAlt,
      winRateDiff:
        mcAlt.winRate !== null && mcActual.winRate !== null ? mcAlt.winRate - mcActual.winRate : null,
      bigWinRateDiff:
        mcAlt.bigWinRate != null && mcActual.bigWinRate != null ? mcAlt.bigWinRate - mcActual.bigWinRate : null,
      avgScoreDiff:
        toNum(mc.avgScoreDiff, null) ??
        (mcAlt.avgScore !== null && mcActual.avgScore !== null
          ? Math.round((mcAlt.avgScore - mcActual.avgScore) * 10) / 10
          : null),
      tenpaiTurnDiff:
        mcAlt.avgTenpaiTurn !== null && mcActual.avgTenpaiTurn !== null
          ? Math.round((mcAlt.avgTenpaiTurn - mcActual.avgTenpaiTurn) * 10) / 10
          : null,
      altBetterCount: toNum(mc.altBetterCount, null),
      actualBetterCount: toNum(mc.actualBetterCount, null),
      tieCount: toNum(mc.tieCount, null),
    },
  };
}

// ---------- 迷你牌面渲染组件 ----------

function renderMiniTileHtml(rawTile, opts = {}) {
  const tile = parseTileObj(rawTile);
  if (!tile) return '';
  const size = opts.size || 'sm'; // 'xs' | 'sm' | 'md'
  const extraClass = opts.className ? ` ${opts.className}` : '';
  const highlight = opts.highlight ? ' is-highlight' : '';
  const voidHint = opts.isVoid ? ' is-void' : '';
  const label = tileShortLabel(tile);
  return `<span class="rs-tile rs-tile-${size}${highlight}${voidHint}${extraClass}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${renderTileFaceSvg(tile.suit, tile.rank)}</span>`;
}

function renderTileBackHtml(orientation = 'h') {
  return `<span class="rs-tile-back rs-tile-back-${orientation}" aria-hidden="true"></span>`;
}

function renderMeldsHtml(melds, size = 'xs') {
  if (!Array.isArray(melds) || melds.length === 0) return '';
  return `<div class="rs-melds">${melds
    .map((m) => {
      const isConcealed = String(m.type || '').includes('concealed') || String(m.type || '').includes('an');
      const tilesHtml = (m.tiles || [])
        .map((t, idx) =>
          isConcealed && (idx === 0 || idx === 3)
            ? `<span class="rs-tile-back rs-tile-back-meld" aria-hidden="true"></span>`
            : renderMiniTileHtml(t, { size })
        )
        .join('');
      return `<span class="rs-meld-group" title="${escapeHtml(m.type || '副露')}">${tilesHtml}</span>`;
    })
    .join('')}</div>`;
}

// ---------- SVG 五维雷达图 ----------

function renderRadarSvg(dimensions) {
  const cx = 170;
  const cy = 148;
  const maxR = 92;
  const levels = [20, 40, 60, 80, 100];
  const n = dimensions.length;

  const angleFor = (i) => -Math.PI / 2 + (i * 2 * Math.PI) / n;
  const pointAt = (i, ratio) => {
    const a = angleFor(i);
    return {
      x: cx + Math.cos(a) * maxR * ratio,
      y: cy + Math.sin(a) * maxR * ratio,
    };
  };

  // 同心五边形网格
  const ringsSvg = levels
    .map((lv) => {
      const pts = dimensions
        .map((_, i) => {
          const p = pointAt(i, lv / 100);
          return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
        })
        .join(' ');
      return `<polygon points="${pts}" class="rs-radar-grid${lv === 100 ? ' is-outer' : ''}" />`;
    })
    .join('');

  // 放射轴线
  const spokesSvg = dimensions
    .map((_, i) => {
      const p = pointAt(i, 1);
      return `<line x1="${cx}" y1="${cy}" x2="${p.x.toFixed(1)}" y2="${p.y.toFixed(1)}" class="rs-radar-spoke" />`;
    })
    .join('');

  // 数值多边形（未触发维度以 18% 虚点过渡，避免 NaN）
  const dataPoints = dimensions.map((d, i) => {
    const ratio = d.score !== null ? clamp(d.score, 8, 100) / 100 : 0.18;
    return { ...pointAt(i, ratio), dim: d };
  });
  const polyPoints = dataPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  const verticesSvg = dataPoints
    .map(
      (p) =>
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${p.dim.score !== null ? 4.4 : 3}" class="rs-radar-dot${p.dim.score === null ? ' is-na' : ''}" />`
    )
    .join('');

  // 轴标签 + 分数
  const labelsSvg = dimensions
    .map((d, i) => {
      const p = pointAt(i, 1.27);
      let anchor = 'middle';
      if (p.x < cx - 18) anchor = 'end';
      else if (p.x > cx + 18) anchor = 'start';
      const dy = i === 0 ? -4 : i === 2 || i === 3 ? 6 : 2;
      const valStr = d.score !== null ? `${d.score}` : '未触发';
      return `
        <g class="rs-radar-label-group">
          <text x="${p.x.toFixed(1)}" y="${(p.y + dy).toFixed(1)}" text-anchor="${anchor}" class="rs-radar-axis-name">${escapeHtml(d.label)}</text>
          <text x="${p.x.toFixed(1)}" y="${(p.y + dy + 15).toFixed(1)}" text-anchor="${anchor}" class="rs-radar-axis-val${d.score === null ? ' is-na' : ''}">${escapeHtml(valStr)}</text>
        </g>`;
    })
    .join('');

  const srDesc = dimensions
    .map((d) => `${d.label}${d.score !== null ? `${d.score}分` : '未触发'}`)
    .join('，');

  return `
    <svg class="rs-radar-svg" viewBox="0 0 340 300" role="img" aria-labelledby="rs-radar-title rs-radar-desc">
      <title id="rs-radar-title">五维牌感与决策能力雷达图</title>
      <desc id="rs-radar-desc">${escapeHtml(srDesc)}</desc>
      <defs>
        <linearGradient id="rs-radar-fill" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#30c88c" stop-opacity="0.34" />
          <stop offset="100%" stop-color="#f5d68e" stop-opacity="0.40" />
        </linearGradient>
        <filter id="rs-dot-glow" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>
      ${ringsSvg}
      ${spokesSvg}
      <polygon points="${polyPoints}" fill="url(#rs-radar-fill)" class="rs-radar-area" />
      <g filter="url(#rs-dot-glow)">${verticesSvg}</g>
      ${labelsSvg}
    </svg>`;
}

// ---------- SVG 全盘逐手评分轨迹折线图 ----------

function renderSparklineSvg(evaluatedSteps, clickTarget = 'replay') {
  if (!evaluatedSteps || evaluatedSteps.length === 0) {
    return `
      <div class="rs-empty-box">
        本局暂无可评分的出牌或鸣牌决策节点（例如尚未进入正赛阶段或为纯开局演示）。
      </div>`;
  }

  const width = 680;
  const height = 168;
  const padL = 36;
  const padR = 20;
  const padT = 18;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const yFor = (score) => padT + plotH * (1 - clamp(score, 0, 100) / 100);
  const xFor = (i) =>
    evaluatedSteps.length === 1 ? padL + plotW / 2 : padL + (plotW * i) / (evaluatedSteps.length - 1);

  const points = evaluatedSteps.map(({ step, idx, ev }, i) => {
    const score = clamp(Math.round(toNum(ev.score ?? ev.decisionScore, 75)), 0, 100);
    const grade = ev.grade ?? scoreToGrade(score);
    const sIdx = getStepIndex(step, idx);
    const headline = getStepHeadline(step, idx);
    return {
      i,
      x: xFor(i),
      y: yFor(score),
      score,
      grade,
      tone: scoreTone(score),
      stepIndex: sIdx,
      headline,
    };
  });

  const polyLine = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPath =
    points.length > 1
      ? `M ${points[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} ` +
        points.map((p) => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ') +
        ` L ${points[points.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : '';

  const guideLines = [
    { val: 80, label: '80', cls: 'is-good' },
    { val: 60, label: '60', cls: 'is-warn' },
    { val: 100, label: '100', cls: '' },
    { val: 0, label: '0', cls: '' },
  ]
    .map((g) => {
      const y = yFor(g.val).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" class="rs-spark-guide ${g.cls}" />
        <text x="${padL - 8}" y="${Number(y) + 3.5}" text-anchor="end" class="rs-spark-ylabel">${g.label}</text>`;
    })
    .join('');

  const nodesSvg = points
    .map((p) => {
      const tip = `${p.headline} · ${p.score}分（${p.grade}），点击${clickTarget === 'whatif' ? '进入推演' : '定位回放'}`;
      return `
        <g
          class="rs-spark-node is-${p.tone}"
          role="button"
          tabindex="0"
          data-action="spark-jump"
          data-step="${p.stepIndex}"
          aria-label="${escapeHtml(tip)}"
        >
          <title>${escapeHtml(tip)}</title>
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="11" class="rs-spark-hit" />
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5.2" class="rs-spark-dot" />
          ${
            points.length <= 18 || p.tone === 'bad'
              ? `<text x="${p.x.toFixed(1)}" y="${(padT + plotH + 16).toFixed(1)}" text-anchor="middle" class="rs-spark-xlabel">#${p.i + 1}</text>`
              : ''
          }
        </g>`;
    })
    .join('');

  return `
    <svg class="rs-spark-svg" viewBox="0 0 ${width} ${height}" aria-label="全盘逐手评分轨迹折线图，共 ${points.length} 个决策点，点击任意节点跳转">
      <defs>
        <linearGradient id="rs-spark-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#f5d68e" stop-opacity="0.24" />
          <stop offset="100%" stop-color="#167a56" stop-opacity="0.02" />
        </linearGradient>
      </defs>
      ${guideLines}
      ${areaPath ? `<path d="${areaPath}" fill="url(#rs-spark-grad)" />` : ''}
      ${points.length > 1 ? `<polyline points="${polyLine}" class="rs-spark-line" />` : ''}
      ${nodesSvg}
    </svg>`;
}

// ---------- 四家微型复盘牌桌镜面 ----------

function renderMiniTableHtml(snapshot, opts = {}) {
  const godMode = Boolean(opts.godMode);
  const compact = Boolean(opts.compact);
  const stepLabel = opts.stepLabel || '';

  const renderSeatMeta = (seatIdx) => {
    const info = SEATS[seatIdx];
    const isDealer = snapshot.dealerSeat === seatIdx;
    const voidSuit = snapshot.voidSuits[seatIdx];
    const hasHu = snapshot.huSeats.has(seatIdx);
    const score = snapshot.scores[seatIdx];
    const isActive = snapshot.turnSeat === seatIdx;
    return `
      <div class="rs-seat-bar${isActive ? ' is-active' : ''}">
        <span class="rs-wind${seatIdx === 0 ? ' is-self' : ''}${isActive ? ' is-turn' : ''}">${info.wind}</span>
        <span class="rs-seat-who">${seatIdx === 0 ? '自己' : info.short}</span>
        ${isDealer ? '<span class="rs-tag rs-tag-dealer">庄</span>' : ''}
        ${voidSuit ? `<span class="rs-tag rs-tag-void">缺${escapeHtml(suitName(voidSuit))}</span>` : ''}
        ${hasHu ? '<span class="rs-tag rs-tag-hu">已胡</span>' : ''}
        <span class="rs-seat-score">${score}分</span>
      </div>`;
  };

  const renderHandTiles = (seatIdx, orientation = 'h') => {
    const tiles = snapshot.hands[seatIdx] || [];
    const showFace = seatIdx === 0 || godMode;
    const voidSuit = snapshot.voidSuits[seatIdx];
    if (tiles.length === 0) {
      return `<div class="rs-mini-hand is-${orientation} is-empty"><span>空手</span></div>`;
    }
    if (!showFace) {
      return `<div class="rs-mini-hand is-${orientation}" aria-label="${SEATS[seatIdx].short}暗牌 ${tiles.length} 张">${tiles
        .map(() => renderTileBackHtml(orientation))
        .join('')}</div>`;
    }
    const tileSize = seatIdx === 0 ? (compact ? 'xs' : 'sm') : 'xs';
    return `<div class="rs-mini-hand is-${orientation}">${tiles
      .map((t, i) => {
        const isLastDrawn =
          seatIdx === 0 &&
          ((snapshot.drawnTileId && t.id === snapshot.drawnTileId) ||
            (snapshot.highlightSeat === 0 &&
              snapshot.highlightTileId &&
              t.id === snapshot.highlightTileId));
        const isHighlight =
          isLastDrawn ||
          (snapshot.highlightSeat === seatIdx &&
            i === tiles.length - 1 &&
            snapshot.highlightCode &&
            t.code === snapshot.highlightCode);
        return renderMiniTileHtml(t, {
          size: tileSize,
          highlight: isHighlight,
          isVoid: voidSuit && t.suit === voidSuit,
        });
      })
      .join('')}</div>`;
  };

  const renderRiver = (seatIdx) => {
    const river = snapshot.rivers[seatIdx] || [];
    const lastIdx = river.length - 1;
    const highlightLast =
      snapshot.lastDiscard?.seat === seatIdx ||
      (snapshot.highlightSeat === seatIdx &&
        lastIdx >= 0 &&
        river[lastIdx]?.code === snapshot.highlightCode);
    return `
      <div class="rs-mini-river rs-river-s${seatIdx}" aria-label="${SEATS[seatIdx].short}牌河">
        ${river
          .map((t, i) =>
            renderMiniTileHtml(t, {
              size: 'xs',
              highlight: highlightLast && i === lastIdx,
            })
          )
          .join('')}
      </div>`;
  };

  const remText = snapshot.remainingWall !== null ? `余牌 ${snapshot.remainingWall} 张` : '牌墙复盘中';

  return `
    <div class="rs-mini-table${compact ? ' is-compact' : ''}">
      <div class="rs-mt-seat rs-mt-north">
        ${renderSeatMeta(2)}
        <div class="rs-mt-row">
          ${renderHandTiles(2, 'h')}
          ${renderMeldsHtml(snapshot.melds[2], 'xs')}
        </div>
      </div>

      <div class="rs-mt-seat rs-mt-west">
        ${renderSeatMeta(3)}
        <div class="rs-mt-col">
          ${renderHandTiles(3, godMode ? 'h' : 'v')}
          ${renderMeldsHtml(snapshot.melds[3], 'xs')}
        </div>
      </div>

      <div class="rs-mt-center">
        ${renderRiver(2)}
        <div class="rs-mt-midband">
          ${renderRiver(3)}
          <div class="rs-mt-hub">
            <div class="rs-mt-wall-pill">${escapeHtml(remText)}</div>
            ${
              snapshot.highlightCode
                ? `<div class="rs-mt-focus-tile">${renderMiniTileHtml(snapshot.highlightCode, { size: 'sm', highlight: true })}</div>`
                : ''
            }
            ${stepLabel ? `<div class="rs-mt-step-caption">${escapeHtml(stepLabel)}</div>` : ''}
          </div>
          ${renderRiver(1)}
        </div>
        ${renderRiver(0)}
      </div>

      <div class="rs-mt-seat rs-mt-east">
        ${renderSeatMeta(1)}
        <div class="rs-mt-col">
          ${renderHandTiles(1, godMode ? 'h' : 'v')}
          ${renderMeldsHtml(snapshot.melds[1], 'xs')}
        </div>
      </div>

      <div class="rs-mt-seat rs-mt-south">
        <div class="rs-mt-south-head">
          ${renderSeatMeta(0)}
          ${renderMeldsHtml(snapshot.melds[0], compact ? 'xs' : 'sm')}
        </div>
        ${renderHandTiles(0, 'h')}
      </div>
    </div>`;
}

// ---------- 跨牌风柔性对照与个人习惯画像渲染 ----------

function normalizeStyleAlternativesList(rawStyleAlts) {
  if (!rawStyleAlts) return [];
  const entries = [];
  if (Array.isArray(rawStyleAlts)) {
    for (const item of rawStyleAlts) {
      if (!item || typeof item !== 'object') continue;
      const mode = item.mode ?? item.styleMode ?? item.styleId ?? item.id ?? '';
      const preset = PLAYSTYLE_PRESETS[mode];
      const tile = parseTileObj(item.tile ?? item.bestTile ?? item.code ?? item.bestCode ?? item.tileCode);
      const suit = item.suit ?? item.bestVoid ?? item.voidSuit ?? null;
      const act = typeof item.action === 'string' ? item.action : item.bestAction ?? item.claim ?? null;
      entries.push({
        mode,
        styleName: item.styleName ?? item.name ?? preset?.name ?? (mode || '对照牌风'),
        tile,
        code: tile?.code ?? item.bestCode ?? item.code ?? null,
        suit,
        action: act,
        label:
          item.actionLabel ??
          item.bestLabel ??
          item.label ??
          (tile ? `打${tileShortLabel(tile)}` : suit ? `定缺${suitName(suit, true)}` : formatActionLabel(act)),
        reason: item.reason ?? item.note ?? '',
      });
    }
  } else if (typeof rawStyleAlts === 'object') {
    // 兼容 evaluator.js 扁平输出：{ fastSafeCode, fastSafeLabel, bigHandCode, bigHandLabel, balancedCode, balancedLabel }
    if (
      rawStyleAlts.fastSafeCode !== undefined ||
      rawStyleAlts.bigHandCode !== undefined ||
      rawStyleAlts.balancedCode !== undefined
    ) {
      const flatPairs = [
        { mode: 'fast_safe', styleName: '稳健小胡流', code: rawStyleAlts.fastSafeCode, lbl: rawStyleAlts.fastSafeLabel },
        { mode: 'big_hand', styleName: '极致大牌流', code: rawStyleAlts.bigHandCode, lbl: rawStyleAlts.bigHandLabel },
        { mode: 'balanced', styleName: '均衡实效流', code: rawStyleAlts.balancedCode, lbl: rawStyleAlts.balancedLabel },
      ];
      for (const item of flatPairs) {
        if (!item.code) continue;
        const tile = parseTileObj(item.code);
        entries.push({
          mode: item.mode,
          styleName: item.styleName,
          tile,
          code: tile?.code ?? item.code,
          suit: null,
          action: null,
          label: item.lbl ? `打${item.lbl}` : tile ? `打${tileShortLabel(tile)}` : String(item.code),
          reason: '',
        });
      }
      return entries;
    }

    for (const [modeKey, val] of Object.entries(rawStyleAlts)) {
      if (!val) continue;
      const preset = PLAYSTYLE_PRESETS[modeKey];
      const obj = typeof val === 'object' ? val : { code: val };
      const tile = parseTileObj(obj.tile ?? obj.bestTile ?? obj.code ?? obj.bestCode ?? obj.tileCode);
      const suit = obj.suit ?? obj.bestVoid ?? obj.voidSuit ?? null;
      const act = typeof obj.action === 'string' ? obj.action : obj.bestAction ?? obj.claim ?? null;
      entries.push({
        mode: obj.mode ?? modeKey,
        styleName: obj.styleName ?? obj.name ?? preset?.name ?? modeKey,
        tile,
        code: tile?.code ?? obj.bestCode ?? obj.code ?? null,
        suit,
        action: act,
        label:
          obj.actionLabel ??
          obj.bestLabel ??
          obj.label ??
          (tile ? `打${tileShortLabel(tile)}` : suit ? `定缺${suitName(suit, true)}` : formatActionLabel(act)),
        reason: obj.reason ?? obj.note ?? '',
      });
    }
  }
  return entries;
}

function extractCrossStyleInfo(ev, episode, stepIdx, activeStyleProfile) {
  if (!ev) return null;
  const rawNote = ev.crossStyleNote ?? null;
  const noteText =
    typeof rawNote === 'string'
      ? rawNote.trim()
      : rawNote && typeof rawNote === 'object'
        ? String(rawNote.note ?? rawNote.text ?? rawNote.message ?? '').trim()
        : '';

  const styleAlts = normalizeStyleAlternativesList(ev.styleAlternatives);
  if (!noteText && styleAlts.length === 0) return null;

  // 查询当前步所有合法可推演选项，把跨风格替代打法绑定到具体 altKey，实现一键 What-If 对比
  let rawBranchAlts = [];
  try {
    rawBranchAlts = episode ? getAlternativeActionsForStep(episode, stepIdx, activeStyleProfile) : [];
  } catch {
    rawBranchAlts = [];
  }
  const branchAlts = normalizeAlternativesResult(rawBranchAlts, ev);
  const nonActualAlts = branchAlts.filter((a) => !a.isActual);

  const matchToBranchAlt = (entry) => {
    if (!entry || nonActualAlts.length === 0) return null;
    return (
      nonActualAlts.find((a) => {
        if (entry.code && a.tile && a.tile.code === entry.code) return true;
        if (entry.suit && a.suit && a.suit === entry.suit) return true;
        if (entry.action && (a.rawAction?.claim === entry.action || a.rawAction?.action === entry.action)) {
          return true;
        }
        return false;
      }) ?? null
    );
  };

  const curMode = activeStyleProfile?.mode || 'adaptive';
  let primaryAlt = null;
  let primaryEntry = null;

  // 1. 优先从 styleAlternatives 中找与当前流派不同、且非实际打法的方案
  const preferredOrder = [
    ...styleAlts.filter((e) => e.mode && e.mode !== curMode),
    ...styleAlts.filter((e) => !e.mode || e.mode === curMode),
  ];
  for (const entry of preferredOrder) {
    const matched = matchToBranchAlt(entry);
    if (matched) {
      primaryAlt = matched;
      primaryEntry = entry;
      break;
    }
  }

  // 2. 若 crossStyleNote 是对象且自带推荐牌/动作
  if (!primaryAlt && rawNote && typeof rawNote === 'object') {
    const objTile = parseTileObj(rawNote.altTile ?? rawNote.tile ?? rawNote.altCode ?? rawNote.code);
    primaryAlt = matchToBranchAlt({
      code: objTile?.code ?? rawNote.altCode ?? rawNote.code,
      suit: rawNote.altSuit ?? rawNote.suit,
      action: rawNote.altAction ?? rawNote.action,
    });
  }

  // 3. 若 crossStyleNote 文本里提到了某张具体牌名或缺门花色，尝试匹配非实际候选
  if (!primaryAlt && noteText && nonActualAlts.length > 0) {
    primaryAlt =
      nonActualAlts.find((a) => {
        if (a.tile && noteText.includes(tileShortLabel(a.tile))) return true;
        if (a.suit && SUIT_META[a.suit] && noteText.includes(`缺${SUIT_META[a.suit].name}`)) return true;
        return false;
      }) ?? null;
  }

  // 4. 仍未精确命中且步骤可分叉时，退化到最佳非实际候选
  if (!primaryAlt && nonActualAlts.length > 0) {
    primaryAlt = nonActualAlts.find((a) => a.isBest) ?? nonActualAlts[0];
  }

  const resolvedNote =
    noteText ||
    (primaryEntry
      ? `若切换至「${primaryEntry.styleName}」视角，此手会优先考虑 ${primaryEntry.label}${primaryEntry.reason ? `（${primaryEntry.reason}）` : ''}。`
      : '不同牌风在此手存在思路分歧，可一键推演对比两种路线的真实期望。');

  return {
    noteText: resolvedNote,
    styleAlts,
    primaryAlt,
    primaryEntry,
    canCompare: Boolean(primaryAlt),
  };
}

function renderCrossStyleCardHtml(crossInfo, stepIdx, { mode = 'replay', fromQuiz = false } = {}) {
  if (!crossInfo) return '';
  const chipsHtml =
    crossInfo.styleAlts.length > 0
      ? `
        <div class="rs-cross-chips">
          ${crossInfo.styleAlts
            .map(
              (item) => `
              <span class="rs-cross-chip">
                ${item.tile ? renderMiniTileHtml(item.tile, { size: 'xs' }) : ''}
                <span class="rs-muted">${escapeHtml(item.styleName)}：</span>
                <strong>${escapeHtml(item.label)}</strong>
              </span>`
            )
            .join('')}
        </div>`
      : '';

  const ctaLabel =
    crossInfo.primaryAlt && crossInfo.primaryEntry
      ? `⚡ 用 What-If 对比「${crossInfo.primaryEntry.styleName}」(${crossInfo.primaryAlt.label})`
      : crossInfo.primaryAlt
        ? `⚡ 用 What-If 对比跨风格打法 (${crossInfo.primaryAlt.label})`
        : '进入 What-If 对比';

  return `
    <div class="rs-cross-style-card" role="note" aria-label="跨牌风柔性对照">
      <div class="rs-cross-style-head">
        <span class="rs-pill rs-pill-violet">跨牌风对照</span>
        ${
          crossInfo.canCompare
            ? `<button
                type="button"
                class="rs-cross-btn"
                data-action="whatif-cross-style"
                data-step="${stepIdx}"
                data-alt-key="${escapeHtml(crossInfo.primaryAlt.key)}"
                data-alt-style-mode="${escapeHtml(crossInfo.primaryEntry?.mode || '')}"
                data-from-quiz="${fromQuiz ? '1' : '0'}"
              >${escapeHtml(ctaLabel)}</button>`
            : mode === 'replay'
              ? ''
              : ''
        }
      </div>
      <p class="rs-cross-text">${escapeHtml(crossInfo.noteText)}</p>
      ${chipsHtml}
    </div>`;
}

// ---------- 错题与残局盲测辅助函数 ----------

function cleanQuizOptionLabel(opt) {
  if (!opt) return '选择';
  if (opt.type === 'pick_void' && opt.suit && SUIT_META[opt.suit]) {
    return `定缺${SUIT_META[opt.suit].fullName}`;
  }
  if (opt.type === 'discard' && opt.tile) {
    return `打 ${tileShortLabel(opt.tile)}`;
  }
  const raw = String(opt.label || '');
  return raw.replace(/^改打\s*/, '打 ').replace(/^改定缺[：:]\s*/, '定缺').replace(/^改选[：:]\s*/, '');
}

function sortOptionsForBlindQuiz(options, stepType) {
  const arr = [...options];
  const upper = String(stepType || '').toUpperCase();
  if (upper === 'PICK_VOID') {
    arr.sort((a, b) => (SUIT_SORT_ORDER[a.suit] ?? 9) - (SUIT_SORT_ORDER[b.suit] ?? 9));
  } else if (upper === 'DISCARD') {
    arr.sort((a, b) => {
      const sa = SUIT_SORT_ORDER[a.tile?.suit] ?? 9;
      const sb = SUIT_SORT_ORDER[b.tile?.suit] ?? 9;
      if (sa !== sb) return sa - sb;
      return (a.tile?.rank ?? 99) - (b.tile?.rank ?? 99);
    });
  } else if (upper === 'CLAIM') {
    arr.sort(
      (a, b) =>
        (CLAIM_SORT_ORDER[a.rawAction?.claim] ?? 9) - (CLAIM_SORT_ORDER[b.rawAction?.claim] ?? 9)
    );
  } else if (upper === 'SELF_ACTION') {
    arr.sort(
      (a, b) =>
        (SELF_SORT_ORDER[a.rawAction?.action] ?? 9) - (SELF_SORT_ORDER[b.rawAction?.action] ?? 9)
    );
  }
  return arr;
}

function buildSelfAvailableActionsFromSnapshot(before) {
  const hand = before?.hands?.[0] || [];
  const melds = before?.melds?.[0] || [];
  const voidSuit = before?.voidSuits?.[0] || null;
  const remainingWall = toNum(before?.remainingWall, 0);

  const huRes = evaluateWin(hand, melds, voidSuit, {
    isZimo: true,
    isGangShangHua: Boolean(before?.lastActionWasKong),
  });

  const concealedCodes = [];
  const addCodes = [];
  if (remainingWall > 0) {
    const counts = new Map();
    for (const t of hand) {
      if (voidSuit && t.suit === voidSuit) continue;
      counts.set(t.code, (counts.get(t.code) || 0) + 1);
    }
    for (const [code, cnt] of counts.entries()) {
      if (cnt === 4) concealedCodes.push(code);
    }
    for (const m of melds) {
      if (m?.type === 'pong' && m.tiles?.length) {
        const code = m.tiles[0].code;
        if (m.tiles[0].suit !== voidSuit && hand.some((t) => t.code === code)) {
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

function evaluateQuizChoice(quiz, option, styleProfile) {
  const before = quiz?.beforeSnapshot;
  if (!before || !option) return null;

  const handTiles = before.hands?.[0] || [];
  const melds = before.melds?.[0] || [];
  const voidSuit = before.voidSuits?.[0] || null;
  const rivers = before.rivers || [[], [], [], []];
  const allHands = before.hands || [[], [], [], []];
  const allMelds = before.melds || [[], [], [], []];
  const opponentMelds = [allMelds[1] || [], allMelds[2] || [], allMelds[3] || []];
  const opponentVoids = [before.voidSuits?.[1] ?? null, before.voidSuits?.[2] ?? null, before.voidSuits?.[3] ?? null];
  const remainingWall = toNum(before.remainingWall, 40);
  const visibleCounts = getVisibleTileCounts(allHands, allMelds, rivers, 0);
  const turnNumber = Math.max(1, toNum(quiz.turnNumber, (rivers[0]?.length || 0) + 1));
  const stepType = String(quiz.stepType || '').toUpperCase();

  if (stepType === 'PICK_VOID') {
    return evaluateVoidDecision({
      handTiles,
      chosenVoid: option.suit || option.rawAction?.suit,
      styleProfile,
    });
  }

  if (stepType === 'DISCARD') {
    const chosenTile = option.tile || option.rawAction?.tile || null;
    return evaluateDiscardDecision({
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
      styleProfile,
    });
  }

  if (stepType === 'CLAIM') {
    const pc = before.pendingClaim || {};
    const discardTile = pc.tile || option.tile || before.lastDiscard?.tile || null;
    const availableOptions = pc.options || { pass: true };
    const chosenAction = option.rawAction?.claim || 'pass';
    return evaluateClaimDecision({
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
      styleProfile,
    });
  }

  // SELF_ACTION
  const availableActions = buildSelfAvailableActionsFromSnapshot(before);
  const rawAct = option.rawAction?.action || 'discard';
  const normalizedAct = rawAct === 'skip' || rawAct === 'pass' ? 'discard' : rawAct === 'zimo' ? 'hu' : rawAct;
  const chosenAction = option.rawAction?.code
    ? { action: normalizedAct, code: option.rawAction.code }
    : normalizedAct;

  return evaluateSelfActionDecision({
    handTiles,
    melds,
    voidSuit,
    availableActions,
    chosenAction,
    visibleCounts,
    remainingWall,
    styleProfile,
  });
}

function isOptionMatchingEvalBest(opt, ev, stepType) {
  if (!opt || !ev) return false;
  const upper = String(stepType || '').toUpperCase();
  if (upper === 'PICK_VOID') return Boolean(opt.suit && ev.bestVoid && opt.suit === ev.bestVoid);
  if (upper === 'DISCARD') return Boolean(opt.tile?.code && ev.bestCode && opt.tile.code === ev.bestCode);
  if (upper === 'CLAIM') return Boolean(opt.rawAction?.claim && ev.bestAction && opt.rawAction.claim === ev.bestAction);
  if (upper === 'SELF_ACTION') {
    const act = opt.rawAction?.action;
    const norm = act === 'skip' ? 'discard' : act === 'zimo' ? 'hu' : act;
    return Boolean(norm && ev.bestAction && norm === ev.bestAction);
  }
  return false;
}

function buildSyntheticEpisodeFromMistake(mistake, styleProfile) {
  const before = mistake.beforeSnapshot;
  const act = mistake.actualAction || {};
  const seedEvalHint =
    mistake.type === 'PICK_VOID'
      ? { chosenVoid: act.suit || null }
      : mistake.type === 'DISCARD'
        ? { chosenCode: act.code || act.tile?.code || null, chosenTile: act.tile || null }
        : mistake.type === 'CLAIM'
          ? { chosenAction: act.claim || 'pass' }
          : { chosenAction: act.action || 'skip', chosenCode: act.code || null };

  return {
    id: `mistake-ep-${mistake.id}`,
    createdAt: mistake.createdAt || new Date().toISOString(),
    durationMs: 0,
    seedStr: mistake.seedStr || 'SC-MISTAKE',
    seedInt: 1,
    dealerSeat: before?.dealerSeat ?? 0,
    countRule: before?.countRule ?? 'sum',
    gameMode: 'full',
    coachMode: 'coach',
    styleProfile,
    steps: [
      {
        stepIndex: 0,
        turnNumber: mistake.turnNumber || 1,
        type: mistake.type,
        actorSeat: 0,
        label: mistake.actualActionLabel || mistake.title,
        detail: mistake.originalEval?.summary || '',
        tile: act.tile || null,
        beforeSnapshot: before,
        afterSnapshot: null,
        decisionEval: seedEvalHint,
      },
    ],
    headline: '',
    finalScores: null,
    huRecords: [],
    roundMetrics: {},
    evalSummary: null,
  };
}

function renderHabitProfileCardHtml(styleState, activeProfile) {
  const safeState = styleState || createDefaultStyleState();
  const habits = safeState.habits || createDefaultStyleState().habits;
  const adaptiveProfile = resolveStyleProfile(safeState, 'adaptive');

  const bigHandAff = clamp(Math.round(toNum(habits.bigHandAffinity, 50)), 0, 100);
  const safetyAff = clamp(Math.round(toNum(habits.safetyAffinity, 50)), 0, 100);
  const callAff = clamp(Math.round(toNum(habits.callAffinity, 50)), 0, 100);
  const sampleCount = Math.max(0, Math.round(toNum(habits.sampleCount, 0)));
  const confidence = clamp(Math.round(toNum(adaptiveProfile.habitConfidence, 0)), 0, 100);

  const rawSignals = Array.isArray(habits.recentSignals) ? habits.recentSignals : [];
  const signals = [...rawSignals]
    .reverse()
    .slice(0, 8)
    .map((s) => (typeof s === 'string' ? s : s?.text ?? ''))
    .filter(Boolean);

  const bars = [
    {
      label: '做大牌倾向',
      value: bigHandAff,
      leftHint: '稳健快胡',
      rightHint: '极致大牌',
      toneClass: 'is-bighand',
    },
    {
      label: '避炮防守倾向',
      value: safetyAff,
      leftHint: '硬冲对攻',
      rightHint: '稳健避炮',
      toneClass: 'is-safety',
    },
    {
      label: '鸣牌积极度',
      value: callAff,
      leftHint: '忍碰留形',
      rightHint: '积极碰杠',
      toneClass: 'is-call',
    },
  ];

  const activeWeights = activeProfile?.weights || { speed: 65, bigHand: 55, safety: 60 };

  return `
    <section class="rs-card rs-habit-card" aria-label="AI 读懂的个人牌风画像">
      <div class="rs-card-head">
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
          <h2 class="rs-card-title">AI 读懂的个人牌风画像</h2>
          <span class="rs-pill rs-pill-violet">${escapeHtml(adaptiveProfile.personaLabel)}</span>
          <span class="rs-muted">已观察 ${sampleCount} 次关键取舍 · 置信度 ${confidence}%</span>
        </div>
        <span class="rs-muted">
          当前评测权重（${escapeHtml(activeProfile?.shortName || '自适应')}）：速度 ${activeWeights.speed} · 大牌 ${activeWeights.bigHand} · 安全 ${activeWeights.safety}
        </span>
      </div>

      <div class="rs-habit-bars">
        ${bars
          .map(
            (b) => `
            <div class="rs-habit-meter">
              <div class="rs-habit-meter-head">
                <strong>${escapeHtml(b.label)}</strong>
                <strong class="rs-habit-pct">${b.value}%</strong>
              </div>
              <div class="rs-habit-track" role="meter" aria-label="${escapeHtml(b.label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${b.value}">
                <div class="rs-habit-fill ${b.toneClass}" style="width:${b.value}%"></div>
              </div>
              <div class="rs-habit-spectrum">
                <span>${escapeHtml(b.leftHint)}</span>
                <span>${escapeHtml(b.rightHint)}</span>
              </div>
            </div>`
          )
          .join('')}
      </div>

      <div class="rs-signals-wrap">
        <span class="rs-muted" style="flex:0 0 auto;font-weight:600;">近期捕捉到的习惯信号：</span>
        ${
          signals.length > 0
            ? `<div class="rs-signal-chips">${signals
                .map((txt) => `<span class="rs-signal-chip">${escapeHtml(txt)}</span>`)
                .join('')}</div>`
            : `<span class="rs-muted">继续打几手面临“快胡 vs 做大牌 / 进攻 vs 避炮”的分岔口，AI 将自动沉淀你的专属牌风标签。</span>`
        }
      </div>
    </section>`;
}

// ---------- 低优先级兜底样式（位于 @layer，便于 review.css 无缝覆盖） ----------

function ensureStudioStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ELEMENT_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = `
@property --rs-fade-start {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}

@property --rs-fade-end {
  syntax: "<length>";
  inherits: false;
  initial-value: 0px;
}

@keyframes rs-reveal-fade-start {
  to {
    --rs-fade-start: var(--rs-fade-size);
  }
}

@keyframes rs-hide-fade-end {
  from {
    --rs-fade-end: var(--rs-fade-size);
  }
}

@layer review-studio-fallback {
  #review-dialog {
    width: min(1200px, calc(100vw - 24px));
    max-width: 1200px;
    height: min(860px, calc(100dvh - 28px));
    max-height: calc(100dvh - 28px);
    padding: 0;
    border-radius: 16px;
    border: 1px solid rgb(226 192 122 / 0.45);
    background: linear-gradient(180deg, #10261f 0%, #091814 100%);
    color: var(--ink-primary, #f5f2ea);
    box-shadow: 0 28px 80px rgb(0 0 0 / 0.78);
    overflow: hidden;
  }

  #review-dialog[open] {
    display: flex;
    flex-direction: column;
  }

  .review-studio-root {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .rs-tablist {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 6px;
    padding: 0 18px;
    overflow-x: auto;
    scrollbar-width: none;
    scroll-snap-type: inline proximity;
    --rs-fade-size: 28px;
    scroll-padding-inline: var(--rs-fade-size);
    background: rgb(5 18 14 / 0.82);
    border-bottom: 1px solid rgb(226 192 122 / 0.22);
    flex: 0 0 auto;
    mask:
      linear-gradient(black, black) no-clip subtract,
      linear-gradient(to right, black, transparent) 0 0 / var(--rs-fade-start) 100% no-repeat no-clip,
      linear-gradient(to right, transparent, black) 100% 0 / var(--rs-fade-end) 100% no-repeat no-clip;
    animation: rs-reveal-fade-start linear both, rs-hide-fade-end linear both;
    animation-timeline: scroll(self inline);
    animation-range: 0 var(--rs-fade-size), calc(100% - var(--rs-fade-size)) 100%;
  }

  .rs-tablist::-webkit-scrollbar {
    display: none;
  }

  @supports not (animation-timeline: scroll()) {
    .rs-tablist {
      animation: none;
      transition: --rs-fade-start 180ms ease-out, --rs-fade-end 180ms ease-out;
    }
    .rs-tablist.more-start {
      --rs-fade-start: var(--rs-fade-size);
    }
    .rs-tablist.more-end {
      --rs-fade-end: var(--rs-fade-size);
    }
  }

  .rs-tab {
    position: relative;
    flex: 0 0 auto;
    padding: 11px 16px;
    border: 0;
    background: transparent;
    color: var(--ink-muted, #b6c8bf);
    font-size: 13.5px;
    font-weight: 600;
    white-space: nowrap;
    scroll-snap-align: start;
    transition: color 140ms ease-out;
  }

  .rs-tab-short {
    display: none;
  }

  @media (max-width: 900px) {
    .rs-tablist {
      gap: 2px;
      padding: 0 10px;
    }
    .rs-tab {
      padding: 11px 10px;
      font-size: 12.5px;
    }
  }

  @media (max-width: 640px) {
    .rs-tablist {
      justify-content: space-between;
      gap: 0;
      padding: 0 6px;
    }
    .rs-tab {
      flex: 1 1 0;
      padding: 10px 4px;
      font-size: 12.5px;
      text-align: center;
    }
    .rs-tab-full {
      display: none;
    }
    .rs-tab-short {
      display: inline;
    }
    .rs-tab-count {
      margin-left: 3px;
      min-width: 17px;
      height: 16px;
      font-size: 10px;
    }
  }

  .rs-tab:hover {
    color: var(--ink-primary, #f5f2ea);
  }

  .rs-tab[aria-selected="true"] {
    color: var(--gold-bright, #f5d68e);
  }

  .rs-tab[aria-selected="true"]::after {
    content: "";
    position: absolute;
    inset: auto 8px 0;
    border-block-end: 3px solid var(--gold-bright, #f5d68e);
  }

  .rs-tab-count {
    display: inline-grid;
    place-items: center;
    min-width: 20px;
    height: 18px;
    margin-left: 6px;
    padding: 0 5px;
    border-radius: 999px;
    background: rgb(226 192 122 / 0.16);
    color: var(--gold-bright, #f5d68e);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }

  .rs-tab-count.is-alert {
    background: rgb(248 113 113 / 0.24);
    border: 1px solid rgb(248 113 113 / 0.55);
    color: #fecaca;
  }

  .rs-panels {
    flex: 1 1 auto;
    min-height: 0;
    display: grid;
    overflow: hidden;
  }

  .rs-panel {
    grid-area: 1 / 1;
    min-height: 0;
    overflow-y: auto;
  }

  .rs-panel-inner {
    padding: 16px 20px 22px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  /* 通用卡片与排版 */
  .rs-card {
    padding: 14px 16px;
    border-radius: 12px;
    background: rgb(11 32 25 / 0.72);
    border: 1px solid rgb(226 192 122 / 0.2);
    box-shadow: inset 0 1px 0 rgb(255 255 255 / 0.05);
  }

  .rs-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    margin-bottom: 10px;
  }

  .rs-card-title {
    margin: 0;
    font-size: 14.5px;
    font-weight: 700;
    color: var(--gold-bright, #f5d68e);
    letter-spacing: 0.3px;
  }

  .rs-muted {
    color: var(--ink-muted, #b6c8bf);
    font-size: 12.5px;
  }

  .rs-empty-box {
    padding: 20px 16px;
    border-radius: 10px;
    background: rgb(0 0 0 / 0.24);
    border: 1px dashed rgb(226 192 122 / 0.28);
    text-align: center;
    color: var(--ink-muted, #b6c8bf);
    font-size: 13px;
  }

  /* Hero 总评卡 */
  .rs-hero {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 18px;
    align-items: center;
    padding: 18px 20px;
    border-radius: 14px;
    background: radial-gradient(circle at 12% 20%, rgb(25 84 62 / 0.62), rgb(9 26 20 / 0.92));
    border: 1px solid rgb(226 192 122 / 0.38);
  }

  .rs-grade-crest {
    width: 112px;
    height: 112px;
    border-radius: 18px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    border: 2px solid currentColor;
    background: rgb(0 0 0 / 0.34);
    box-shadow: 0 10px 26px rgb(0 0 0 / 0.45);
  }

  .rs-grade-crest.tier-s { color: #f6d57a; background: radial-gradient(circle, rgb(246 213 122 / 0.2), rgb(16 14 4 / 0.6)); }
  .rs-grade-crest.tier-a { color: #4ade80; background: radial-gradient(circle, rgb(74 222 128 / 0.16), rgb(6 22 14 / 0.6)); }
  .rs-grade-crest.tier-b { color: #67e8f9; background: radial-gradient(circle, rgb(103 232 249 / 0.14), rgb(6 20 26 / 0.6)); }
  .rs-grade-crest.tier-c { color: #fbbf24; background: radial-gradient(circle, rgb(251 191 36 / 0.15), rgb(24 18 5 / 0.6)); }
  .rs-grade-crest.tier-d { color: #f87171; background: radial-gradient(circle, rgb(248 113 113 / 0.18), rgb(28 8 8 / 0.6)); }

  .rs-grade-letter {
    font-size: 40px;
    font-weight: 900;
    line-height: 1;
    letter-spacing: -1px;
  }

  .rs-grade-score {
    margin-top: 4px;
    font-size: 13px;
    font-weight: 700;
    color: var(--ink-primary, #f5f2ea);
    font-variant-numeric: tabular-nums;
  }

  .rs-hero-body {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }

  .rs-meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .rs-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 700;
    background: rgb(255 255 255 / 0.08);
    border: 1px solid rgb(255 255 255 / 0.14);
    color: var(--ink-primary, #f5f2ea);
  }

  .rs-pill.is-gold {
    background: rgb(245 214 142 / 0.16);
    border-color: rgb(245 214 142 / 0.48);
    color: var(--gold-bright, #f5d68e);
  }

  .rs-pill.is-good { background: rgb(48 164 108 / 0.2); border-color: rgb(74 222 128 / 0.5); color: #86efac; }
  .rs-pill.is-mid { background: rgb(245 158 11 / 0.2); border-color: rgb(251 191 36 / 0.5); color: #fde68a; }
  .rs-pill.is-bad { background: rgb(229 72 77 / 0.22); border-color: rgb(248 113 113 / 0.55); color: #fecaca; }

  .rs-kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
  }

  .rs-kpi {
    padding: 9px 12px;
    border-radius: 10px;
    background: rgb(0 0 0 / 0.3);
    border: 1px solid rgb(255 255 255 / 0.09);
  }

  .rs-kpi-label {
    font-size: 11.5px;
    color: var(--ink-muted, #b6c8bf);
  }

  .rs-kpi-val {
    margin-top: 3px;
    font-size: 19px;
    font-weight: 800;
    color: var(--ink-primary, #f5f2ea);
    font-variant-numeric: tabular-nums;
  }

  .rs-kpi-val.is-pos, .is-pos { color: #4ade80; }
  .rs-kpi-val.is-neg, .is-neg { color: #f87171; }
  .rs-kpi-val.is-gold { color: var(--gold-bright, #f5d68e); }

  .rs-verdict-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px 14px;
    padding: 12px 15px;
    border-radius: 11px;
    background: linear-gradient(90deg, rgb(226 192 122 / 0.14), rgb(16 99 69 / 0.24));
    border: 1px solid rgb(226 192 122 / 0.35);
    font-size: 13.5px;
  }

  .rs-verdict-banner.tone-danger { background: linear-gradient(90deg, rgb(229 72 77 / 0.22), rgb(45 14 14 / 0.6)); border-color: rgb(248 113 113 / 0.55); }
  .rs-verdict-banner.tone-warning { background: linear-gradient(90deg, rgb(245 158 11 / 0.22), rgb(42 28 8 / 0.6)); border-color: rgb(251 191 36 / 0.55); }
  .rs-verdict-banner.tone-info { background: linear-gradient(90deg, rgb(56 189 248 / 0.18), rgb(10 30 42 / 0.6)); border-color: rgb(103 232 249 / 0.5); }
  .rs-verdict-banner.tone-success { background: linear-gradient(90deg, rgb(48 164 108 / 0.22), rgb(10 36 24 / 0.6)); border-color: rgb(74 222 128 / 0.55); }

  .rs-verdict-pill {
    flex: 0 0 auto;
    padding: 4px 11px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 800;
    background: rgb(0 0 0 / 0.38);
    border: 1px solid currentColor;
  }

  .rs-verdict-banner.tone-danger .rs-verdict-pill { color: #fca5a5; }
  .rs-verdict-banner.tone-warning .rs-verdict-pill { color: #fde047; }
  .rs-verdict-banner.tone-info .rs-verdict-pill { color: #7dd3fc; }
  .rs-verdict-banner.tone-success .rs-verdict-pill { color: #86efac; }

  /* 总评双栏：雷达 + 优劣 */
  .rs-overview-grid {
    display: grid;
    grid-template-columns: minmax(290px, 360px) minmax(0, 1fr);
    gap: 16px;
  }

  .rs-radar-svg {
    width: 100%;
    max-width: 340px;
    height: auto;
    display: block;
    margin: 0 auto;
  }

  .rs-radar-grid {
    fill: none;
    stroke: rgb(226 192 122 / 0.18);
    stroke-width: 1;
  }

  .rs-radar-grid.is-outer {
    stroke: rgb(226 192 122 / 0.38);
  }

  .rs-radar-spoke {
    stroke: rgb(255 255 255 / 0.12);
    stroke-width: 1;
  }

  .rs-radar-area {
    stroke: #f5d68e;
    stroke-width: 2.2;
    stroke-linejoin: round;
  }

  .rs-radar-dot {
    fill: #fff3c4;
    stroke: #157347;
    stroke-width: 1.8;
  }

  .rs-radar-dot.is-na {
    fill: rgb(182 200 191 / 0.45);
    stroke: rgb(255 255 255 / 0.2);
  }

  .rs-radar-axis-name {
    fill: #e8f1ec;
    font-size: 12px;
    font-weight: 700;
  }

  .rs-radar-axis-val {
    fill: #f5d68e;
    font-size: 11.5px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
  }

  .rs-radar-axis-val.is-na {
    fill: #8da69a;
    font-weight: 500;
  }

  .rs-sw-columns {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  .rs-bullet-box {
    padding: 12px 13px;
    border-radius: 10px;
    background: rgb(0 0 0 / 0.24);
    border: 1px solid rgb(255 255 255 / 0.08);
  }

  .rs-bullet-box h3 {
    margin: 0 0 8px;
    font-size: 13px;
    font-weight: 700;
  }

  .rs-bullet-box.is-pro h3 { color: #86efac; }
  .rs-bullet-box.is-con h3 { color: #fcd34d; }

  .rs-bullet-list {
    margin: 0;
    padding-left: 16px;
    display: grid;
    gap: 6px;
    font-size: 12.5px;
    color: #dbe8e1;
  }

  /* Sparkline 折线图 */
  .rs-spark-svg {
    width: 100%;
    height: auto;
    display: block;
  }

  .rs-spark-guide {
    stroke: rgb(255 255 255 / 0.09);
    stroke-dasharray: 4 4;
    stroke-width: 1;
  }

  .rs-spark-guide.is-good { stroke: rgb(74 222 128 / 0.26); }
  .rs-spark-guide.is-warn { stroke: rgb(248 113 113 / 0.28); }

  .rs-spark-ylabel,
  .rs-spark-xlabel {
    fill: #9bb3a8;
    font-size: 10.5px;
    font-variant-numeric: tabular-nums;
  }

  .rs-spark-line {
    fill: none;
    stroke: #f5d68e;
    stroke-width: 2.2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }

  .rs-spark-node {
    cursor: pointer;
    outline: none;
  }

  .rs-spark-hit {
    fill: transparent;
  }

  .rs-spark-dot {
    stroke: #091814;
    stroke-width: 2;
    transition: r 120ms ease-out;
  }

  .rs-spark-node.is-good .rs-spark-dot { fill: #4ade80; }
  .rs-spark-node.is-mid .rs-spark-dot { fill: #fbbf24; }
  .rs-spark-node.is-bad .rs-spark-dot { fill: #f87171; }

  .rs-spark-node:hover .rs-spark-dot,
  .rs-spark-node:focus-visible .rs-spark-dot {
    r: 7.4;
    stroke: #fff7d6;
  }

  /* 三大关键转折卡片 */
  .rs-moments-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }

  .rs-moment-card {
    display: flex;
    flex-direction: column;
    gap: 9px;
    padding: 13px 14px;
    border-radius: 11px;
    background: rgb(5 19 14 / 0.85);
    border: 1px solid rgb(248 113 113 / 0.34);
  }

  .rs-moment-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  .rs-moment-compare {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }

  .rs-choice-chip {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 8px;
    background: rgb(255 255 255 / 0.05);
    border: 1px solid rgb(255 255 255 / 0.1);
    font-size: 12px;
    min-width: 0;
  }

  .rs-choice-chip.is-best {
    background: rgb(48 164 108 / 0.15);
    border-color: rgb(74 222 128 / 0.38);
  }

  .rs-choice-chip.is-actual {
    background: rgb(229 72 77 / 0.14);
    border-color: rgb(248 113 113 / 0.35);
  }

  .rs-moment-tip {
    margin: 0;
    font-size: 12.5px;
    color: #d6e4dd;
    flex: 1 1 auto;
  }

  .rs-btn-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }

  /* 迷你牌面 */
  .rs-tile {
    position: relative;
    display: inline-grid;
    place-items: center;
    flex: 0 0 auto;
    border-radius: 4px;
    border: 1px solid #d7cbb2;
    background: linear-gradient(180deg, #fffdf8 0%, #f5eee0 85%, #e4d8be 100%);
    box-shadow: 0 2px 0 #18724b, 0 3px 5px rgb(0 0 0 / 0.4);
    padding: 1px;
  }

  .rs-tile .tile-svg {
    width: 100%;
    height: 100%;
    display: block;
  }

  .rs-tile-xs { width: 24px; height: 34px; }
  .rs-tile-sm { width: 32px; height: 45px; }
  .rs-tile-md { width: 40px; height: 56px; border-radius: 5px; }

  .rs-tile.is-highlight {
    box-shadow: 0 0 0 2px #ffd166, 0 0 12px rgb(255 209 102 / 0.7), 0 2px 0 #18724b;
    translate: 0 -2px;
  }

  .rs-tile.is-void::after {
    content: "缺";
    position: absolute;
    top: -3px;
    right: -3px;
    padding: 0 2px;
    border-radius: 3px;
    background: #c62828;
    color: #fff;
    font-size: 8px;
    font-weight: 800;
    line-height: 1.25;
  }

  .rs-tile-back {
    display: inline-block;
    flex: 0 0 auto;
    border-radius: 3px;
    background: linear-gradient(160deg, #279968, #12583a);
    border: 1px solid rgb(226 244 235 / 0.7);
    box-shadow: 0 2px 0 #0a3c27;
  }

  .rs-tile-back-h { width: 17px; height: 24px; }
  .rs-tile-back-v { width: 22px; height: 14px; }
  .rs-tile-back-meld { width: 22px; height: 31px; }

  /* 回放控制条与时间轴 */
  .rs-transport {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    padding: 10px 14px;
    border-radius: 11px;
    background: rgb(5 19 14 / 0.85);
    border: 1px solid rgb(226 192 122 / 0.25);
  }

  .rs-transport-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .rs-scrubber-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 14px 10px;
    border-radius: 10px;
    background: rgb(0 0 0 / 0.28);
    border: 1px solid rgb(255 255 255 / 0.08);
  }

  .rs-scrubber-range {
    width: 100%;
    accent-color: #f5d68e;
    cursor: pointer;
    margin: 0;
  }

  .rs-tick-bar {
    position: relative;
    height: 18px;
    border-radius: 6px;
    background: rgb(255 255 255 / 0.05);
    overflow: hidden;
  }

  .rs-tick {
    position: absolute;
    top: 2px;
    bottom: 2px;
    width: 5px;
    margin-left: -2.5px;
    border: 0;
    padding: 0;
    border-radius: 3px;
    background: rgb(182 200 191 / 0.24);
    cursor: pointer;
  }

  .rs-tick.is-good { background: #4ade80; top: 3px; bottom: 3px; }
  .rs-tick.is-mid { background: #fbbf24; top: 2px; bottom: 2px; }
  .rs-tick.is-bad { background: #f87171; top: 0; bottom: 0; width: 7px; margin-left: -3.5px; }
  .rs-tick.is-current { box-shadow: 0 0 0 2px #fff; z-index: 3; }

  /* 回放主分栏：迷你牌桌 + 右侧剖析 */
  .rs-replay-split {
    display: grid;
    grid-template-columns: minmax(0, 1.15fr) minmax(320px, 0.85fr);
    gap: 14px;
    align-items: start;
  }

  /* 迷你四家牌桌镜面 */
  .rs-mini-table {
    display: grid;
    grid-template-columns: 112px minmax(0, 1fr) 112px;
    grid-template-rows: auto minmax(180px, 1fr) auto;
    gap: 8px;
    padding: 10px;
    border-radius: 13px;
    background: radial-gradient(ellipse at 50% 45%, #167a56 0%, #0f5f42 54%, #093d2a 100%);
    border: 2px solid rgb(226 192 122 / 0.36);
    box-shadow: inset 0 0 32px rgb(0 0 0 / 0.45);
  }

  .rs-mini-table.is-compact {
    grid-template-columns: 88px minmax(0, 1fr) 88px;
    grid-template-rows: auto minmax(130px, 1fr) auto;
    padding: 8px;
    gap: 6px;
  }

  .rs-mt-north { grid-column: 1 / 4; grid-row: 1; display: flex; flex-direction: column; align-items: center; gap: 5px; }
  .rs-mt-west  { grid-column: 1; grid-row: 2; display: flex; flex-direction: column; align-items: center; gap: 5px; min-width: 0; }
  .rs-mt-center { grid-column: 2; grid-row: 2; display: flex; flex-direction: column; justify-content: space-between; gap: 5px; min-width: 0; }
  .rs-mt-east  { grid-column: 3; grid-row: 2; display: flex; flex-direction: column; align-items: center; gap: 5px; min-width: 0; }
  .rs-mt-south { grid-column: 1 / 4; grid-row: 3; display: flex; flex-direction: column; align-items: center; gap: 6px; padding-top: 4px; border-top: 1px solid rgb(226 192 122 / 0.22); }

  .rs-mt-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; }
  .rs-mt-col { display: flex; flex-direction: column; align-items: center; gap: 4px; max-width: 100%; }
  .rs-mt-south-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; }

  .rs-seat-bar {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgb(4 22 15 / 0.72);
    border: 1px solid rgb(226 192 122 / 0.25);
    font-size: 11px;
  }

  .rs-seat-bar.is-active {
    border-color: var(--gold-bright, #f5d68e);
    box-shadow: 0 0 10px rgb(245 214 142 / 0.28);
  }

  .rs-wind {
    display: inline-grid;
    place-items: center;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: #173c2e;
    border: 1px solid var(--gold-soft, #e2c07a);
    color: var(--gold-bright, #f5d68e);
    font-size: 10px;
    font-weight: 800;
  }

  .rs-wind.is-turn { background: #f5d68e; color: #1d1205; }

  .rs-tag { padding: 0 4px; border-radius: 3px; font-size: 10px; font-weight: 800; }
  .rs-tag-dealer { background: #c62828; color: #fff4df; }
  .rs-tag-void { background: rgb(255 209 102 / 0.2); border: 1px solid rgb(255 209 102 / 0.5); color: #f5d68e; }
  .rs-tag-hu { background: #2b9348; color: #fff; }
  .rs-seat-score { color: #b8cdc2; font-variant-numeric: tabular-nums; }

  .rs-mini-hand {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 2px;
    max-width: 100%;
  }

  .rs-mini-hand.is-v {
    flex-direction: column;
    max-height: 196px;
    align-content: center;
  }

  .rs-mini-hand.is-empty { font-size: 11px; color: rgb(255 255 255 / 0.5); }

  .rs-melds { display: flex; flex-wrap: wrap; gap: 4px; justify-content: center; }
  .rs-meld-group {
    display: inline-flex;
    gap: 1px;
    padding: 2px;
    border-radius: 4px;
    background: rgb(0 0 0 / 0.26);
    border: 1px solid rgb(226 192 122 / 0.22);
  }

  .rs-mt-midband {
    display: grid;
    grid-template-columns: minmax(48px, 1fr) auto minmax(48px, 1fr);
    gap: 6px;
    align-items: center;
  }

  .rs-mini-river {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-content: flex-start;
    gap: 2px;
    min-height: 36px;
    padding: 4px;
    border-radius: 7px;
    background: rgb(4 28 20 / 0.32);
    border: 1px solid rgb(226 192 122 / 0.14);
  }

  .rs-mt-hub {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 108px;
    padding: 8px 10px;
    border-radius: 10px;
    background: rgb(4 22 16 / 0.85);
    border: 1px solid rgb(226 192 122 / 0.32);
    text-align: center;
  }

  .rs-mt-wall-pill {
    font-size: 11px;
    font-weight: 700;
    color: var(--gold-bright, #f5d68e);
    font-variant-numeric: tabular-nums;
  }

  .rs-mt-step-caption {
    font-size: 11px;
    color: #d6e4dd;
    max-width: 132px;
  }

  /* 候选动作对比表 */
  .rs-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
  }

  .rs-table th,
  .rs-table td {
    padding: 7px 8px;
    border-bottom: 1px solid rgb(255 255 255 / 0.08);
    text-align: left;
    vertical-align: middle;
  }

  .rs-table th {
    color: var(--ink-muted, #b6c8bf);
    font-weight: 600;
    font-size: 11.5px;
  }

  .rs-table tr.is-best-row { background: rgb(48 164 108 / 0.13); }
  .rs-table tr.is-actual-row { background: rgb(245 214 142 / 0.11); }
  .rs-table tr.is-actual-row:not(.is-best-row) { background: rgb(229 72 77 / 0.12); }

  .rs-cand-cell {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .rs-badge-xs {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 800;
    white-space: nowrap;
  }

  .rs-badge-xs.is-best { background: #16a34a; color: #fff; }
  .rs-badge-xs.is-actual { background: #e11d48; color: #fff; }
  .rs-badge-xs.is-both { background: #d97706; color: #fff; }

  /* What-If 控制区与替代选项网格 */
  .rs-whatif-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 14px;
  }

  .rs-select {
    min-width: 260px;
    max-width: 100%;
    padding: 7px 11px;
    border-radius: 8px;
    border: 1px solid rgb(226 192 122 / 0.4);
    background: #071510;
    color: var(--ink-primary, #f5f2ea);
    font: inherit;
    font-size: 13px;
  }

  .rs-alt-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(124px, 1fr));
    gap: 9px;
  }

  .rs-alt-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 10px 8px;
    border-radius: 10px;
    background: rgb(6 22 17 / 0.85);
    border: 1px solid rgb(255 255 255 / 0.14);
    color: var(--ink-primary, #f5f2ea);
    text-align: center;
    transition: border-color 140ms ease-out, background-color 140ms ease-out, translate 120ms ease-out;
  }

  .rs-alt-card:hover:not(:disabled) {
    border-color: rgb(245 214 142 / 0.6);
    translate: 0 -2px;
  }

  .rs-alt-card.is-selected {
    border: 2px solid var(--gold-bright, #f5d68e);
    background: rgb(245 214 142 / 0.13);
    box-shadow: 0 0 18px rgb(245 214 142 / 0.22);
  }

  .rs-alt-card.is-actual {
    border-style: dashed;
    border-color: rgb(182 200 191 / 0.42);
    opacity: 0.86;
  }

  .rs-suit-seal {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    font-size: 18px;
    font-weight: 900;
    color: #fffdf8;
    border: 1px solid rgb(255 255 255 / 0.35);
  }

  .rs-alt-name {
    font-size: 12.5px;
    font-weight: 700;
  }

  .rs-alt-meta {
    font-size: 11px;
    color: var(--ink-muted, #b6c8bf);
    font-variant-numeric: tabular-nums;
  }

  /* 进度条 */
  .rs-progress-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border-radius: 10px;
    background: rgb(0 0 0 / 0.34);
    border: 1px solid rgb(245 214 142 / 0.35);
  }

  .rs-progress-track {
    height: 8px;
    border-radius: 999px;
    background: rgb(255 255 255 / 0.1);
    overflow: hidden;
  }

  .rs-progress-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #30a46c, #f5d68e);
    transition: width 120ms linear;
  }

  /* 对比双卡 */
  .rs-compare-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 14px;
  }

  .rs-stat-bar-row {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 10px 12px;
    border-radius: 9px;
    background: rgb(0 0 0 / 0.24);
    border: 1px solid rgb(255 255 255 / 0.08);
  }

  .rs-bar-pair {
    display: grid;
    grid-template-columns: 62px minmax(0, 1fr) 54px;
    gap: 8px;
    align-items: center;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .rs-bar-track {
    height: 10px;
    border-radius: 999px;
    background: rgb(255 255 255 / 0.09);
    overflow: hidden;
  }

  .rs-bar-fill {
    height: 100%;
    border-radius: 999px;
  }

  .rs-bar-fill.is-actual { background: #64748b; }
  .rs-bar-fill.is-alt { background: linear-gradient(90deg, #30a46c, #f5d68e); }

  /* 平行宇宙关键时间线 */
  .rs-branch-timeline {
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid rgb(255 255 255 / 0.1);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .rs-timeline-chips {
    display: flex;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 6px;
    padding-bottom: 4px;
  }

  .rs-tl-chip {
    flex: 0 0 auto;
    padding: 4px 9px;
    border-radius: 999px;
    border: 1px solid rgb(255 255 255 / 0.16);
    background: rgb(255 255 255 / 0.05);
    color: #d6e4dd;
    font-size: 11.5px;
    white-space: nowrap;
  }

  .rs-tl-chip.is-active {
    border-color: var(--gold-bright, #f5d68e);
    background: rgb(245 214 142 / 0.18);
    color: var(--gold-bright, #f5d68e);
    font-weight: 700;
  }

  .rs-fork-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 13px 16px;
    border-radius: 12px;
    background: linear-gradient(90deg, rgb(242 203 121 / 0.16), rgb(22 122 86 / 0.22));
    border: 1px solid rgb(242 203 121 / 0.45);
  }

  /* 实时教练徽章（停靠栏） */
  .rs-live-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 11px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    border: 1px solid rgb(226 192 122 / 0.35);
    background: rgb(11 32 25 / 0.85);
    color: var(--ink-primary, #f5f2ea);
    white-space: nowrap;
    transition: background-color 140ms ease-out, border-color 140ms ease-out;
  }

  .rs-live-badge.is-good {
    border-color: rgb(74 222 128 / 0.55);
    background: rgb(20 68 46 / 0.85);
    color: #bbf7d0;
  }

  .rs-live-badge.is-mid {
    border-color: rgb(251 191 36 / 0.6);
    background: rgb(68 48 12 / 0.85);
    color: #fde68a;
  }

  .rs-live-badge.is-bad {
    border-color: rgb(248 113 113 / 0.7);
    background: rgb(78 18 22 / 0.88);
    color: #fecaca;
  }

  .rs-live-badge.is-strict {
    border-color: rgb(255 255 255 / 0.16);
    background: rgb(0 0 0 / 0.34);
    color: var(--ink-muted, #b6c8bf);
    cursor: default;
  }

  .rs-live-badge:hover:not(.is-strict) {
    filter: brightness(1.12);
  }

  .rs-live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }

  /* 历史记录表 */
  .rs-history-row.is-current {
    background: rgb(245 214 142 / 0.1);
  }

  .rs-danger-btn {
    min-block-size: 30px;
    padding: 4px 11px;
    border-radius: 7px;
    border: 1px solid rgb(248 113 113 / 0.55);
    background: rgb(185 28 28 / 0.32);
    color: #fecaca;
    font-size: 12px;
    font-weight: 700;
  }

  .rs-danger-btn:hover {
    background: rgb(185 28 28 / 0.52);
  }

  /* 评测牌风视角切换条（Playstyle Lens Bar） */
  .rs-lens-bar {
    flex: 0 0 auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 14px;
    padding: 8px 18px;
    background: linear-gradient(90deg, rgb(12 36 28 / 0.94), rgb(8 24 19 / 0.96));
    border-bottom: 1px solid rgb(226 192 122 / 0.18);
  }

  .rs-lens-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .rs-lens-label {
    font-size: 12px;
    font-weight: 700;
    color: var(--gold-soft, #e2c07a);
    white-space: nowrap;
  }

  .rs-lens-group {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 3px;
    border-radius: 9px;
    background: rgb(0 0 0 / 0.34);
    border: 1px solid rgb(226 192 122 / 0.22);
  }

  .rs-lens-btn {
    min-block-size: 27px;
    padding: 3px 10px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--ink-muted, #b6c8bf);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    transition: background-color 140ms ease-out, color 140ms ease-out, border-color 140ms ease-out;
  }

  .rs-lens-btn:hover {
    color: var(--ink-primary, #f5f2ea);
    background: rgb(255 255 255 / 0.06);
  }

  .rs-lens-btn.is-active {
    background: linear-gradient(180deg, #215e46, #144130);
    border-color: rgb(245 214 142 / 0.55);
    color: var(--gold-bright, #f5d68e);
    box-shadow: 0 2px 8px rgb(0 0 0 / 0.3);
  }

  .rs-persona-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 11px;
    border-radius: 999px;
    background: rgb(192 132 252 / 0.13);
    border: 1px solid rgb(192 132 252 / 0.42);
    color: #e9d5ff;
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }

  .rs-persona-badge strong {
    color: #f5d68e;
  }

  .rs-pill-violet {
    background: rgb(192 132 252 / 0.18);
    border-color: rgb(192 132 252 / 0.48);
    color: #e9d5ff;
  }

  /* 个人牌风画像卡（Overview） */
  .rs-habit-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
    background: linear-gradient(135deg, rgb(16 40 34 / 0.84), rgb(18 24 38 / 0.72));
    border-color: rgb(192 132 252 / 0.3);
  }

  .rs-habit-bars {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }

  .rs-habit-meter {
    padding: 10px 12px;
    border-radius: 10px;
    background: rgb(0 0 0 / 0.28);
    border: 1px solid rgb(255 255 255 / 0.08);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .rs-habit-meter-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    font-size: 12.5px;
  }

  .rs-habit-pct {
    color: var(--gold-bright, #f5d68e);
    font-variant-numeric: tabular-nums;
  }

  .rs-habit-track {
    height: 8px;
    border-radius: 999px;
    background: rgb(255 255 255 / 0.1);
    overflow: hidden;
  }

  .rs-habit-fill {
    height: 100%;
    border-radius: 999px;
  }

  .rs-habit-fill.is-bighand { background: linear-gradient(90deg, #f59e0b, #ef4444); }
  .rs-habit-fill.is-safety { background: linear-gradient(90deg, #34d399, #38bdf8); }
  .rs-habit-fill.is-call { background: linear-gradient(90deg, #a78bfa, #f5d68e); }

  .rs-habit-spectrum {
    display: flex;
    justify-content: space-between;
    font-size: 10.5px;
    color: var(--ink-muted, #b6c8bf);
  }

  .rs-signals-wrap {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    padding-top: 4px;
    border-top: 1px solid rgb(255 255 255 / 0.08);
  }

  .rs-signal-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .rs-signal-chip {
    padding: 3px 9px;
    border-radius: 999px;
    background: rgb(245 214 142 / 0.11);
    border: 1px solid rgb(245 214 142 / 0.3);
    color: #f8ebd0;
    font-size: 11.5px;
  }

  /* 跨牌风柔性对照卡（Replay & What-If） */
  .rs-cross-style-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 11px 13px;
    border-radius: 10px;
    background: linear-gradient(120deg, rgb(192 132 252 / 0.14), rgb(16 56 44 / 0.42));
    border: 1px solid rgb(192 132 252 / 0.42);
  }

  .rs-cross-style-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .rs-cross-text {
    margin: 0;
    font-size: 12.5px;
    color: #efe9ff;
    line-height: 1.5;
  }

  .rs-cross-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .rs-cross-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 7px;
    background: rgb(0 0 0 / 0.3);
    border: 1px solid rgb(255 255 255 / 0.12);
    font-size: 11.5px;
  }

  .rs-cross-btn {
    min-block-size: 28px;
    padding: 4px 10px;
    border-radius: 7px;
    border: 1px solid rgb(245 214 142 / 0.58);
    background: linear-gradient(180deg, rgb(88 44 136 / 0.85), rgb(54 24 88 / 0.92));
    color: #fff6db;
    font-size: 11.5px;
    font-weight: 700;
  }

  .rs-cross-btn:hover:not(:disabled) {
    border-color: var(--gold-bright, #f5d68e);
    filter: brightness(1.12);
  }

  @media (max-width: 960px) {
    .rs-overview-grid,
    .rs-replay-split,
    .rs-compare-grid,
    .rs-moments-grid,
    .rs-habit-bars {
      grid-template-columns: 1fr;
    }

    .rs-kpi-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  @media (max-width: 640px) {
    .rs-hero {
      grid-template-columns: 1fr;
      justify-items: center;
      text-align: center;
    }

    .rs-sw-columns {
      grid-template-columns: 1fr;
    }

    .rs-mini-table {
      grid-template-columns: 74px minmax(0, 1fr) 74px;
    }
  }
}
`;
  document.head.appendChild(style);
}

// ---------- 主 UI 控制器 ----------

export class ReviewStudioUI {
  constructor({ dialogEl, onForkToLive, onAnnounce, getStyleState, onStyleModeChange } = {}) {
    ensureStudioStyles();

    this.dialogEl = dialogEl || null;
    this.onForkToLive = typeof onForkToLive === 'function' ? onForkToLive : null;
    this.onAnnounce = typeof onAnnounce === 'function' ? onAnnounce : null;
    this.getStyleState = typeof getStyleState === 'function' ? getStyleState : null;
    this.onStyleModeChange = typeof onStyleModeChange === 'function' ? onStyleModeChange : null;

    this.rawEpisode = null;
    this.episode = null;
    this.report = null;
    this.activeTab = 'overview';

    // 牌风视角状态
    this.activeStyleMode = this._getStyleStateSafe().mode || 'adaptive';
    this.activeStyleProfile = this._resolveActiveProfile(this.activeStyleMode);
    this._styleReEvalCache = new Map();

    // 回放状态
    this.currentStepIndex = 0;
    this.godMode = true;
    this.autoPlayTimer = null;
    this.sparkClickTarget = 'replay'; // 'replay' | 'whatif'

    // 反事实推演状态
    this.whatIfStepIndex = null;
    this.whatIfAlts = [];
    this.selectedAltKey = null;
    this.mcCount = 20;
    this.isSimulating = false;
    this.simProgress = { done: 0, total: 20 };
    this.cfResult = null;
    this.cfError = null;
    this.cfBranchView = 'alt'; // 'alt' | 'actual'
    this.cfTimelineIdx = 0;
    this._simRunId = 0;

    // 历史记录状态
    this.historyConfirmClear = false;
    this.cachedHistory = [];

    // 错题本与精选残局特训状态（Tab 5）
    this.mistakesConfirmClear = false;
    this.cachedMistakes = [];
    this.curatedScenarios = [];
    this.activeQuiz = null;

    this._initDialogShell();
    this._bindEvents();
  }

  _initDialogShell() {
    if (!this.dialogEl) return;

    let titleEl = this.dialogEl.querySelector('#review-title');
    let rootEl = this.dialogEl.querySelector('#review-studio-root');

    if (!titleEl) {
      const header = document.createElement('div');
      header.className = 'modal-header';
      header.innerHTML = `
        <h1 id="review-title">牌局复盘与反事实推演室</h1>
        <form method="dialog"><button type="submit" class="close-btn" aria-label="关闭复盘室">✕</button></form>
      `;
      this.dialogEl.prepend(header);
      titleEl = header.querySelector('#review-title');
    }

    if (!this.dialogEl.getAttribute('aria-labelledby')) {
      this.dialogEl.setAttribute('aria-labelledby', 'review-title');
    }

    if (!rootEl) {
      rootEl = document.createElement('div');
      rootEl.id = 'review-studio-root';
      rootEl.className = 'review-studio-root';
      this.dialogEl.appendChild(rootEl);
    }

    this.titleEl = titleEl;
    this.rootEl = rootEl;
  }

  _bindEvents() {
    if (!this.dialogEl || !this.rootEl) return;

    this.dialogEl.addEventListener('close', () => {
      this._stopAutoPlay();
      this._simRunId++;
      this.isSimulating = false;
      this.historyConfirmClear = false;
      this.mistakesConfirmClear = false;
      this.dialogEl.returnValue = '';
    });

    // 统一事件委托，避免重渲染造成监听器泄漏
    this.rootEl.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action], [role="tab"]');
      if (!target) return;

      if (target.getAttribute('role') === 'tab') {
        const tabId = target.dataset.tab;
        if (tabId) this._switchTab(tabId, { focusTab: false });
        return;
      }

      const action = target.dataset.action;
      this._handleAction(action, target);
    });

    this.rootEl.addEventListener('keydown', (e) => {
      const tab = e.target.closest('[role="tab"]');
      if (tab) {
        const idx = TABS.findIndex((t) => t.id === tab.dataset.tab);
        if (idx === -1) return;
        let nextIdx = -1;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % TABS.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + TABS.length) % TABS.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = TABS.length - 1;
        if (nextIdx !== -1) {
          e.preventDefault();
          this._switchTab(TABS[nextIdx].id, { focusTab: true });
        }
        return;
      }

      // 折线图节点键盘激活
      const sparkNode = e.target.closest('[data-action="spark-jump"]');
      if (sparkNode && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        this._handleAction('spark-jump', sparkNode);
      }
    });

    this.rootEl.addEventListener('input', (e) => {
      if (e.target.matches('[data-action="scrub-step"]')) {
        this._stopAutoPlay();
        this.currentStepIndex = clamp(Number(e.target.value) || 0, 0, Math.max(0, this._steps().length - 1));
        this._updateReplayView();
      }
    });

    this.rootEl.addEventListener('change', (e) => {
      if (e.target.matches('[data-action="whatif-select-step"]')) {
        const nextStep = Number(e.target.value);
        if (Number.isFinite(nextStep)) {
          this._selectWhatIfStep(nextStep);
          this._renderActivePanelOnly();
        }
      }
    });
  }

  _announce(text) {
    if (this.onAnnounce && text) {
      this.onAnnounce(text);
    }
  }

  _steps() {
    return Array.isArray(this.episode?.steps) ? this.episode.steps : [];
  }

  _decisionSteps() {
    return this._steps()
      .map((step, idx) => ({ step, idx, stepIndex: getStepIndex(step, idx), ev: getStepEval(step) }))
      .filter((item) => isPlayerDecisionStep(item.step));
  }

  _branchableDecisionSteps() {
    if (!this.episode) return [];
    const steps = this._steps();
    const branchable = [];
    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      let alts = [];
      try {
        alts = getAlternativeActionsForStep(this.episode, idx);
      } catch {
        alts = [];
      }
      if (Array.isArray(alts) && alts.length > 0) {
        branchable.push({ step, idx, stepIndex: getStepIndex(step, idx), ev: getStepEval(step) });
      }
    }
    return branchable.length > 0 ? branchable : this._decisionSteps();
  }

  _mistakeStepIndices() {
    return this._steps()
      .map((step, idx) => ({ step, idx }))
      .filter((x) => isMistakeStep(x.step))
      .map((x) => x.idx);
  }

  _stopAutoPlay() {
    if (this.autoPlayTimer !== null) {
      clearInterval(this.autoPlayTimer);
      this.autoPlayTimer = null;
    }
  }

  _toggleAutoPlay() {
    if (this.autoPlayTimer !== null) {
      this._stopAutoPlay();
      this._announce('已暂停逐手回放');
      this._updateReplayView();
      return;
    }
    const steps = this._steps();
    if (steps.length <= 1) return;
    if (this.currentStepIndex >= steps.length - 1) {
      this.currentStepIndex = 0;
    }
    const intervalMs = prefersReducedMotion() ? 1400 : 900;
    this.autoPlayTimer = setInterval(() => {
      const total = this._steps().length;
      if (this.currentStepIndex >= total - 1) {
        this._stopAutoPlay();
        this._announce('已播放至终局');
        this._updateReplayView();
        return;
      }
      this.currentStepIndex++;
      this._updateReplayView();
    }, intervalMs);
    this._announce('开始逐手自动播放');
    this._updateReplayView();
  }

  _getStyleStateSafe() {
    if (this.getStyleState) {
      try {
        const st = this.getStyleState();
        if (st && typeof st === 'object') return st;
      } catch {
        // ignore
      }
    }
    try {
      return loadStyleState();
    } catch {
      return createDefaultStyleState();
    }
  }

  _resolveActiveProfile(modeOverride = null) {
    const st = this._getStyleStateSafe();
    const mode = modeOverride || this.activeStyleMode || st.mode || 'adaptive';
    try {
      return resolveStyleProfile(st, mode);
    } catch {
      return resolveStyleProfile(createDefaultStyleState(), 'balanced');
    }
  }

  _applyStyleLensToEpisode({ forceReEval = false } = {}) {
    if (!this.rawEpisode) {
      this.episode = null;
      this.report = null;
      return;
    }

    const profile = this.activeStyleProfile || this._resolveActiveProfile();
    const reEvalFn =
      typeof replayModule.reEvaluateEpisodeWithStyle === 'function'
        ? replayModule.reEvaluateEpisodeWithStyle
        : null;

    const epRecordedMode =
      this.rawEpisode?.evalSummary?.styleProfile?.mode ??
      this.rawEpisode?.styleProfile?.mode ??
      this.rawEpisode?.styleMode ??
      null;

    if (!reEvalFn || (!forceReEval && epRecordedMode && epRecordedMode === profile.mode && profile.mode !== 'adaptive')) {
      this.episode = this.rawEpisode;
      this.report = normalizeEpisodeReport(this.episode);
      return;
    }

    const w = profile.weights || {};
    const cacheKey = `${this.rawEpisode.id || 'ep'}:${profile.mode}:${w.speed ?? ''}-${w.bigHand ?? ''}-${w.safety ?? ''}`;
    if (this._styleReEvalCache.has(cacheKey)) {
      this.episode = this._styleReEvalCache.get(cacheKey);
      this.report = normalizeEpisodeReport(this.episode);
      return;
    }

    try {
      const updated = reEvalFn(this.rawEpisode, profile);
      if (updated && Array.isArray(updated.steps)) {
        this._styleReEvalCache.set(cacheKey, updated);
        this.episode = updated;
      } else {
        this.episode = this.rawEpisode;
      }
    } catch {
      this.episode = this.rawEpisode;
    }
    this.report = normalizeEpisodeReport(this.episode);
  }

  _switchStyleLens(mode) {
    if (!mode || !PLAYSTYLE_PRESETS[mode]) return;
    this.activeStyleMode = mode;
    if (this.onStyleModeChange) {
      try {
        this.onStyleModeChange(mode);
      } catch {
        // ignore external callback errors
      }
    }
    this.activeStyleProfile = this._resolveActiveProfile(mode);

    const prevAltKey = this.selectedAltKey;
    this._applyStyleLensToEpisode({ forceReEval: true });

    if (this.whatIfStepIndex !== null) {
      this._selectWhatIfStep(this.whatIfStepIndex);
      if (prevAltKey && this.whatIfAlts.some((a) => a.key === prevAltKey)) {
        this.selectedAltKey = prevAltKey;
      }
    }

    // 若当前在错题/残局盲测舞台且已作答，则按新牌风视角实时重判答案！
    if (this.activeQuiz && this.activeQuiz.chosenOption) {
      try {
        this.activeQuiz.evalResult = evaluateQuizChoice(
          this.activeQuiz,
          this.activeQuiz.chosenOption,
          this.activeStyleProfile
        );
      } catch {
        // 保持原有判分结果
      }
    }

    this._renderLensBarOnly();
    this._renderActivePanelOnly();
    this._announce(`已切换至「${this.activeStyleProfile.name}」评测视角，复盘数据已实时刷新`);
  }

  // ---------- 公开 API ----------

  openEpisode(episode, initialStepIndex = null, initialTab = 'overview') {
    this._stopAutoPlay();
    this._simRunId++;
    this.isSimulating = false;
    this.cfResult = null;
    this.cfError = null;
    this.historyConfirmClear = false;
    this.mistakesConfirmClear = false;

    this.rawEpisode = episode || null;
    this._styleReEvalCache.clear();
    const st = this._getStyleStateSafe();
    this.activeStyleMode = st.mode || 'adaptive';
    this.activeStyleProfile = this._resolveActiveProfile(this.activeStyleMode);
    this._applyStyleLensToEpisode({ forceReEval: false });

    const steps = this._steps();
    const maxIdx = Math.max(0, steps.length - 1);

    if (initialStepIndex !== null && initialStepIndex !== undefined) {
      // 既支持数组下标也支持 step.stepIndex 查找
      const byStepIndex = steps.findIndex((s, i) => getStepIndex(s, i) === initialStepIndex);
      this.currentStepIndex = byStepIndex >= 0 ? byStepIndex : clamp(Number(initialStepIndex) || 0, 0, maxIdx);
    } else {
      this.currentStepIndex = 0;
    }

    // 预选 What-If 步骤：优先用 initialStepIndex（若是可分叉玩家决策），否则取最严重失误或第一个可分叉决策步
    const decisions = this._branchableDecisionSteps();
    let defaultWhatIf = null;
    if (decisions.length > 0) {
      const curMatch = decisions.find((d) => d.idx === this.currentStepIndex);
      if (initialStepIndex !== null && curMatch) {
        defaultWhatIf = curMatch.idx;
      } else if (this.report?.keyMoments?.length > 0) {
        const kmIdx = this.report.keyMoments[0].stepIndex;
        const found = decisions.find((d) => d.idx === kmIdx || d.stepIndex === kmIdx);
        defaultWhatIf = found ? found.idx : decisions[0].idx;
      } else {
        defaultWhatIf = decisions[0].idx;
      }
    }
    this._selectWhatIfStep(defaultWhatIf);

    const validTabs = new Set(TABS.map((t) => t.id));
    this.activeTab = validTabs.has(initialTab) ? initialTab : 'overview';

    if (this.titleEl) {
      const seedTag = episode ? ` · ${formatSeedTag(episode)}` : '';
      this.titleEl.textContent = `牌局复盘与反事实推演室${seedTag}`;
    }

    this.cachedHistory = this._safeLoadHistory();
    this.cachedMistakes = this._safeLoadMistakes();
    this.curatedScenarios = this._safeLoadCuratedScenarios();
    this._renderFull();

    if (this.dialogEl && !this.dialogEl.open) {
      this.dialogEl.showModal();
    }
    this._announce(`已打开复盘室，当前位于${TABS.find((t) => t.id === this.activeTab)?.label || '总评'}视图`);
  }

  openHistory() {
    this._stopAutoPlay();
    this._simRunId++;
    this.isSimulating = false;
    this.historyConfirmClear = false;
    this.mistakesConfirmClear = false;
    this.activeTab = 'history';
    this.cachedHistory = this._safeLoadHistory();
    this.cachedMistakes = this._safeLoadMistakes();
    this.curatedScenarios = this._safeLoadCuratedScenarios();
    const st = this._getStyleStateSafe();
    this.activeStyleMode = st.mode || this.activeStyleMode || 'adaptive';
    this.activeStyleProfile = this._resolveActiveProfile(this.activeStyleMode);

    if (this.titleEl) {
      this.titleEl.textContent = '历史牌局档案 · 复盘与推演室';
    }

    this._renderFull();
    if (this.dialogEl && !this.dialogEl.open) {
      this.dialogEl.showModal();
    }
    this._announce(`已打开历史牌局档案，共 ${this.cachedHistory.length} 局记录`);
  }

  openDrillBank(fallbackEpisode = null) {
    this._stopAutoPlay();
    this._simRunId++;
    this.isSimulating = false;
    this.historyConfirmClear = false;
    this.mistakesConfirmClear = false;

    const st = this._getStyleStateSafe();
    this.activeStyleMode = st.mode || this.activeStyleMode || 'adaptive';
    this.activeStyleProfile = this._resolveActiveProfile(this.activeStyleMode);

    if (fallbackEpisode && !this.rawEpisode) {
      this.rawEpisode = fallbackEpisode;
      this._styleReEvalCache.clear();
      this._applyStyleLensToEpisode({ forceReEval: false });
      const decisions = this._branchableDecisionSteps();
      if (decisions.length > 0 && this.whatIfStepIndex === null) {
        this._selectWhatIfStep(decisions[0].idx);
      }
    }

    this.cachedHistory = this._safeLoadHistory();
    this.cachedMistakes = this._safeLoadMistakes();
    this.curatedScenarios = this._safeLoadCuratedScenarios();
    this.activeTab = 'drillbank';

    if (this.titleEl) {
      this.titleEl.textContent = '错题本与血战残局特训 · 复盘与推演室';
    }

    this._renderFull();
    if (this.dialogEl && !this.dialogEl.open) {
      this.dialogEl.showModal();
    }
    const unmastered = countUnmasteredMistakesSafe(this.cachedMistakes);
    this._announce(
      `已打开错题与残局特训，当前有 ${unmastered} 道待攻克错题与 ${this.curatedScenarios.length} 道精选残局`
    );
  }

  renderLiveDecisionBadge(targetEl, step, coachMode, onInspect) {
    if (!targetEl) return;

    if (coachMode === 'strict') {
      targetEl.innerHTML = `
        <span class="live-eval-pill rs-live-badge is-strict" aria-label="严苛实战模式，评测录制中，局终解锁复盘">
          <span class="rs-live-dot" aria-hidden="true"></span>
          <span>评测录制中 · 局终解锁复盘</span>
        </span>`;
      return;
    }

    const ev = getStepEval(step);
    if (!step || !ev) {
      targetEl.innerHTML = `
        <span class="live-eval-pill rs-live-badge is-strict" aria-label="教练实时评测就绪">
          <span class="rs-live-dot" aria-hidden="true"></span>
          <span>教练评测录制中</span>
        </span>`;
      return;
    }

    const score = clamp(Math.round(toNum(ev.score ?? ev.decisionScore, 80)), 0, 100);
    const grade = ev.grade ?? scoreToGrade(score);
    const qualityLabel = ev.gradeLabel ?? ev.qualityLabel ?? gradeToQualityLabel(grade, score);
    const tone = scoreTone(score);
    const pillTone =
      score >= 88 ? 'is-great' : score >= 78 ? 'is-good' : score >= 65 ? 'is-inaccuracy' : 'is-mistake';
    const stepIdx = getStepIndex(step, 0);

    const headline =
      score >= 80
        ? `上步评测：${qualityLabel}`
        : score >= 65
          ? `上步缓手：${qualityLabel}`
          : `上步失误：${qualityLabel}`;
    const ctaText = score >= 80 ? '查看剖析' : '点击看复盘';

    targetEl.innerHTML = '';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `live-eval-pill rs-live-badge is-interactive ${pillTone} is-${tone}`;
    btn.setAttribute('aria-label', `${headline} ${score}分（${grade}），${ctaText}`);
    btn.innerHTML = `
      <span class="live-eval-grade">${escapeHtml(grade)}</span>
      <span>${escapeHtml(headline)}</span>
      <span class="live-eval-score">${score}分</span>
      <span class="live-eval-cta">${escapeHtml(ctaText)}</span>`;
    btn.addEventListener('click', () => {
      if (typeof onInspect === 'function') onInspect(stepIdx);
    });
    targetEl.appendChild(btn);
  }

  // ---------- 内部交互逻辑 ----------

  _safeLoadHistory() {
    try {
      const list = loadEpisodeHistory();
      if (!Array.isArray(list)) return [];
      return [...list].sort((a, b) => {
        const ta = new Date(a?.endedAt ?? a?.createdAt ?? a?.timestamp ?? 0).getTime() || 0;
        const tb = new Date(b?.endedAt ?? b?.createdAt ?? b?.timestamp ?? 0).getTime() || 0;
        return tb - ta;
      });
    } catch {
      return [];
    }
  }

  _safeLoadMistakes() {
    try {
      const list = loadMistakes();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  _safeLoadCuratedScenarios() {
    if (this.curatedScenarios.length > 0) return this.curatedScenarios;
    try {
      const list = getCuratedScenarios();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  _resolveEpisodeForMistake(mistake) {
    if (!mistake || !isRedoableMistakeSafe(mistake)) return null;
    const hist = this.cachedHistory.length > 0 ? this.cachedHistory : this._safeLoadHistory();
    const matched = hist.find((item) => {
      const ep = item?.episode ?? item;
      return ep && ep.id === mistake.episodeId && ep.steps?.[mistake.stepIndex]?.beforeSnapshot;
    });
    if (matched) {
      return { episode: matched.episode ?? matched, stepIndex: mistake.stepIndex };
    }
    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    return { episode: buildSyntheticEpisodeFromMistake(mistake, activeProfile), stepIndex: 0 };
  }

  _startMistakeQuiz(mistakeId) {
    const mistakes = this._safeLoadMistakes();
    this.cachedMistakes = mistakes;
    const m = mistakes.find((item) => item.id === mistakeId);
    if (!m || !m.beforeSnapshot) return;

    const resolved = this._resolveEpisodeForMistake(m);
    if (!resolved) return;

    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    let rawAlts = [];
    try {
      rawAlts = getAlternativeActionsForStep(resolved.episode, resolved.stepIndex, activeProfile);
    } catch {
      rawAlts = [];
    }
    const options = sortOptionsForBlindQuiz(normalizeAlternativesResult(rawAlts, null), m.type);

    const turnText = m.turnNumber > 0 ? `第 ${m.turnNumber} 巡` : '开局阶段';
    const prompt = `错题回炉（${m.seedStr || '历史实战'} · ${turnText}）：原实战你曾在这里出现失误，现在隐藏对手暗牌与提示重新审视局面——这一手你会怎么打？`;

    this.activeQuiz = {
      source: 'mistake',
      id: m.id,
      title: m.title,
      category: DRILL_TYPE_LABELS[m.type] || '错题重考',
      difficulty: m.mastered ? '巩固' : '错题重考',
      questionPrompt: prompt,
      stepType: m.type,
      turnNumber: m.turnNumber || 1,
      beforeSnapshot: m.beforeSnapshot,
      episode: resolved.episode,
      stepIndex: resolved.stepIndex,
      mistakeRecord: m,
      godMode: false,
      options,
      chosenKey: null,
      chosenOption: null,
      evalResult: null,
      recordedRedo: null,
      hasRecordedBlindAttempt: false,
    };

    this._renderActivePanelOnly();
    this._announce(`已开始盲测重考：${m.title}`);
  }

  _startCuratedQuiz(scenarioId) {
    const scenarios = this._safeLoadCuratedScenarios();
    const s = scenarios.find((item) => item.id === scenarioId);
    if (!s || !s.episode) return;

    const stepIdx = toNum(s.stepIndex, 0);
    const step = s.episode.steps?.[stepIdx];
    const before = step?.beforeSnapshot;
    if (!before) return;

    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    let rawAlts = [];
    try {
      rawAlts = getAlternativeActionsForStep(s.episode, stepIdx, activeProfile);
    } catch {
      rawAlts = [];
    }
    const options = sortOptionsForBlindQuiz(normalizeAlternativesResult(rawAlts, null), s.type);

    this.activeQuiz = {
      source: 'curated',
      id: s.id,
      title: s.title,
      category: s.category || DRILL_TYPE_LABELS[s.type] || '精选残局',
      difficulty: s.difficulty || '实战',
      questionPrompt: s.questionPrompt || s.description || '请根据当前局面做出你的实战选择：',
      stepType: s.type || step?.type || 'DISCARD',
      turnNumber: step?.turnNumber || 1,
      beforeSnapshot: before,
      episode: s.episode,
      stepIndex: stepIdx,
      mistakeRecord: null,
      godMode: false,
      options,
      chosenKey: null,
      chosenOption: null,
      evalResult: null,
      recordedRedo: null,
      hasRecordedBlindAttempt: false,
    };

    this._renderActivePanelOnly();
    this._announce(`已进入经典残局盲测：${s.title}`);
  }

  _submitQuizAnswer(optionKey) {
    const quiz = this.activeQuiz;
    if (!quiz || !optionKey) return;
    const option = quiz.options.find((o) => o.key === optionKey);
    if (!option) return;

    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    const evalRes = evaluateQuizChoice(quiz, option, activeProfile);
    if (!evalRes) return;

    quiz.chosenKey = option.key;
    quiz.chosenOption = option;
    quiz.evalResult = evalRes;

    const score = clamp(Math.round(toNum(evalRes.score, 0)), 0, 100);
    const passed = score >= 80;

    // 仅在本次盲测首次作答时写入错题本掌握度；揭晓答案后的切换试评不重复刷 attempts / mastery
    if (quiz.source === 'mistake' && quiz.mistakeRecord && !quiz.hasRecordedBlindAttempt) {
      quiz.hasRecordedBlindAttempt = true;
      try {
        quiz.recordedRedo = recordMistakeRedoResult(quiz.mistakeRecord.id, {
          passed,
          chosenLabel: cleanQuizOptionLabel(option),
          score,
          grade: evalRes.grade || scoreToGrade(score),
        });
      } catch {
        quiz.recordedRedo = null;
      }
      this.cachedMistakes = this._safeLoadMistakes();
      const updatedRec = this.cachedMistakes.find((m) => m.id === quiz.mistakeRecord.id);
      if (updatedRec) quiz.mistakeRecord = updatedRec;
      this._syncDrillTabBadge();
    }

    this._renderActivePanelOnly();
    this._announce(
      `盲测作答完成：${cleanQuizOptionLabel(option)}，得分 ${score} 分（${evalRes.grade || scoreToGrade(score)}），${passed ? '通过' : '未达标'}`
    );
  }

  _syncDrillTabBadge() {
    if (!this.rootEl) return;
    const tabBtn = this.rootEl.querySelector('#rs-tab-drillbank');
    if (!tabBtn) return;
    const unmastered = countUnmasteredMistakesSafe(this.cachedMistakes);
    const existing = tabBtn.querySelector('.rs-tab-count');
    if (unmastered > 0) {
      if (existing) {
        existing.textContent = String(unmastered);
      } else {
        const span = document.createElement('span');
        span.className = 'rs-tab-count is-alert';
        span.textContent = String(unmastered);
        tabBtn.appendChild(span);
      }
    } else if (existing) {
      existing.remove();
    }
  }

  _switchTab(tabId, { focusTab = false } = {}) {
    if (!TABS.some((t) => t.id === tabId)) return;
    if (this.activeTab === 'replay' && tabId !== 'replay') {
      this._stopAutoPlay();
    }
    if (this.activeTab !== tabId) {
      this._simRunId++;
      this.isSimulating = false;
      this.simProgress = null;
    }
    this.activeTab = tabId;
    if (tabId === 'history') {
      this.cachedHistory = this._safeLoadHistory();
    } else if (tabId === 'drillbank') {
      this.cachedMistakes = this._safeLoadMistakes();
      this.curatedScenarios = this._safeLoadCuratedScenarios();
    }
    this._syncTabsDom(focusTab);
    this._renderActivePanelOnly();
    const tabMeta = TABS.find((t) => t.id === tabId);
    if (tabMeta) this._announce(`已切换至${tabMeta.label}`);
  }

  _syncTabsDom(focusTab = false) {
    if (!this.rootEl) return;
    const tabButtons = this.rootEl.querySelectorAll('[role="tab"]');
    for (const btn of tabButtons) {
      const selected = btn.dataset.tab === this.activeTab;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
      if (selected) {
        btn.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        if (focusTab) btn.focus();
      }
    }
    const panels = this.rootEl.querySelectorAll('[role="tabpanel"]');
    for (const panel of panels) {
      const active = panel.dataset.panel === this.activeTab;
      panel.hidden = !active;
    }
  }

  _selectWhatIfStep(arrayIndex) {
    this._simRunId++;
    this.isSimulating = false;
    this.simProgress = null;
    this.cfResult = null;
    this.cfError = null;
    this.cfBranchView = 'alt';
    this.cfTimelineIdx = 0;

    if (arrayIndex === null || arrayIndex === undefined || !this.episode) {
      this.whatIfStepIndex = null;
      this.whatIfAlts = [];
      this.selectedAltKey = null;
      return;
    }

    const steps = this._steps();
    const clamped = clamp(arrayIndex, 0, Math.max(0, steps.length - 1));
    this.whatIfStepIndex = clamped;
    const step = steps[clamped];

    let rawAlts = [];
    try {
      rawAlts = getAlternativeActionsForStep(this.episode, clamped, this.activeStyleProfile);
    } catch {
      rawAlts = [];
    }
    this.whatIfAlts = normalizeAlternativesResult(rawAlts, getStepEval(step));

    // 默认预选非实际选择中最优（或第一个）替代方案，方便一键推演
    const bestAlt =
      this.whatIfAlts.find((a) => !a.isActual && a.isBest) ??
      this.whatIfAlts.find((a) => !a.isActual) ??
      this.whatIfAlts[0] ??
      null;
    this.selectedAltKey = bestAlt ? bestAlt.key : null;
  }

  _getSelectedAlt() {
    return this.whatIfAlts.find((a) => a.key === this.selectedAltKey) ?? null;
  }

  async _runWhatIfSimulation({ altStyleMode = null } = {}) {
    if (!this.episode || this.whatIfStepIndex === null) return;
    const selected = this._getSelectedAlt();
    if (!selected) return;

    const runId = ++this._simRunId;
    this.isSimulating = true;
    this.cfResult = null;
    this.cfError = null;
    this.cfBranchView = 'alt';
    this.cfTimelineIdx = 0;
    this.simProgress = { done: 0, total: this.mcCount };
    this._renderActivePanelOnly();
    this._announce(`开始推演平行宇宙，共 ${this.mcCount} 局蒙特卡洛采样`);

    const onProgress = (a, b) => {
      if (runId !== this._simRunId) return;
      let done = this.simProgress?.done ?? 0;
      let total = this.mcCount;
      if (typeof a === 'object' && a !== null) {
        done = toNum(a.completed ?? a.done ?? a.current, done);
        total = toNum(a.total ?? a.count, total);
      } else {
        done = toNum(a, done);
        total = toNum(b, total);
      }
      this.simProgress = { done: clamp(done, 0, total), total: Math.max(1, total) };
      this._updateSimProgressDom();
    };

    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    const altProfile =
      altStyleMode && PLAYSTYLE_PRESETS[altStyleMode]
        ? this._resolveActiveProfile(altStyleMode)
        : activeProfile;

    try {
      const rawRes = await runCounterfactual(this.episode, this.whatIfStepIndex, selected.rawAction, {
        monteCarloRuns: this.mcCount,
        rollouts: this.mcCount,
        mcCount: this.mcCount,
        styleProfile: activeProfile,
        altStyleProfile: altProfile,
        onProgress,
      });
      if (runId !== this._simRunId) return;
      this.isSimulating = false;
      this.simProgress = { done: this.mcCount, total: this.mcCount };
      this.cfResult = normalizeCounterfactualResult(rawRes);
      this._renderActivePanelOnly();
      this._announce(`平行宇宙推演完成：${this.cfResult?.verdictTitle || '结果已就绪'}`);
    } catch (err) {
      if (runId !== this._simRunId) return;
      this.isSimulating = false;
      this.cfError = err?.message || '推演过程发生异常，请重试。';
      this._renderActivePanelOnly();
      this._announce('平行宇宙推演失败');
    }
  }

  _updateSimProgressDom() {
    if (!this.rootEl || !this.simProgress) return;
    const bar = this.rootEl.querySelector('[data-role="cf-progress-bar"]');
    const fill = this.rootEl.querySelector('[data-role="cf-progress-fill"]');
    const text = this.rootEl.querySelector('[data-role="cf-progress-text"]');
    const { done, total } = this.simProgress;
    const pct = clamp(Math.round((done / Math.max(1, total)) * 100), 0, 100);
    if (bar) {
      bar.setAttribute('aria-valuemax', String(total));
      bar.setAttribute('aria-valuenow', String(done));
    }
    if (fill) fill.style.width = `${pct}%`;
    if (text) text.textContent = `正在推演第 ${done} / ${total} 个未知牌池…（${pct}%）`;
  }

  _canForkStep(episode, step) {
    if (!episode || !step) return false;
    if (episode.snapshotsTrimmed) return false;
    return Boolean(step.beforeSnapshot);
  }

  _forkDisabledReason(episode, step) {
    if (episode?.snapshotsTrimmed || !step?.beforeSnapshot) {
      return '该历史旧局快照已压缩归档，无法分叉接管';
    }
    return '';
  }

  _triggerFork(arrayStepIdx, altAction = null) {
    if (!this.episode) return;
    const step = this._steps()[arrayStepIdx];
    if (!this._canForkStep(this.episode, step)) {
      this._announce('该历史旧局快照已压缩归档，无法分叉接管');
      return;
    }
    this._stopAutoPlay();
    this._simRunId++;
    this.isSimulating = false;
    if (this.dialogEl?.open) {
      this.dialogEl.close();
    }
    this._announce(altAction ? '已按替代打法接管牌桌重打' : '已从该手原位接管牌桌重打');
    this.onForkToLive?.(this.episode, arrayStepIdx, altAction);
  }

  _handleAction(action, el) {
    const steps = this._steps();
    const maxIdx = Math.max(0, steps.length - 1);

    switch (action) {
      case 'switch-style-lens': {
        const mode = el.dataset.styleMode;
        if (mode) this._switchStyleLens(mode);
        break;
      }

      case 'whatif-cross-style': {
        const targetStep = Number(el.dataset.step);
        const altKey = el.dataset.altKey || null;
        const altStyleMode = el.dataset.altStyleMode || null;
        const fromQuiz = el.dataset.fromQuiz === '1';
        if (fromQuiz && this.activeQuiz?.episode) {
          this.openEpisode(this.activeQuiz.episode, this.activeQuiz.stepIndex, 'whatif');
          if (altKey && this.whatIfAlts.some((a) => a.key === altKey)) {
            this.selectedAltKey = altKey;
          }
          const pickedQuiz = this._getSelectedAlt();
          if (pickedQuiz && !pickedQuiz.isActual) {
            this._runWhatIfSimulation({ altStyleMode });
          }
          break;
        }
        const idx = clamp(Number.isFinite(targetStep) ? targetStep : this.currentStepIndex, 0, maxIdx);
        this.currentStepIndex = idx;
        this._selectWhatIfStep(idx);
        if (altKey && this.whatIfAlts.some((a) => a.key === altKey)) {
          this.selectedAltKey = altKey;
        }
        this._switchTab('whatif');
        const picked = this._getSelectedAlt();
        if (picked && !picked.isActual) {
          this._runWhatIfSimulation({ altStyleMode });
        }
        break;
      }

      case 'goto-overview':
        this._switchTab('overview');
        break;

      case 'goto-history':
        this._switchTab('history');
        break;

      case 'goto-replay':
        this._switchTab('replay');
        break;

      case 'goto-whatif':
        this._switchTab('whatif');
        break;

      case 'goto-drillbank':
        this._switchTab('drillbank');
        break;

      case 'close-dialog':
        if (this.dialogEl?.open) this.dialogEl.close();
        break;

      case 'set-spark-target':
        this.sparkClickTarget = el.dataset.target === 'whatif' ? 'whatif' : 'replay';
        this._renderActivePanelOnly();
        break;

      case 'spark-jump':
      case 'jump-replay': {
        const targetStep = Number(el.dataset.step);
        const byStepIndex = steps.findIndex((s, i) => getStepIndex(s, i) === targetStep);
        const idx = byStepIndex >= 0 ? byStepIndex : clamp(targetStep || 0, 0, maxIdx);
        this.currentStepIndex = idx;
        const destTab = action === 'spark-jump' ? this.sparkClickTarget : 'replay';
        if (destTab === 'whatif') {
          this._selectWhatIfStep(idx);
          this._switchTab('whatif');
        } else {
          this._switchTab('replay');
        }
        break;
      }

      case 'jump-whatif': {
        const targetStep = Number(el.dataset.step);
        const byStepIndex = steps.findIndex((s, i) => getStepIndex(s, i) === targetStep);
        const idx = byStepIndex >= 0 ? byStepIndex : clamp(targetStep || 0, 0, maxIdx);
        this.currentStepIndex = idx;
        this._selectWhatIfStep(idx);
        this._switchTab('whatif');
        break;
      }

      case 'replay-first':
        this._stopAutoPlay();
        this.currentStepIndex = 0;
        this._updateReplayView();
        break;

      case 'replay-prev':
        this._stopAutoPlay();
        this.currentStepIndex = Math.max(0, this.currentStepIndex - 1);
        this._updateReplayView();
        break;

      case 'replay-next':
        this._stopAutoPlay();
        this.currentStepIndex = Math.min(maxIdx, this.currentStepIndex + 1);
        this._updateReplayView();
        break;

      case 'replay-last':
        this._stopAutoPlay();
        this.currentStepIndex = maxIdx;
        this._updateReplayView();
        break;

      case 'replay-play':
        this._toggleAutoPlay();
        break;

      case 'replay-prev-mistake': {
        this._stopAutoPlay();
        const prev = [...this._mistakeStepIndices()].reverse().find((i) => i < this.currentStepIndex);
        if (prev !== undefined) {
          this.currentStepIndex = prev;
          this._updateReplayView();
          this._announce(`已定位至上一失误：第 ${prev + 1} 步`);
        }
        break;
      }

      case 'replay-next-mistake': {
        this._stopAutoPlay();
        const next = this._mistakeStepIndices().find((i) => i > this.currentStepIndex);
        if (next !== undefined) {
          this.currentStepIndex = next;
          this._updateReplayView();
          this._announce(`已定位至下一失误：第 ${next + 1} 步`);
        }
        break;
      }

      case 'replay-toggle-god':
        this.godMode = !this.godMode;
        this._updateReplayView();
        this._announce(this.godMode ? '已切换为上帝视角，显示四家暗牌' : '已切换为实战视角，隐藏对手暗牌');
        break;

      case 'replay-tick': {
        this._stopAutoPlay();
        const idx = clamp(Number(el.dataset.idx) || 0, 0, maxIdx);
        this.currentStepIndex = idx;
        this._updateReplayView();
        break;
      }

      case 'replay-nearest-decision': {
        const decisions = this._decisionSteps();
        if (decisions.length === 0) break;
        const nearest = decisions.reduce((best, cur) =>
          Math.abs(cur.idx - this.currentStepIndex) < Math.abs(best.idx - this.currentStepIndex) ? cur : best
        );
        this.currentStepIndex = nearest.idx;
        this._updateReplayView();
        break;
      }

      case 'fork-current':
        this._triggerFork(this.currentStepIndex, null);
        break;

      case 'whatif-pick-alt':
        if (el.dataset.key) {
          this._simRunId++;
          this.isSimulating = false;
          this.simProgress = null;
          this.selectedAltKey = el.dataset.key;
          this.cfResult = null;
          this.cfError = null;
          this._renderActivePanelOnly();
        }
        break;

      case 'whatif-set-mc': {
        const n = Number(el.dataset.count);
        if (Number.isFinite(n) && n > 0) {
          this._simRunId++;
          this.isSimulating = false;
          this.simProgress = null;
          this.cfResult = null;
          this.cfError = null;
          this.mcCount = n;
          this._renderActivePanelOnly();
        }
        break;
      }

      case 'whatif-run':
        this._runWhatIfSimulation();
        break;

      case 'cf-branch-switch':
        this.cfBranchView = el.dataset.branch === 'actual' ? 'actual' : 'alt';
        this.cfTimelineIdx = 0;
        this._renderActivePanelOnly();
        break;

      case 'cf-tl-prev':
        this.cfTimelineIdx = Math.max(0, this.cfTimelineIdx - 1);
        this._renderActivePanelOnly();
        break;

      case 'cf-tl-next': {
        const tl = this._activeCfTimeline();
        this.cfTimelineIdx = Math.min(Math.max(0, tl.length - 1), this.cfTimelineIdx + 1);
        this._renderActivePanelOnly();
        break;
      }

      case 'cf-tl-jump': {
        const tl = this._activeCfTimeline();
        this.cfTimelineIdx = clamp(Number(el.dataset.idx) || 0, 0, Math.max(0, tl.length - 1));
        this._renderActivePanelOnly();
        break;
      }

      case 'fork-whatif-alt': {
        const alt = this._getSelectedAlt();
        if (this.whatIfStepIndex !== null) {
          this._triggerFork(this.whatIfStepIndex, alt ? alt.rawAction : null);
        }
        break;
      }

      case 'fork-whatif-orig':
        if (this.whatIfStepIndex !== null) {
          this._triggerFork(this.whatIfStepIndex, null);
        }
        break;

      case 'history-open': {
        const idx = Number(el.dataset.idx);
        const tab = el.dataset.tab || 'overview';
        const item = this.cachedHistory[idx];
        const ep = item?.episode ?? item;
        if (ep) this.openEpisode(ep, null, tab);
        break;
      }

      case 'history-ask-clear':
        this.historyConfirmClear = true;
        this._renderActivePanelOnly();
        break;

      case 'history-cancel-clear':
        this.historyConfirmClear = false;
        this._renderActivePanelOnly();
        break;

      case 'history-confirm-clear':
        try {
          clearEpisodeHistory();
        } catch {
          // ignore
        }
        this.historyConfirmClear = false;
        this.cachedHistory = this._safeLoadHistory();
        this._renderFull();
        this._announce('已清空历史牌局档案');
        break;

      // Tab 5: 错题本与残局特训事件
      case 'drill-start-mistake':
        if (el.dataset.mistakeId) this._startMistakeQuiz(el.dataset.mistakeId);
        break;

      case 'drill-mistake-whatif': {
        const m = this.cachedMistakes.find((item) => item.id === el.dataset.mistakeId);
        const resolved = this._resolveEpisodeForMistake(m);
        if (resolved) this.openEpisode(resolved.episode, resolved.stepIndex, 'whatif');
        break;
      }

      case 'drill-ask-clear-mistakes':
        this.mistakesConfirmClear = true;
        this._renderActivePanelOnly();
        break;

      case 'drill-cancel-clear-mistakes':
        this.mistakesConfirmClear = false;
        this._renderActivePanelOnly();
        break;

      case 'drill-confirm-clear-mistakes':
        try {
          clearMistakes();
        } catch {
          // ignore
        }
        this.mistakesConfirmClear = false;
        if (this.activeQuiz?.source === 'mistake') this.activeQuiz = null;
        this.cachedMistakes = this._safeLoadMistakes();
        this._renderFull();
        this._announce('已清空个人错题牌谱本');
        break;

      case 'drill-start-curated':
        if (el.dataset.scenarioId) this._startCuratedQuiz(el.dataset.scenarioId);
        break;

      case 'drill-curated-whatif': {
        const s = this._safeLoadCuratedScenarios().find((item) => item.id === el.dataset.scenarioId);
        if (s?.episode) this.openEpisode(s.episode, toNum(s.stepIndex, 0), 'whatif');
        break;
      }

      case 'drill-curated-fork': {
        const s = this._safeLoadCuratedScenarios().find((item) => item.id === el.dataset.scenarioId);
        if (s?.episode) {
          this._stopAutoPlay();
          this._simRunId++;
          this.isSimulating = false;
          if (this.dialogEl?.open) this.dialogEl.close();
          this._announce(`已将残局「${s.title}」搬上主牌桌亲打`);
          this.onForkToLive?.(s.episode, toNum(s.stepIndex, 0), null);
        }
        break;
      }

      case 'quiz-pick-option':
        if (el.dataset.key) this._submitQuizAnswer(el.dataset.key);
        break;

      case 'quiz-toggle-god':
        if (this.activeQuiz) {
          this.activeQuiz.godMode = !this.activeQuiz.godMode;
          this._renderActivePanelOnly();
          this._announce(this.activeQuiz.godMode ? '测验牌桌已开启上帝视角' : '测验牌桌已切回盲测实战视角');
        }
        break;

      case 'quiz-reset-answer':
        if (this.activeQuiz) {
          this.activeQuiz.chosenKey = null;
          this.activeQuiz.chosenOption = null;
          this.activeQuiz.evalResult = null;
          this._renderActivePanelOnly();
          this._announce('已重置当前题目，可重新盲测作答');
        }
        break;

      case 'quiz-close':
        this.activeQuiz = null;
        this._renderActivePanelOnly();
        break;

      case 'quiz-goto-whatif': {
        const quiz = this.activeQuiz;
        if (!quiz?.episode) break;
        const chosenKey = quiz.chosenKey;
        this.openEpisode(quiz.episode, quiz.stepIndex, 'whatif');
        if (chosenKey && this.whatIfAlts.some((a) => a.key === chosenKey && !a.isActual)) {
          this.selectedAltKey = chosenKey;
          this._renderActivePanelOnly();
        }
        break;
      }

      case 'quiz-fork-chosen':
      case 'quiz-fork-orig': {
        const quiz = this.activeQuiz;
        if (!quiz?.episode) break;
        const altAction =
          action === 'quiz-fork-chosen' && quiz.chosenOption ? quiz.chosenOption.rawAction : null;
        this._stopAutoPlay();
        this._simRunId++;
        this.isSimulating = false;
        if (this.dialogEl?.open) this.dialogEl.close();
        this._announce(
          altAction ? `已按「${cleanQuizOptionLabel(quiz.chosenOption)}」搬上主牌桌亲打` : `已将「${quiz.title}」原位搬上主牌桌亲打`
        );
        this.onForkToLive?.(quiz.episode, quiz.stepIndex, altAction);
        break;
      }

      default:
        break;
    }
  }

  _activeCfTimeline() {
    if (!this.cfResult) return [];
    const side =
      this.cfBranchView === 'actual' ? this.cfResult.sameWall.actual : this.cfResult.sameWall.alt;
    return Array.isArray(side?.timeline) ? side.timeline : [];
  }

  // ---------- 视图渲染 ----------

  _renderLensBarHtml() {
    const styleState = this._getStyleStateSafe();
    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    const adaptiveProfile = resolveStyleProfile(styleState, 'adaptive');
    const sampleCount = toNum(styleState?.habits?.sampleCount, 0);
    const confidence = clamp(Math.round(toNum(adaptiveProfile?.habitConfidence, 0)), 0, 100);

    const buttons = [...LENS_MODES];
    if (this.activeStyleMode === 'custom' || styleState.mode === 'custom') {
      buttons.push({ id: 'custom', label: '自定义', icon: '⚙' });
    }

    const personaText =
      sampleCount >= 3
        ? `当前已学习牌风：<strong>${escapeHtml(adaptiveProfile.personaLabel)}</strong> · 置信度 ${confidence}%`
        : sampleCount > 0
          ? `当前已学习牌风：<strong>观察中</strong>（${sampleCount}/3 样本 · 置信度 ${confidence}%）`
          : `当前已学习牌风：<strong>自适应观察中</strong>（待积累分岔样本）`;

    return `
      <div class="rs-lens-left">
        <span class="rs-lens-label">评测牌风视角</span>
        <div class="rs-lens-group" role="group" aria-label="切换评测牌风视角">
          ${buttons
            .map((b) => {
              const isActive = activeProfile.mode === b.id;
              return `<button
                type="button"
                class="rs-lens-btn${isActive ? ' is-active' : ''}"
                data-action="switch-style-lens"
                data-style-mode="${b.id}"
                aria-pressed="${isActive ? 'true' : 'false'}"
                title="${escapeHtml(PLAYSTYLE_PRESETS[b.id]?.tagline || b.label)}"
              >${b.icon} ${escapeHtml(b.label)}</button>`;
            })
            .join('')}
        </div>
      </div>
      <div class="rs-persona-badge" title="${escapeHtml(adaptiveProfile.tagline || '')}">
        <span>${personaText}</span>
      </div>`;
  }

  _renderLensBarOnly() {
    if (!this.rootEl) return;
    const barEl = this.rootEl.querySelector('[data-role="lens-bar"]');
    if (barEl) barEl.innerHTML = this._renderLensBarHtml();
  }

  _renderFull() {
    if (!this.rootEl) return;
    const historyCount = this.cachedHistory.length;
    const unmasteredCount = countUnmasteredMistakesSafe(this.cachedMistakes);

    this.rootEl.innerHTML = `
      <div class="rs-lens-bar" data-role="lens-bar" aria-label="评测牌风视角与学习状态">
        ${this._renderLensBarHtml()}
      </div>
      <div class="rs-tablist" role="tablist" aria-label="牌局复盘分析视图">
        ${TABS.map((t) => {
          const selected = t.id === this.activeTab;
          const badge =
            t.id === 'history'
              ? `<span class="rs-tab-count">${historyCount}</span>`
              : t.id === 'drillbank' && unmasteredCount > 0
                ? `<span class="rs-tab-count is-alert" title="待攻克错题数">${unmasteredCount}</span>`
                : '';
          return `<button
            type="button"
            class="rs-tab"
            role="tab"
            id="rs-tab-${t.id}"
            data-tab="${t.id}"
            aria-selected="${selected ? 'true' : 'false'}"
            tabindex="${selected ? '0' : '-1'}"
          ><span class="rs-tab-full">${escapeHtml(t.label)}</span><span class="rs-tab-short">${escapeHtml(t.shortLabel)}</span>${badge}</button>`;
        }).join('')}
      </div>
      <div class="rs-panels">
        ${TABS.map(
          (t) => `
          <div
            class="rs-panel"
            role="tabpanel"
            id="rs-panel-${t.id}"
            data-panel="${t.id}"
            aria-labelledby="rs-tab-${t.id}"
            ${t.id === this.activeTab ? '' : 'hidden'}
          >
            <div class="rs-panel-inner" data-panel-body="${t.id}"></div>
          </div>`
        ).join('')}
      </div>
    `;

    this._renderActivePanelOnly();
    this._attachTablistScrollHint();
  }

  _attachTablistScrollHint() {
    if (typeof window === 'undefined' || !this.rootEl) return;
    if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('animation-timeline', 'scroll()')) {
      return;
    }
    if (typeof IntersectionObserver === 'undefined') return;
    if (this._tablistObserver) {
      this._tablistObserver.disconnect();
      this._tablistObserver = null;
    }
    const tablist = this.rootEl.querySelector('.rs-tablist');
    if (!tablist) return;
    const first = tablist.firstElementChild;
    const last = tablist.lastElementChild;
    if (!first || !last) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, intersectionRatio } of entries) {
          tablist.classList.toggle(target === first ? 'more-start' : 'more-end', intersectionRatio < 1);
        }
      },
      { root: tablist, threshold: 1, rootMargin: '1px' },
    );
    observer.observe(first);
    observer.observe(last);
    this._tablistObserver = observer;
  }

  _captureFocusToken(container) {
    if (typeof document === 'undefined' || !container) return null;
    const active = document.activeElement;
    if (!active || active === document.body) return null;
    if (typeof container.contains === 'function' && !container.contains(active)) return null;
    return {
      id: active.id || '',
      action: active.dataset?.action || '',
      key: active.dataset?.key || '',
      step: active.dataset?.step || '',
      styleMode: active.dataset?.styleMode || '',
      count: active.dataset?.count || '',
      branch: active.dataset?.branch || '',
      mistakeId: active.dataset?.mistakeId || '',
      scenarioId: active.dataset?.scenarioId || '',
    };
  }

  _restoreFocusToken(container, token) {
    if (!container || !token || typeof container.querySelector !== 'function') return;
    let target = null;
    if (token.id) {
      target = container.querySelector(`#${token.id}`);
    }
    if (!target && token.action) {
      const attrs = [`[data-action="${token.action}"]`];
      if (token.key) attrs.push(`[data-key="${token.key.replaceAll('"', '\\"')}"]`);
      else if (token.styleMode) attrs.push(`[data-style-mode="${token.styleMode}"]`);
      else if (token.count) attrs.push(`[data-count="${token.count}"]`);
      else if (token.branch) attrs.push(`[data-branch="${token.branch}"]`);
      else if (token.mistakeId) attrs.push(`[data-mistake-id="${token.mistakeId.replaceAll('"', '\\"')}"]`);
      else if (token.scenarioId) attrs.push(`[data-scenario-id="${token.scenarioId.replaceAll('"', '\\"')}"]`);
      else if (token.step) attrs.push(`[data-step="${token.step}"]`);
      try {
        target = container.querySelector(attrs.join(''));
      } catch {
        target = null;
      }
      if (!target) {
        try {
          target = container.querySelector(`[data-action="${token.action}"]`);
        } catch {
          target = null;
        }
      }
    }
    if (target && !target.disabled && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }

  _renderActivePanelOnly() {
    if (!this.rootEl) return;
    const bodyEl = this.rootEl.querySelector(`[data-panel-body="${this.activeTab}"]`);
    if (!bodyEl) return;

    const focusToken = this._captureFocusToken(bodyEl);

    if (this.activeTab === 'overview') {
      bodyEl.innerHTML = this._renderOverviewTab();
    } else if (this.activeTab === 'replay') {
      bodyEl.innerHTML = this._renderReplayTab();
    } else if (this.activeTab === 'whatif') {
      bodyEl.innerHTML = this._renderWhatIfTab();
    } else if (this.activeTab === 'history') {
      bodyEl.innerHTML = this._renderHistoryTab();
    } else if (this.activeTab === 'drillbank') {
      bodyEl.innerHTML = this._renderDrillBankTab();
    }

    this._restoreFocusToken(bodyEl, focusToken);
  }

  // ---------- Tab 1: 总评与雷达 ----------

  _renderOverviewTab() {
    if (!this.episode || !this.report) {
      const hasHistory = this.cachedHistory.length > 0;
      return `
        <div class="rs-card" style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px;padding:28px 20px;">
          <span class="rs-pill is-gold">欢迎来到牌感复盘与反事实推演室</span>
          <h2 class="rs-card-title" style="font-size:17px;">尚未加载牌局档案 — 两种方式立刻开练</h2>
          <p class="rs-muted" style="margin:0;max-width:540px;">
            打完任意一局血战（或开局速练）后，系统会自动生成五维牌感雷达、逐手评分轨迹与同牌山平行宇宙复盘。你也可以现在直接挑战 6 道精选四川血战经典残局热身！
          </p>
          <div class="rs-btn-row" style="justify-content:center;margin-top:4px;">
            <button type="button" class="gold-btn" data-action="goto-drillbank">去做 6 道精选残局热身</button>
            ${hasHistory ? '<button type="button" class="ghost-btn" data-action="goto-history">浏览历史牌局档案</button>' : ''}
            <button type="button" class="ghost-btn" data-action="close-dialog">返回牌桌开一局</button>
          </div>
        </div>`;
    }

    const r = this.report;
    const seedTag = formatSeedTag(this.episode);
    const modeLabel = formatModeLabel(this.episode.gameMode ?? this.episode.mode);
    const coachLabel = formatCoachLabel(this.episode.coachMode);
    const dateLabel = formatDateTime(this.episode.endedAt ?? this.episode.createdAt ?? this.episode.timestamp);

    const top1Str = r.top1Rate !== null ? `${r.top1Rate}%` : '—';
    const top2Str = r.top2Rate !== null ? `${r.top2Rate}%` : '—';
    const scoreDeltaStr = formatScoreDelta(r.finalScoreDelta);

    const momentsHtml =
      r.keyMoments.length > 0
        ? `
          <div class="rs-moments-grid">
            ${r.keyMoments
              .map((m) => {
                const turnTag = m.turn ? `第 ${m.turn} 巡` : `第 ${m.stepIndex + 1} 步`;
                const deltaStr =
                  m.delta !== null ? `评分差 ${m.delta > 0 ? `+${m.delta}` : m.delta}` : `${m.score}分`;
                const steps = this._steps();
                const mArrIdx = steps.findIndex((s, i) => getStepIndex(s, i) === m.stepIndex);
                const resolvedIdx = mArrIdx >= 0 ? mArrIdx : m.stepIndex;
                let mAlts = [];
                try {
                  mAlts = getAlternativeActionsForStep(this.episode, resolvedIdx);
                } catch {
                  mAlts = [];
                }
                const mBranchable = Array.isArray(mAlts) && mAlts.length > 0;
                return `
                  <article class="rs-moment-card">
                    <div class="rs-moment-head">
                      <span class="rs-pill is-bad">关键转折 #${m.rank}</span>
                      <span class="rs-muted">${escapeHtml(turnTag)} · ${escapeHtml(deltaStr)}</span>
                    </div>
                    <strong style="font-size:13.5px;">${escapeHtml(m.headline)}</strong>
                    <div class="rs-moment-compare">
                      <div class="rs-choice-chip is-actual">
                        ${m.actualTile ? renderMiniTileHtml(m.actualTile, { size: 'xs' }) : ''}
                        <div>
                          <div class="rs-muted" style="font-size:10.5px;">你的选择</div>
                          <strong>${escapeHtml(m.actualLabel)}</strong>
                        </div>
                      </div>
                      <div class="rs-choice-chip is-best">
                        ${m.bestTile ? renderMiniTileHtml(m.bestTile, { size: 'xs' }) : ''}
                        <div>
                          <div class="rs-muted" style="font-size:10.5px;">推荐最优</div>
                          <strong>${escapeHtml(m.bestLabel)}</strong>
                        </div>
                      </div>
                    </div>
                    <p class="rs-moment-tip">${escapeHtml(m.tip)}</p>
                    <div class="rs-btn-row">
                      <button type="button" class="ghost-btn" data-action="jump-replay" data-step="${m.stepIndex}">定位回放</button>
                      <button type="button" class="gold-btn" data-action="jump-whatif" data-step="${m.stepIndex}" ${!mBranchable ? 'disabled title="开局/理牌步骤不支持牌局分支推演"' : ''}>换打法推演（What-If）</button>
                    </div>
                  </article>`;
              })
              .join('')}
          </div>`
        : `
          <div class="rs-empty-box">
            <strong>本局零重大失误！</strong>
            ${
              r.decisionCount > 0
                ? '你在关键决策点上与最优解高度一致，仍可进入「逐手回放」或「反事实推演」探索其他进攻路线。'
                : '本局属于开局/定缺练习，尚未进入后续出牌决策环节。'
            }
          </div>`;

    const styleState = this._getStyleStateSafe();
    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    const habitCardHtml = renderHabitProfileCardHtml(styleState, activeProfile);

    return `
      <section class="rs-hero" aria-label="牌局总评概览">
        <div class="rs-grade-crest tier-${gradeTier(r.overallGrade)}" aria-label="总评等级 ${escapeHtml(r.overallGrade)}，得分 ${r.overallScore} 分">
          <div class="rs-grade-letter">${escapeHtml(r.overallGrade)}</div>
          <div class="rs-grade-score">${r.overallScore} / 100</div>
        </div>
        <div class="rs-hero-body">
          <div class="rs-meta-row">
            <span class="rs-pill is-gold">牌局种子 ${escapeHtml(seedTag)}</span>
            <span class="rs-pill rs-pill-violet">视角：${escapeHtml(activeProfile.shortName || activeProfile.name)}</span>
            <span class="rs-pill">${escapeHtml(modeLabel)}</span>
            <span class="rs-pill">${escapeHtml(coachLabel)}</span>
            <span class="rs-muted">${escapeHtml(dateLabel)} · 共 ${this._steps().length} 步记录</span>
          </div>
          <div class="rs-kpi-grid">
            <div class="rs-kpi">
              <div class="rs-kpi-label">Top-1 最优一致率</div>
              <div class="rs-kpi-val is-gold">${escapeHtml(top1Str)}</div>
            </div>
            <div class="rs-kpi">
              <div class="rs-kpi-label">Top-2 一致率</div>
              <div class="rs-kpi-val">${escapeHtml(top2Str)}</div>
            </div>
            <div class="rs-kpi">
              <div class="rs-kpi-label">失误手数</div>
              <div class="rs-kpi-val ${r.mistakeCount > 0 ? 'is-neg' : 'is-pos'}">${r.mistakeCount} 手</div>
            </div>
            <div class="rs-kpi">
              <div class="rs-kpi-label">最终积分变化</div>
              <div class="rs-kpi-val ${deltaClass(r.finalScoreDelta)}">${escapeHtml(scoreDeltaStr)}</div>
            </div>
          </div>
        </div>
      </section>

      <div class="rs-verdict-banner" role="status">
        <span class="rs-verdict-pill">教练总评</span>
        <span>${escapeHtml(r.verdict)}</span>
      </div>

      ${habitCardHtml}

      <section class="rs-overview-grid">
        <div class="rs-card">
          <div class="rs-card-head">
            <h2 class="rs-card-title">五维牌感能力雷达</h2>
            <span class="rs-muted">满分 100</span>
          </div>
          ${renderRadarSvg(r.dimensions)}
        </div>

        <div class="rs-card" style="display:flex;flex-direction:column;justify-content:space-between;gap:12px;">
          <div>
            <div class="rs-card-head">
              <h2 class="rs-card-title">技术诊断与复盘入口</h2>
              <span class="rs-muted">已评测 ${r.decisionCount} 个决策点</span>
            </div>
            <div class="rs-sw-columns">
              <div class="rs-bullet-box is-pro">
                <h3>优势亮点</h3>
                <ul class="rs-bullet-list">
                  ${r.strengths.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}
                </ul>
              </div>
              <div class="rs-bullet-box is-con">
                <h3>优先改进</h3>
                <ul class="rs-bullet-list">
                  ${r.weaknesses.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}
                </ul>
              </div>
            </div>
          </div>

          <div class="rs-btn-row" style="justify-content:flex-end;">
            <button type="button" class="ghost-btn" data-action="goto-replay">进入逐手回放</button>
            <button type="button" class="gold-btn" data-action="goto-whatif" ${this._decisionSteps().length === 0 ? 'disabled' : ''}>进入反事实推演</button>
          </div>
        </div>
      </section>

      <section class="rs-card">
        <div class="rs-card-head">
          <h2 class="rs-card-title">全盘逐手评分轨迹</h2>
          <div class="rs-btn-row">
            <span class="rs-muted">点击任意节点：</span>
            <div class="segmented" role="group" aria-label="折线图点击跳转方式">
              <button type="button" class="seg-btn${this.sparkClickTarget === 'replay' ? ' is-active' : ''}" data-action="set-spark-target" data-target="replay" aria-pressed="${this.sparkClickTarget === 'replay'}">定位回放</button>
              <button type="button" class="seg-btn${this.sparkClickTarget === 'whatif' ? ' is-active' : ''}" data-action="set-spark-target" data-target="whatif" aria-pressed="${this.sparkClickTarget === 'whatif'}">进入推演</button>
            </div>
          </div>
        </div>
        ${renderSparklineSvg(r.evaluatedSteps, this.sparkClickTarget)}
      </section>

      <section class="rs-card">
        <div class="rs-card-head">
          <h2 class="rs-card-title">三大关键转折 / 失分手</h2>
          <span class="rs-muted">一键定位镜面复盘或换打法平行宇宙推演</span>
        </div>
        ${momentsHtml}
      </section>
    `;
  }

  // ---------- Tab 2: 逐手回放与牌桌镜面 ----------

  _renderReplayTab() {
    const steps = this._steps();
    if (!this.episode || steps.length === 0) {
      return `
        <div class="rs-empty-box">
          <p>当前牌局暂无可回放步骤。</p>
          <button type="button" class="ghost-btn" data-action="goto-overview">返回总评</button>
        </div>`;
    }

    const total = steps.length;
    const idx = clamp(this.currentStepIndex, 0, total - 1);
    const step = steps[idx];
    const snapshot = normalizeSnapshot(step, this.episode);
    const ev = getStepEval(step);
    const headline = getStepHeadline(step, idx);

    const mistakes = this._mistakeStepIndices();
    const hasPrevMistake = mistakes.some((i) => i < idx);
    const hasNextMistake = mistakes.some((i) => i > idx);
    const isPlaying = this.autoPlayTimer !== null;

    // 时间轴可视化刻度条（tabindex="-1" 防止键盘用户 Tab 遍历 100 个刻度，键盘直接用原生 range 滑块与上/下一失误按钮）
    const ticksHtml = steps
      .map((s, i) => {
        const leftPct = total <= 1 ? 50 : (i / (total - 1)) * 100;
        const sEv = getStepEval(s);
        let cls = '';
        if (sEv) {
          cls = isMistakeStep(s) ? 'is-bad' : `is-${scoreTone(sEv.score ?? sEv.decisionScore)}`;
        }
        const tip = `第 ${i + 1} 步：${getStepHeadline(s, i)}`;
        return `<button
          type="button"
          tabindex="-1"
          class="rs-tick ${cls}${i === idx ? ' is-current' : ''}"
          style="left:${leftPct.toFixed(2)}%"
          data-action="replay-tick"
          data-idx="${i}"
          title="${escapeHtml(tip)}"
          aria-label="${escapeHtml(tip)}"
        ></button>`;
      })
      .join('');

    const inspectorBody = this._buildReplayInspectorHtml(step, idx, snapshot, ev);

    return `
      <section class="rs-transport" aria-label="回放控制条">
        <div class="rs-transport-group">
          <button type="button" class="ghost-btn" data-action="replay-first" ${idx === 0 ? 'disabled' : ''}>⏮ 首手</button>
          <button type="button" class="ghost-btn" data-action="replay-prev" ${idx === 0 ? 'disabled' : ''}>◀ 上一手</button>
          <button type="button" class="gold-btn" data-action="replay-play" ${total <= 1 ? 'disabled' : ''}>${isPlaying ? '⏸ 暂停' : '▶ 播放'}</button>
          <button type="button" class="ghost-btn" data-action="replay-next" ${idx >= total - 1 ? 'disabled' : ''}>下一手 ▶</button>
          <button type="button" class="ghost-btn" data-action="replay-last" ${idx >= total - 1 ? 'disabled' : ''}>⏭ 终局</button>
        </div>

        <div class="rs-transport-group">
          <button type="button" class="ghost-btn" data-action="replay-prev-mistake" ${!hasPrevMistake ? 'disabled' : ''}>⚠ 上一失误</button>
          <button type="button" class="ghost-btn" data-action="replay-next-mistake" ${!hasNextMistake ? 'disabled' : ''}>⚠ 下一失误</button>
          <span class="rs-pill is-gold" data-role="replay-counter">第 ${idx + 1} / ${total} 步</span>
          <button
            type="button"
            class="${this.godMode ? 'gold-btn' : 'ghost-btn'}"
            data-action="replay-toggle-god"
            aria-pressed="${this.godMode ? 'true' : 'false'}"
          >${this.godMode ? '上帝视角（看四家暗牌）' : '实战视角（仅看己方）'}</button>
        </div>
      </section>

      <section class="rs-scrubber-wrap" aria-label="逐手进度条">
        <input
          type="range"
          class="rs-scrubber-range"
          min="0"
          max="${Math.max(0, total - 1)}"
          value="${idx}"
          data-action="scrub-step"
          data-role="replay-scrubber"
          aria-label="拖动定位回放步骤（当前第 ${idx + 1} / ${total} 步）"
        />
        <div class="rs-tick-bar" data-role="replay-ticks" aria-label="决策与失误时间标记">${ticksHtml}</div>
      </section>

      <section class="rs-replay-split">
        <div class="rs-card" style="padding:10px;" data-role="replay-table-wrap">
          ${renderMiniTableHtml(snapshot, { godMode: this.godMode, stepLabel: headline })}
        </div>

        <aside class="rs-card" style="display:flex;flex-direction:column;gap:11px;" aria-label="当前步决策剖析">
          <div class="rs-card-head" style="margin-bottom:0;">
            <h2 class="rs-card-title" data-role="replay-headline">${escapeHtml(headline)}</h2>
          </div>
          <div data-role="replay-inspector-wrap" style="display:flex;flex-direction:column;gap:11px;">
            ${inspectorBody}
          </div>
        </aside>
      </section>
    `;
  }

  _buildReplayInspectorHtml(step, idx, snapshot, ev) {
    const canForkStep = this._canForkStep(this.episode, step);
    const forkDisabledTip = this._forkDisabledReason(this.episode, step);

    if (ev) {
      const score = clamp(Math.round(toNum(ev.score ?? ev.decisionScore, 75)), 0, 100);
      const grade = ev.grade ?? scoreToGrade(score);
      const quality = ev.gradeLabel ?? ev.qualityLabel ?? gradeToQualityLabel(grade, score);
      const tone = scoreTone(score);
      const summaryLine = ev.summary || '';
      const diagnosis =
        ev.coachingTip ?? ev.diagnosis ?? ev.reason ?? ev.explanation ?? '已对当前候选打法完成向听、有效进张与安全度综合评估。';
      const allCands = normalizeCandidates(ev);
      const top5 = allCands.slice(0, 5);
      const actualOutside = allCands.slice(5).find((c) => c.isActual);
      const displayCands = actualOutside ? [...top5, actualOutside] : top5;

      let stepAlts = [];
      try {
        stepAlts = getAlternativeActionsForStep(this.episode, idx, this.activeStyleProfile);
      } catch {
        stepAlts = [];
      }
      const isStepBranchable = Array.isArray(stepAlts) && stepAlts.length > 0;

      const hasStyleDims = displayCands.some((c) => c.bigHandScore !== null || c.speedScore !== null);
      const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
      const crossInfo = extractCrossStyleInfo(ev, this.episode, idx, activeProfile);
      const crossCardHtml = renderCrossStyleCardHtml(crossInfo, idx, { mode: 'replay' });

      const candTableHtml =
        displayCands.length > 0
          ? `
            <div style="overflow-x:auto;">
              <table class="rs-table">
                <thead>
                  <tr>
                    <th>牌 / 动作</th>
                    <th>向听</th>
                    <th>有效进张</th>
                    ${hasStyleDims ? '<th>速度 / 大牌</th>' : ''}
                    <th>安全度</th>
                    <th>综合分</th>
                  </tr>
                </thead>
                <tbody>
                  ${displayCands
                    .map((c) => {
                      const rowCls = [
                        c.isBest ? 'is-best-row' : '',
                        c.isActual ? 'is-actual-row' : '',
                      ]
                        .filter(Boolean)
                        .join(' ');
                      const tagHtml =
                        c.isBest && c.isActual
                          ? '<span class="rs-badge-xs is-both">最优命中</span>'
                          : `${c.isBest ? '<span class="rs-badge-xs is-best">最佳推荐</span>' : ''}${
                              c.isActual ? '<span class="rs-badge-xs is-actual">你的选择</span>' : ''
                            }`;
                      const styleCell = hasStyleDims
                        ? `<td><span class="rs-muted">${c.speedScore !== null ? Math.round(c.speedScore) : '—'}</span> / <strong style="color:#f5d68e;">${c.bigHandScore !== null ? Math.round(c.bigHandScore) : '—'}</strong></td>`
                        : '';
                      return `
                        <tr class="${rowCls}">
                          <td>
                            <div class="rs-cand-cell">
                              ${c.tile ? renderMiniTileHtml(c.tile, { size: 'xs' }) : ''}
                              <strong>${escapeHtml(c.label)}</strong>
                              ${tagHtml}
                            </div>
                          </td>
                          <td>${escapeHtml(formatShanten(c.shanten))}</td>
                          <td>${c.acceptance !== null ? `${c.acceptance} 张` : '—'}</td>
                          ${styleCell}
                          <td>${escapeHtml(formatSafety(c.safety))}</td>
                          <td><strong>${c.score !== null ? Math.round(c.score) : '—'}</strong></td>
                        </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>`
          : `<div class="rs-empty-box">该决策未附带多候选细表，但已纳入全局评分轨迹。</div>`;

      return `
        <div class="rs-meta-row">
          <span class="rs-pill is-${tone}">${escapeHtml(grade)} · ${escapeHtml(quality)} ${score}分</span>
          <span class="rs-pill rs-pill-violet">${escapeHtml(activeProfile.shortName || activeProfile.name)}</span>
          ${
            toNum(ev.chosenRank ?? ev.rank, null) !== null
              ? `<span class="rs-pill">候选顺位 #${toNum(ev.chosenRank ?? ev.rank, 1)}</span>`
              : ''
          }
        </div>
        <div class="rs-verdict-banner" style="font-size:12.5px;padding:10px 12px;flex-direction:column;align-items:flex-start;gap:4px;">
          ${summaryLine ? `<strong>${escapeHtml(summaryLine)}</strong>` : ''}
          <span>${escapeHtml(diagnosis)}</span>
        </div>
        ${crossCardHtml}
        ${candTableHtml}
        <div class="rs-btn-row" style="margin-top:4px;">
          <button
            type="button"
            class="gold-btn"
            data-action="jump-whatif"
            data-step="${idx}"
            ${!isStepBranchable ? 'disabled title="该步为开局/理牌节点或快照已压缩，不支持牌局分支推演"' : ''}
          >如果换打法会怎样？（进入推演）</button>
          <button
            type="button"
            class="ghost-btn"
            data-action="fork-current"
            ${!canForkStep ? `disabled title="${escapeHtml(forkDisabledTip)}"` : ''}
          >从这一手接管重打</button>
        </div>`;
    }

    const decisions = this._decisionSteps();
    return `
      <div class="rs-empty-box" style="text-align:left;">
        <p style="margin:0 0 8px;">此步为牌局流程或对手行动节点，无己方决策评分。</p>
        <p class="rs-muted" style="margin:0;">当前状态：${
          snapshot.remainingWall !== null ? `牌墙余 ${snapshot.remainingWall} 张 · ` : ''
        }自己当前积分 ${snapshot.scores[0]} 分。</p>
      </div>
      <div class="rs-btn-row">
        ${
          decisions.length > 0
            ? '<button type="button" class="gold-btn" data-action="replay-nearest-decision">跳至最近我的决策</button>'
            : ''
        }
        ${
          snapshot.hasData || this.episode?.snapshotsTrimmed
            ? `<button type="button" class="ghost-btn" data-action="fork-current" ${!canForkStep ? `disabled title="${escapeHtml(forkDisabledTip)}"` : ''}>从这一手接管重打</button>`
            : ''
        }
      </div>`;
  }

  /**
   * 原地局部刷新回放区（保留 <input type="range"> 与控制按钮 DOM 不销毁，拖拽不中断、键盘焦点不丢失）
   */
  _updateReplayView() {
    if (this.activeTab !== 'replay' || !this.rootEl) return;
    const bodyEl = this.rootEl.querySelector('[data-panel-body="replay"]');
    const tableWrap = bodyEl?.querySelector?.('[data-role="replay-table-wrap"]');
    const inspectorWrap = bodyEl?.querySelector?.('[data-role="replay-inspector-wrap"]');
    if (!bodyEl || !tableWrap || !inspectorWrap) {
      this._renderActivePanelOnly();
      return;
    }

    const steps = this._steps();
    const total = steps.length;
    if (total === 0) {
      this._renderActivePanelOnly();
      return;
    }

    const idx = clamp(this.currentStepIndex, 0, total - 1);
    const step = steps[idx];
    const snapshot = normalizeSnapshot(step, this.episode);
    const ev = getStepEval(step);
    const headline = getStepHeadline(step, idx);

    const mistakes = this._mistakeStepIndices();
    const hasPrevMistake = mistakes.some((i) => i < idx);
    const hasNextMistake = mistakes.some((i) => i > idx);
    const isPlaying = this.autoPlayTimer !== null;

    // 1. 局部更新微型牌桌与右侧剖析区
    tableWrap.innerHTML = renderMiniTableHtml(snapshot, { godMode: this.godMode, stepLabel: headline });
    const headlineEl = bodyEl.querySelector('[data-role="replay-headline"]');
    if (headlineEl) headlineEl.textContent = headline;
    inspectorWrap.innerHTML = this._buildReplayInspectorHtml(step, idx, snapshot, ev);

    // 2. 原地同步滑块与刻度高亮（不销毁 range 元素！）
    const scrubber = bodyEl.querySelector('[data-role="replay-scrubber"]');
    if (scrubber) {
      if (String(scrubber.value) !== String(idx)) scrubber.value = String(idx);
      scrubber.setAttribute('aria-label', `拖动定位回放步骤（当前第 ${idx + 1} / ${total} 步）`);
    }
    const counter = bodyEl.querySelector('[data-role="replay-counter"]');
    if (counter) counter.textContent = `第 ${idx + 1} / ${total} 步`;

    const ticks = bodyEl.querySelectorAll('[data-role="replay-ticks"] .rs-tick');
    for (const tick of ticks) {
      tick.classList.toggle('is-current', Number(tick.dataset.idx) === idx);
    }

    // 3. 原地更新控制条按钮状态，保持键盘焦点稳定
    const setBtn = (actionName, disabled, text = null) => {
      const btn = bodyEl.querySelector(`[data-action="${actionName}"]`);
      if (!btn) return;
      btn.disabled = Boolean(disabled);
      if (text !== null) btn.textContent = text;
    };
    setBtn('replay-first', idx === 0);
    setBtn('replay-prev', idx === 0);
    setBtn('replay-play', total <= 1, isPlaying ? '⏸ 暂停' : '▶ 播放');
    setBtn('replay-next', idx >= total - 1);
    setBtn('replay-last', idx >= total - 1);
    setBtn('replay-prev-mistake', !hasPrevMistake);
    setBtn('replay-next-mistake', !hasNextMistake);

    const godBtn = bodyEl.querySelector('[data-action="replay-toggle-god"]');
    if (godBtn) {
      godBtn.className = this.godMode ? 'gold-btn' : 'ghost-btn';
      godBtn.setAttribute('aria-pressed', this.godMode ? 'true' : 'false');
      godBtn.textContent = this.godMode ? '上帝视角（看四家暗牌）' : '实战视角（仅看己方）';
    }
  }

  // ---------- Tab 3: 反事实平行宇宙（What-If） ----------

  _renderWhatIfTab() {
    if (!this.episode) {
      return `
        <div class="rs-card" style="display:flex;flex-direction:column;align-items:center;text-align:center;gap:10px;padding:24px 18px;">
          <h2 class="rs-card-title" style="font-size:16px;">请先选择一局牌谱或精选残局开启平行宇宙推演</h2>
          <p class="rs-muted" style="margin:0;">你可以直接从 6 道经典四川血战残局进入同牌山 + 防结果论推演，或回到主牌桌打完一局。</p>
          <div class="rs-btn-row" style="justify-content:center;">
            <button type="button" class="gold-btn" data-action="goto-drillbank">去做 6 道精选残局热身</button>
            <button type="button" class="ghost-btn" data-action="goto-history">浏览历史牌局档案</button>
            <button type="button" class="ghost-btn" data-action="close-dialog">返回牌桌开一局</button>
          </div>
        </div>`;
    }

    const decisions = this._branchableDecisionSteps();
    if (decisions.length === 0) {
      return `
        <div class="rs-empty-box">
          <p>本局暂无可供反事实推演的己方决策步（例如开局速练未进入定缺/出牌阶段）。</p>
          <button type="button" class="ghost-btn" data-action="goto-replay">查看逐手回放</button>
        </div>`;
    }

    if (this.whatIfStepIndex === null || !decisions.some((d) => d.idx === this.whatIfStepIndex)) {
      this._selectWhatIfStep(decisions[0].idx);
    }

    const selectedAlt = this._getSelectedAlt();
    const canRun = Boolean(selectedAlt && !selectedAlt.isActual && !this.isSimulating);
    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    const activeWhatIfStep = this._steps()[this.whatIfStepIndex] || null;
    const whatIfCrossInfo = extractCrossStyleInfo(
      getStepEval(activeWhatIfStep),
      this.episode,
      this.whatIfStepIndex,
      activeProfile
    );
    const whatIfCrossHtml = renderCrossStyleCardHtml(whatIfCrossInfo, this.whatIfStepIndex, { mode: 'whatif' });

    // 决策点下拉菜单
    const optionsHtml = decisions
      .map((d) => {
        const score = toNum(d.ev?.score ?? d.ev?.decisionScore, null);
        const isBad = isMistakeStep(d.step);
        const prefix = isBad ? '⚠ ' : '';
        const scoreSuffix = score !== null ? ` (${Math.round(score)}分)` : '';
        const label = `${prefix}${getStepHeadline(d.step, d.idx)}${scoreSuffix}`;
        return `<option value="${d.idx}" ${d.idx === this.whatIfStepIndex ? 'selected' : ''}>${escapeHtml(label)}</option>`;
      })
      .join('');

    // 替代打法选择器网格
    const altsHtml =
      this.whatIfAlts.length > 0
        ? `
          <div class="rs-alt-grid" role="group" aria-label="合法替代打法选择">
            ${this.whatIfAlts
              .map((a) => {
                const isSelected = a.key === this.selectedAltKey;
                const suitVerb =
                  a.raw?.type === 'swap_three' || String(a.label || '').startsWith('改换') ? '换' : '缺';
                const visual = a.tile
                  ? renderMiniTileHtml(a.tile, { size: 'md', highlight: isSelected })
                  : a.suit && SUIT_META[a.suit]
                    ? `<span class="rs-suit-seal" style="background:${SUIT_META[a.suit].color}">${suitVerb}${escapeHtml(SUIT_META[a.suit].name)}</span>`
                    : `<span class="rs-suit-seal" style="background:#174c37">${escapeHtml(a.label.slice(0, 2))}</span>`;
                const previewParts = [];
                if (a.previewScore !== null) previewParts.push(`静态 ${Math.round(a.previewScore)}分`);
                if (a.shanten !== null) previewParts.push(formatShanten(a.shanten));
                if (a.acceptance !== null) previewParts.push(`${a.acceptance}张进张`);
                return `
                  <button
                    type="button"
                    class="rs-alt-card${isSelected ? ' is-selected' : ''}${a.isActual ? ' is-actual' : ''}"
                    data-action="whatif-pick-alt"
                    data-key="${escapeHtml(a.key)}"
                    aria-pressed="${isSelected ? 'true' : 'false'}"
                  >
                    <div class="rs-btn-row" style="justify-content:center;gap:4px;min-height:18px;">
                      ${a.isActual ? '<span class="rs-badge-xs is-actual">实际选择</span>' : ''}
                      ${a.isBest ? '<span class="rs-badge-xs is-best">AI 推荐</span>' : ''}
                    </div>
                    ${visual}
                    <div class="rs-alt-name">${escapeHtml(a.label)}</div>
                    <div class="rs-alt-meta">${escapeHtml(previewParts.join(' · ') || '可推演方案')}</div>
                  </button>`;
              })
              .join('')}
          </div>`
        : `<div class="rs-empty-box">该决策点暂无其他合法替代打法。</div>`;

    // 进度条或结果区
    let resultAreaHtml = '';
    if (this.isSimulating) {
      const { done, total } = this.simProgress || { done: 0, total: this.mcCount };
      const pct = clamp(Math.round((done / Math.max(1, total)) * 100), 0, 100);
      resultAreaHtml = `
        <div class="rs-progress-box">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong data-role="cf-progress-text">正在推演第 ${done} / ${total} 个未知牌池…（${pct}%）</strong>
            <span class="rs-muted">同牌山确定性分支 + 未知牌山蒙特卡洛并行验证</span>
          </div>
          <div class="rs-progress-track" role="progressbar" data-role="cf-progress-bar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}">
            <div class="rs-progress-fill" data-role="cf-progress-fill" style="width:${pct}%"></div>
          </div>
        </div>`;
    } else if (this.cfError) {
      resultAreaHtml = `
        <div class="rs-verdict-banner tone-danger">
          <span class="rs-verdict-pill">推演中断</span>
          <span>${escapeHtml(this.cfError)}</span>
        </div>`;
    } else if (this.cfResult) {
      resultAreaHtml = this._renderCounterfactualResultPanel(this.cfResult, selectedAlt);
    }

    return `
      <section class="rs-card" style="display:flex;flex-direction:column;gap:12px;">
        <div class="rs-whatif-bar">
          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
            <label for="rs-whatif-step-select" class="rs-card-title" style="margin:0;">选择关键决策步：</label>
            <select id="rs-whatif-step-select" class="rs-select" data-action="whatif-select-step">
              ${optionsHtml}
            </select>
          </div>

          <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
            <span class="rs-muted">蒙特卡洛采样：</span>
            <div class="segmented" role="group" aria-label="蒙特卡洛推演局数">
              ${MC_OPTIONS.map(
                (o) => `
                <button
                  type="button"
                  class="seg-btn${this.mcCount === o.count ? ' is-active' : ''}"
                  data-action="whatif-set-mc"
                  data-count="${o.count}"
                  aria-pressed="${this.mcCount === o.count}"
                >${escapeHtml(o.label)}</button>`
              ).join('')}
            </div>
          </div>
        </div>

        ${whatIfCrossHtml}

        ${altsHtml}

        <div class="rs-btn-row" style="justify-content:space-between;">
          <span class="rs-muted">
            当前推演视角：<strong style="color:#e9d5ff;">${escapeHtml(activeProfile.shortName || activeProfile.name)}</strong> ·
            ${
              selectedAlt?.isActual
                ? '当前选中的是你本局实际打法，请选择另一张牌或动作进行对比推演。'
                : selectedAlt
                  ? `已选对比方案：${selectedAlt.label}`
                  : '请选择一个替代打法'
            }
          </span>
          <div class="rs-btn-row">
            <button
              type="button"
              class="ghost-btn"
              data-action="fork-whatif-orig"
              ${!this._canForkStep(this.episode, activeWhatIfStep) ? `disabled title="${escapeHtml(this._forkDisabledReason(this.episode, activeWhatIfStep))}"` : ''}
            >从这一手原位重打</button>
            <button type="button" class="gold-btn" data-action="whatif-run" ${!canRun ? 'disabled' : ''}>
              ${this.isSimulating ? '平行宇宙推演中…' : '推演平行宇宙（同牌山 + 防结果论期望）'}
            </button>
          </div>
        </div>
      </section>

      ${resultAreaHtml}
    `;
  }

  _renderCounterfactualResultPanel(res, selectedAlt) {
    const sw = res.sameWall;
    const mc = res.monteCarlo;
    const timeline = this._activeCfTimeline();
    const tlIdx = clamp(this.cfTimelineIdx, 0, Math.max(0, timeline.length - 1));
    const activeTlStep = timeline[tlIdx] || null;
    const hasBothTimelines = sw.alt.timeline.length > 0 && sw.actual.timeline.length > 0;

    // 平行宇宙关键时间线 + 微型复盘桌预览
    let timelineHtml = '';
    if (timeline.length > 0) {
      const branchStep = this.whatIfStepIndex !== null ? this._steps()[this.whatIfStepIndex] : null;
      const tlSnap = buildTimelinePreviewSnapshot(
        branchStep,
        timeline,
        tlIdx,
        res.startScores,
        this.episode
      );
      const tlTitle = activeTlStep ? getStepHeadline(activeTlStep, tlIdx) : '';
      const runningDelta = isFiniteNum(activeTlStep?.scoreDelta0)
        ? ` · 实时积分 ${formatScoreDelta(activeTlStep.scoreDelta0)}`
        : '';
      timelineHtml = `
        <div class="rs-branch-timeline">
          <div class="rs-card-head" style="margin-bottom:0;">
            <strong style="font-size:12.5px;color:var(--gold-bright,#f5d68e);">平行宇宙关键推演时间线（${tlIdx + 1} / ${timeline.length}）</strong>
            <div class="rs-btn-row">
              ${
                hasBothTimelines
                  ? `
                  <div class="segmented" role="group" aria-label="切换推演分支时间线">
                    <button type="button" class="seg-btn${this.cfBranchView === 'alt' ? ' is-active' : ''}" data-action="cf-branch-switch" data-branch="alt">替代分支</button>
                    <button type="button" class="seg-btn${this.cfBranchView === 'actual' ? ' is-active' : ''}" data-action="cf-branch-switch" data-branch="actual">原选择分支</button>
                  </div>`
                  : ''
              }
              <button type="button" class="ghost-btn" data-action="cf-tl-prev" ${tlIdx === 0 ? 'disabled' : ''}>◀</button>
              <button type="button" class="ghost-btn" data-action="cf-tl-next" ${tlIdx >= timeline.length - 1 ? 'disabled' : ''}>▶</button>
            </div>
          </div>

          <div class="rs-timeline-chips">
            ${timeline
              .map((st, i) => {
                const label = getStepHeadline(st, i);
                return `<button type="button" class="rs-tl-chip${i === tlIdx ? ' is-active' : ''}" data-action="cf-tl-jump" data-idx="${i}">${escapeHtml(label)}</button>`;
              })
              .join('')}
          </div>

          ${
            tlSnap && tlSnap.hasData
              ? renderMiniTableHtml(tlSnap, {
                  godMode: this.godMode,
                  compact: true,
                  stepLabel: `${tlTitle}${runningDelta}`,
                })
              : `<div class="rs-empty-box" style="padding:10px 12px;text-align:left;">
                  <strong>${escapeHtml(tlTitle)}${escapeHtml(runningDelta)}</strong>
                  ${activeTlStep?.note || activeTlStep?.summary ? `<div class="rs-muted" style="margin-top:4px;">${escapeHtml(activeTlStep.note ?? activeTlStep.summary)}</div>` : ''}
                </div>`
          }
        </div>`;
    }

    const fmtTurn = (t) => (t !== null && t > 0 ? `第 ${t} 巡` : '未下叫');
    const fmtAvgTurn = (t) => (t !== null && t > 0 ? `${t.toFixed(1)} 巡` : '—');
    const fmtEv = (v) => (v !== null ? `${v > 0 ? '+' : ''}${v.toFixed(1)}分` : '—');
    const winActual = mc.actual.winRate ?? 0;
    const winAlt = mc.alt.winRate ?? 0;
    const scoreScaleMax = Math.max(10, Math.abs(mc.actual.avgScore ?? 0), Math.abs(mc.alt.avgScore ?? 0));
    const scorePct = (v) => (v === null ? 0 : clamp(Math.round(((v + scoreScaleMax) / (2 * scoreScaleMax)) * 100), 6, 100));

    return `
      <div class="rs-verdict-banner tone-${res.verdictTone}" role="status">
        <span class="rs-verdict-pill">${escapeHtml(res.verdictTitle)}</span>
        <span>${escapeHtml(res.verdictSummary)}</span>
      </div>

      <section class="rs-compare-grid">
        <!-- 对比卡片 1：同牌山平行宇宙 -->
        <article class="rs-card">
          <div class="rs-card-head">
            <h3 class="rs-card-title">同牌山平行宇宙（Exact Same Wall）</h3>
            <span class="rs-pill ${sw.scoreDiff > 0 ? 'is-good' : sw.scoreDiff < 0 ? 'is-bad' : ''}">
              胜负差值 ${escapeHtml(formatScoreDelta(sw.scoreDiff))}
            </span>
          </div>

          <table class="rs-table">
            <thead>
              <tr>
                <th>指标</th>
                <th>原选择</th>
                <th>替代打法（${escapeHtml(selectedAlt?.label || '替代')}）</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>净得分 Δ</td>
                <td class="${deltaClass(sw.actual.scoreDelta)}"><strong>${escapeHtml(formatScoreDelta(sw.actual.scoreDelta))}</strong></td>
                <td class="${deltaClass(sw.alt.scoreDelta)}"><strong>${escapeHtml(formatScoreDelta(sw.alt.scoreDelta))}</strong></td>
              </tr>
              <tr>
                <td>下叫巡目</td>
                <td>${escapeHtml(fmtTurn(sw.actual.tenpaiTurn))}</td>
                <td><strong>${escapeHtml(fmtTurn(sw.alt.tenpaiTurn))}</strong></td>
              </tr>
              <tr>
                <td>最终胡牌番型</td>
                <td>${escapeHtml(sw.actual.patterns.length ? sw.actual.patterns.join(' · ') : sw.actual.outcomeLabel)}</td>
                <td><strong>${escapeHtml(sw.alt.patterns.length ? sw.alt.patterns.join(' · ') : sw.alt.outcomeLabel)}</strong></td>
              </tr>
              <tr>
                <td>终局结果</td>
                <td>${sw.actual.won ? '<span class="is-pos">成功胡牌</span>' : '<span class="rs-muted">未胡</span>'}</td>
                <td>${sw.alt.won ? '<span class="is-pos"><strong>成功胡牌</strong></span>' : '<span class="rs-muted">未胡</span>'}</td>
              </tr>
            </tbody>
          </table>

          ${timelineHtml}
        </article>

        <!-- 对比卡片 2：未知牌池期望统计 -->
        <article class="rs-card" style="display:flex;flex-direction:column;gap:12px;">
          <div class="rs-card-head" style="margin-bottom:0;">
            <h3 class="rs-card-title">未知牌池期望统计（防结果论）</h3>
            <span class="rs-pill is-gold">Monte Carlo × ${mc.samples} 局</span>
          </div>
          <p class="rs-muted" style="margin:0;">保持你当前的已知信息不变，重新随机洗混未知牌山与三家暗牌进行多局模拟，排除单局发牌运气干扰。</p>

          <div class="rs-stat-bar-row">
            <div style="display:flex;justify-content:space-between;font-size:12.5px;">
              <strong>胡牌胜率对比</strong>
              <span class="${deltaClass(mc.winRateDiff)}">
                ${mc.winRateDiff !== null ? `${mc.winRateDiff > 0 ? '+' : ''}${mc.winRateDiff}%` : '—'}
              </span>
            </div>
            <div class="rs-bar-pair">
              <span class="rs-muted">原选择</span>
              <div class="rs-bar-track"><div class="rs-bar-fill is-actual" style="width:${winActual}%"></div></div>
              <span>${mc.actual.winRate !== null ? `${winActual}%` : '—'}</span>
            </div>
            <div class="rs-bar-pair">
              <strong>替代打法</strong>
              <div class="rs-bar-track"><div class="rs-bar-fill is-alt" style="width:${winAlt}%"></div></div>
              <strong>${mc.alt.winRate !== null ? `${winAlt}%` : '—'}</strong>
            </div>
          </div>

          <div class="rs-stat-bar-row">
            <div style="display:flex;justify-content:space-between;font-size:12.5px;">
              <strong>平均净得分期望（EV）</strong>
              <span class="${deltaClass(mc.avgScoreDiff)}">
                ${mc.avgScoreDiff !== null ? `${mc.avgScoreDiff > 0 ? '+' : ''}${mc.avgScoreDiff}分` : '—'}
              </span>
            </div>
            <div class="rs-bar-pair">
              <span class="rs-muted">原选择</span>
              <div class="rs-bar-track"><div class="rs-bar-fill is-actual" style="width:${scorePct(mc.actual.avgScore)}%"></div></div>
              <span class="${deltaClass(mc.actual.avgScore)}">${escapeHtml(fmtEv(mc.actual.avgScore))}</span>
            </div>
            <div class="rs-bar-pair">
              <strong>替代打法</strong>
              <div class="rs-bar-track"><div class="rs-bar-fill is-alt" style="width:${scorePct(mc.alt.avgScore)}%"></div></div>
              <strong class="${deltaClass(mc.alt.avgScore)}">${escapeHtml(fmtEv(mc.alt.avgScore))}</strong>
            </div>
          </div>

          <div class="rs-stat-bar-row">
            <div style="display:flex;justify-content:space-between;font-size:12.5px;">
              <strong>平均听牌速度（巡目越少越快）</strong>
              <span class="${mc.tenpaiTurnDiff !== null ? (mc.tenpaiTurnDiff < 0 ? 'is-pos' : mc.tenpaiTurnDiff > 0 ? 'is-neg' : '') : ''}">
                ${
                  mc.tenpaiTurnDiff !== null
                    ? `${mc.tenpaiTurnDiff < 0 ? `快 ${Math.abs(mc.tenpaiTurnDiff).toFixed(1)} 巡` : mc.tenpaiTurnDiff > 0 ? `慢 ${mc.tenpaiTurnDiff.toFixed(1)} 巡` : '持平'}`
                    : '—'
                }
              </span>
            </div>
            <div class="rs-btn-row" style="justify-content:space-between;font-size:13px;">
              <span>原选择：<strong>${escapeHtml(fmtAvgTurn(mc.actual.avgTenpaiTurn))}</strong></span>
              <span>替代打法：<strong class="is-gold">${escapeHtml(fmtAvgTurn(mc.alt.avgTenpaiTurn))}</strong></span>
            </div>
            ${
              mc.actual.bigWinRate != null || mc.alt.bigWinRate != null
                ? `<div class="rs-muted" style="font-size:11.5px;">
                    大牌胡率（≥2番）：原选择 <strong>${mc.actual.bigWinRate ?? '—'}%</strong> vs 替代打法 <strong class="is-gold">${mc.alt.bigWinRate ?? '—'}%</strong>
                    ${
                      mc.actual.avgWinScore != null || mc.alt.avgWinScore != null
                        ? ` · 胡牌均分：${mc.actual.avgWinScore ?? '—'} vs ${mc.alt.avgWinScore ?? '—'}`
                        : ''
                    }
                  </div>`
                : ''
            }
            ${
              mc.actual.tenpaiRate !== null || mc.alt.tenpaiRate !== null
                ? `<div class="rs-muted" style="font-size:11.5px;">
                    下叫率：原选择 ${mc.actual.tenpaiRate ?? '—'}% vs 替代打法 ${mc.alt.tenpaiRate ?? '—'}%
                    ${mc.actual.dealInRate !== null || mc.alt.dealInRate !== null ? ` · 点炮率：${mc.actual.dealInRate ?? '—'}% vs ${mc.alt.dealInRate ?? '—'}%` : ''}
                  </div>`
                : ''
            }
            ${
              mc.altBetterCount !== null && mc.actualBetterCount !== null
                ? `<div class="rs-muted" style="font-size:11.5px;">
                    配对胜负统计：替代更优 <strong>${mc.altBetterCount}</strong> 局 · 原选更优 <strong>${mc.actualBetterCount}</strong> 局 · 持平 <strong>${mc.tieCount ?? 0}</strong> 局
                  </div>`
                : ''
            }
          </div>
        </article>
      </section>

      <section class="rs-fork-footer">
        <div>
          <strong style="color:var(--gold-bright,#f5d68e);">想亲手验证这条时间线？</strong>
          <div class="rs-muted">将立即关闭复盘室，并在真实牌桌上以原牌山精确恢复至这一手继续实战。</div>
        </div>
        <div class="rs-btn-row">
          ${(() => {
            const wfStep = this.whatIfStepIndex !== null ? this._steps()[this.whatIfStepIndex] : null;
            const okFork = this._canForkStep(this.episode, wfStep);
            const tip = escapeHtml(this._forkDisabledReason(this.episode, wfStep));
            return `
              <button type="button" class="ghost-btn" data-action="fork-whatif-orig" ${!okFork ? `disabled title="${tip}"` : ''}>从这一手原位重打</button>
              <button type="button" class="gold-btn" data-action="fork-whatif-alt" ${!okFork ? `disabled title="${tip}"` : ''}>🚀 从这一手按替代打法亲自接管重打！</button>`;
          })()}
        </div>
      </section>
    `;
  }

  // ---------- Tab 4: 历史牌局档案 ----------

  _renderHistoryTab() {
    const list = this.cachedHistory;
    const currentId = this.episode?.id ?? this.episode?.episodeId ?? null;

    const clearControls =
      list.length === 0
        ? ''
        : this.historyConfirmClear
          ? `
            <div class="rs-btn-row">
              <span class="rs-muted">确认清空全部 ${list.length} 条档案？</span>
              <button type="button" class="rs-danger-btn" data-action="history-confirm-clear">确认清空</button>
              <button type="button" class="ghost-btn" data-action="history-cancel-clear">取消</button>
            </div>`
          : `<button type="button" class="ghost-btn" data-action="history-ask-clear">清空历史档案</button>`;

    const tableHtml =
      list.length === 0
        ? `
          <div class="rs-empty-box" style="display:flex;flex-direction:column;align-items:center;gap:10px;padding:24px 16px;">
            <strong style="color:var(--gold-bright,#f5d68e);font-size:14.5px;">暂无已保存的历史牌局档案</strong>
            <p class="rs-muted" style="margin:0;max-width:480px;">
              完成一局血战实战或开局速练后，完整牌谱会自动归档于此。现在就可以先去热身 6 道四川血战经典残局，或返回主牌桌直接开局！
            </p>
            <div class="rs-btn-row" style="justify-content:center;">
              <button type="button" class="gold-btn" data-action="goto-drillbank">去做 6 道精选残局热身</button>
              <button type="button" class="ghost-btn" data-action="close-dialog">返回牌桌开一局</button>
            </div>
          </div>`
        : `
          <div style="overflow-x:auto;">
            <table class="rs-table">
              <thead>
                <tr>
                  <th>牌局种子 / 模式</th>
                  <th>时间</th>
                  <th>总评与得分</th>
                  <th>Top-1 一致率</th>
                  <th>最终积分变化</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${list
                  .map((item, idx) => {
                    const ep = item?.episode ?? item;
                    const rep = normalizeEpisodeReport(ep);
                    const epId = ep?.id ?? ep?.episodeId ?? null;
                    const isCurrent = Boolean(currentId && epId && currentId === epId);
                    const seed = formatSeedTag(ep);
                    const mode = formatModeLabel(ep?.gameMode ?? ep?.mode);
                    const dt = formatDateTime(ep?.endedAt ?? ep?.createdAt ?? ep?.timestamp);
                    const top1 = rep.top1Rate !== null ? `${rep.top1Rate}%` : '—';
                    return `
                      <tr class="rs-history-row${isCurrent ? ' is-current' : ''}">
                        <td>
                          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                            <strong>${escapeHtml(seed)}</strong>
                            <span class="rs-pill">${escapeHtml(mode)}</span>
                            ${isCurrent ? '<span class="rs-badge-xs is-both">当前查看</span>' : ''}
                          </div>
                        </td>
                        <td class="rs-muted">${escapeHtml(dt)}</td>
                        <td>
                          <span class="rs-pill is-${scoreTone(rep.overallScore)}">${escapeHtml(rep.overallGrade)} · ${rep.overallScore}分</span>
                        </td>
                        <td>${escapeHtml(top1)}</td>
                        <td class="${deltaClass(rep.finalScoreDelta)}"><strong>${escapeHtml(formatScoreDelta(rep.finalScoreDelta))}</strong></td>
                        <td>
                          <div class="rs-btn-row">
                            <button type="button" class="gold-btn" data-action="history-open" data-idx="${idx}" data-tab="overview">打开复盘</button>
                            <button type="button" class="ghost-btn" data-action="history-open" data-idx="${idx}" data-tab="replay">逐手回放</button>
                          </div>
                        </td>
                      </tr>`;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>`;

    return `
      <section class="rs-card">
        <div class="rs-card-head">
          <div>
            <h2 class="rs-card-title">历史牌局档案</h2>
            <span class="rs-muted">共保存 ${list.length} 局可复现、可反事实推演的完整牌谱</span>
          </div>
          ${clearControls}
        </div>
        ${tableHtml}
      </section>
    `;
  }

  // ---------- Tab 5: 错题与残局（drillbank） ----------

  _renderDrillBankTab() {
    const mistakes = this.cachedMistakes;
    const scenarios = this._safeLoadCuratedScenarios();
    const unmasteredCount = countUnmasteredMistakesSafe(mistakes);
    const masteredCount = mistakes.filter((m) => Boolean(m?.mastered)).length;

    const quizHtml = this.activeQuiz ? this._renderQuizStageHtml(this.activeQuiz) : '';

    // Section A: 我的错题牌谱本
    const clearMistakesControls =
      mistakes.length === 0
        ? ''
        : this.mistakesConfirmClear
          ? `
            <div class="rs-btn-row">
              <span class="rs-muted">确认清空全部 ${mistakes.length} 道错题？</span>
              <button type="button" class="rs-danger-btn" data-action="drill-confirm-clear-mistakes">确认清空</button>
              <button type="button" class="ghost-btn" data-action="drill-cancel-clear-mistakes">取消</button>
            </div>`
          : `<button type="button" class="ghost-btn" data-action="drill-ask-clear-mistakes">清空错题本</button>`;

    const mistakesBodyHtml =
      mistakes.length === 0
        ? `
          <div class="rs-empty-box">
            <strong>目前还没有待攻克的实战错题！</strong>
            <p class="rs-muted" style="margin:6px 0 0;">完整血战局中出现的关键失误（评分低于 72 分或漏胡/退向听）都会自动收录到这里，支持隐藏对手暗牌的间隔重复盲测重考。现在就可以先挑战下方的 6 道精选血战经典残局！</p>
          </div>`
        : `
          <div class="scenario-grid">
            ${mistakes
              .map((m) => {
                const isActive = this.activeQuiz?.source === 'mistake' && this.activeQuiz.id === m.id;
                const hasSnap = isRedoableMistakeSafe(m);
                const statusHtml = m.mastered
                  ? `<span class="mistake-status-pill is-mastered">✓ 已掌握</span>`
                  : !hasSnap
                    ? `<span class="mistake-status-pill">快照缺失 · 不可重考</span>`
                    : `<span class="mistake-status-pill is-pending">待重考 · 连对 ${m.correctStreak || 0}/2</span>`;
                const typeLabel = DRILL_TYPE_LABELS[m.type] || '实战决策';
                const turnLabel = m.turnNumber > 0 ? `第 ${m.turnNumber} 巡` : '开局';
                const lastScorePart = Number.isFinite(m.lastResult?.score)
                  ? `（上次 ${m.lastResult.score}分）`
                  : '';
                const attemptNote =
                  m.attempts > 0 ? ` · 已重考 ${m.attempts} 次${lastScorePart}` : ' · 尚未重考';
                const noSnapAttr = hasSnap ? '' : 'disabled title="该错题缺少牌桌快照，无法重考"';
                return `
                  <article class="scenario-card${m.mastered ? ' is-mastered' : ''}${isActive ? ' is-active' : ''}">
                    <div class="scenario-head">
                      <span class="scenario-cat">${escapeHtml(typeLabel)}</span>
                      ${statusHtml}
                    </div>
                    <h3 class="scenario-title">${escapeHtml(m.title)}</h3>
                    <p class="scenario-desc">
                      种子 <strong>${escapeHtml(m.seedStr || 'SC-LOCAL')}</strong> · ${escapeHtml(turnLabel)} · 原实战评分 ${Math.round(toNum(m.originalEval?.score, 0))}分${escapeHtml(attemptNote)}
                    </p>
                    <div class="scenario-actions">
                      <button type="button" class="gold-btn" data-action="drill-start-mistake" data-mistake-id="${escapeHtml(m.id)}" ${noSnapAttr}>盲测重考</button>
                      <button type="button" class="ghost-btn" data-action="drill-mistake-whatif" data-mistake-id="${escapeHtml(m.id)}" ${noSnapAttr}>进平行宇宙</button>
                    </div>
                  </article>`;
              })
              .join('')}
          </div>`;

    // Section B: 6 道精选四川血战经典残局
    const scenariosBodyHtml =
      scenarios.length === 0
        ? `<div class="rs-empty-box">暂无精选残局数据。</div>`
        : `
          <div class="scenario-grid">
            ${scenarios
              .map((s) => {
                const isActive = this.activeQuiz?.source === 'curated' && this.activeQuiz.id === s.id;
                const diffClass =
                  s.difficulty === '高手'
                    ? 'is-hard'
                    : s.difficulty === '入门'
                      ? 'is-easy'
                      : '';
                return `
                  <article class="scenario-card${isActive ? ' is-active' : ''}">
                    <div class="scenario-head">
                      <span class="scenario-cat">${escapeHtml(s.category || '精选残局')}</span>
                      <span class="scenario-diff ${diffClass}">${escapeHtml(s.difficulty || '实战')}</span>
                    </div>
                    <h3 class="scenario-title">${escapeHtml(s.title)}</h3>
                    <p class="scenario-desc">${escapeHtml(s.description || '')}</p>
                    <div class="scenario-actions">
                      <button type="button" class="gold-btn" data-action="drill-start-curated" data-scenario-id="${escapeHtml(s.id)}">开始盲测</button>
                      <button type="button" class="ghost-btn" data-action="drill-curated-whatif" data-scenario-id="${escapeHtml(s.id)}">直接进平行宇宙</button>
                      <button type="button" class="ghost-btn" data-action="drill-curated-fork" data-scenario-id="${escapeHtml(s.id)}">搬上主牌桌亲打</button>
                    </div>
                  </article>`;
              })
              .join('')}
          </div>`;

    return `
      <div class="drillbank-layout">
        ${quizHtml}

        <section class="rs-card drillbank-section" aria-label="我的错题牌谱本">
          <div class="rs-card-head" style="margin-bottom:0;">
            <div>
              <h2 class="rs-card-title">我的错题牌谱本</h2>
              <span class="rs-muted">
                ${
                  mistakes.length > 0
                    ? `共收录 ${mistakes.length} 道关键错题 · 待重考 ${unmasteredCount} 道 · 已掌握 ${masteredCount} 道（单次 ≥90 分或连对 2 次即掌握）`
                    : '自动捕捉对局中的关键失误，按间隔重复盲测强化肌肉记忆'
                }
              </span>
            </div>
            ${clearMistakesControls}
          </div>
          ${mistakesBodyHtml}
        </section>

        <section class="rs-card drillbank-section" aria-label="6 道精选四川血战经典残局">
          <div class="rs-card-head" style="margin-bottom:0;">
            <div>
              <h2 class="rs-card-title">6 道精选四川血战经典残局</h2>
              <span class="rs-muted">严格 108 张牌守恒 · 纯正血战番型 · 支持任意牌风视角盲测、平行宇宙推演与搬上主牌桌亲打</span>
            </div>
            <span class="rs-pill is-gold">共 ${scenarios.length} 题</span>
          </div>
          ${scenariosBodyHtml}
        </section>
      </div>
    `;
  }

  _renderQuizStageHtml(quiz) {
    const activeProfile = this.activeStyleProfile || this._resolveActiveProfile();
    const snap = normalizeSnapshotFromRaw(
      quiz.beforeSnapshot,
      {
        actorSeat: 0,
        tile: quiz.beforeSnapshot?.pendingClaim?.tile || quiz.beforeSnapshot?.lastDiscard?.tile || null,
      },
      quiz.episode
    );

    const answered = Boolean(quiz.chosenOption && quiz.evalResult);
    const ev = quiz.evalResult;
    const score = answered ? clamp(Math.round(toNum(ev.score, 0)), 0, 100) : null;
    const passed = answered && score >= 80;

    // 盲测选项网格（作答前严格隐藏任何静态分/AI推荐/实际选择剧透！）
    const optionsHtml = quiz.options
      .map((opt) => {
        const isChosen = answered && opt.key === quiz.chosenKey;
        const isOptimal = answered && isOptionMatchingEvalBest(opt, ev, quiz.stepType);
        const stateCls = !answered
          ? ''
          : isChosen
            ? passed
              ? 'is-correct'
              : 'is-wrong'
            : isOptimal
              ? 'is-correct'
              : '';

        const cleanLabel = cleanQuizOptionLabel(opt);
        const visual = opt.tile
          ? renderMiniTileHtml(opt.tile, { size: 'md', highlight: isChosen || isOptimal })
          : opt.suit && SUIT_META[opt.suit]
            ? `<span class="rs-suit-seal" style="background:${SUIT_META[opt.suit].color}">缺${escapeHtml(SUIT_META[opt.suit].name)}</span>`
            : `<span class="rs-suit-seal" style="background:#174c37">${escapeHtml(cleanLabel.slice(0, 2))}</span>`;

        const badgeRow = answered
          ? `<div class="rs-btn-row" style="justify-content:center;gap:4px;min-height:18px;">
              ${isChosen ? `<span class="rs-badge-xs ${passed ? 'is-best' : 'is-actual'}">你的作答</span>` : ''}
              ${isOptimal ? '<span class="rs-badge-xs is-best">当前牌风最优</span>' : ''}
            </div>`
          : '';

        return `
          <button
            type="button"
            class="rs-alt-card alt-tile-btn quiz-option-btn ${stateCls}"
            data-action="quiz-pick-option"
            data-key="${escapeHtml(opt.key)}"
            aria-pressed="${isChosen ? 'true' : 'false'}"
          >
            ${badgeRow}
            ${visual}
            <div class="rs-alt-name">${escapeHtml(cleanLabel)}</div>
          </button>`;
      })
      .join('');

    // 作答后的实时评分与教练反馈面板
    let feedbackHtml = '';
    if (answered && ev) {
      const grade = ev.grade || scoreToGrade(score);
      const quality = gradeToQualityLabel(grade, score);
      const top3 = normalizeCandidates(ev).slice(0, 3);
      const crossInfo = extractCrossStyleInfo(ev, quiz.episode, quiz.stepIndex, activeProfile);
      const crossHtml = renderCrossStyleCardHtml(crossInfo, quiz.stepIndex, { mode: 'replay', fromQuiz: true });

      const masteryBanner =
        quiz.source === 'mistake' && quiz.mistakeRecord
          ? quiz.mistakeRecord.mastered
            ? `<span class="mistake-status-pill is-mastered">🎉 错题已掌握！（连对 ${quiz.mistakeRecord.correctStreak} 次）</span>`
            : `<span class="mistake-status-pill is-pending">错题进度：连对 ${quiz.mistakeRecord.correctStreak}/2（单次 ≥90 分或连对 2 次即掌握）</span>`
          : '';

      const top3TableHtml =
        top3.length > 0
          ? `
            <div style="overflow-x:auto;">
              <table class="rs-table">
                <thead>
                  <tr>
                    <th>Top-3 推荐顺位</th>
                    <th>向听</th>
                    <th>有效进张</th>
                    <th>安全度</th>
                    <th>综合分</th>
                  </tr>
                </thead>
                <tbody>
                  ${top3
                    .map((c, idx) => {
                      const rowCls = [c.isBest ? 'is-best-row' : '', c.isActual ? 'is-actual-row' : '']
                        .filter(Boolean)
                        .join(' ');
                      return `
                        <tr class="${rowCls}">
                          <td>
                            <div class="rs-cand-cell">
                              <span class="rs-muted">#${idx + 1}</span>
                              ${c.tile ? renderMiniTileHtml(c.tile, { size: 'xs' }) : ''}
                              <strong>${escapeHtml(c.label)}</strong>
                              ${c.isBest ? '<span class="rs-badge-xs is-best">最优</span>' : ''}
                              ${c.isActual ? '<span class="rs-badge-xs is-both">你的选择</span>' : ''}
                            </div>
                          </td>
                          <td>${escapeHtml(formatShanten(c.shanten))}</td>
                          <td>${c.acceptance !== null ? `${c.acceptance} 张` : '—'}</td>
                          <td>${escapeHtml(formatSafety(c.safety))}</td>
                          <td><strong>${c.score !== null ? Math.round(c.score) : '—'}</strong></td>
                        </tr>`;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>`
          : '';

      const otherLenses = LENS_MODES.filter((m) => m.id !== activeProfile.mode);

      feedbackHtml = `
        <div class="quiz-feedback ${passed ? 'is-pass' : 'is-fail'}" role="status">
          <div class="rs-card-head" style="margin-bottom:0;">
            <div class="rs-meta-row">
              <span class="rs-pill ${passed ? 'is-good' : 'is-bad'}">${passed ? '✓ 盲测通过' : '✕ 仍可优化'} · ${escapeHtml(grade)}（${escapeHtml(quality)}）${score}分</span>
              <span class="rs-pill rs-pill-violet">判分视角：${escapeHtml(activeProfile.shortName || activeProfile.name)}</span>
              ${masteryBanner}
            </div>
            <button type="button" class="ghost-btn" data-action="quiz-reset-answer">再盲测一次</button>
          </div>

          <div>
            ${ev.summary ? `<strong style="display:block;margin-bottom:4px;">${escapeHtml(ev.summary)}</strong>` : ''}
            <span>${escapeHtml(ev.coachingTip || '请对照下方 Top-3 候选与跨牌风视角深入复盘。')}</span>
          </div>

          ${crossHtml}
          ${top3TableHtml}

          <div class="rs-btn-row" style="justify-content:space-between;padding-top:4px;border-top:1px solid rgb(255 255 255 / 0.1);">
            <div class="rs-btn-row">
              <span class="rs-muted" style="font-size:11.5px;">换另一牌风视角重看：</span>
              ${otherLenses
                .map(
                  (l) => `
                  <button
                    type="button"
                    class="rs-lens-btn"
                    style="border:1px solid rgb(226 192 122 / 0.28);"
                    data-action="switch-style-lens"
                    data-style-mode="${l.id}"
                  >${l.icon} ${escapeHtml(l.label)}</button>`
                )
                .join('')}
            </div>

            <div class="rs-btn-row">
              <button type="button" class="ghost-btn" data-action="quiz-goto-whatif">进平行宇宙推演对比</button>
              <button type="button" class="ghost-btn" data-action="quiz-fork-orig">原位搬上主牌桌</button>
              <button type="button" class="gold-btn" data-action="quiz-fork-chosen">🚀 从此局搬上主牌桌亲打</button>
            </div>
          </div>
        </div>`;
    }

    const masteryPillHead =
      quiz.source === 'mistake' && quiz.mistakeRecord
        ? quiz.mistakeRecord.mastered
          ? '<span class="mistake-status-pill is-mastered">✓ 已掌握</span>'
          : `<span class="mistake-status-pill is-pending">待重考 · 连对 ${quiz.mistakeRecord.correctStreak || 0}/2</span>`
        : `<span class="scenario-diff">${escapeHtml(quiz.difficulty)}</span>`;

    return `
      <section class="quiz-stage" aria-label="交互式盲测特训舞台">
        <div class="rs-card-head" style="margin-bottom:0;">
          <div class="rs-meta-row">
            <span class="scenario-cat">${escapeHtml(quiz.category)}</span>
            ${masteryPillHead}
            <h2 class="rs-card-title" style="font-size:15.5px;">${escapeHtml(quiz.title)}</h2>
            <span class="rs-pill rs-pill-violet">当前牌风：${escapeHtml(activeProfile.shortName || activeProfile.name)}</span>
          </div>
          <div class="rs-btn-row">
            <button
              type="button"
              class="${quiz.godMode ? 'gold-btn' : 'ghost-btn'}"
              data-action="quiz-toggle-god"
              aria-pressed="${quiz.godMode ? 'true' : 'false'}"
            >${quiz.godMode ? '上帝视角（已展示暗牌）' : '盲测实战视角（隐藏对手暗牌）'}</button>
            <button type="button" class="ghost-btn" data-action="quiz-close">收起测验舞台</button>
          </div>
        </div>

        <div class="quiz-question">${escapeHtml(quiz.questionPrompt)}</div>

        ${renderMiniTableHtml(snap, {
          godMode: quiz.godMode,
          stepLabel: `${quiz.turnNumber > 0 ? `第 ${quiz.turnNumber} 巡` : '开局'} · ${answered ? '已揭晓评估' : '请独立判断出招'}`,
        })}

        <div>
          <div class="rs-card-head" style="margin-bottom:8px;">
            <strong style="font-size:13px;color:var(--gold-bright,#f5d68e);">
              ${answered ? '你的作答与最优对照（点击其他选项也可切换试评）：' : '请选择你的实战打法（盲测期间隐藏 AI 评分提示）：'}
            </strong>
          </div>
          <div class="quiz-options-grid" role="group" aria-label="盲测候选打法">
            ${optionsHtml}
          </div>
        </div>

        ${feedbackHtml}
      </section>
    `;
  }
}
