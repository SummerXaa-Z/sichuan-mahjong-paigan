/**
 * 牌感 · 四川血战麻将实战训练场 主控制器
 *
 * 整合模块：
 * - 真实牌感仪式：掷骰自判开门方位 → 顺时针自数留墩切口 → 牌墙手抓/杠尾岭上补牌 → 零自动理牌物理拖拽
 * - 四川血战到底（正统核心番型：平胡/大对儿/清一色/暗七对/龙七对/金钩钓/杠与根/杠上花炮/抢杠胡/自摸，无断幺九与门前清）
 * - Agent 级全轨迹评测：每手决策打分 + 逐巡回放 + 同牌山 & 防结果论蒙特卡洛平行宇宙 + 从任意一手分叉接管重打
 * - 因人而异牌风系统：均衡/稳健小胡/极致大牌/顺我习惯自适应学习 + 三轴自由微调
 * - 个人错题牌谱本 + 6 道精选四川残局 + 确定性种子二刷对照
 */

import {
  SUITS,
  SUIT_META,
  createSichuanDeck,
  shuffleDeck,
  tileShortLabel,
  renderTileFaceSvg,
} from './tiles.js';
import {
  SEATS,
  computeOpeningWall,
  buildWallStacks,
  computeBreakPoint,
  createWallState,
  createDealingSchedule,
  peekNextHeadStacks,
  peekDealerJumpDraw,
  peekNextTailDraw,
  drawFromHead,
  drawDealerJump,
  drawFromTail,
  getRemainingWallCount,
  getVisibleTileCounts,
  evaluateWin,
  findWaitingTiles,
  evaluateHandTidiness,
  hasVoidSuit,
  sortWinnersBySeatOrder,
  findQiangGangWinners,
  resolveZimoWinTile,
  recordKongPayout,
  applyCallTransfer,
  applyTaxRefund,
  analyzeDiscardTenpaiMap,
  appendScoreLedgerEntry,
} from './rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from './rng.js';
import {
  chooseAiVoidSuit,
  chooseAiDiscard,
  shouldAiPong,
  shouldAiMingKong,
  findAiSelfKong,
  canAiHuOnDiscard,
} from './ai.js';
import {
  loadStyleState,
  saveStyleState,
  resetLearnedHabits,
  resolveStyleProfile,
  updateHabitsFromDecision,
} from './style-profile.js';
import {
  evaluateOpeningDecision,
  evaluateSortingDecision,
  evaluateSwapThreeDecision,
  evaluateVoidDecision,
  evaluateDiscardDecision,
  evaluateClaimDecision,
  evaluateSelfActionDecision,
  summarizeEpisodeEval,
} from './evaluator.js';
import {
  createBoardSnapshot,
  restoreWallStateFromSnapshot,
  EpisodeRecorder,
  saveEpisodeToHistory,
  loadEpisodeHistory,
  buildForkState,
} from './replay.js';
import {
  captureMistakesFromEpisode,
  loadMistakes,
  countUnmasteredMistakes,
  getCuratedScenarios,
} from './mistake-bank.js';
import {
  detectMobileViewport,
  normalizeTablePrefs,
  sortHandSichuan,
  moveTileByDelta,
  computeAutoTableDelays,
  describeAutoOpening,
} from './auto-table.js';
import {
  pickSwapDirection,
  findEligibleSwapSuits,
  validateSwapSelection,
  chooseAiSwapThree,
  executeSwapThree,
} from './swap-three.js';
import {
  isResumablePhase,
  saveLiveSession,
  loadLiveSession,
  clearLiveSession,
  summarizeLiveSession,
} from './live-session.js';
import { ReviewStudioUI } from './review-ui.js';
import { sound } from './sound.js';
import { HandReorderController } from './hand-dnd.js';

const STATS_KEY = 'mahjong-paigan-stats-v1';
const SETTINGS_KEY = 'mahjong-paigan-settings-v1';

function loadSettings() {
  const isMobile = detectMobileViewport();
  const tableDefaults = normalizeTablePrefs(null, isMobile);
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const prefs = normalizeTablePrefs(parsed, isMobile);
        return {
          countRule: parsed.countRule === 'min' ? 'min' : 'sum',
          dealerRule: parsed.dealerRule === 'rotate' ? 'rotate' : 'self',
          tableMode: prefs.tableMode,
          autoSort: prefs.autoSort,
          fastForwardAfterHu: prefs.fastForwardAfterHu,
          swapThree: Boolean(parsed.swapThree),
          taxRefund: typeof parsed.taxRefund === 'boolean' ? parsed.taxRefund : true,
          callTransfer: typeof parsed.callTransfer === 'boolean' ? parsed.callTransfer : true,
        };
      }
    }
  } catch {
    // ignore
  }
  return {
    countRule: 'sum',
    dealerRule: 'self',
    ...tableDefaults,
    swapThree: false,
    taxRefund: true,
    callTransfer: true,
  };
}

function saveSettings(
  countRule,
  dealerRule,
  tableMode = state.tableMode,
  autoSort = state.autoSort,
  fastForwardAfterHu = state.fastForwardAfterHu,
  swapThree = state.swapThree,
  taxRefund = state.taxRefund,
  callTransfer = state.callTransfer,
) {
  try {
    localStorage.setItem(
      SETTINGS_KEY,
      JSON.stringify({
        countRule,
        dealerRule,
        tableMode,
        autoSort,
        fastForwardAfterHu,
        swapThree,
        taxRefund,
        callTransfer,
      }),
    );
  } catch {
    // ignore
  }
}

function createDefaultStats() {
  return {
    roundsStarted: 0,
    wallAttempts: 0,
    wallFirstTryHits: 0,
    stackAttempts: 0,
    stackFirstTryHits: 0,
    currentStreak: 0,
    bestStreak: 0,
    sortSamples: [],
    evalScores: [],
    fullWins: 0,
  };
}

function safeNonNegInt(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function loadStats() {
  const def = createDefaultStats();
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return def;
    return {
      roundsStarted: safeNonNegInt(parsed.roundsStarted, 0),
      wallAttempts: safeNonNegInt(parsed.wallAttempts, 0),
      wallFirstTryHits: safeNonNegInt(parsed.wallFirstTryHits, 0),
      stackAttempts: safeNonNegInt(parsed.stackAttempts, 0),
      stackFirstTryHits: safeNonNegInt(parsed.stackFirstTryHits, 0),
      currentStreak: safeNonNegInt(parsed.currentStreak, 0),
      bestStreak: safeNonNegInt(parsed.bestStreak, 0),
      sortSamples: Array.isArray(parsed.sortSamples)
        ? parsed.sortSamples
            .filter((x) => x && typeof x === 'object' && Number.isFinite(Number(x.ms)) && Number.isFinite(Number(x.tidiness)))
            .map((x) => ({ ms: Math.max(0, Number(x.ms)), tidiness: Math.max(0, Math.min(100, Number(x.tidiness))) }))
            .slice(-50)
        : [],
      evalScores: Array.isArray(parsed.evalScores)
        ? parsed.evalScores
            .map((v) => Number(v))
            .filter((v) => Number.isFinite(v))
            .map((v) => Math.max(0, Math.min(100, v)))
            .slice(-50)
        : [],
      fullWins: safeNonNegInt(parsed.fullWins, 0),
    };
  } catch {
    return def;
  }
}

function saveStats(stats) {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  } catch {
    // ignore
  }
}

// 骰子 3x3 网格点数位置（1-based index 1..9）
const DIE_PIPS = {
  1: [5],
  2: [3, 7],
  3: [3, 5, 7],
  4: [1, 3, 7, 9],
  5: [1, 3, 5, 7, 9],
  6: [1, 3, 4, 6, 7, 9],
};

function renderDieFace(el, value) {
  el.dataset.value = String(value);
  const cells = [];
  const active = new Set(DIE_PIPS[value] || [5]);
  for (let pos = 1; pos <= 9; pos++) {
    if (active.has(pos)) {
      const isRed = value === 1 || value === 4;
      const isBig = value === 1;
      cells.push(`<span class="pip${isRed ? ' is-red' : ''}${isBig ? ' is-big' : ''}"></span>`);
    } else {
      cells.push('<span></span>');
    }
  }
  el.innerHTML = cells.join('');
}

// Safari <dialog closedby="any"> 渐进增强 fallback（遵循 Modern Web Guidance）
function installDialogClosedByFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  }
}

// Invoker Commands (command / commandfor) 轻量兼容
function installInvokerFallback() {
  if ('commandForElement' in HTMLButtonElement.prototype) return;
  for (const btn of document.querySelectorAll('button[command="show-modal"][commandfor]')) {
    btn.addEventListener('click', () => {
      const dlg = document.getElementById(btn.getAttribute('commandfor'));
      if (dlg && !dlg.open) dlg.showModal();
    });
  }
}

// ---------- 全局游戏状态 ----------

const savedSettings = loadSettings();

const state = {
  gameMode: 'full', // 'full' | 'drill'
  coachMode: 'coach', // 'coach' | 'strict'
  countRule: savedSettings.countRule, // 'sum' | 'min'
  dealerRule: savedSettings.dealerRule, // 'self' | 'rotate'
  tableMode: savedSettings.tableMode, // 'auto' | 'manual'
  autoSort: savedSettings.autoSort, // boolean（自动桌下是否自动按花色理牌）
  fastForwardAfterHu: savedSettings.fastForwardAfterHu,
  swapThree: Boolean(savedSettings.swapThree),
  taxRefund: savedSettings.taxRefund !== false,
  callTransfer: savedSettings.callTransfer !== false,
  kongPayouts: [],
  scoreLedger: [],
  swapDone: false,
  swapSelectedIds: [],
  swapReceivedIds: [],
  swapSummary: null,
  pendingResumeSession: null,
  fastForwardActive: false,
  selectedTileId: null,
  styleState: loadStyleState(),

  seedStr: '',
  seedInt: 0,
  rng: Math.random,

  phase: 'READY', // READY | PICK_WALL | PICK_STACK | DEALING | SORT_AND_VOID | PLAY_DRAW | PLAY_DISCARD | CLAIM_PROMPT | ROUND_END
  dealerSeat: 0,
  roundNo: 0,
  scores: [100, 100, 100, 100],
  roundStartScores: [100, 100, 100, 100],

  dice: { d1: 1, d2: 1 },
  opening: null,
  breakPoint: null,
  wallStacks: [],
  wallState: null,

  // 轨迹录制与评测
  recorder: null,
  lastEpisode: null,
  latestDecisionStep: null,
  forkMeta: null, // { sourceEpisode, sourceSeedStr, forkedFromStep, appliedAltAction }

  // 本局牌感指标
  roundMetrics: {
    wallMistakes: 0,
    stackMistakes: 0,
    sortStartTime: 0,
    sortElapsedMs: 0,
    sortLocked: false,
    reorderActions: 0,
    finalTidiness: 0,
  },

  // 发牌计划
  dealSchedule: [],
  dealIndex: 0,

  // 四家手牌/副露/牌河/状态（0=自己）
  hands: [[], [], [], []],
  melds: [[], [], [], []],
  rivers: [[], [], [], []],
  voidSuits: [null, null, null, null],
  huRecords: [],

  // 实战回合
  turnSeat: 0,
  turnCount: 0,
  drawnTileId: null,
  pendingKongDraw: false,
  lastActionWasKong: false,
  lastDiscard: null,
  pendingClaim: null,
  _lastLiveSessionSig: '',
  highlightedCode: null,

  // 定时器句柄
  timers: [],
  sortRafId: 0,
  demoRunning: false,
  stats: loadStats(),
};

// ---------- DOM 引用 ----------

const dom = {
  livePolite: document.getElementById('live-polite'),
  liveAssertive: document.getElementById('live-assertive'),
  hudStreak: document.getElementById('hud-streak'),
  hudRemaining: document.getElementById('hud-remaining'),
  hudSeed: document.getElementById('hud-seed'),
  styleModeSelect: document.getElementById('style-mode-select'),
  btnSeedReplay: document.getElementById('btn-seed-replay'),
  btnReviewStudio: document.getElementById('btn-review-studio'),
  btnMistakeDrill: document.getElementById('btn-mistake-drill'),
  mistakeBadge: document.getElementById('mistake-badge'),
  btnMobileMenu: document.getElementById('btn-mobile-menu'),
  mobileMenuBadge: document.getElementById('mobile-menu-badge'),
  mobileMenuDialog: document.getElementById('mobile-menu-dialog'),
  mobileStyleSelect: document.getElementById('mobile-style-select'),
  btnMobileAutoSort: document.getElementById('btn-mobile-autosort'),
  btnMobileSwapThree: document.getElementById('btn-mobile-swap-three'),
  btnMobileTaxRefund: document.getElementById('btn-mobile-tax-refund'),
  btnMobileCallTransfer: document.getElementById('btn-mobile-call-transfer'),
  btnMobileMute: document.getElementById('btn-mobile-mute'),
  mobileMistakeCount: document.getElementById('mobile-mistake-count'),
  mobileSeedLabel: document.getElementById('mobile-seed-label'),
  touchTileBar: document.getElementById('touch-tile-bar'),
  dockHint: document.getElementById('dock-hint'),
  btnSortHand: document.getElementById('btn-sort-hand'),
  btnFastForward: document.getElementById('btn-fast-forward'),
  settingAutoSort: document.getElementById('setting-auto-sort'),
  settingSwapThree: document.getElementById('setting-swap-three'),
  settingTaxRefund: document.getElementById('setting-tax-refund'),
  settingCallTransfer: document.getElementById('setting-call-transfer'),
  die1: document.getElementById('die-1'),
  die2: document.getElementById('die-2'),
  diceSummary: document.getElementById('dice-summary'),
  centerLastDiscard: document.getElementById('center-last-discard'),
  tenpaiPill: document.getElementById('tenpai-pill'),
  flowStepper: document.getElementById('flow-stepper'),
  phaseTitle: document.getElementById('phase-title'),
  phaseDesc: document.getElementById('phase-desc'),
  phaseActions: document.getElementById('phase-actions'),
  tableToast: document.getElementById('table-toast'),
  tableCallout: document.getElementById('table-callout'),
  forkBanner: document.getElementById('fork-banner'),
  liveEvalSlot: document.getElementById('live-eval-slot'),
  playerHand: document.getElementById('player-hand'),
  actionBar: document.getElementById('action-bar'),
  tidyScore: document.getElementById('tidy-score'),
  sortTimer: document.getElementById('sort-timer'),
  btnCheckWait: document.getElementById('btn-check-wait'),
  btnCoachDemo: document.getElementById('btn-coach-demo'),
  btnMute: document.getElementById('btn-mute'),
  btnNewRound: document.getElementById('btn-new-round'),
  settingCountRule: document.getElementById('setting-count-rule'),
  settingDealerRule: document.getElementById('setting-dealer-rule'),
  sliderSpeed: document.getElementById('slider-speed'),
  sliderBigHand: document.getElementById('slider-bighand'),
  sliderSafety: document.getElementById('slider-safety'),
  valSpeed: document.getElementById('val-speed'),
  valBigHand: document.getElementById('val-bighand'),
  valSafety: document.getElementById('val-safety'),
  stylePersonaPreview: document.getElementById('style-persona-preview'),
  btnResetHabits: document.getElementById('btn-reset-habits'),
  rulesDialog: document.getElementById('rules-dialog'),
  statsDialog: document.getElementById('stats-dialog'),
  statsBody: document.getElementById('stats-body'),
  waitDialog: document.getElementById('wait-dialog'),
  waitBody: document.getElementById('wait-body'),
  seedDialog: document.getElementById('seed-dialog'),
  seedInput: document.getElementById('seed-input'),
  btnCopySeed: document.getElementById('btn-copy-seed'),
  roundEndDialog: document.getElementById('round-end-dialog'),
  roundEndTitle: document.getElementById('round-end-title'),
  roundEndBody: document.getElementById('round-end-body'),
  reviewDialog: document.getElementById('review-dialog'),
};

function getActiveStyleProfile() {
  return resolveStyleProfile(state.styleState);
}

function schedule(fn, ms) {
  const id = setTimeout(() => {
    state.timers = state.timers.filter((t) => t !== id);
    fn();
  }, ms);
  state.timers.push(id);
  return id;
}

function clearAllTimers() {
  for (const id of state.timers) clearTimeout(id);
  state.timers = [];
  if (state.sortRafId) {
    cancelAnimationFrame(state.sortRafId);
    state.sortRafId = 0;
  }
  state.demoRunning = false;
}

let toastTimer = null;
function showToast(msg, variant = 'info', duration = 2600) {
  clearTimeout(toastTimer);
  dom.tableToast.textContent = msg;
  dom.tableToast.className = `table-toast${variant === 'error' ? ' is-error' : variant === 'success' ? ' is-success' : ''}`;
  dom.tableToast.hidden = false;
  announce(msg, variant === 'error');
  toastTimer = setTimeout(() => {
    dom.tableToast.hidden = true;
  }, duration);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let calloutTimer = null;
function showTableCallout(text, kind = 'hu') {
  if (!dom.tableCallout) return;
  clearTimeout(calloutTimer);
  dom.tableCallout.className = `table-callout is-${kind}`;
  dom.tableCallout.innerHTML = `<span class="table-callout-badge">${escapeHtml(text)}</span>`;
  dom.tableCallout.hidden = false;
  calloutTimer = setTimeout(() => {
    dom.tableCallout.hidden = true;
  }, 900);
}

const scoreDeltaTimers = [null, null, null, null];
function clearScoreDeltas() {
  for (let seat = 0; seat < 4; seat++) {
    clearTimeout(scoreDeltaTimers[seat]);
    scoreDeltaTimers[seat] = null;
    const el = document.querySelector(`[data-score-delta="${seat}"]`);
    if (el) {
      el.hidden = true;
      el.textContent = '';
      el.classList.remove('is-pos', 'is-neg');
    }
  }
}

function showScoreDeltas(deltas) {
  if (!Array.isArray(deltas)) return;
  for (let seat = 0; seat < 4; seat++) {
    const delta = Number(deltas[seat]) || 0;
    if (delta === 0) continue;
    const el = document.querySelector(`[data-score-delta="${seat}"]`);
    if (!el) continue;
    clearTimeout(scoreDeltaTimers[seat]);
    el.classList.remove('is-pos', 'is-neg');
    void el.offsetWidth;
    el.textContent = delta > 0 ? `+${delta}` : `${delta}`;
    el.classList.add(delta > 0 ? 'is-pos' : 'is-neg');
    el.hidden = false;
    scoreDeltaTimers[seat] = setTimeout(() => {
      el.hidden = true;
      el.textContent = '';
      el.classList.remove('is-pos', 'is-neg');
      scoreDeltaTimers[seat] = null;
    }, 2500);
  }
}

let announceResetTimer = null;
function announce(text, urgent = false) {
  const el = urgent ? dom.liveAssertive : dom.livePolite;
  if (!el) return;
  el.textContent = '';
  clearTimeout(announceResetTimer);
  announceResetTimer = setTimeout(() => {
    el.textContent = text;
  }, 24);
}

// ---------- 复盘评测室控制器 ----------

const reviewUI = new ReviewStudioUI({
  dialogEl: dom.reviewDialog,
  getStyleState: () => state.styleState,
  onStyleModeChange: (mode) => {
    if (state.styleState.mode !== mode) {
      state.styleState.mode = mode;
      saveStyleState(state.styleState);
      syncStyleControlsUI();
    }
  },
  onForkToLive: (episode, stepIndex, altAction) => {
    if (dom.reviewDialog.open) dom.reviewDialog.close();
    loadForkIntoLiveTable(episode, stepIndex, altAction);
  },
  onAnnounce: (msg) => announce(msg),
});

function buildCurrentPreviewEpisode() {
  if (state.lastEpisode && state.phase === 'ROUND_END') {
    return state.lastEpisode;
  }
  if (!state.recorder || state.recorder.steps.length === 0) {
    const history = loadEpisodeHistory();
    return history[0] || null;
  }
  const decisionEntries = state.recorder.steps
    .filter((s) => s.decisionEval)
    .map((s) => ({ ...s.decisionEval, stepIndex: s.stepIndex, turnNumber: s.turnNumber, label: s.label }));
  const evalSummary = summarizeEpisodeEval(decisionEntries, {
    styleProfile: getActiveStyleProfile(),
    scores: state.scores,
    startScores: state.roundStartScores,
  });
  return {
    id: state.recorder.id,
    createdAt: state.recorder.createdAt,
    seedStr: state.seedStr,
    seedInt: state.seedInt,
    dealerSeat: state.dealerSeat,
    countRule: state.countRule,
    gameMode: state.gameMode,
    coachMode: state.coachMode,
    styleProfile: getActiveStyleProfile(),
    inProgress: true,
    headline: '进行中牌局 · 实时复盘预览',
    finalScores: [...state.scores],
    huRecords: state.huRecords.map((r) => ({ ...r })),
    roundMetrics: { ...state.roundMetrics },
    steps: state.recorder.steps,
    evalSummary,
  };
}

function updateLiveEvalUI() {
  if (!dom.liveEvalSlot) return;
  if (!state.latestDecisionStep || !state.latestDecisionStep.decisionEval) {
    if (state.coachMode === 'strict' && state.recorder?.steps.length) {
      reviewUI.renderLiveDecisionBadge(dom.liveEvalSlot, null, 'strict', null);
    } else {
      dom.liveEvalSlot.innerHTML = '';
    }
    return;
  }
  reviewUI.renderLiveDecisionBadge(
    dom.liveEvalSlot,
    state.latestDecisionStep,
    state.coachMode,
    (stepIndex) => {
      const ep = buildCurrentPreviewEpisode();
      if (ep) reviewUI.openEpisode(ep, stepIndex, 'replay');
    },
  );
}

function getTimingDelays() {
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || false;
  return computeAutoTableDelays({
    reducedMotion,
    fastForward: state.fastForwardActive,
  });
}

function applyAutoSortIfEnabled({ keepDrawn = false } = {}) {
  if (state.tableMode !== 'auto' || !state.autoSort) return;
  if (state.hands[0].length <= 1) return;
  state.hands[0] = sortHandSichuan(state.hands[0], state.voidSuits[0], {
    keepDrawnTileId: keepDrawn ? state.drawnTileId : null,
  });
}

function syncTableModeUI() {
  document.body.dataset.tableMode = state.tableMode;
  for (const b of document.querySelectorAll('[data-table-mode]')) {
    const active = b.dataset.tableMode === state.tableMode;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', String(active));
  }
  if (dom.settingAutoSort) {
    dom.settingAutoSort.value = state.autoSort ? 'auto' : 'manual';
  }
  if (dom.settingSwapThree) {
    dom.settingSwapThree.value = state.swapThree ? 'on' : 'off';
  }
  if (dom.settingTaxRefund) {
    dom.settingTaxRefund.value = state.taxRefund ? 'on' : 'off';
  }
  if (dom.settingCallTransfer) {
    dom.settingCallTransfer.value = state.callTransfer ? 'on' : 'off';
  }
  if (dom.btnMobileAutoSort) {
    dom.btnMobileAutoSort.textContent = `自动理牌：${state.autoSort ? '开' : '关'}`;
    dom.btnMobileAutoSort.setAttribute('aria-pressed', String(state.autoSort));
  }
  if (dom.btnMobileSwapThree) {
    dom.btnMobileSwapThree.textContent = `换三张：${state.swapThree ? '开' : '关'}`;
    dom.btnMobileSwapThree.setAttribute('aria-pressed', String(state.swapThree));
  }
  if (dom.btnMobileTaxRefund) {
    dom.btnMobileTaxRefund.textContent = `流局退税：${state.taxRefund ? '开' : '关'}`;
    dom.btnMobileTaxRefund.setAttribute('aria-pressed', String(state.taxRefund));
  }
  if (dom.btnMobileCallTransfer) {
    dom.btnMobileCallTransfer.textContent = `呼叫转移：${state.callTransfer ? '开' : '关'}`;
    dom.btnMobileCallTransfer.setAttribute('aria-pressed', String(state.callTransfer));
  }
  if (dom.btnSortHand) {
    dom.btnSortHand.hidden = !(state.tableMode === 'auto' && state.hands[0].length > 1);
  }
  if (dom.dockHint) {
    if (state.tableMode === 'auto' && state.autoSort) {
      dom.dockHint.textContent =
        '操作提示：轻点选牌看听口预览，再点或双击打出 · 热键：R 开局 / 1-3 定缺 / H 胡 / P 碰 / K 杠 / Esc 过 / V 复盘';
    } else if (state.tableMode === 'auto') {
      dom.dockHint.textContent =
        '操作提示：按住手牌左右拖动插牌，也可点「一键理牌」 · 轮到出牌时双击或点「打出」 · 热键：H 胡 / P 碰 / K 杠 / Esc 过';
    } else {
      dom.dockHint.textContent =
        '手感说明：按住手牌左右拖动插牌（绝不自动排序） · 轮到出牌时双击或向上拖直接打出 · 键盘 Tab + Space/←/→ 理牌 · 热键：R 掷骰 / D 抓牌 / H 胡 / P 碰 / K 杠 / Esc 过';
    }
  }
}

function getCoachTenpaiDiscardMap() {
  if (
    state.coachMode !== 'coach' ||
    state.phase !== 'PLAY_DISCARD' ||
    state.turnSeat !== 0 ||
    !state.voidSuits[0]
  ) {
    return new Map();
  }
  const vis = getVisibleTileCounts(state.hands, state.melds, state.rivers, 0);
  return analyzeDiscardTenpaiMap(state.hands[0], state.melds[0], state.voidSuits[0], vis);
}

function formatDiscardTenpaiBrief(info) {
  if (!info || !Array.isArray(info.waits) || info.waits.length === 0) return '';
  const shown = info.waits.slice(0, 3).map((w) => tileShortLabel(w)).join('·');
  const tail = info.waitCount > 3 ? ` 等${info.waitCount}门` : '';
  const fanPart = info.maxFan > 0 ? `·最高${info.maxFan}番` : '·平胡';
  return `打出听 ${shown}${tail}（余${info.liveTotal}张${fanPart}）`;
}

function renderTouchTileBar() {
  if (!dom.touchTileBar) return;
  const tile = state.selectedTileId ? state.hands[0].find((t) => t.id === state.selectedTileId) : null;
  const isPlayerTurnDiscard = state.phase === 'PLAY_DISCARD' && state.turnSeat === 0;
  const playerHasHu = state.huRecords.some((r) => r.seat === 0) && state.phase !== 'ROUND_END';
  const isMobile = detectMobileViewport();

  if (dom.btnFastForward) {
    dom.btnFastForward.hidden = !playerHasHu;
    dom.btnFastForward.textContent = state.fastForwardActive ? '快进中 ⚡' : '快进观战';
  }
  if (dom.btnSortHand) {
    dom.btnSortHand.hidden = !(state.tableMode === 'auto' && state.hands[0].length > 1);
  }

  dom.touchTileBar.classList.remove('is-idle');

  if (playerHasHu) {
    dom.touchTileBar.hidden = false;
    dom.touchTileBar.innerHTML = `
      <span class="touch-tile-info">你已胡牌！其余三家继续血战到底</span>
      <button type="button" class="gold-btn touch-sort-btn" data-touch-act="toggle-ff">${state.fastForwardActive ? '恢复常速观看' : '⚡ 快进观战完局'}</button>
    `;
    dom.touchTileBar.querySelector('[data-touch-act="toggle-ff"]')?.addEventListener('click', () => {
      state.fastForwardActive = !state.fastForwardActive;
      renderTouchTileBar();
    });
    return;
  }

  if (state.phase === 'SWAP_THREE') {
    dom.touchTileBar.hidden = false;
    dom.touchTileBar.classList.add('is-idle');
    const picked = state.swapSelectedIds.length;
    dom.touchTileBar.innerHTML = `<span class="touch-tile-info">换三张：已选 <strong>${picked}/3</strong> 张同花色牌（点手牌选/取消）</span>`;
    return;
  }

  if (!tile) {
    // 换三张刚结束后在定缺前常驻展示换牌结果，避免提示条消失后忘掉收进的三张牌
    if (state.phase === 'SORT_AND_VOID' && state.swapSummary) {
      dom.touchTileBar.hidden = false;
      dom.touchTileBar.classList.add('is-idle', 'is-swap-recap');
      dom.touchTileBar.innerHTML = `<span class="touch-tile-info">${escapeHtml(state.swapSummary)}</span>`;
      return;
    }
    // 移动端保留固定高度占位条，彻底消除选牌时手牌向下跳动 50px 的误触问题
    if (isMobile && (state.phase === 'PLAY_DISCARD' || state.phase === 'PLAY_DRAW' || state.phase === 'SORT_AND_VOID')) {
      dom.touchTileBar.hidden = false;
      dom.touchTileBar.classList.add('is-idle');
      dom.touchTileBar.classList.remove('is-swap-recap');
      const idleText =
        state.phase === 'SORT_AND_VOID'
          ? '先在上方选定缺花色，或轻点手牌微调位置'
          : isPlayerTurnDiscard
            ? '轻点选牌 → 点右侧打出（或双击/上滑出牌）'
            : '等待其他三家行动中…';
      dom.touchTileBar.innerHTML = `<span class="touch-tile-info">${idleText}</span>`;
    } else {
      dom.touchTileBar.hidden = true;
      dom.touchTileBar.classList.remove('is-swap-recap');
      dom.touchTileBar.innerHTML = '';
    }
    return;
  }

  dom.touchTileBar.classList.remove('is-swap-recap');
  const voidSuit = state.voidSuits[0];
  const mustPlayVoid = isPlayerTurnDiscard && voidSuit && state.hands[0].some((t) => t.suit === voidSuit);
  const blockedByVoid = mustPlayVoid && tile.suit !== voidSuit;
  const label = tileShortLabel(tile);
  const idx = state.hands[0].findIndex((t) => t.id === tile.id);
  const canShift = state.hands[0].length > 1 && !(state.tableMode === 'auto' && state.autoSort);

  // 教练模式下，展示该牌已见张数（手牌+副露+四河）与打出后精准听口预览
  let seenHint = '';
  let discardTenpaiHint = '';
  if (state.coachMode === 'coach') {
    const vis = getVisibleTileCounts(state.hands, state.melds, state.rivers, 0);
    const seen = vis.get(tile.code) || 0;
    seenHint = ` · 已见${seen}/4`;
    if (isPlayerTurnDiscard && !blockedByVoid && voidSuit) {
      const tenpaiMap = analyzeDiscardTenpaiMap(state.hands[0], state.melds[0], voidSuit, vis);
      const tenpaiInfo = tenpaiMap.get(tile.code);
      if (tenpaiInfo) {
        discardTenpaiHint = ` <span class="touch-tenpai-chip">${escapeHtml(formatDiscardTenpaiBrief(tenpaiInfo))}</span>`;
      }
    }
  }

  const parts = [`<span class="touch-tile-info">已选：<strong>${label}</strong>${seenHint}${discardTenpaiHint}</span>`];
  if (isPlayerTurnDiscard) {
    parts.push(
      `<button type="button" class="claim-btn touch-discard-btn" data-touch-act="discard" ${blockedByVoid ? 'disabled title="手上还有缺门牌，必须先打缺门"' : ''}>${blockedByVoid ? `须先打缺${SUIT_META[voidSuit].name}` : `打出 ${label}`}</button>`,
    );
  }
  if (canShift) {
    parts.push(
      `<button type="button" class="ghost-btn touch-sort-btn" data-touch-act="shift-left" ${idx <= 0 ? 'disabled' : ''}>◀ 左移</button>`,
      `<button type="button" class="ghost-btn touch-sort-btn" data-touch-act="shift-right" ${idx >= state.hands[0].length - 1 ? 'disabled' : ''}>右移 ▶</button>`,
    );
  }
  if (state.tableMode === 'auto' && !state.autoSort && state.hands[0].length > 1) {
    parts.push(`<button type="button" class="ghost-btn touch-sort-btn" data-touch-act="sort-now">理牌</button>`);
  }

  dom.touchTileBar.hidden = false;
  dom.touchTileBar.innerHTML = parts.join('');

  dom.touchTileBar.querySelector('[data-touch-act="discard"]')?.addEventListener('click', () => {
    handlePlayerDiscard(tile.id);
  });
  dom.touchTileBar.querySelector('[data-touch-act="shift-left"]')?.addEventListener('click', () => {
    shiftSelectedTile(-1);
  });
  dom.touchTileBar.querySelector('[data-touch-act="shift-right"]')?.addEventListener('click', () => {
    shiftSelectedTile(1);
  });
  dom.touchTileBar.querySelector('[data-touch-act="sort-now"]')?.addEventListener('click', () => {
    handleManualAutoSortClick();
  });
}

function renderCenterLastDiscardAndTenpai() {
  // 1. 中央大号最近出牌 + 局数与余牌预警条（实战中解决手机端看 18px 牌河费眼问题）
  if (dom.centerLastDiscard) {
    const inPlay = state.phase === 'PLAY_DRAW' || state.phase === 'PLAY_DISCARD' || state.phase === 'CLAIM_PROMPT';
    if (inPlay && state.lastDiscard?.tile) {
      const rem = state.wallState ? getRemainingWallCount(state.wallState) : 0;
      const lowWallCls = rem <= 12 ? ' is-low-wall' : '';
      const who = SEATS[state.lastDiscard.seat]?.short || '';
      const t = state.lastDiscard.tile;
      dom.centerLastDiscard.hidden = false;
      dom.centerLastDiscard.classList.toggle('is-low-wall', rem <= 12);
      dom.centerLastDiscard.innerHTML = `
        <div class="zoom-tile" aria-hidden="true">${renderTileFaceSvg(t.suit, t.rank)}</div>
        <div class="last-discard-meta">
          <span class="last-discard-who">${who}打出 <strong>${tileShortLabel(t)}</strong></span>
          <span class="last-discard-wall${lowWallCls}">第 ${state.roundNo} 局 · 余 ${rem} 张${rem <= 12 ? '（尾局查叫）' : ''}</span>
        </div>
      `;
    } else {
      dom.centerLastDiscard.hidden = true;
      dom.centerLastDiscard.classList.remove('is-low-wall');
      dom.centerLastDiscard.innerHTML = '';
    }
  }

  // 2. 教练模式内联听牌徽章（免去每巡弹窗查叫）
  if (dom.tenpaiPill) {
    const eligible =
      state.coachMode === 'coach' &&
      state.voidSuits[0] &&
      (state.phase === 'PLAY_DRAW' || state.phase === 'PLAY_DISCARD' || state.phase === 'CLAIM_PROMPT') &&
      state.hands[0].length % 3 === 1;
    if (!eligible) {
      dom.tenpaiPill.hidden = true;
      return;
    }
    const waits = findWaitingTiles(state.hands[0], state.melds[0], state.voidSuits[0]);
    if (waits.length === 0) {
      dom.tenpaiPill.hidden = true;
      return;
    }
    const vis = getVisibleTileCounts(state.hands, state.melds, state.rivers, 0);
    const leftTotal = waits.reduce((sum, w) => sum + Math.max(0, 4 - (vis.get(w.code) || 0)), 0);
    dom.tenpaiPill.hidden = false;
    dom.tenpaiPill.textContent = `已听 ${waits.length}门 · 余${leftTotal}张`;
    dom.tenpaiPill.title = '点击查看具体听口与番型';
  }
}

function shiftSelectedTile(delta) {
  if (!state.selectedTileId) return;
  const res = moveTileByDelta(state.hands[0], state.selectedTileId, delta);
  if (!res.moved) return;
  const keepId = state.selectedTileId;
  state.hands[0] = res.tiles;
  state.roundMetrics.reorderActions++;
  sound.playReorderSnap();
  renderPlayerHand();
  handController.setSelected(keepId);
  persistLiveSessionIfActive();
}

function handleManualAutoSortClick() {
  if (state.hands[0].length <= 1) return;
  const isDrawnAtRightEnd =
    state.phase === 'PLAY_DISCARD' &&
    Boolean(state.drawnTileId) &&
    state.hands[0][state.hands[0].length - 1]?.id === state.drawnTileId;
  const keepDrawn = isDrawnAtRightEnd ? state.drawnTileId : null;
  state.hands[0] = sortHandSichuan(state.hands[0], state.voidSuits[0], { keepDrawnTileId: keepDrawn });
  sound.playReorderSnap();
  renderPlayerHand();
  persistLiveSessionIfActive();
  showToast('已按花色理顺（缺门归右）', 'info', 1400);
}

function updateMistakeBadge() {
  const unmastered = countUnmasteredMistakes(loadMistakes());
  const text = String(unmastered);
  if (dom.mistakeBadge) {
    dom.mistakeBadge.textContent = text;
    dom.mistakeBadge.hidden = unmastered === 0;
  }
  if (dom.mobileMenuBadge) {
    dom.mobileMenuBadge.textContent = text;
    dom.mobileMenuBadge.hidden = unmastered === 0;
  }
  if (dom.mobileMistakeCount) {
    dom.mobileMistakeCount.textContent = text;
    dom.mobileMistakeCount.hidden = unmastered === 0;
  }
}

function resolveForkSourceEpisode(forkMeta) {
  if (!forkMeta) return null;
  if (forkMeta.sourceEpisode && Array.isArray(forkMeta.sourceEpisode.steps)) {
    return forkMeta.sourceEpisode;
  }
  const sourceId = typeof forkMeta.sourceEpisodeId === 'string' ? forkMeta.sourceEpisodeId : '';
  if (!sourceId) return null;
  const fromHistory = loadEpisodeHistory().find((ep) => ep && ep.id === sourceId);
  if (fromHistory) return fromHistory;
  const fromCurated = getCuratedScenarios().find((sc) => sc?.episode?.id === sourceId)?.episode || null;
  return fromCurated;
}

function updateForkBanner() {
  if (!dom.forkBanner) return;
  if (!state.forkMeta) {
    dom.forkBanner.hidden = true;
    dom.forkBanner.innerHTML = '';
    return;
  }
  const altText = state.forkMeta.appliedAltAction?.label
    ? ` · 已按「${escapeHtml(state.forkMeta.appliedAltAction.label)}」切入`
    : ' · 原位重打';
  const stepNo = Number.isInteger(state.forkMeta.forkedFromStep) ? state.forkMeta.forkedFromStep + 1 : 1;
  dom.forkBanner.hidden = false;
  dom.forkBanner.innerHTML = `
    <div class="fork-banner-main">
      <span class="fork-badge">平行宇宙接管中</span>
      <span>源自牌局 <strong>${escapeHtml(state.forkMeta.sourceSeedStr)}</strong> 第 ${stepNo} 步${altText}</span>
    </div>
    <div class="fork-banner-actions">
      <button type="button" class="ghost-btn" id="btn-back-to-source-review">返回原复盘</button>
      <button type="button" class="ghost-btn" id="btn-exit-fork">开新牌局</button>
    </div>
  `;
  document.getElementById('btn-back-to-source-review')?.addEventListener('click', () => {
    const sourceEpisode = resolveForkSourceEpisode(state.forkMeta);
    if (sourceEpisode) {
      state.forkMeta.sourceEpisode = sourceEpisode;
      reviewUI.openEpisode(sourceEpisode, state.forkMeta.forkedFromStep, 'whatif');
    } else {
      showToast('原牌局未存入历史档案或已被清空，无法返回原复盘', 'info', 2400);
    }
  });
  document.getElementById('btn-exit-fork')?.addEventListener('click', () => {
    startNewRound();
  });
}

// ---------- 牌风与滑块同步 ----------

function syncStyleControlsUI() {
  const profile = getActiveStyleProfile();
  if (dom.styleModeSelect) {
    dom.styleModeSelect.value = state.styleState.mode;
  }
  if (dom.mobileStyleSelect) {
    dom.mobileStyleSelect.value = state.styleState.mode;
  }
  const w = state.styleState.mode === 'custom' ? state.styleState.customWeights : profile.weights;
  const pairs = [
    [dom.sliderSpeed, dom.valSpeed, w.speed],
    [dom.sliderBigHand, dom.valBigHand, w.bigHand],
    [dom.sliderSafety, dom.valSafety, w.safety],
  ];
  for (const [slider, out, val] of pairs) {
    if (slider) {
      slider.value = String(val);
      slider.style.setProperty('--control-value', `${val}%`);
    }
    if (out) out.textContent = String(val);
  }
  if (dom.stylePersonaPreview) {
    dom.stylePersonaPreview.textContent = `当前牌风：${profile.name} · 速度 ${profile.weights.speed} / 大牌 ${profile.weights.bigHand} / 安全 ${profile.weights.safety}`;
  }
}

// ---------- 手牌拖拽与键盘控制器 ----------

const handController = new HandReorderController({
  container: dom.playerHand,
  canDiscard: () => state.phase === 'PLAY_DISCARD' && state.turnSeat === 0,
  onDiscard: (tileId) => handlePlayerDiscard(tileId),
  onReorder: (orderedIds) => {
    const byId = new Map(state.hands[0].map((t) => [t.id, t]));
    state.hands[0] = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    const lastId = orderedIds[orderedIds.length - 1];
    for (const el of dom.playerHand.querySelectorAll('.hand-tile')) {
      const showGap = Boolean(state.drawnTileId) && el.dataset.tileId === state.drawnTileId && el.dataset.tileId === lastId;
      el.classList.toggle('is-drawn-gap', showGap);
    }
    state.roundMetrics.reorderActions++;
    updateTidinessDisplay();
    persistLiveSessionIfActive();
  },
  onSelectChange: (tileId) => {
    state.selectedTileId = tileId;
    const tile = state.hands[0].find((t) => t.id === tileId);
    applyTileResonance(tile ? tile.code : null);
    renderTouchTileBar();
  },
  announce: (msg) => announce(msg),
  onPickSound: () => sound.playTileLift(),
  onSnapSound: () => sound.playReorderSnap(),
  isSwapSelecting: () => state.phase === 'SWAP_THREE',
  onSwapToggle: (tileId) => handleToggleSwapTile(tileId),
});

// 教练模式下：悬停或选中手牌时，轻轻共振高亮牌河与副露里的同种牌，养成扫河习惯
function applyTileResonance(code) {
  state.highlightedCode = state.coachMode === 'coach' ? code : null;
  for (const el of document.querySelectorAll('.mini-tile.is-same-code')) {
    el.classList.remove('is-same-code');
  }
  if (!state.highlightedCode) return;
  for (const el of document.querySelectorAll(`.mini-tile[data-code="${state.highlightedCode}"]`)) {
    el.classList.add('is-same-code');
  }
}

// ---------- 渲染引擎 ----------

function updateHud() {
  dom.hudStreak.textContent = String(state.stats.currentStreak);
  const rem = state.wallState ? getRemainingWallCount(state.wallState) : 108;
  dom.hudRemaining.textContent = String(rem);
  if (dom.hudSeed) dom.hudSeed.textContent = state.seedStr || '----';
  if (dom.mobileSeedLabel) dom.mobileSeedLabel.textContent = state.seedStr || '----';
}

function updateSeatBadges() {
  for (let seat = 0; seat < 4; seat++) {
    const windBadge = document.querySelector(`[data-seat-wind="${seat}"]`);
    const dealerTag = document.querySelector(`[data-dealer-tag="${seat}"]`);
    const voidTag = document.querySelector(`[data-void-tag="${seat}"]`);
    const huTag = document.querySelector(`[data-hu-tag="${seat}"]`);
    const scoreTag = document.querySelector(`[data-score-tag="${seat}"]`);
    const compassPos = document.querySelector(`[data-compass-seat="${seat}"]`);

    const isTurn =
      (state.phase === 'PLAY_DRAW' || state.phase === 'PLAY_DISCARD') && state.turnSeat === seat;

    windBadge?.classList.toggle('is-active-turn', isTurn);
    compassPos?.classList.toggle('is-turn', isTurn);

    if (dealerTag) dealerTag.hidden = state.dealerSeat !== seat;
    if (voidTag) {
      const vs = state.voidSuits[seat];
      voidTag.hidden = !vs;
      if (vs) voidTag.textContent = `缺${SUIT_META[vs].name}`;
    }
    if (huTag) {
      const hu = state.huRecords.find((r) => r.seat === seat);
      huTag.hidden = !hu;
      if (hu) huTag.textContent = `${hu.order}胡`;
    }
    if (scoreTag) scoreTag.textContent = `${state.scores[seat]}分`;
  }
}

function renderMiniTile(tile, { isLastDiscard = false, concealed = false } = {}) {
  if (concealed) {
    return `<div class="mini-tile is-concealed" aria-label="暗杠牌背"></div>`;
  }
  const sameCls = state.highlightedCode && tile.code === state.highlightedCode ? ' is-same-code' : '';
  return `<div class="mini-tile${isLastDiscard ? ' is-last-discard' : ''}${sameCls}" data-code="${tile.code}" title="${tileShortLabel(tile)}" aria-label="${tileShortLabel(tile)}">${renderTileFaceSvg(tile.suit, tile.rank)}</div>`;
}

function renderOpponentsAndRivers() {
  for (let seat = 1; seat <= 3; seat++) {
    const oppHandEl = document.getElementById(`opp-hand-${seat}`);
    if (oppHandEl) {
      const cls = seat === 2 ? 'opp-back-h' : 'opp-back-v';
      oppHandEl.innerHTML = Array.from({ length: state.hands[seat].length }, () => `<span class="${cls}"></span>`).join('');
    }
  }

  for (let seat = 0; seat < 4; seat++) {
    const meldEl = document.getElementById(`melds-${seat}`);
    if (meldEl) {
      meldEl.innerHTML = state.melds[seat]
        .map((m) => {
          const tilesHtml = m.tiles
            .map((t, idx) => renderMiniTile(t, { concealed: m.type === 'concealed_kong' && seat !== 0 && idx < 3 }))
            .join('');
          return `<div class="meld-group" aria-label="${m.type === 'pong' ? '碰' : '杠'}${tileShortLabel(m.tiles[0])}">${tilesHtml}</div>`;
        })
        .join('');
    }

    const riverEl = document.getElementById(`river-${seat}`);
    if (riverEl) {
      riverEl.innerHTML = state.rivers[seat]
        .map((t) => {
          const isLast = state.lastDiscard && state.lastDiscard.seat === seat && state.lastDiscard.tile.id === t.id;
          return renderMiniTile(t, { isLastDiscard: isLast });
        })
        .join('');
      // 始终滚到底部显示最新打出的牌，避免窄屏侧河最新出牌被藏在视口下方
      riverEl.scrollTop = riverEl.scrollHeight;
    }
  }
}

function getActiveWallTargets() {
  if (!state.wallState) return { head: new Set(), tail: new Set() };

  if (state.phase === 'DEALING') {
    const step = state.dealSchedule[state.dealIndex];
    if (step && step.seat === 0) {
      const peek = step.isJump ? peekDealerJumpDraw(state.wallState) : peekNextHeadStacks(state.wallState, step.count);
      return { head: new Set(peek.stackIndices), tail: new Set() };
    }
  }

  if (state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
    if (state.pendingKongDraw) {
      const peek = peekNextTailDraw(state.wallState);
      return { head: new Set(), tail: new Set(peek.stackIndices) };
    }
    const peek = peekNextHeadStacks(state.wallState, 1);
    return { head: new Set(peek.stackIndices), tail: new Set() };
  }

  return { head: new Set(), tail: new Set() };
}

function renderWalls(demoHighlights = null) {
  const targets = getActiveWallTargets();
  const isManual = state.tableMode !== 'auto';
  const pickWallMode = isManual && state.phase === 'PICK_WALL';
  const pickStackMode = isManual && state.phase === 'PICK_STACK';

  for (let wallSeat = 0; wallSeat < 4; wallSeat++) {
    const wrap = document.querySelector(`.wall-wrap[data-wall-seat="${wallSeat}"]`);
    const selectBtn = document.querySelector(`[data-select-wall="${wallSeat}"]`);
    const track = document.getElementById(`wall-${wallSeat}`);
    if (!wrap || !track) continue;

    wrap.classList.toggle('is-wall-candidate', pickWallMode);
    wrap.classList.toggle('is-wall-selected', pickStackMode && state.opening?.wallSeat === wallSeat);
    if (selectBtn) selectBtn.hidden = !pickWallMode;

    const wallStacks = state.wallStacks.filter((s) => s.wallSeat === wallSeat);
    const showOriginDot = pickStackMode && state.opening?.wallSeat === wallSeat;

    track.innerHTML = wallStacks
      .map((s) => {
        const empty = s.topTaken && s.bottomTaken;
        const half = s.topTaken !== s.bottomTaken;
        const isHeadTarget = targets.head.has(s.globalIndex);
        const isTailTarget = targets.tail.has(s.globalIndex);
        const isPickableStack = pickStackMode && !empty;
        const isDemoSkip = demoHighlights?.skipped?.has(s.globalIndex);
        const isDemoStart = demoHighlights?.start === s.globalIndex;

        const classes = [
          'wall-stack',
          empty ? 'is-empty' : '',
          half ? 'is-half' : '',
          showOriginDot && s.posInWall === 0 ? 'is-wall-origin' : '',
          isPickableStack ? 'is-pickable-stack' : '',
          isHeadTarget || isDemoStart ? 'is-head-target' : '',
          isTailTarget ? 'is-tail-target' : '',
          isDemoSkip ? 'is-demo-skip' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const isOpeningWall = pickStackMode && state.opening?.wallSeat === wallSeat;
        // 键盘焦点只暴露当前需要交互的牌墩（避免 54 墩 Tab 苦力），同时鼠标仍可点任意墩检验
        const tabStop =
          isHeadTarget ||
          isTailTarget ||
          (isOpeningWall && !empty && s.posInWall === 0);
        const demoLabel = isDemoSkip
          ? `<span class="stack-num">${demoHighlights.skipOrder.get(s.globalIndex)}</span>`
          : isDemoStart
            ? `<span class="stack-num">抓</span>`
            : isHeadTarget
              ? `<span class="stack-num">抓</span>`
              : isTailTarget
                ? `<span class="stack-num">补</span>`
                : '';

        const ariaLabel = `${SEATS[wallSeat].wallName}第${s.posInWall + 1}墩${empty ? '已抓空' : half ? '剩1张' : '2张'}${isHeadTarget ? '，可抓牌' : isTailTarget ? '，杠后补牌' : ''}`;
        return `<button type="button" class="${classes}" data-global-index="${s.globalIndex}" data-wall-seat="${wallSeat}" data-pos-in-wall="${s.posInWall}" ${tabStop ? '' : 'tabindex="-1"'} aria-label="${ariaLabel}"><span class="stack-block"></span>${demoLabel}</button>`;
      })
      .join('');
  }
}

/**
 * 渲染玩家手牌：严格保持 state.hands[0] 当前顺序，绝不自动排序！
 */
function renderPlayerHand() {
  const hand = state.hands[0];
  const voidSuit = state.voidSuits[0];
  const mustPlayVoid =
    state.phase === 'PLAY_DISCARD' && state.turnSeat === 0 && voidSuit && hand.some((t) => t.suit === voidSuit);
  const showVoidHint = state.coachMode === 'coach' && Boolean(voidSuit);

  const isSwapPhase = state.phase === 'SWAP_THREE';
  const swapSet = isSwapPhase ? new Set(state.swapSelectedIds) : null;
  const swapEligibleSuits = isSwapPhase ? new Set(findEligibleSwapSuits(hand)) : null;
  const firstSwapTile = isSwapPhase && state.swapSelectedIds.length > 0
    ? hand.find((t) => t.id === state.swapSelectedIds[0])
    : null;
  const swapActiveSuit = firstSwapTile ? firstSwapTile.suit : null;
  const swapReceivedSet =
    state.phase === 'SORT_AND_VOID' && state.swapReceivedIds.length > 0
      ? new Set(state.swapReceivedIds)
      : null;
  const tenpaiDiscardMap = getCoachTenpaiDiscardMap();

  dom.playerHand.innerHTML = hand
    .map((tile, idx) => {
      const label = tileShortLabel(tile);
      const isDrawnGap = state.drawnTileId === tile.id && idx === hand.length - 1;
      const isVoidTile = tile.suit === voidSuit;
      const blockedByVoid = mustPlayVoid && !isVoidTile;
      const isSwapPicked = Boolean(swapSet?.has(tile.id));
      const isSwapReceived = Boolean(swapReceivedSet?.has(tile.id));
      const tenpaiInfo = !blockedByVoid ? tenpaiDiscardMap.get(tile.code) || null : null;
      const isSwapLocked =
        isSwapPhase &&
        (!swapEligibleSuits.has(tile.suit) || (swapActiveSuit !== null && tile.suit !== swapActiveSuit));
      const classes = [
        'hand-tile',
        isDrawnGap ? 'is-drawn-gap' : '',
        showVoidHint && isVoidTile ? 'is-void-hint' : '',
        blockedByVoid ? 'is-must-void-blocked' : '',
        isSwapPicked ? 'is-swap-picked' : '',
        isSwapReceived ? 'is-swap-received' : '',
        tenpaiInfo ? 'is-tenpai-discard' : '',
        isSwapLocked ? 'is-swap-locked' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const cornerBadges = [
        isSwapReceived ? '<span class="tile-corner-badge is-swap-new" aria-hidden="true">新换</span>' : '',
        tenpaiInfo ? '<span class="tile-corner-badge is-tenpai" aria-hidden="true">听</span>' : '',
      ]
        .filter(Boolean)
        .join('');

      const statusNotes = [
        isDrawnGap ? '新摸进张' : '',
        isSwapPicked ? '已选入换三张' : '',
        isSwapReceived ? '换三张新换进' : '',
        isVoidTile ? '缺门牌' : '',
        tenpaiInfo ? `打出即听${tenpaiInfo.waitCount}门` : '',
        blockedByVoid ? '当前须先打缺门' : '',
      ]
        .filter(Boolean)
        .join('，');
      const ariaFull = `${label}，第${idx + 1}位${statusNotes ? `，${statusNotes}` : ''}，${isSwapPhase ? '点按选择或取消换三张' : '可拖拽或按空格理牌'}`;
      return `<button type="button" class="${classes}" data-tile-id="${tile.id}" data-tile-code="${tile.code}" data-tile-label="${label}" aria-pressed="${isSwapPicked ? 'true' : 'false'}" aria-label="${ariaFull}">${renderTileFaceSvg(tile.suit, tile.rank)}${cornerBadges}</button>`;
    })
    .join('');

  handController.clearSelection();
  state.selectedTileId = null;
  applyTileResonance(null);
  updateTidinessDisplay();
  renderTouchTileBar();
}

function updateTidinessDisplay() {
  if (state.hands[0].length === 0) {
    dom.tidyScore.textContent = '--';
    return;
  }
  const res = evaluateHandTidiness(state.hands[0], state.voidSuits[0]);
  state.roundMetrics.finalTidiness = res.score;
  dom.tidyScore.textContent = `${res.score}分`;
}

function startSortTimer() {
  state.roundMetrics.sortStartTime = performance.now();
  state.roundMetrics.sortLocked = false;
  const loop = () => {
    if (state.roundMetrics.sortLocked) return;
    const elapsed = performance.now() - state.roundMetrics.sortStartTime;
    state.roundMetrics.sortElapsedMs = elapsed;
    dom.sortTimer.textContent = `${(elapsed / 1000).toFixed(1)}s`;
    state.sortRafId = requestAnimationFrame(loop);
  };
  state.sortRafId = requestAnimationFrame(loop);
}

function stopSortTimer() {
  if (state.roundMetrics.sortLocked) return;
  state.roundMetrics.sortLocked = true;
  if (state.sortRafId) {
    cancelAnimationFrame(state.sortRafId);
    state.sortRafId = 0;
  }
  if (state.roundMetrics.sortStartTime > 0) {
    state.roundMetrics.sortElapsedMs = performance.now() - state.roundMetrics.sortStartTime;
    dom.sortTimer.textContent = `${(state.roundMetrics.sortElapsedMs / 1000).toFixed(1)}s`;
  }
}

function updateFlowStepper() {
  if (!dom.flowStepper) return;
  const order = ['dice', 'wall', 'stack', 'deal', 'void', 'play'];
  const phaseToKey = {
    READY: 'dice',
    PICK_WALL: 'wall',
    PICK_STACK: 'stack',
    DEALING: 'deal',
    SORT_AND_VOID: 'void',
    PLAY_DRAW: 'play',
    PLAY_DISCARD: 'play',
    CLAIM_PROMPT: 'play',
    ROUND_END: 'done',
  };
  const activeKey = phaseToKey[state.phase] || 'dice';
  const activeIdx = activeKey === 'done' ? order.length : order.indexOf(activeKey);
  for (const li of dom.flowStepper.querySelectorAll('li[data-flow-step]')) {
    const idx = order.indexOf(li.dataset.flowStep);
    const isDone = idx >= 0 && idx < activeIdx;
    const isCurrent = li.dataset.flowStep === activeKey;
    li.classList.toggle('is-done', isDone);
    li.classList.toggle('is-current', isCurrent);
    if (isCurrent) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  }
}

function renderPhaseUI() {
  updateFlowStepper();
  dom.phaseActions.innerHTML = '';
  dom.actionBar.innerHTML = '';
  dom.btnCoachDemo.hidden = true;

  const canCheckWait =
    state.coachMode === 'coach' &&
    state.voidSuits[0] &&
    (state.phase === 'PLAY_DRAW' || state.phase === 'PLAY_DISCARD' || state.phase === 'CLAIM_PROMPT') &&
    state.hands[0].length % 3 === 1;
  dom.btnCheckWait.disabled = !canCheckWait;
  dom.btnCheckWait.title =
    state.coachMode === 'strict' ? '严苛实战模式下禁用查叫，靠自己算牌！' : '教练复盘：核对当前手牌听口';

  if (state.phase === 'READY') {
    const profile = getActiveStyleProfile();
    dom.diceSummary.textContent = `${SEATS[state.dealerSeat].short}坐庄 · 待开局`;
    const resumeHtml = state.pendingResumeSession
      ? `<button type="button" class="icon-btn resume-session-btn" id="btn-resume-session">继续未完牌局（${summarizeLiveSession(state.pendingResumeSession)}）</button><button type="button" class="ghost-btn resume-discard-btn" id="btn-discard-resume">放弃续局</button>`
      : '';
    if (state.tableMode === 'auto') {
      dom.phaseTitle.textContent = state.gameMode === 'drill' ? '自动桌 · 速练模式' : `自动麻将桌 · ${profile.shortName}`;
      dom.phaseDesc.textContent = '自动处理洗牌、掷骰开门、数墩发牌与轮次摸牌，你只需专注定缺、碰杠胡与出牌决策。';
      dom.phaseActions.innerHTML = `<button type="button" class="gold-btn" id="btn-roll-dice">自动洗牌开局 (R)</button>${resumeHtml}`;
    } else {
      dom.phaseTitle.textContent = state.gameMode === 'drill' ? '开局牌感速练' : `四川血战到底 · ${profile.shortName}`;
      dom.phaseDesc.textContent = '掷两颗骰子后，需你亲自判开门方位、数墩切口、手抓牌墙并手动理牌；全程按你的牌风逐手评测。';
      dom.phaseActions.innerHTML = `<button type="button" class="gold-btn" id="btn-roll-dice">掷两颗骰子 (R)</button>${resumeHtml}`;
    }
    document.getElementById('btn-roll-dice').addEventListener('click', handleRollDice);
    document.getElementById('btn-resume-session')?.addEventListener('click', () => {
      if (state.pendingResumeSession) resumeSavedLiveSession(state.pendingResumeSession);
    });
    document.getElementById('btn-discard-resume')?.addEventListener('click', () => {
      state.pendingResumeSession = null;
      clearLiveSession();
      renderPhaseUI();
      showToast('已放弃上次未完牌局', 'info', 1600);
    });
    return;
  }

  if (state.phase === 'PICK_WALL') {
    const { d1, d2, sum } = state.opening;
    dom.diceSummary.textContent = `${SEATS[state.dealerSeat].short}掷出 ${d1} + ${d2} = ${sum} 点`;
    dom.phaseTitle.textContent = '第一步：自己判断从哪面牌墙开门！';
    dom.phaseDesc.textContent =
      state.coachMode === 'coach'
        ? `以庄家（${SEATS[state.dealerSeat].label}）为 1，按逆时针数到 ${sum}，点击对应牌墙。`
        : `庄家为 ${SEATS[state.dealerSeat].short}，总点数 ${sum}。直接点击牌桌上正确的开门牌墙。`;
    if (state.coachMode === 'coach') {
      dom.btnCoachDemo.hidden = false;
      dom.btnCoachDemo.textContent = '演示逆时针数方位';
      dom.phaseActions.innerHTML = `<button type="button" class="ghost-btn" id="btn-inline-demo">演示逆时针数方位</button>`;
      document.getElementById('btn-inline-demo')?.addEventListener('click', () => runCoachWallDemo());
    }
    return;
  }

  if (state.phase === 'PICK_STACK') {
    const { wallSeat, leaveCount } = state.breakPoint;
    const ruleText = state.countRule === 'min' ? `较小点数 ${leaveCount}` : `两骰之和 ${leaveCount}`;
    dom.phaseTitle.textContent = `第二步：在${SEATS[wallSeat].wallName}数墩定起抓口！`;
    dom.phaseDesc.textContent =
      state.coachMode === 'coach'
        ? `从${SEATS[wallSeat].wallName}「起」字标沿顺时针留出 ${leaveCount} 墩（${ruleText}），点击紧接着的第 ${leaveCount + 1} 墩开抓！（键盘可用 ←/→ 逐墩移动 + Enter 确认）`
        : `已定${SEATS[wallSeat].wallName}开门（留 ${leaveCount} 墩）。直接点击你要抓起的第一墩！`;
    if (state.coachMode === 'coach') {
      dom.btnCoachDemo.hidden = false;
      dom.btnCoachDemo.textContent = '演示顺时针数墩';
      dom.phaseActions.innerHTML = `<button type="button" class="ghost-btn" id="btn-inline-demo">演示顺时针数墩</button>`;
      document.getElementById('btn-inline-demo')?.addEventListener('click', () => runCoachStackDemo());
    }
    return;
  }

  if (state.phase === 'DEALING') {
    const step = state.dealSchedule[state.dealIndex];
    if (!step) return;
    if (state.tableMode === 'auto') {
      dom.phaseTitle.textContent = `自动发牌中…（第 ${step.round}/4 轮）`;
      dom.phaseDesc.textContent = '自动麻将桌正在按 4-4-4-1 + 庄家跳牌发牌，发完即选定缺。';
      return;
    }
    if (step.seat === 0) {
      dom.phaseTitle.textContent = step.isJump
        ? '第 4 轮：庄家跳牌！请点击亮起「抓」字牌墩抓 2 张 (D)'
        : `第 ${step.round} 轮抓牌：轮到你抓 ${step.count} 张！(D)`;
      dom.phaseDesc.textContent = '请点击牌墙前沿亮起「抓」字的金色牌墩（或按 D 键）抓牌——已经到手里的牌现在就能边抓边理顺！';
    } else {
      dom.phaseTitle.textContent = `第 ${step.round} 轮抓牌：${SEATS[step.seat].label}抓牌中…`;
      dom.phaseDesc.textContent = '趁其他三家抓牌的空档，你已经可以把自己手里的牌拖着理顺了！';
    }
    return;
  }

  if (state.phase !== 'READY' && state.phase !== 'PICK_WALL' && state.opening) {
    const { d1, d2, sum, wallSeat } = state.opening;
    dom.diceSummary.textContent = `${SEATS[state.dealerSeat].wind}庄 · ${d1}+${d2}=${sum}点 · ${SEATS[wallSeat].wallName}`;
  }

  if (state.phase === 'SWAP_THREE') {
    const dir = pickSwapDirection(state.dice?.d1 || 1, state.dice?.d2 || 1);
    const picked = state.swapSelectedIds.length;
    dom.phaseTitle.textContent = `四川换三张（${dir.short}）· 已选 ${picked}/3 张`;
    dom.phaseDesc.textContent = `${dir.label}：请点击手牌选择 3 张同花色牌换出，或直接点「智能选3张」。`;

    dom.actionBar.innerHTML = `
      <button type="button" class="claim-btn claim-pong" id="btn-swap-suggest">智能选3张<kbd class="hotkey-hint">S</kbd></button>
      <button type="button" class="claim-btn claim-hu" id="btn-swap-confirm" ${picked === 3 ? '' : 'disabled'}>确认换牌 (${picked}/3)<kbd class="hotkey-hint">Enter</kbd></button>
      <button type="button" class="claim-btn claim-pass" id="btn-swap-clear" ${picked > 0 ? '' : 'disabled'}>清空</button>
    `;
    document.getElementById('btn-swap-suggest')?.addEventListener('click', handleAutoPickSwapThree);
    document.getElementById('btn-swap-confirm')?.addEventListener('click', handleConfirmSwapThree);
    document.getElementById('btn-swap-clear')?.addEventListener('click', () => {
      state.swapSelectedIds = [];
      renderPlayerHand();
      renderPhaseUI();
    });
    return;
  }

  if (state.phase === 'SORT_AND_VOID') {
    dom.phaseTitle.textContent = state.tableMode === 'auto' ? '请选定缺一门' : '第三步：手动理牌 + 选定缺门';
    const baseDesc =
      state.tableMode === 'auto'
        ? state.autoSort
          ? '手牌已自动分花色理顺！点选本局要打缺的一门花色立即开打。'
          : '发牌完成！可先点选移牌或直接选定缺门开打。'
        : state.gameMode === 'drill'
          ? '电脑绝不替你排序！先亲手把牌拖顺，再选出最适合打缺的一门完成本轮牌感与定缺评测。'
          : '起手牌保持原始抓牌乱序！先亲手拖牌理顺，再选定缺一门（快捷键 1/2/3）进入血战实战。';
    dom.phaseDesc.textContent = state.swapSummary ? `${state.swapSummary}。${baseDesc}` : baseDesc;

    const suitCounts = {
      wan: state.hands[0].filter((t) => t.suit === 'wan').length,
      tiao: state.hands[0].filter((t) => t.suit === 'tiao').length,
      tong: state.hands[0].filter((t) => t.suit === 'tong').length,
    };

    dom.actionBar.innerHTML = SUITS.map((suit, i) => {
      const countText = state.coachMode === 'coach' ? ` (${suitCounts[suit]}张)` : '';
      return `<button type="button" class="claim-btn claim-void" data-pick-void="${suit}">定缺：${SUIT_META[suit].name}${countText} [${i + 1}]</button>`;
    }).join('');

    for (const btn of dom.actionBar.querySelectorAll('[data-pick-void]')) {
      btn.addEventListener('click', () => handlePlayerPickVoid(btn.dataset.pickVoid));
    }
    return;
  }

  if (state.phase === 'PLAY_DRAW') {
    if (state.turnSeat === 0) {
      if (state.tableMode === 'auto') {
        dom.phaseTitle.textContent = state.pendingKongDraw ? '自动麻将桌：岭上补牌中…' : '自动麻将桌：为你摸牌中…';
        dom.phaseDesc.textContent = '新摸牌将送至最右侧「进张」位。';
        return;
      }
      dom.phaseTitle.textContent = state.pendingKongDraw
        ? '杠后岭上补牌！请点牌墙尾端洋红色牌墩 (D)'
        : '轮到你摸牌！请点牌墙前沿金色牌墩 (D)';
      dom.phaseDesc.textContent = state.pendingKongDraw
        ? '真麻将杠牌必须从牌墙最尾端补一张！点击亮起的尾端牌墩摸牌。'
        : '请亲自点击牌墙前沿亮起的牌墩摸 1 张（新牌落在最右侧“进张”位，不自动排入）。';
    } else {
      dom.phaseTitle.textContent = `轮到 ${SEATS[state.turnSeat].label} 摸牌思考…`;
      dom.phaseDesc.textContent = '你可以随时观察牌河，准备下一轮决策。';
    }
    return;
  }

  if (state.phase === 'PLAY_DISCARD') {
    if (state.turnSeat === 0) {
      const hand = state.hands[0];
      const voidSuit = state.voidSuits[0];
      const hasVoid = voidSuit && hand.some((t) => t.suit === voidSuit);
      dom.phaseTitle.textContent = hasVoid
        ? `轮到你出牌（须先打缺门「${SUIT_META[voidSuit].name}」）`
        : '轮到你出牌：点选抬起再点「打出」或双击出牌';
      dom.phaseDesc.textContent =
        state.tableMode === 'auto'
          ? '新进张已标金框；轻点选中再点「打出」按钮（或再次轻点同一张）即可出牌。'
          : '新摸进来的牌停在最右侧进张位；按住拖动可插入手牌任意位置，向上拖出或双击即可打出。';

      const actions = [];
      const selfAvail = getAvailableSelfActions();
      const totalSelfKongs = selfAvail.concealedKongs.length + selfAvail.addKongs.length;
      const kongHotkey = totalSelfKongs === 1 ? '<kbd class="hotkey-hint">K</kbd>' : '';
      if (selfAvail.hu) {
        actions.push(`<button type="button" class="claim-btn claim-hu" data-self-action="hu">自摸胡！（${selfAvail.hu.patterns.join('·')} ${selfAvail.hu.multiplier}倍）<kbd class="hotkey-hint">H</kbd></button>`);
      }
      for (const code of selfAvail.concealedKongs) {
        actions.push(`<button type="button" class="claim-btn claim-kong" data-self-action="concealed_kong" data-code="${code}">暗杠 ${tileShortLabel(code)}${kongHotkey}</button>`);
      }
      for (const code of selfAvail.addKongs) {
        actions.push(`<button type="button" class="claim-btn claim-kong" data-self-action="add_kong" data-code="${code}">补杠 ${tileShortLabel(code)}${kongHotkey}</button>`);
      }

      dom.actionBar.innerHTML = actions.join('');
      for (const btn of dom.actionBar.querySelectorAll('[data-self-action]')) {
        btn.addEventListener('click', () => handleSelfAction(btn.dataset.selfAction, btn.dataset.code));
      }
    }
    return;
  }

  if (state.phase === 'CLAIM_PROMPT' && state.pendingClaim) {
    const { discardSeat, tile, options, isQiangGang } = state.pendingClaim;
    dom.phaseTitle.textContent = isQiangGang
      ? `${SEATS[discardSeat].label} 补杠【${tileShortLabel(tile)}】！可抢杠胡！`
      : `${SEATS[discardSeat].label} 打出【${tileShortLabel(tile)}】！`;
    dom.phaseDesc.textContent = isQiangGang
      ? '对方补杠时若恰好是你听口，可当场抢杠胡（额外 +1 番，对方补杠作废且不收刮风钱）：'
      : '你可以立即响应或选择过牌（评测引擎将记录本次鸣牌/防守决策）：';

    const btns = [];
    if (options.hu) {
      const huPrefix = isQiangGang ? '抢杠胡！' : '胡！';
      btns.push(`<button type="button" class="claim-btn claim-hu" data-claim="hu">${huPrefix}（${options.hu.patterns.join('·')} ${options.hu.multiplier}倍）<kbd class="hotkey-hint">H</kbd></button>`);
    }
    if (options.kong) {
      btns.push(`<button type="button" class="claim-btn claim-kong" data-claim="kong">明杠 ${tileShortLabel(tile)}<kbd class="hotkey-hint">K</kbd></button>`);
    }
    if (options.pong) {
      btns.push(`<button type="button" class="claim-btn claim-pong" data-claim="pong">碰 ${tileShortLabel(tile)}<kbd class="hotkey-hint">P</kbd></button>`);
    }
    btns.push(`<button type="button" class="claim-btn claim-pass" data-claim="pass">过<kbd class="hotkey-hint">Esc</kbd></button>`);
    dom.actionBar.innerHTML = btns.join('');
    for (const btn of dom.actionBar.querySelectorAll('[data-claim]')) {
      btn.addEventListener('click', () => handlePlayerClaim(btn.dataset.claim));
    }
    return;
  }

  if (state.phase === 'ROUND_END') {
    dom.phaseTitle.textContent = '本局已结束';
    dom.phaseDesc.textContent = '可进入「复盘评测室」逐手看评分、推演换打法平行宇宙，或直接开下一局。';
    dom.phaseActions.innerHTML = `
      <button type="button" class="primary-btn" id="btn-review-from-table">进入复盘评测室</button>
      <button type="button" class="gold-btn" id="btn-next-from-table">再来一局 (R)</button>
    `;
    document.getElementById('btn-review-from-table')?.addEventListener('click', () => {
      const ep = buildCurrentPreviewEpisode();
      if (ep) reviewUI.openEpisode(ep, null, 'overview');
    });
    document.getElementById('btn-next-from-table')?.addEventListener('click', () => {
      startNewRound();
      if (state.tableMode === 'auto') handleRollDice();
    });
  }
}

function getAvailableSelfActions() {
  const hand = state.hands[0];
  const voidSuit = state.voidSuits[0];
  const hu = evaluateWin(hand, state.melds[0], voidSuit, {
    isZimo: true,
    isGangShangHua: state.lastActionWasKong,
  });
  const concealedKongs = [];
  const addKongs = [];
  if (state.wallState && getRemainingWallCount(state.wallState) > 0) {
    const codeCount = new Map();
    for (const t of hand) {
      if (t.suit === voidSuit) continue;
      codeCount.set(t.code, (codeCount.get(t.code) || 0) + 1);
    }
    for (const [code, cnt] of codeCount.entries()) {
      if (cnt === 4) concealedKongs.push(code);
    }
    for (const m of state.melds[0]) {
      if (m.type === 'pong') {
        const code = m.tiles[0].code;
        if (hand.some((t) => t.code === code) && m.tiles[0].suit !== voidSuit) {
          addKongs.push(code);
        }
      }
    }
  }
  return { hu, concealedKongs, addKongs };
}

function buildLiveSessionSignature() {
  const wallDrawn = state.wallState?.totalDrawn ?? 0;
  const hand0Ids = state.hands[0].map((t) => t.id).join(',');
  const handLens = state.hands.map((h) => h.length).join(',');
  const meldCounts = state.melds.map((ms) => ms.map((m) => `${m.type}:${m.tiles.length}`).join('+')).join('|');
  const riverLens = state.rivers.map((r) => r.length).join(',');
  const pc = state.pendingClaim
    ? `${state.pendingClaim.discardSeat}:${state.pendingClaim.tile?.id || ''}:${state.pendingClaim.isQiangGang ? 1 : 0}`
    : '';
  const stepCount = state.recorder?.steps?.length ?? 0;
  return [
    state.roundNo,
    state.seedStr,
    state.phase,
    state.turnSeat,
    state.turnCount,
    wallDrawn,
    state.scores.join(','),
    state.voidSuits.join(','),
    state.huRecords.length,
    state.swapDone ? 1 : 0,
    state.swapReceivedIds.join(','),
    state.scoreLedger.length,
    state.drawnTileId || '',
    state.pendingKongDraw ? 1 : 0,
    state.lastActionWasKong ? 1 : 0,
    hand0Ids,
    handLens,
    meldCounts,
    riverLens,
    pc,
    stepCount,
  ].join('#');
}

function persistLiveSessionIfActive() {
  if (state.gameMode === 'full' && isResumablePhase(state.phase) && state.wallState) {
    const sig = buildLiveSessionSignature();
    if (sig === state._lastLiveSessionSig) return;
    if (saveLiveSession(state)) {
      state._lastLiveSessionSig = sig;
    }
  }
}

function renderAll(demoHighlights = null) {
  syncTableModeUI();
  updateHud();
  updateSeatBadges();
  renderWalls(demoHighlights);
  renderOpponentsAndRivers();
  renderPhaseUI();
  renderCenterLastDiscardAndTenpai();
  updateLiveEvalUI();
  updateForkBanner();
  renderTouchTileBar();
  persistLiveSessionIfActive();
}

// ---------- 评测上下文构造 & 轨迹写入 ----------

function buildEvalTableContext() {
  return {
    visibleCounts: getVisibleTileCounts(state.hands, state.melds, state.rivers, 0),
    remainingWall: state.wallState ? getRemainingWallCount(state.wallState) : 55,
    rivers: state.rivers,
    opponentMelds: [state.melds[1], state.melds[2], state.melds[3]],
    opponentVoids: [state.voidSuits[1], state.voidSuits[2], state.voidSuits[3]],
    turnNumber: Math.max(1, state.turnCount),
    styleProfile: getActiveStyleProfile(),
  };
}

function recordTrajectoryStep({ type, actorSeat, label, detail = '', tile = null, beforeSnapshot = null, afterSnapshot = null, decisionEval = null }) {
  if (!state.recorder) return null;
  const step = state.recorder.recordStep({
    type,
    actorSeat,
    label,
    detail,
    tile,
    beforeSnapshot,
    afterSnapshot,
    decisionEval,
  });
  if (actorSeat === 0 && decisionEval) {
    state.latestDecisionStep = step;
    // 更新个人习惯画像
    if (['discard', 'void', 'claim', 'self_action'].includes(decisionEval.kind)) {
      const signal = updateHabitsFromDecision(state.styleState, {
        kind: decisionEval.kind,
        decisionEval,
      });
      syncStyleControlsUI();
      if (signal && state.styleState.mode === 'adaptive' && state.coachMode === 'coach') {
        announce(`习惯学习更新：${signal}`);
      }
    }
  }
  return step;
}

// ---------- 核心流程：开局 -> 判方位 -> 数墩 -> 逐轮手抓 -> 手动理牌定缺 -> 血战实战 ----------

function startNewRound(customSeedStr = '') {
  clearAllTimers();
  clearScoreDeltas();
  state.roundNo++;
  state.forkMeta = null;
  state.swapDone = false;
  state.swapSelectedIds = [];
  state.swapReceivedIds = [];
  state.swapSummary = null;

  const { seedStr, seedInt } = normalizeSeed(customSeedStr);
  state.seedStr = seedStr;
  state.seedInt = seedInt;
  state.rng = createRng(seedInt);

  // 用独立派生种子流决定轮庄庄家，绝不偏移主牌山 shuffleDeck 与掷骰 PRNG，保证同种子 100% 复现同牌山
  if (state.dealerRule === 'self') {
    state.dealerSeat = 0;
  } else {
    const dealerRng = createRng(normalizeSeed(`${seedStr}:DEALER`).seedInt);
    state.dealerSeat = Math.floor(dealerRng() * 4);
  }

  const deck = shuffleDeck(createSichuanDeck(), state.rng);
  state.wallStacks = buildWallStacks(deck);
  state.wallState = createWallState(state.wallStacks, 0);
  state.opening = null;
  state.breakPoint = null;
  state.dealSchedule = [];
  state.dealIndex = 0;
  state.hands = [[], [], [], []];
  state.melds = [[], [], [], []];
  state.rivers = [[], [], [], []];
  state.voidSuits = [null, null, null, null];
  state.huRecords = [];
  state.kongPayouts = [];
  state.scoreLedger = [];
  state.roundStartScores = [...state.scores];
  state.turnSeat = state.dealerSeat;
  state.turnCount = 0;
  state.drawnTileId = null;
  state.selectedTileId = null;
  state.fastForwardActive = false;
  state.pendingKongDraw = false;
  state.lastActionWasKong = false;
  state.lastDiscard = null;
  state.pendingClaim = null;
  state._lastLiveSessionSig = '';
  state.highlightedCode = null;
  state.latestDecisionStep = null;
  state.lastEpisode = null;

  state.recorder = new EpisodeRecorder({
    seedStr: state.seedStr,
    seedInt: state.seedInt,
    dealerSeat: state.dealerSeat,
    countRule: state.countRule,
    gameMode: state.gameMode,
    coachMode: state.coachMode,
    styleProfile: getActiveStyleProfile(),
  });

  state.roundMetrics = {
    wallMistakes: 0,
    stackMistakes: 0,
    sortStartTime: 0,
    sortElapsedMs: 0,
    sortLocked: false,
    reorderActions: 0,
    finalTidiness: 0,
  };
  dom.sortTimer.textContent = '0.0s';

  renderDieFace(dom.die1, 1);
  renderDieFace(dom.die2, 1);
  state.phase = 'READY';
  renderPlayerHand();
  renderAll();
}

function handleRollDice() {
  if (state.phase !== 'READY') return;
  state.pendingResumeSession = null;
  clearLiveSession();
  if (state.tableMode === 'auto') {
    sound.playAutoShuffle();
  }
  sound.playDiceRoll();

  const beforeSnap = createBoardSnapshot(state);
  const { d1, d2 } = rollDiceWithRng(state.rng);
  state.dice = { d1, d2 };

  dom.die1.classList.remove('is-rolling');
  dom.die2.classList.remove('is-rolling');
  void dom.die1.offsetWidth;
  dom.die1.classList.add('is-rolling');
  dom.die2.classList.add('is-rolling');
  renderDieFace(dom.die1, d1);
  renderDieFace(dom.die2, d2);

  state.opening = computeOpeningWall(state.dealerSeat, d1, d2);
  state.breakPoint = computeBreakPoint(
    state.wallStacks,
    state.opening.wallSeat,
    d1,
    d2,
    state.countRule,
  );
  state.stats.roundsStarted++;
  saveStats(state.stats);

  state.phase = 'PICK_WALL';
  recordTrajectoryStep({
    type: 'DICE_ROLL',
    actorSeat: state.dealerSeat,
    label: `${SEATS[state.dealerSeat].short}掷骰 ${d1}+${d2}=${d1 + d2}`,
    detail: `应开${SEATS[state.opening.wallSeat].wallName}，顺时针留 ${state.breakPoint.leaveCount} 墩`,
    beforeSnapshot: beforeSnap,
    afterSnapshot: createBoardSnapshot(state),
  });

  if (state.tableMode === 'auto') {
    runAutoOpeningSequence();
    return;
  }

  renderAll();
  announce(`庄家掷出 ${d1} 和 ${d2}，共 ${d1 + d2} 点，请选择开门牌墙`);
}

function runAutoOpeningSequence() {
  const delays = getTimingDelays();
  const autoText = describeAutoOpening(state.dealerSeat, state.opening, state.breakPoint);
  dom.diceSummary.textContent = autoText.compact;
  dom.phaseTitle.textContent = autoText.headline;
  dom.phaseDesc.textContent = autoText.detail;
  dom.phaseActions.innerHTML = '';
  renderWalls();
  announce(`${autoText.headline}，${autoText.detail}`);

  // 高亮开门墙与切口后自动进入快速发牌（每步检查 tableMode === 'auto' 防中途切换串扰）
  schedule(() => {
    if (state.phase !== 'PICK_WALL' || state.tableMode !== 'auto') return;
    state.phase = 'PICK_STACK';
    const skipOrder = new Map(state.breakPoint.skippedIndices.map((g, i) => [g, i + 1]));
    renderWalls({
      skipped: new Set(state.breakPoint.skippedIndices),
      skipOrder,
      start: state.breakPoint.startGlobalIndex,
    });
    sound.playCorrect();

    schedule(() => {
      if (state.phase !== 'PICK_STACK' || state.tableMode !== 'auto') return;
      state.wallState = createWallState(state.wallStacks, state.breakPoint.startGlobalIndex);
      state.dealSchedule = createDealingSchedule(state.dealerSeat);
      state.dealIndex = 0;
      state.phase = 'DEALING';
      renderAll();
      advanceDealingLoop();
    }, delays.stackCutMs);
  }, delays.diceShowMs);
}

function handleSelectWall(wallSeat) {
  if (state.phase !== 'PICK_WALL' || state.demoRunning || state.tableMode === 'auto') return;
  const correctSeat = state.opening.wallSeat;

  if (wallSeat === correctSeat) {
    sound.playCorrect();
    state.stats.wallAttempts++;
    if (state.roundMetrics.wallMistakes === 0) {
      state.stats.wallFirstTryHits++;
    }
    saveStats(state.stats);
    showToast(`方位精准！${SEATS[correctSeat].wallName}开门`, 'success', 1800);
    state.phase = 'PICK_STACK';
    renderAll();
    announce(`方位正确，${SEATS[correctSeat].wallName}开门，请数墩点击起抓墩`);
    return;
  }

  sound.playWrong();
  state.roundMetrics.wallMistakes++;
  state.stats.currentStreak = 0;
  saveStats(state.stats);
  updateHud();

  if (state.coachMode === 'coach') {
    showToast(
      `不对哦！庄家（${SEATS[state.dealerSeat].short}）算 1，逆时针数到 ${state.opening.sum}，跟我数一遍！`,
      'error',
      3200,
    );
    runCoachWallDemo();
  } else {
    showToast(`方位不对（已记失误 ${state.roundMetrics.wallMistakes} 次），再从庄家逆时针数一遍！`, 'error', 2400);
  }
}

function runCoachWallDemo() {
  if (state.demoRunning || !state.opening) return;
  state.demoRunning = true;
  const steps = state.opening.steps;
  steps.forEach((step, idx) => {
    schedule(() => {
      for (const el of document.querySelectorAll('.compass-pos.is-pulse')) el.classList.remove('is-pulse');
      for (const el of document.querySelectorAll('.wall-wrap.is-wall-pulse')) el.classList.remove('is-wall-pulse');

      const cp = document.querySelector(`[data-compass-seat="${step.seat}"]`);
      const wp = document.querySelector(`.wall-wrap[data-wall-seat="${step.seat}"]`);
      cp?.classList.add('is-pulse');
      wp?.classList.add('is-wall-pulse');
      sound.playTileLift();
      dom.diceSummary.textContent = `逆时针数：第 ${step.count} 点 → ${SEATS[step.seat].short}`;

      if (idx === steps.length - 1) {
        schedule(() => {
          cp?.classList.remove('is-pulse');
          wp?.classList.remove('is-wall-pulse');
          dom.diceSummary.textContent = `${SEATS[state.dealerSeat].short}掷出 ${state.opening.d1} + ${state.opening.d2} = ${state.opening.sum} 点`;
          state.demoRunning = false;
        }, 650);
      }
    }, idx * 240);
  });
}

function handleSelectStack(globalIndex) {
  if (state.phase !== 'PICK_STACK' || state.demoRunning || state.tableMode === 'auto') return;
  const expected = state.breakPoint.startGlobalIndex;

  if (globalIndex === expected) {
    sound.playCorrect();
    const beforeSnap = createBoardSnapshot(state);
    state.stats.stackAttempts++;
    if (state.roundMetrics.stackMistakes === 0) {
      state.stats.stackFirstTryHits++;
    }
    if (state.roundMetrics.wallMistakes === 0 && state.roundMetrics.stackMistakes === 0) {
      state.stats.currentStreak++;
      state.stats.bestStreak = Math.max(state.stats.bestStreak, state.stats.currentStreak);
    }
    saveStats(state.stats);

    const openEval = evaluateOpeningDecision({
      wallMistakes: state.roundMetrics.wallMistakes,
      stackMistakes: state.roundMetrics.stackMistakes,
      opening: state.opening,
      breakPoint: state.breakPoint,
    });

    showToast('起抓切口一击命中！开始逐轮抓牌（可边抓边理牌）', 'success', 2200);
    state.wallState = createWallState(state.wallStacks, expected);
    state.dealSchedule = createDealingSchedule(state.dealerSeat);
    state.dealIndex = 0;
    state.phase = 'DEALING';

    recordTrajectoryStep({
      type: 'PICK_STACK',
      actorSeat: 0,
      label: `开门与切口：${SEATS[state.opening.wallSeat].wallName} 留${state.breakPoint.leaveCount}墩`,
      detail: openEval.summary,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
      decisionEval: openEval,
    });

    startSortTimer();
    renderAll();
    advanceDealingLoop();
    return;
  }

  sound.playWrong();
  state.roundMetrics.stackMistakes++;
  state.stats.currentStreak = 0;
  saveStats(state.stats);
  updateHud();

  const clicked = state.wallStacks[globalIndex];
  const expectedWall = state.breakPoint.startStack.wallSeat;
  if (clicked.wallSeat !== expectedWall && state.breakPoint.leaveCount < SEATS[state.breakPoint.wallSeat].stacks) {
    showToast(`选错墙面啦！应在${SEATS[expectedWall].wallName}顺时针留 ${state.breakPoint.leaveCount} 墩后开抓`, 'error', 2800);
  } else if (state.coachMode === 'coach') {
    showToast(
      `墩位偏了！记住：留出 ${state.breakPoint.leaveCount} 墩，点紧接着的第 ${state.breakPoint.leaveCount + 1} 墩开抓`,
      'error',
      3000,
    );
    runCoachStackDemo();
  } else {
    showToast(`起抓墩不对（失误 ${state.roundMetrics.stackMistakes} 次），再从右侧顺时针细数一遍！`, 'error', 2400);
  }
}

function runCoachStackDemo() {
  if (state.demoRunning || !state.breakPoint) return;
  state.demoRunning = true;
  const { skippedIndices, startGlobalIndex } = state.breakPoint;
  const skipped = new Set();
  const skipOrder = new Map();

  skippedIndices.forEach((gIdx, i) => {
    schedule(() => {
      skipped.add(gIdx);
      skipOrder.set(gIdx, i + 1);
      sound.playTileLift();
      renderWalls({ skipped, skipOrder, start: -1 });
    }, i * 130);
  });

  schedule(() => {
    sound.playCorrect();
    renderWalls({ skipped, skipOrder, start: startGlobalIndex });
  }, skippedIndices.length * 130 + 120);

  schedule(() => {
    state.demoRunning = false;
    renderWalls();
  }, skippedIndices.length * 130 + 1350);
}

function handleToggleSwapTile(tileId) {
  if (state.phase !== 'SWAP_THREE') return;
  const hand = state.hands[0];
  const tile = hand.find((t) => t.id === tileId);
  if (!tile) return;

  const existingIdx = state.swapSelectedIds.indexOf(tileId);
  if (existingIdx !== -1) {
    state.swapSelectedIds.splice(existingIdx, 1);
    renderPlayerHand();
    renderPhaseUI();
    return;
  }

  const eligibleSuits = findEligibleSwapSuits(hand);
  if (!eligibleSuits.includes(tile.suit)) {
    sound.playWrong();
    showToast(`${SUIT_META[tile.suit].name}字牌不足 3 张，请改选其他花色换三张`, 'error', 1800);
    return;
  }

  if (state.swapSelectedIds.length > 0) {
    const firstTile = hand.find((t) => t.id === state.swapSelectedIds[0]);
    if (firstTile && firstTile.suit !== tile.suit) {
      // 轻点另一门够3张的花色时直接切过去，减少手机端取消重选成本
      state.swapSelectedIds = [tileId];
      renderPlayerHand();
      renderPhaseUI();
      return;
    }
  }

  if (state.swapSelectedIds.length >= 3) {
    showToast('已选满 3 张，点「确认换牌」或再点已选牌取消', 'info', 1600);
    return;
  }

  state.swapSelectedIds.push(tileId);
  sound.vibrate?.(10);
  renderPlayerHand();
  renderPhaseUI();
}

function handleAutoPickSwapThree() {
  if (state.phase !== 'SWAP_THREE') return;
  const rec = chooseAiSwapThree(state.hands[0]);
  state.swapSelectedIds = [...rec.tileIds];
  sound.playReorderSnap();
  sound.vibrate?.(12);
  renderPlayerHand();
  renderPhaseUI();
  showToast(`已推荐换出 3 张${SUIT_META[rec.suit].name}：${rec.tiles.map(tileShortLabel).join('、')}`, 'info', 1800);
}

function handleConfirmSwapThree() {
  if (state.phase !== 'SWAP_THREE') return;
  const check = validateSwapSelection(state.hands[0], state.swapSelectedIds);
  if (!check.valid) {
    sound.playWrong();
    showToast(check.reason || '请选择 3 张同花色牌', 'error', 2000);
    return;
  }

  const beforeSnap = createBoardSnapshot(state);
  const dir = pickSwapDirection(state.dice?.d1 || 1, state.dice?.d2 || 1);
  const swapEval = evaluateSwapThreeDecision({
    handTiles: state.hands[0],
    chosenIds: state.swapSelectedIds,
    direction: dir,
    styleProfile: getActiveStyleProfile(),
  });
  const selections = [
    [...state.swapSelectedIds],
    chooseAiSwapThree(state.hands[1]).tileIds,
    chooseAiSwapThree(state.hands[2]).tileIds,
    chooseAiSwapThree(state.hands[3]).tileIds,
  ];
  const result = executeSwapThree(state.hands, selections, dir);

  state.hands = result.nextHands;
  state.swapDone = true;
  state.swapSelectedIds = [];
  state.swapReceivedIds = result.receivedBySeat[0].map((t) => t.id);
  const givenText = result.givenBySeat[0].map(tileShortLabel).join('、');
  const receivedText = result.receivedBySeat[0].map(tileShortLabel).join('、');
  state.swapSummary = `${dir.short}换牌：送出 ${givenText} → 收到 ${receivedText}`;

  applyAutoSortIfEnabled({ keepDrawn: false });
  state.phase = 'SORT_AND_VOID';

  recordTrajectoryStep({
    type: 'SWAP_THREE',
    actorSeat: 0,
    label: `换三张（${dir.short} · ${givenText}）`,
    detail: `${state.swapSummary} · ${swapEval.summary}`,
    beforeSnapshot: beforeSnap,
    afterSnapshot: createBoardSnapshot(state),
    decisionEval: swapEval,
  });

  sound.playCorrect();
  sound.vibrate?.([14, 24, 14]);
  showTableCallout(`${dir.short}换三张！`, 'pong');
  const evalHint = state.coachMode === 'coach' ? ` · 评 ${swapEval.grade}(${swapEval.score}分)` : '';
  showToast(`${state.swapSummary}${evalHint}，现在请选定缺`, 'success', 3400);
  renderPlayerHand();
  renderAll();
}

function advanceDealingLoop() {
  if (state.phase !== 'DEALING') return;
  if (state.dealIndex >= state.dealSchedule.length) {
    applyAutoSortIfEnabled({ keepDrawn: false });
    const enterSwap = state.swapThree && state.gameMode === 'full' && !state.swapDone;
    state.phase = enterSwap ? 'SWAP_THREE' : 'SORT_AND_VOID';
    state.swapSelectedIds = [];
    recordTrajectoryStep({
      type: 'DEAL_COMPLETE',
      actorSeat: state.dealerSeat,
      label: '起手 53 张抓牌完成',
      detail: `庄家 ${SEATS[state.dealerSeat].short} 14 张，三闲各 13 张，牌墙余 55 张`,
      afterSnapshot: createBoardSnapshot(state),
    });
    showToast(
      enterSwap
        ? '发牌完毕！请选 3 张同花色牌「换三张」（或点智能选3张）'
        : state.tableMode === 'auto'
          ? '自动发牌完毕！请选择本局定缺花色开打'
          : '起手抓牌完成！亲手把乱序手牌理顺，再选定缺花色',
      'info',
      2600,
    );
    renderPlayerHand();
    renderAll();
    return;
  }

  const step = state.dealSchedule[state.dealIndex];
  if (step.seat === 0 && state.tableMode !== 'auto') {
    renderAll();
    return;
  }

  const delayMs = state.tableMode === 'auto' ? getTimingDelays().dealStepMs : 240;
  schedule(() => {
    if (state.phase !== 'DEALING') return;
    const drawn = step.isJump
      ? drawDealerJump(state.wallState)
      : drawFromHead(state.wallState, step.count);
    state.hands[step.seat].push(...drawn);
    if (step.seat === 0) {
      applyAutoSortIfEnabled({ keepDrawn: false });
      renderPlayerHand();
    }
    sound.playGrabWall(Math.min(2, drawn.length));
    state.dealIndex++;
    renderAll();
    advanceDealingLoop();
  }, delayMs);
}

function handleWallStackClick(globalIndex) {
  if (state.phase === 'PICK_STACK') {
    handleSelectStack(globalIndex);
    return;
  }

  if (state.phase === 'DEALING') {
    const step = state.dealSchedule[state.dealIndex];
    if (!step || step.seat !== 0) return;
    const peek = step.isJump ? peekDealerJumpDraw(state.wallState) : peekNextHeadStacks(state.wallState, step.count);
    if (!peek.stackIndices.includes(globalIndex)) {
      showToast('请点击牌墙前沿亮起的金色牌墩抓牌！', 'error', 1800);
      sound.playWrong();
      return;
    }
    const drawn = step.isJump
      ? drawDealerJump(state.wallState)
      : drawFromHead(state.wallState, step.count);
    state.hands[0].push(...drawn);
    sound.playGrabWall(drawn.length);
    state.dealIndex++;
    renderPlayerHand();
    renderAll();
    advanceDealingLoop();
    return;
  }

  if (state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
    triggerPlayerWallDraw(globalIndex);
  }
}

function triggerPlayerWallDraw(globalIndex = null) {
  if (state.phase !== 'PLAY_DRAW' || state.turnSeat !== 0) return;
  const beforeSnap = createBoardSnapshot(state);

  if (state.pendingKongDraw) {
    const peek = peekNextTailDraw(state.wallState);
    if (globalIndex !== null && !peek.stackIndices.includes(globalIndex)) {
      showToast('杠后补牌请点牌墙尾端亮起的洋红色岭上牌墩！', 'error', 2200);
      sound.playWrong();
      return;
    }
    const [tile] = drawFromTail(state.wallState);
    state.pendingKongDraw = false;
    state.lastActionWasKong = true;
    finishPlayerDraw(tile, beforeSnap, true);
  } else {
    const peek = peekNextHeadStacks(state.wallState, 1);
    if (globalIndex !== null && !peek.stackIndices.includes(globalIndex)) {
      showToast('请点牌墙前沿亮起的金色牌墩摸牌！', 'error', 1800);
      sound.playWrong();
      return;
    }
    const [tile] = drawFromHead(state.wallState, 1);
    state.lastActionWasKong = false;
    finishPlayerDraw(tile, beforeSnap, false);
  }
}

function finishPlayerDraw(tile, beforeSnap, fromTail = false) {
  if (!tile) {
    finishRoundByExhaustion();
    return;
  }
  sound.playGrabWall(1);
  state.turnCount++;
  state.hands[0].push(tile);
  state.drawnTileId = tile.id;
  state.phase = 'PLAY_DISCARD';

  recordTrajectoryStep({
    type: 'DRAW',
    actorSeat: 0,
    label: fromTail ? `自己岭上补牌【${tileShortLabel(tile)}】` : `自己摸牌【${tileShortLabel(tile)}】`,
    tile,
    beforeSnapshot: beforeSnap,
    afterSnapshot: createBoardSnapshot(state),
  });

  renderPlayerHand();
  renderAll();
  announce(`摸进 ${tileShortLabel(tile)}，停在最右侧进张位`);
}

function handlePlayerPickVoid(suit) {
  if (state.phase !== 'SORT_AND_VOID') return;
  stopSortTimer();
  state.swapReceivedIds = [];

  const beforeSnap = createBoardSnapshot(state);
  const styleProfile = getActiveStyleProfile();
  const isManualSort = !(state.tableMode === 'auto' && state.autoSort);
  const sortEval = isManualSort
    ? evaluateSortingDecision({
        handTiles: state.hands[0],
        voidSuit: suit,
        sortElapsedMs: state.roundMetrics.sortElapsedMs,
        reorderActions: state.roundMetrics.reorderActions,
      })
    : null;
  const voidEval = evaluateVoidDecision({
    handTiles: state.hands[0],
    chosenVoid: suit,
    styleProfile,
  });

  state.voidSuits[0] = suit;
  for (let seat = 1; seat <= 3; seat++) {
    state.voidSuits[seat] = chooseAiVoidSuit(state.hands[seat]);
  }
  applyAutoSortIfEnabled({ keepDrawn: false });

  const tidiness = sortEval?.tidiness || evaluateHandTidiness(state.hands[0], suit);
  state.roundMetrics.finalTidiness = tidiness.score;
  if (isManualSort) {
    state.stats.sortSamples.push({
      ms: Math.round(state.roundMetrics.sortElapsedMs),
      tidiness: tidiness.score,
    });
    if (state.stats.sortSamples.length > 50) state.stats.sortSamples.shift();
    saveStats(state.stats);
  }
  sound.playCorrect();

  const afterVoidSnap = createBoardSnapshot(state);
  if (sortEval) {
    recordTrajectoryStep({
      type: 'SORT_COMPLETE',
      actorSeat: 0,
      label: `手动理牌完成（${(state.roundMetrics.sortElapsedMs / 1000).toFixed(1)}s · ${tidiness.score}分）`,
      detail: sortEval.summary,
      beforeSnapshot: beforeSnap,
      afterSnapshot: beforeSnap,
      decisionEval: sortEval,
    });
  }
  recordTrajectoryStep({
    type: 'PICK_VOID',
    actorSeat: 0,
    label: `定缺【${SUIT_META[suit].name}】`,
    detail: voidEval.summary,
    beforeSnapshot: beforeSnap,
    afterSnapshot: afterVoidSnap,
    decisionEval: voidEval,
  });

  if (state.gameMode === 'drill') {
    finalizeAndStoreEpisode(`开局速练 · 定缺${SUIT_META[suit].name}`);
    state.phase = 'ROUND_END';
    renderPlayerHand();
    renderAll();
    openDrillSummaryModal(tidiness, voidEval);
    return;
  }

  const evalHint = state.coachMode === 'coach' ? ` · 定缺评 ${voidEval.grade}(${voidEval.score}分)` : '';
  showToast(
    `定缺【${SUIT_META[suit].name}】完成！理牌 ${(state.roundMetrics.sortElapsedMs / 1000).toFixed(1)}s（${tidiness.score}分）${evalHint}`,
    'success',
    2800,
  );
  state.turnSeat = state.dealerSeat;
  state.turnCount = 1;
  state.phase = 'PLAY_DISCARD';
  renderPlayerHand();
  renderAll();
  if (state.turnSeat !== 0) {
    runAiDiscardTurn(state.turnSeat);
  }
}

// ---------- 血战到底实战打牌逻辑 ----------

function nextActiveSeat(fromSeat) {
  for (let step = 1; step <= 4; step++) {
    const s = (fromSeat + step) % 4;
    if (!state.huRecords.some((r) => r.seat === s)) return s;
  }
  return -1;
}

function activePlayerCount() {
  return 4 - state.huRecords.length;
}

function handlePlayerDiscard(tileId) {
  if (state.phase !== 'PLAY_DISCARD' || state.turnSeat !== 0) return;
  const idx = state.hands[0].findIndex((t) => t.id === tileId);
  if (idx === -1) return;

  const tile = state.hands[0][idx];
  const voidSuit = state.voidSuits[0];
  if (voidSuit && tile.suit !== voidSuit && state.hands[0].some((t) => t.suit === voidSuit)) {
    sound.playWrong();
    showToast(`四川血战规则：手上还有缺门【${SUIT_META[voidSuit].name}】，必须先打缺门！`, 'error', 2400);
    return;
  }

  const beforeSnap = createBoardSnapshot(state);
  const evalCtx = buildEvalTableContext();

  // 如果当时可以自摸胡却选择直接出牌，额外记录一次自摸漏胡评测！
  const selfAvail = getAvailableSelfActions();
  if (selfAvail.hu) {
    const missedSelfEval = evaluateSelfActionDecision({
      handTiles: state.hands[0],
      melds: state.melds[0],
      voidSuit,
      availableActions: {
        hu: selfAvail.hu,
        concealed_kong: selfAvail.concealedKongs,
        add_kong: selfAvail.addKongs,
      },
      chosenAction: 'discard',
      visibleCounts: evalCtx.visibleCounts,
      remainingWall: evalCtx.remainingWall,
      styleProfile: evalCtx.styleProfile,
    });
    recordTrajectoryStep({
      type: 'SELF_ACTION',
      actorSeat: 0,
      label: '放弃自摸胡（改打手牌）',
      detail: missedSelfEval.summary,
      beforeSnapshot: beforeSnap,
      afterSnapshot: beforeSnap,
      decisionEval: missedSelfEval,
    });
  }

  const discardEval = evaluateDiscardDecision({
    handTiles: state.hands[0],
    melds: state.melds[0],
    voidSuit,
    chosenTile: tile,
    ...evalCtx,
  });

  const [discarded] = state.hands[0].splice(idx, 1);
  state.drawnTileId = null;
  state.selectedTileId = null;
  applyAutoSortIfEnabled({ keepDrawn: false });
  state.rivers[0].push(discarded);
  state.lastDiscard = { seat: 0, tile: discarded, wasAfterKong: state.lastActionWasKong };
  state.lastActionWasKong = false;
  sound.playDiscard();
  sound.vibrate?.(12);

  recordTrajectoryStep({
    type: 'DISCARD',
    actorSeat: 0,
    label: `自己打出【${tileShortLabel(discarded)}】`,
    detail: discardEval.summary,
    tile: discarded,
    beforeSnapshot: beforeSnap,
    afterSnapshot: createBoardSnapshot(state),
    decisionEval: discardEval,
  });

  renderPlayerHand();
  renderAll();
  resolveAfterDiscard(0, discarded, state.lastDiscard.wasAfterKong);
}

function handleSelfAction(action, code) {
  if (state.phase !== 'PLAY_DISCARD' || state.turnSeat !== 0) return;
  const beforeSnap = createBoardSnapshot(state);
  const evalCtx = buildEvalTableContext();
  const selfAvail = getAvailableSelfActions();

  const selfEval = evaluateSelfActionDecision({
    handTiles: state.hands[0],
    melds: state.melds[0],
    voidSuit: state.voidSuits[0],
    availableActions: {
      hu: selfAvail.hu,
      concealed_kong: selfAvail.concealedKongs,
      add_kong: selfAvail.addKongs,
    },
    chosenAction: code ? { action, code } : action,
    visibleCounts: evalCtx.visibleCounts,
    remainingWall: evalCtx.remainingWall,
    styleProfile: evalCtx.styleProfile,
  });

  if (action === 'hu') {
    if (!selfAvail.hu) return;
    const winTile = resolveZimoWinTile(state.hands[0], state.drawnTileId);
    showTableCallout('自摸胡！', 'hu');
    recordHu(0, 0, winTile, selfAvail.hu, {
      stepType: 'SELF_ACTION',
      label: `自己自摸胡【${tileShortLabel(winTile)}】`,
      detail: selfEval.summary,
      beforeSnapshot: beforeSnap,
      decisionEval: selfEval,
    });
    return;
  }

  if (action === 'concealed_kong') {
    if (!state.wallState || getRemainingWallCount(state.wallState) <= 0) return;
    const tiles = state.hands[0].filter((t) => t.code === code);
    if (tiles.length < 4) return;
    state.hands[0] = state.hands[0].filter((t) => t.code !== code);
    state.melds[0].push({ type: 'concealed_kong', tiles });
    const deltas = [0, 0, 0, 0];
    const transfers = [];
    for (let s = 1; s <= 3; s++) {
      if (!state.huRecords.some((r) => r.seat === s)) {
        state.scores[s] -= 2;
        state.scores[0] += 2;
        deltas[s] -= 2;
        deltas[0] += 2;
        transfers.push({ from: s, amount: 2 });
      }
    }
    recordKongPayout(state.kongPayouts, 0, 'concealed', transfers);
    appendScoreLedgerEntry(state.scoreLedger, `自己暗杠【${tileShortLabel(code)}】下雨`, deltas);
    showScoreDeltas(deltas);
    sound.playClaim('kong');
    showTableCallout('暗杠下雨！', 'kong');
    showToast(
      state.tableMode === 'auto'
        ? `暗杠【${tileShortLabel(code)}】下雨！自动补岭上牌`
        : `暗杠【${tileShortLabel(code)}】下雨！请点牌墙尾端补 1 张岭上牌`,
      'success',
      2400,
    );
    state.drawnTileId = null;
    state.pendingKongDraw = true;
    state.phase = 'PLAY_DRAW';

    recordTrajectoryStep({
      type: 'SELF_ACTION',
      actorSeat: 0,
      label: `自己暗杠【${tileShortLabel(code)}】`,
      detail: selfEval.summary,
      tile: tiles[0],
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
      decisionEval: selfEval,
    });

    renderPlayerHand();
    renderAll();
    if (state.tableMode === 'auto') {
      schedule(() => {
        if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
          triggerPlayerWallDraw(null);
        }
      }, getTimingDelays().playerAutoDrawMs);
    }
    return;
  }

  if (action === 'add_kong') {
    if (!state.wallState || getRemainingWallCount(state.wallState) <= 0) return;
    const meld = state.melds[0].find((m) => m.type === 'pong' && m.tiles[0].code === code);
    const tileIdx = state.hands[0].findIndex((t) => t.code === code);
    if (!meld || tileIdx === -1) return;
    const [tile] = state.hands[0].splice(tileIdx, 1);

    // 正统四川血战：补杠前先检他家能否抢杠胡（被抢杠则补杠作废、不收刮风钱）
    const qgWinners = findQiangGangWinners(state.hands, state.melds, state.voidSuits, state.huRecords, 0, tile);
    if (qgWinners.length > 0) {
      state.drawnTileId = null;
      qgWinners.forEach((w, idx) => {
        state.hands[w.seat].push(idx === 0 ? tile : { ...tile, id: `${tile.id}__hu${w.seat}` });
      });
      showTableCallout(qgWinners.length > 1 ? '一炮多响·抢杠胡！' : '被抢杠胡！', 'hu');
      recordMultiplePointHu(
        0,
        tile,
        qgWinners,
        {
          stepType: 'SELF_ACTION',
          label: `自己补杠【${tileShortLabel(code)}】遭抢杠胡`,
          detail: selfEval.summary,
          beforeSnapshot: beforeSnap,
          decisionEval: selfEval,
        },
        true,
      );
      return;
    }

    meld.type = 'kong';
    meld.tiles.push(tile);
    const deltas = [0, 0, 0, 0];
    const transfers = [];
    for (let s = 1; s <= 3; s++) {
      if (!state.huRecords.some((r) => r.seat === s)) {
        state.scores[s] -= 1;
        state.scores[0] += 1;
        deltas[s] -= 1;
        deltas[0] += 1;
        transfers.push({ from: s, amount: 1 });
      }
    }
    recordKongPayout(state.kongPayouts, 0, 'add', transfers);
    appendScoreLedgerEntry(state.scoreLedger, `自己补杠【${tileShortLabel(code)}】刮风`, deltas);
    showScoreDeltas(deltas);
    sound.playClaim('kong');
    sound.vibrate?.([15, 25, 15]);
    showTableCallout('补杠刮风！', 'kong');
    showToast(
      state.tableMode === 'auto'
        ? `补杠【${tileShortLabel(code)}】刮风！自动补岭上牌`
        : `补杠【${tileShortLabel(code)}】刮风！请点牌墙尾端补 1 张岭上牌`,
      'success',
      2400,
    );
    state.drawnTileId = null;
    state.pendingKongDraw = true;
    state.phase = 'PLAY_DRAW';

    recordTrajectoryStep({
      type: 'SELF_ACTION',
      actorSeat: 0,
      label: `自己补杠【${tileShortLabel(code)}】`,
      detail: selfEval.summary,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
      decisionEval: selfEval,
    });

    renderPlayerHand();
    renderAll();
    if (state.tableMode === 'auto') {
      schedule(() => {
        if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
          triggerPlayerWallDraw(null);
        }
      }, getTimingDelays().playerAutoDrawMs);
    }
  }
}

function resolveAfterDiscard(discardSeat, tile, wasAfterKong) {
  const aiHuList = [];
  let playerOptions = { hu: null, kong: false, pong: false };

  for (let offset = 1; offset <= 3; offset++) {
    const seat = (discardSeat + offset) % 4;
    if (state.huRecords.some((r) => r.seat === seat)) continue;

    if (seat === 0) {
      const huRes = evaluateWin([...state.hands[0], tile], state.melds[0], state.voidSuits[0], {
        isGangShangPao: wasAfterKong,
      });
      const sameCount = state.hands[0].filter((t) => t.code === tile.code).length;
      const notVoid = tile.suit !== state.voidSuits[0];
      playerOptions = {
        hu: huRes,
        kong: notVoid && sameCount >= 3 && getRemainingWallCount(state.wallState) > 0,
        pong: notVoid && sameCount >= 2,
      };
    } else {
      const huRes = canAiHuOnDiscard(state.hands[seat], state.melds[seat], state.voidSuits[seat], tile, {
        isGangShangPao: wasAfterKong,
      });
      if (huRes) aiHuList.push({ seat, winRes: huRes });
    }
  }

  const playerCanAct = Boolean(playerOptions.hu) || (aiHuList.length === 0 && (playerOptions.kong || playerOptions.pong));
  if (playerCanAct) {
    state.pendingClaim = {
      discardSeat,
      tile,
      wasAfterKong,
      aiHuList,
      options: aiHuList.length > 0 ? { hu: playerOptions.hu, kong: false, pong: false } : playerOptions,
    };
    state.phase = 'CLAIM_PROMPT';
    renderAll();
    announce(`${SEATS[discardSeat].label}打出${tileShortLabel(tile)}，可执行动作`);
    return;
  }

  if (aiHuList.length > 0) {
    processAiHuList(discardSeat, tile, aiHuList, wasAfterKong);
    return;
  }

  // AI 明杠 / 碰牌判定
  for (let offset = 1; offset <= 3; offset++) {
    const seat = (discardSeat + offset) % 4;
    if (seat === 0 || state.huRecords.some((r) => r.seat === seat)) continue;
    if (getRemainingWallCount(state.wallState) > 0 && shouldAiMingKong(state.hands[seat], state.melds[seat], state.voidSuits[seat], tile)) {
      executeAiMingKong(seat, discardSeat, tile);
      return;
    }
    const vis = getVisibleTileCounts(state.hands, state.melds, state.rivers, seat);
    if (shouldAiPong(state.hands[seat], state.melds[seat], state.voidSuits[seat], tile, vis)) {
      executeAiPong(seat, discardSeat, tile);
      return;
    }
  }

  advanceToNextDraw(discardSeat);
}

function removeTileFromSeatHand(seat, tile) {
  const hand = state.hands[seat];
  if (!Array.isArray(hand) || !tile) return null;
  let idx = tile.id ? hand.findIndex((t) => t.id === tile.id) : -1;
  if (idx === -1 && tile.code) idx = hand.findIndex((t) => t.code === tile.code);
  if (idx === -1) return null;
  return hand.splice(idx, 1)[0];
}

function completeAiAddKong(seat, kongCode, tile, beforeSnap = null) {
  const snapBefore = beforeSnap || createBoardSnapshot(state);
  const m = state.melds[seat].find((x) => x.type === 'pong' && x.tiles[0].code === kongCode);
  const removed = m ? removeTileFromSeatHand(seat, tile) : null;
  if (!m || !removed) {
    advanceToNextDraw(seat);
    return;
  }
  m.type = 'kong';
  m.tiles.push(removed);
  const deltas = [0, 0, 0, 0];
  const transfers = [];
  for (let s = 0; s < 4; s++) {
    if (s !== seat && !state.huRecords.some((r) => r.seat === s)) {
      state.scores[s] -= 1;
      state.scores[seat] += 1;
      deltas[s] -= 1;
      deltas[seat] += 1;
      transfers.push({ from: s, amount: 1 });
    }
  }
  recordKongPayout(state.kongPayouts, seat, 'add', transfers);
  appendScoreLedgerEntry(state.scoreLedger, `${SEATS[seat].short}补杠【${tileShortLabel(kongCode)}】刮风`, deltas);
  showScoreDeltas(deltas);
  showTableCallout(`${SEATS[seat].short} 刮风！`, 'kong');
  showToast(`${SEATS[seat].label} 补杠刮风`, 'info', 1600);
  sound.playClaim('kong');
  state.turnSeat = seat;
  state.pendingKongDraw = true;
  state.phase = 'PLAY_DRAW';
  recordTrajectoryStep({
    type: 'KONG',
    actorSeat: seat,
    label: `${SEATS[seat].short}补杠【${tileShortLabel(kongCode)}】`,
    tile: removed,
    beforeSnapshot: snapBefore,
    afterSnapshot: createBoardSnapshot(state),
  });
  renderAll();
  runAiDrawTurn(seat, true);
}

function handlePlayerClaim(claimType) {
  if (state.phase !== 'CLAIM_PROMPT' || !state.pendingClaim) return;
  const beforeSnap = createBoardSnapshot(state);
  const evalCtx = buildEvalTableContext();
  const { discardSeat, tile, aiHuList, options, isQiangGang, kongCode, wasAfterKong } = state.pendingClaim;

  const claimEval = evaluateClaimDecision({
    handTiles: state.hands[0],
    melds: state.melds[0],
    voidSuit: state.voidSuits[0],
    discardTile: tile,
    availableOptions: options,
    chosenAction: claimType,
    ...evalCtx,
  });

  state.pendingClaim = null;

  if (claimType === 'hu' && options.hu) {
    const claimedTile = isQiangGang
      ? removeTileFromSeatHand(discardSeat, tile) || tile
      : (state.rivers[discardSeat].pop(), tile);
    const multiWinners = sortWinnersBySeatOrder(discardSeat, [{ seat: 0, winRes: options.hu }, ...aiHuList]);
    multiWinners.forEach((w, idx) => {
      state.hands[w.seat].push(idx === 0 ? claimedTile : { ...claimedTile, id: `${claimedTile.id}__hu${w.seat}` });
    });
    showTableCallout(
      multiWinners.length > 1 ? (isQiangGang ? '一炮多响·抢杠胡！' : '一炮多响！') : isQiangGang ? '抢杠胡！' : '胡！',
      'hu',
    );
    recordMultiplePointHu(
      discardSeat,
      claimedTile,
      multiWinners,
      {
        stepType: 'CLAIM',
        label: `自己${isQiangGang ? '抢杠胡' : '接炮胡'}【${tileShortLabel(claimedTile)}】`,
        detail: claimEval.summary,
        beforeSnapshot: beforeSnap,
        decisionEval: claimEval,
      },
      Boolean(isQiangGang),
      Boolean(wasAfterKong),
    );
    return;
  }

  if (claimType === 'pass') {
    recordTrajectoryStep({
      type: 'CLAIM',
      actorSeat: 0,
      label: isQiangGang ? `放弃抢杠胡【${tileShortLabel(tile)}】（过）` : `放弃响牌【${tileShortLabel(tile)}】（过）`,
      detail: claimEval.summary,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
      decisionEval: claimEval,
    });
    if (isQiangGang) {
      if (aiHuList.length > 0) {
        const claimedTile = removeTileFromSeatHand(discardSeat, tile) || tile;
        aiHuList.forEach((item, idx) => {
          state.hands[item.seat].push(idx === 0 ? claimedTile : { ...claimedTile, id: `${claimedTile.id}__hu${item.seat}` });
        });
        showTableCallout(aiHuList.length > 1 ? '一炮多响·抢杠胡！' : `${SEATS[aiHuList[0].seat].short} 抢杠胡！`, 'hu');
        recordMultiplePointHu(discardSeat, claimedTile, aiHuList, null, true);
        return;
      }
      completeAiAddKong(discardSeat, kongCode || tile.code, tile);
      return;
    }
    if (aiHuList.length > 0) {
      processAiHuList(discardSeat, tile, aiHuList, wasAfterKong);
      return;
    }
    for (let offset = 1; offset <= 3; offset++) {
      const seat = (discardSeat + offset) % 4;
      if (seat === 0 || state.huRecords.some((r) => r.seat === seat)) continue;
      if (getRemainingWallCount(state.wallState) > 0 && shouldAiMingKong(state.hands[seat], state.melds[seat], state.voidSuits[seat], tile)) {
        executeAiMingKong(seat, discardSeat, tile);
        return;
      }
      const vis = getVisibleTileCounts(state.hands, state.melds, state.rivers, seat);
      if (shouldAiPong(state.hands[seat], state.melds[seat], state.voidSuits[seat], tile, vis)) {
        executeAiPong(seat, discardSeat, tile);
        return;
      }
    }
    advanceToNextDraw(discardSeat);
    return;
  }

  if (claimType === 'pong' && options.pong) {
    state.rivers[discardSeat].pop();
    const taken = [];
    const rest = [];
    for (const t of state.hands[0]) {
      if (t.code === tile.code && taken.length < 2) taken.push(t);
      else rest.push(t);
    }
    state.hands[0] = rest;
    state.melds[0].push({ type: 'pong', tiles: [...taken, tile] });
    sound.playClaim('pong');
    showTableCallout('碰！', 'pong');
    showToast(`碰【${tileShortLabel(tile)}】！请打出一张手牌`, 'success', 2000);
    state.turnSeat = 0;
    state.phase = 'PLAY_DISCARD';

    recordTrajectoryStep({
      type: 'CLAIM',
      actorSeat: 0,
      label: `自己碰【${tileShortLabel(tile)}】`,
      detail: claimEval.summary,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
      decisionEval: claimEval,
    });

    renderPlayerHand();
    renderAll();
    return;
  }

  if (claimType === 'kong' && options.kong) {
    state.rivers[discardSeat].pop();
    const taken = [];
    const rest = [];
    for (const t of state.hands[0]) {
      if (t.code === tile.code && taken.length < 3) taken.push(t);
      else rest.push(t);
    }
    state.hands[0] = rest;
    state.melds[0].push({ type: 'kong', tiles: [...taken, tile] });
    state.scores[discardSeat] -= 2;
    state.scores[0] += 2;
    recordKongPayout(state.kongPayouts, 0, 'point', [{ from: discardSeat, amount: 2 }]);
    const deltas = [0, 0, 0, 0];
    deltas[discardSeat] = -2;
    deltas[0] = 2;
    appendScoreLedgerEntry(state.scoreLedger, `自己明杠【${tileShortLabel(tile)}】刮风`, deltas);
    showScoreDeltas(deltas);
    sound.playClaim('kong');
    showTableCallout('明杠刮风！', 'kong');
    showToast(
      state.tableMode === 'auto'
        ? `明杠【${tileShortLabel(tile)}】！自动补岭上牌`
        : `明杠【${tileShortLabel(tile)}】！请点牌墙尾端洋红色牌墩补 1 张`,
      'success',
      2400,
    );
    state.turnSeat = 0;
    state.pendingKongDraw = true;
    state.phase = 'PLAY_DRAW';

    recordTrajectoryStep({
      type: 'CLAIM',
      actorSeat: 0,
      label: `自己明杠【${tileShortLabel(tile)}】`,
      detail: claimEval.summary,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
      decisionEval: claimEval,
    });

    renderPlayerHand();
    renderAll();
    if (state.tableMode === 'auto') {
      schedule(() => {
        if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
          triggerPlayerWallDraw(null);
        }
      }, getTimingDelays().playerAutoDrawMs);
    }
  }
}

function executeAiPong(seat, discardSeat, tile) {
  schedule(() => {
    const beforeSnap = createBoardSnapshot(state);
    state.rivers[discardSeat].pop();
    const taken = [];
    const rest = [];
    for (const t of state.hands[seat]) {
      if (t.code === tile.code && taken.length < 2) taken.push(t);
      else rest.push(t);
    }
    state.hands[seat] = rest;
    state.melds[seat].push({ type: 'pong', tiles: [...taken, tile] });
    sound.playClaim('pong');
    showTableCallout(`${SEATS[seat].short} 碰！`, 'pong');
    showToast(`${SEATS[seat].label} 碰【${tileShortLabel(tile)}】`, 'info', 1600);
    state.turnSeat = seat;
    state.phase = 'PLAY_DISCARD';

    recordTrajectoryStep({
      type: 'PONG',
      actorSeat: seat,
      label: `${SEATS[seat].short}碰【${tileShortLabel(tile)}】`,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
    });

    renderAll();
    runAiDiscardTurn(seat);
  }, getTimingDelays().aiClaimMs);
}

function executeAiMingKong(seat, discardSeat, tile) {
  schedule(() => {
    const beforeSnap = createBoardSnapshot(state);
    state.rivers[discardSeat].pop();
    const taken = [];
    const rest = [];
    for (const t of state.hands[seat]) {
      if (t.code === tile.code && taken.length < 3) taken.push(t);
      else rest.push(t);
    }
    state.hands[seat] = rest;
    state.melds[seat].push({ type: 'kong', tiles: [...taken, tile] });
    state.scores[discardSeat] -= 2;
    state.scores[seat] += 2;
    recordKongPayout(state.kongPayouts, seat, 'point', [{ from: discardSeat, amount: 2 }]);
    const deltas = [0, 0, 0, 0];
    deltas[discardSeat] = -2;
    deltas[seat] = 2;
    appendScoreLedgerEntry(state.scoreLedger, `${SEATS[seat].short}明杠【${tileShortLabel(tile)}】刮风`, deltas);
    showScoreDeltas(deltas);
    sound.playClaim('kong');
    showTableCallout(`${SEATS[seat].short} 明杠！`, 'kong');
    showToast(`${SEATS[seat].label} 明杠【${tileShortLabel(tile)}】`, 'info', 1800);
    state.turnSeat = seat;
    state.phase = 'PLAY_DRAW';

    recordTrajectoryStep({
      type: 'KONG',
      actorSeat: seat,
      label: `${SEATS[seat].short}明杠【${tileShortLabel(tile)}】`,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
    });

    renderAll();
    runAiDrawTurn(seat, true);
  }, getTimingDelays().aiClaimMs);
}

function processAiHuList(discardSeat, tile, aiHuList, wasAfterKong = false) {
  schedule(() => {
    state.rivers[discardSeat].pop();
    aiHuList.forEach((item, idx) => {
      state.hands[item.seat].push(idx === 0 ? tile : { ...tile, id: `${tile.id}__hu${item.seat}` });
    });
    showTableCallout(aiHuList.length > 1 ? '一炮多响！' : `${SEATS[aiHuList[0].seat].short} 胡！`, 'hu');
    recordMultiplePointHu(discardSeat, tile, aiHuList, null, false, Boolean(wasAfterKong));
  }, getTimingDelays().aiClaimMs);
}

function recordHu(winnerSeat, fromSeat, tile, winRes, customStep = null) {
  sound.playClaim('hu');
  const order = state.huRecords.length + 1;
  state.huRecords.push({ seat: winnerSeat, fromSeat, tile, winRes, order });

  const base = winRes.multiplier;
  const deltas = [0, 0, 0, 0];
  if (winnerSeat === fromSeat) {
    for (let s = 0; s < 4; s++) {
      if (s === winnerSeat || state.huRecords.some((r) => r.seat === s)) continue;
      state.scores[s] -= base;
      state.scores[winnerSeat] += base;
      deltas[s] -= base;
      deltas[winnerSeat] += base;
    }
  } else {
    state.scores[fromSeat] -= base;
    state.scores[winnerSeat] += base;
    deltas[fromSeat] -= base;
    deltas[winnerSeat] += base;
  }
  const huKind = winnerSeat === fromSeat ? '自摸' : `${SEATS[fromSeat].short}点炮`;
  appendScoreLedgerEntry(
    state.scoreLedger,
    `${SEATS[winnerSeat].short}${huKind}（${winRes.patterns.join('·')} ${base}倍）`,
    deltas,
  );
  showScoreDeltas(deltas);

  if (winnerSeat === 0) {
    state.stats.fullWins++;
    saveStats(state.stats);
    if (state.tableMode === 'auto' && state.fastForwardAfterHu && activePlayerCount() > 1) {
      state.fastForwardActive = true;
    }
  }

  recordTrajectoryStep({
    type: customStep?.stepType || 'HU',
    actorSeat: winnerSeat,
    label: customStep?.label || `${SEATS[winnerSeat].short}${winnerSeat === fromSeat ? '自摸' : '胡牌'}【${winRes.patterns.join('·')}】`,
    detail: customStep?.detail || `${base}倍 · 第${order}胡`,
    tile,
    beforeSnapshot: customStep?.beforeSnapshot || null,
    afterSnapshot: createBoardSnapshot(state),
    decisionEval: customStep?.decisionEval || null,
  });

  showToast(
    `${SEATS[winnerSeat].label} ${winnerSeat === fromSeat ? '自摸' : '胡牌'}！${winRes.patterns.join(' · ')}（${base}分）`,
    'success',
    3000,
  );
  renderPlayerHand();
  renderAll();

  if (activePlayerCount() <= 1) {
    schedule(() => finishFullRound('三家已胡，血战到底结束！'), getTimingDelays().postHuDelayMs);
  } else {
    schedule(() => advanceToNextDraw(winnerSeat), getTimingDelays().postHuDelayMs);
  }
}

function recordMultiplePointHu(
  fromSeat,
  tile,
  winners,
  customStep = null,
  isQiangGang = false,
  isGangShangPao = false,
) {
  sound.playClaim('hu');
  const orderedWinners = sortWinnersBySeatOrder(fromSeat, winners);
  const names = [];
  const deltas = [0, 0, 0, 0];
  for (const { seat, winRes } of orderedWinners) {
    const order = state.huRecords.length + 1;
    state.huRecords.push({ seat, fromSeat, tile, winRes, order });
    state.scores[fromSeat] -= winRes.multiplier;
    state.scores[seat] += winRes.multiplier;
    deltas[fromSeat] -= winRes.multiplier;
    deltas[seat] += winRes.multiplier;
    names.push(`${SEATS[seat].short}(${winRes.patterns.join('·')})`);
    if (seat === 0) {
      state.stats.fullWins++;
      saveStats(state.stats);
      if (state.tableMode === 'auto' && state.fastForwardAfterHu && activePlayerCount() > 1) {
        state.fastForwardActive = true;
      }
    }
  }

  const huKindLabel = isQiangGang ? '抢杠胡' : '接炮胡';
  appendScoreLedgerEntry(
    state.scoreLedger,
    orderedWinners.length > 1
      ? `${SEATS[fromSeat].short}点炮一炮多响：${names.join(' / ')}`
      : `${names[0]} ${huKindLabel}（${SEATS[fromSeat].short}放炮）`,
    deltas,
  );

  let callTransferNote = '';
  if (state.callTransfer && !isQiangGang && isGangShangPao) {
    const ct = applyCallTransfer(state.scores, state.kongPayouts, fromSeat, orderedWinners);
    if (ct) {
      for (let s = 0; s < 4; s++) deltas[s] += ct.deltas[s];
      appendScoreLedgerEntry(state.scoreLedger, ct.summaryLine, ct.deltas);
      callTransferNote = ` · ${ct.summaryLine}`;
    }
  }

  showScoreDeltas(deltas);
  recordTrajectoryStep({
    type: customStep?.stepType || 'HU',
    actorSeat: customStep ? 0 : orderedWinners[0].seat,
    label: customStep?.label || (orderedWinners.length > 1 ? `一炮多响：${names.join(' / ')}` : `${names[0]} ${huKindLabel}`),
    detail: `${customStep?.detail || ''}${callTransferNote}`.replace(/^ · /, ''),
    tile,
    beforeSnapshot: customStep?.beforeSnapshot || null,
    afterSnapshot: createBoardSnapshot(state),
    decisionEval: customStep?.decisionEval || null,
  });

  showToast(
    `${orderedWinners.length > 1 ? `一炮多响！${names.join(' / ')}` : `${names[0]} ${isQiangGang ? '抢杠胡' : '胡牌'}！`}${callTransferNote}`,
    'success',
    3200,
  );
  renderPlayerHand();
  renderAll();

  if (activePlayerCount() <= 1) {
    schedule(() => finishFullRound('血战三家胡牌，本局结束！'), getTimingDelays().postHuDelayMs);
  } else {
    const lastWinner = orderedWinners[orderedWinners.length - 1].seat;
    schedule(() => advanceToNextDraw(lastWinner), getTimingDelays().postHuDelayMs);
  }
}

function advanceToNextDraw(afterSeat) {
  if (getRemainingWallCount(state.wallState) <= 0) {
    finishRoundByExhaustion();
    return;
  }
  const next = nextActiveSeat(afterSeat);
  if (next === -1 || activePlayerCount() <= 1) {
    finishFullRound('血战到底结束！');
    return;
  }

  state.turnSeat = next;
  state.pendingKongDraw = false;
  state.phase = 'PLAY_DRAW';
  renderAll();

  if (next !== 0) {
    runAiDrawTurn(next);
  } else if (state.tableMode === 'auto') {
    schedule(() => {
      if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
        triggerPlayerWallDraw(null);
      }
    }, getTimingDelays().playerAutoDrawMs);
  }
}

function runAiDrawTurn(seat, fromTail = false) {
  schedule(() => {
    if (state.phase !== 'PLAY_DRAW' || state.turnSeat !== seat) return;
    if (getRemainingWallCount(state.wallState) <= 0) {
      finishRoundByExhaustion();
      return;
    }

    const beforeSnap = createBoardSnapshot(state);
    const [tile] = fromTail ? drawFromTail(state.wallState) : drawFromHead(state.wallState, 1);
    if (!tile) {
      finishRoundByExhaustion();
      return;
    }

    state.hands[seat].push(tile);
    sound.playGrabWall(1);
    state.phase = 'PLAY_DISCARD';

    recordTrajectoryStep({
      type: 'DRAW',
      actorSeat: seat,
      label: `${SEATS[seat].short}${fromTail ? '岭上补牌' : '摸牌'}`,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
    });

    renderAll();

    const winRes = evaluateWin(state.hands[seat], state.melds[seat], state.voidSuits[seat], {
      isZimo: true,
      isGangShangHua: fromTail,
    });
    if (winRes) {
      schedule(() => {
        showTableCallout(`${SEATS[seat].short} 自摸！`, 'hu');
        recordHu(seat, seat, tile, winRes);
      }, 420);
      return;
    }

    if (getRemainingWallCount(state.wallState) > 0) {
      const kong = findAiSelfKong(state.hands[seat], state.melds[seat], state.voidSuits[seat]);
      if (kong) {
        schedule(() => {
          const kongBefore = createBoardSnapshot(state);
          if (kong.type === 'concealed') {
            const tiles = state.hands[seat].filter((t) => t.code === kong.code);
            state.hands[seat] = state.hands[seat].filter((t) => t.code !== kong.code);
            state.melds[seat].push({ type: 'concealed_kong', tiles });
            const deltas = [0, 0, 0, 0];
            const transfers = [];
            for (let s = 0; s < 4; s++) {
              if (s !== seat && !state.huRecords.some((r) => r.seat === s)) {
                state.scores[s] -= 2;
                state.scores[seat] += 2;
                deltas[s] -= 2;
                deltas[seat] += 2;
                transfers.push({ from: s, amount: 2 });
              }
            }
            recordKongPayout(state.kongPayouts, seat, 'concealed', transfers);
            appendScoreLedgerEntry(state.scoreLedger, `${SEATS[seat].short}暗杠【${tileShortLabel(kong.code)}】下雨`, deltas);
            showScoreDeltas(deltas);
            showTableCallout(`${SEATS[seat].short} 下雨！`, 'kong');
            showToast(`${SEATS[seat].label} 暗杠下雨`, 'info', 1600);
            sound.playClaim('kong');
            state.phase = 'PLAY_DRAW';
            recordTrajectoryStep({
              type: 'KONG',
              actorSeat: seat,
              label: `${SEATS[seat].short}暗杠【${tileShortLabel(kong.code)}】`,
              beforeSnapshot: kongBefore,
              afterSnapshot: createBoardSnapshot(state),
            });
            renderAll();
            runAiDrawTurn(seat, true);
          } else {
            const m = state.melds[seat].find((x) => x.type === 'pong' && x.tiles[0].code === kong.code);
            const idx = state.hands[seat].findIndex((t) => t.code === kong.code);
            if (!m || idx === -1) {
              runAiDiscardTurn(seat, fromTail);
              return;
            }
            const kongTile = state.hands[seat][idx];
            const qgWinners = findQiangGangWinners(state.hands, state.melds, state.voidSuits, state.huRecords, seat, kongTile);
            const playerQg = qgWinners.find((w) => w.seat === 0) || null;
            const otherAiQg = qgWinners.filter((w) => w.seat !== 0);

            if (playerQg) {
              // 玩家可抢杠胡：暂留补杠牌于 AI 手牌中以维持 108 张守恒并支持断线续局
              state.pendingClaim = {
                discardSeat: seat,
                tile: kongTile,
                wasAfterKong: false,
                isQiangGang: true,
                kongCode: kong.code,
                aiHuList: otherAiQg,
                options: { hu: playerQg.winRes, kong: false, pong: false },
              };
              state.phase = 'CLAIM_PROMPT';
              renderAll();
              announce(`${SEATS[seat].label}补杠${tileShortLabel(kongTile)}，可抢杠胡`);
              return;
            }

            if (otherAiQg.length > 0) {
              const [claimedTile] = state.hands[seat].splice(idx, 1);
              otherAiQg.forEach((item, wIdx) => {
                state.hands[item.seat].push(wIdx === 0 ? claimedTile : { ...claimedTile, id: `${claimedTile.id}__hu${item.seat}` });
              });
              showTableCallout(
                otherAiQg.length > 1 ? '一炮多响·抢杠胡！' : `${SEATS[otherAiQg[0].seat].short} 抢杠胡！`,
                'hu',
              );
              recordMultiplePointHu(seat, claimedTile, otherAiQg, null, true);
              return;
            }

            completeAiAddKong(seat, kong.code, kongTile, kongBefore);
          }
        }, 400);
        return;
      }
    }

    runAiDiscardTurn(seat, fromTail);
  }, getTimingDelays().aiDrawMs);
}

function runAiDiscardTurn(seat, wasAfterKong = false) {
  schedule(() => {
    if (state.phase !== 'PLAY_DISCARD' || state.turnSeat !== seat) return;
    const beforeSnap = createBoardSnapshot(state);
    const vis = getVisibleTileCounts(state.hands, state.melds, state.rivers, seat);
    const aiTableCtx = {
      remainingWall: state.wallState ? getRemainingWallCount(state.wallState) : 0,
      rivers: state.rivers,
      opponentMelds: [1, 2, 3].map((off) => state.melds[(seat + off) % 4]),
      opponentVoids: [1, 2, 3].map((off) => state.voidSuits[(seat + off) % 4]),
    };
    const discardIdx = chooseAiDiscard(state.hands[seat], state.melds[seat], state.voidSuits[seat], vis, aiTableCtx);
    const [tile] = state.hands[seat].splice(discardIdx, 1);
    state.rivers[seat].push(tile);
    state.lastDiscard = { seat, tile, wasAfterKong };
    sound.playDiscard();

    recordTrajectoryStep({
      type: 'DISCARD',
      actorSeat: seat,
      label: `${SEATS[seat].short}打出【${tileShortLabel(tile)}】`,
      tile,
      beforeSnapshot: beforeSnap,
      afterSnapshot: createBoardSnapshot(state),
    });

    renderAll();
    resolveAfterDiscard(seat, tile, wasAfterKong);
  }, getTimingDelays().aiDiscardMs);
}

function finishRoundByExhaustion() {
  const unhuSeats = [0, 1, 2, 3].filter((s) => !state.huRecords.some((r) => r.seat === s));
  const auditLines = [];

  const statusBySeat = new Map();
  for (const s of unhuSeats) {
    const isHuaZhu = hasVoidSuit(state.hands[s], state.melds[s], state.voidSuits[s]);
    const waits = isHuaZhu ? [] : findWaitingTiles(state.hands[s], state.melds[s], state.voidSuits[s]);
    const maxMult = waits.reduce((m, w) => Math.max(m, w.multiplier), 0);
    statusBySeat.set(s, { isHuaZhu, hasWait: waits.length > 0, maxMult });
  }

  const auditDeltas = [0, 0, 0, 0];
  for (const s of unhuSeats) {
    const st = statusBySeat.get(s);
    if (st.isHuaZhu) {
      const hzDeltas = [0, 0, 0, 0];
      for (const other of unhuSeats) {
        if (other === s || statusBySeat.get(other).isHuaZhu) continue;
        state.scores[s] -= 16;
        state.scores[other] += 16;
        auditDeltas[s] -= 16;
        auditDeltas[other] += 16;
        hzDeltas[s] -= 16;
        hzDeltas[other] += 16;
      }
      const line = `${SEATS[s].label} 查出花猪（未打完缺门，赔未花猪各 16 分）`;
      auditLines.push(line);
      appendScoreLedgerEntry(state.scoreLedger, `${SEATS[s].short}查出花猪赔付`, hzDeltas);
    } else if (!st.hasWait) {
      for (const other of unhuSeats) {
        const ost = statusBySeat.get(other);
        if (other !== s && ost.hasWait) {
          state.scores[s] -= ost.maxMult;
          state.scores[other] += ost.maxMult;
          auditDeltas[s] -= ost.maxMult;
          auditDeltas[other] += ost.maxMult;
          const djDeltas = [0, 0, 0, 0];
          djDeltas[s] -= ost.maxMult;
          djDeltas[other] += ost.maxMult;
          auditLines.push(`${SEATS[s].label} 未听牌被查大叫，赔 ${SEATS[other].short} ${ost.maxMult} 分`);
          appendScoreLedgerEntry(state.scoreLedger, `${SEATS[s].short}查大叫赔${SEATS[other].short}`, djDeltas);
        }
      }
    }
  }
  if (state.taxRefund) {
    const tr = applyTaxRefund(state.scores, state.kongPayouts, statusBySeat);
    for (let s = 0; s < 4; s++) auditDeltas[s] += tr.deltas[s];
    auditLines.push(...tr.lines);
    appendScoreLedgerEntry(state.scoreLedger, '流局未听牌退税（原路退还杠钱）', tr.deltas);
  }
  showScoreDeltas(auditDeltas);

  recordTrajectoryStep({
    type: 'EXHAUSTION',
    actorSeat: state.turnSeat,
    label: state.taxRefund ? '牌墙摸空流局（查花猪/查大叫/退税）' : '牌墙摸空流局（查花猪/查大叫）',
    detail: auditLines.join('；') || '无人花猪且均未赔付',
    afterSnapshot: createBoardSnapshot(state),
  });

  finishFullRound(
    state.taxRefund ? '牌墙摸空流局！已完成查花猪 / 查大叫 / 退税' : '牌墙摸空流局！已完成查花猪 / 查大叫',
    auditLines,
  );
}

function finalizeAndStoreEpisode(headline) {
  if (!state.recorder) return null;
  const decisionEntries = state.recorder.steps
    .filter((s) => s.decisionEval)
    .map((s) => ({ ...s.decisionEval, stepIndex: s.stepIndex, turnNumber: s.turnNumber, label: s.label }));
  const evalSummary = summarizeEpisodeEval(decisionEntries, {
    styleProfile: getActiveStyleProfile(),
    scores: state.scores,
    startScores: state.roundStartScores,
  });

  const episode = state.recorder.finalize({
    headline,
    finalScores: [...state.scores],
    huRecords: state.huRecords.map((r) => ({ ...r })),
    roundMetrics: { ...state.roundMetrics },
    evalSummary,
  });
  state.lastEpisode = episode;
  saveEpisodeToHistory(episode);

  // 自动收录失误进个人错题本
  const captured = captureMistakesFromEpisode(episode);
  updateMistakeBadge();

  if (evalSummary?.overallScore != null) {
    state.stats.evalScores = state.stats.evalScores || [];
    state.stats.evalScores.push(evalSummary.overallScore);
    if (state.stats.evalScores.length > 50) state.stats.evalScores.shift();
    saveStats(state.stats);
  }
  return { episode, evalSummary, captured };
}

function finishFullRound(headline, auditLines = []) {
  clearAllTimers();
  stopSortTimer();
  clearLiveSession();
  state._lastLiveSessionSig = '';
  state.pendingResumeSession = null;
  state.phase = 'ROUND_END';

  const finalized = finalizeAndStoreEpisode(headline);
  const evalSummary = finalized?.evalSummary;
  const captured = finalized?.captured;
  renderAll();

  const m = state.roundMetrics;
  const huRows = state.huRecords.length
    ? state.huRecords
        .map(
          (r) =>
            `<tr><td>第 ${r.order} 胡</td><td>${SEATS[r.seat].label}</td><td>${r.seat === r.fromSeat ? '自摸' : `${SEATS[r.fromSeat].short}点炮`}</td><td>${r.winRes.patterns.join(' · ')}（${r.winRes.multiplier}倍）</td></tr>`,
        )
        .join('')
    : `<tr><td colspan="4">本局无人胡牌</td></tr>`;

  const auditHtml = auditLines.length
    ? `<div class="rule-block"><h2>流局查叫与查花猪</h2><ul class="formula-list">${auditLines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul></div>`
    : '';

  const evalBanner = evalSummary
    ? `<div class="rule-block">
        <h2>牌技综合评测（${escapeHtml(getActiveStyleProfile().shortName)}）</h2>
        <p><strong>${escapeHtml(evalSummary.overallGrade)} 级 · ${evalSummary.overallScore} 分</strong> · 最优一致率 ${evalSummary.top1MatchRate}% · 关键失误 ${evalSummary.mistakeCount} 手${captured?.addedCount ? `（已自动收入 ${captured.addedCount} 题进错题本）` : ''}</p>
        <p style="margin-top:4px;color:#b6c8bf">${escapeHtml(evalSummary.verdict || '')}</p>
      </div>`
    : '';

  const openingCardsHtml =
    state.tableMode === 'auto'
      ? `<div class="metrics-grid">
          <div class="metric-card">
            <div class="m-label">桌务模式</div>
            <div class="m-value">自动麻将桌</div>
          </div>
          <div class="metric-card">
            <div class="m-label">理牌方式</div>
            <div class="m-value">${state.autoSort ? '自动理牌' : `手理 ${(m.sortElapsedMs / 1000).toFixed(1)}s`}</div>
          </div>
        </div>`
      : `<div class="metrics-grid">
          <div class="metric-card">
            <div class="m-label">开门方位判断</div>
            <div class="m-value">${m.wallMistakes === 0 ? '一次命中' : `失误 ${m.wallMistakes} 次`}</div>
          </div>
          <div class="metric-card">
            <div class="m-label">数墩起抓口</div>
            <div class="m-value">${m.stackMistakes === 0 ? '一次命中' : `失误 ${m.stackMistakes} 次`}</div>
          </div>
          <div class="metric-card">
            <div class="m-label">手动理牌用时</div>
            <div class="m-value">${(m.sortElapsedMs / 1000).toFixed(1)}s</div>
          </div>
          <div class="metric-card">
            <div class="m-label">手牌整洁度</div>
            <div class="m-value">${m.finalTidiness} 分</div>
          </div>
        </div>`;

  const fmtDeltaCell = (delta) => {
    if (delta > 0) return `<span class="delta-pos">+${delta}</span>`;
    if (delta < 0) return `<span class="delta-neg">${delta}</span>`;
    return `<span class="delta-zero">0</span>`;
  };
  const selfNet = state.scores[0] - state.roundStartScores[0];
  const selfNetSummary = selfNet > 0 ? `+${selfNet}分` : `${selfNet}分`;
  const ledgerHtml = state.scoreLedger.length
    ? `<details class="score-ledger-details">
        <summary>本局收支流水（共 ${state.scoreLedger.length} 笔 · 自己 ${selfNetSummary}）</summary>
        <div class="score-ledger-content">
          <table class="result-table score-ledger-table">
            <thead><tr><th>事件</th><th>南</th><th>东</th><th>北</th><th>西</th></tr></thead>
            <tbody>
              ${state.scoreLedger
                .map(
                  (item) =>
                    `<tr><td>${escapeHtml(item.reason)}</td>${item.deltas.map((d) => `<td>${fmtDeltaCell(d)}</td>`).join('')}</tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </details>`
    : '';

  dom.roundEndTitle.textContent = headline;
  dom.roundEndBody.innerHTML = `
    ${evalBanner}
    ${openingCardsHtml}
    <table class="result-table">
      <thead><tr><th>顺位</th><th>玩家</th><th>方式</th><th>番型</th></tr></thead>
      <tbody>${huRows}</tbody>
    </table>
    ${auditHtml}
    <table class="result-table">
      <thead><tr><th>座位</th><th>定缺</th><th>本局盈亏</th><th>当前积分</th></tr></thead>
      <tbody>
        ${SEATS.map((s) => {
          const delta = state.scores[s.index] - state.roundStartScores[s.index];
          return `<tr><td>${s.label}</td><td>${state.voidSuits[s.index] ? `缺${SUIT_META[state.voidSuits[s.index]].name}` : '-'}</td><td>${fmtDeltaCell(delta)}</td><td><strong>${state.scores[s.index]}分</strong></td></tr>`;
        }).join('')}
      </tbody>
    </table>
    ${ledgerHtml}
  `;

  if (!dom.roundEndDialog.open) dom.roundEndDialog.showModal();
}

function openDrillSummaryModal(tidiness, voidEval) {
  const m = state.roundMetrics;
  const perfectOpening = m.wallMistakes === 0 && m.stackMistakes === 0;
  const grade =
    perfectOpening && tidiness.score >= 92 && (voidEval?.score ?? 100) >= 85
      ? 'S 级 · 雀庄老炮手感'
      : perfectOpening && tidiness.score >= 80
        ? 'A 级 · 牌感扎实'
        : tidiness.score >= 65
          ? 'B 级 · 继续打磨节奏'
          : 'C 级 · 手牌还能理得更顺';

  dom.roundEndTitle.textContent = `开局速练考核：${grade}`;
  dom.roundEndBody.innerHTML = `
    <div class="metrics-grid">
      <div class="metric-card">
        <div class="m-label">掷骰开门方位</div>
        <div class="m-value">${m.wallMistakes === 0 ? '一次命中' : `失误 ${m.wallMistakes} 次`}</div>
      </div>
      <div class="metric-card">
        <div class="m-label">数墩定切口</div>
        <div class="m-value">${m.stackMistakes === 0 ? '一次命中' : `失误 ${m.stackMistakes} 次`}</div>
      </div>
      <div class="metric-card">
        <div class="m-label">边抓边理耗时</div>
        <div class="m-value">${(m.sortElapsedMs / 1000).toFixed(1)}s</div>
      </div>
      <div class="metric-card">
        <div class="m-label">定缺决策评分</div>
        <div class="m-value">${voidEval ? `${voidEval.grade} · ${voidEval.score}分` : '--'}</div>
      </div>
    </div>
    <p class="phase-desc" style="text-align:left">
      ${escapeHtml(voidEval?.coachingTip || '')}
    </p>
    <p class="phase-desc" style="text-align:left">
      整洁度：<strong>${tidiness.score} 分</strong>（花色分段 ${tidiness.suitRuns} / 理想 ${tidiness.idealRuns}） ·
      缺门归边：<strong>${tidiness.voidGrouped ? '是' : '否'}</strong> ·
      手动插牌 <strong>${m.reorderActions} 次</strong>。点击下方「进入复盘评测室」可对本手定缺做反事实平行宇宙推演！
    </p>
  `;

  if (!dom.roundEndDialog.open) dom.roundEndDialog.showModal();
}

// ---------- 分叉接管重打（把复盘或残局里的某一手搬上活牌桌！） ----------

function loadForkIntoLiveTable(episode, stepIndex, altAction = null) {
  let fork = null;
  try {
    fork = buildForkState(episode, stepIndex, altAction);
  } catch (err) {
    showToast(err?.message || '该历史步骤快照不可接管', 'error', 2600);
    return;
  }
  if (!fork || !fork.snapshot) {
    showToast('该步骤不包含可接管的牌桌快照（历史旧局可能已压缩）', 'error', 2600);
    return;
  }

  clearAllTimers();
  const snap = fork.snapshot;
  state.gameMode = 'full';
  for (const b of document.querySelectorAll('[data-game-mode]')) {
    const active = b.dataset.gameMode === 'full';
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', String(active));
  }

  // 保留原始纯净种子码，方便用户复制或二刷同牌山
  const baseSeed = String(episode.seedStr || 'SC-FORK01').split('#')[0];
  state.seedStr = baseSeed;
  state.seedInt = episode.seedInt || normalizeSeed(baseSeed).seedInt;
  state.rng = createRng(state.seedInt);
  state.dealerSeat = snap.dealerSeat;
  state.countRule = snap.countRule || state.countRule;
  state.scores = [...snap.scores];
  state.roundStartScores = episode.steps?.[0]?.beforeSnapshot?.scores
    ? [...episode.steps[0].beforeSnapshot.scores]
    : [...snap.scores];
  state.hands = snap.hands.map((h) => h.map((t) => ({ ...t })));
  state.melds = snap.melds.map((ms) => ms.map((m) => ({ type: m.type, tiles: m.tiles.map((t) => ({ ...t })) })));
  state.rivers = snap.rivers.map((r) => r.map((t) => ({ ...t })));
  state.voidSuits = [...snap.voidSuits];
  state.huRecords = snap.huRecords.map((r) => ({ ...r }));
  state.taxRefund = typeof snap.taxRefund === 'boolean' ? snap.taxRefund : state.taxRefund;
  state.callTransfer = typeof snap.callTransfer === 'boolean' ? snap.callTransfer : state.callTransfer;
  state.kongPayouts = Array.isArray(snap.kongPayouts) ? JSON.parse(JSON.stringify(snap.kongPayouts)) : [];
  state.scoreLedger = [];
  state.swapReceivedIds = [];
  state.wallStacks = fork.wallStacks;
  state.wallState = fork.wallState;
  state.dice = snap.dice ? { ...snap.dice } : { d1: 1, d2: 1 };
  state.opening = snap.opening;
  state.breakPoint = snap.breakPoint;
  state.turnSeat = snap.turnSeat;
  state.turnCount = Math.max(1, stepIndex);
  state.phase = snap.phase;
  state.drawnTileId = snap.drawnTileId || null;
  state.selectedTileId = null;
  state.fastForwardActive = false;
  state.pendingKongDraw = Boolean(snap.pendingKongDraw);
  state.lastActionWasKong = Boolean(snap.lastActionWasKong);
  state.lastDiscard = snap.lastDiscard ? JSON.parse(JSON.stringify(snap.lastDiscard)) : null;
  state.pendingClaim = snap.pendingClaim ? JSON.parse(JSON.stringify(snap.pendingClaim)) : null;
  state._lastLiveSessionSig = '';
  state.latestDecisionStep = null;
  state.lastEpisode = null;

  // 重置单局开局指标，避免串入上一局的开局失误与理牌计时
  state.roundMetrics = {
    wallMistakes: 0,
    stackMistakes: 0,
    sortStartTime: 0,
    sortElapsedMs: 0,
    sortLocked: true,
    reorderActions: 0,
    finalTidiness: 0,
  };
  dom.sortTimer.textContent = '0.0s';

  state.forkMeta = {
    sourceEpisode: episode,
    sourceEpisodeId: episode.id || null,
    sourceSeedStr: baseSeed,
    forkedFromStep: stepIndex,
    appliedAltAction: altAction,
  };

  state.recorder = new EpisodeRecorder({
    seedStr: baseSeed,
    seedInt: state.seedInt,
    dealerSeat: state.dealerSeat,
    countRule: state.countRule,
    gameMode: 'full',
    coachMode: state.coachMode,
    styleProfile: getActiveStyleProfile(),
  });
  recordTrajectoryStep({
    type: 'FORK_START',
    actorSeat: 0,
    label: `平行宇宙接管起点（原第 ${stepIndex + 1} 步）`,
    beforeSnapshot: createBoardSnapshot(state),
    afterSnapshot: createBoardSnapshot(state),
  });

  renderDieFace(dom.die1, state.dice.d1);
  renderDieFace(dom.die2, state.dice.d2);
  renderPlayerHand();
  renderAll();

  showToast(
    altAction?.label
      ? `已切入平行宇宙并执行「${altAction.label}」，接下来由你亲自打完！`
      : `已时光倒流回第 ${stepIndex + 1} 步，请亲手换一种打法体验！`,
    'success',
    3000,
  );

  // 如果指定了替代动作，立即落地；若接管在 AI 回合，则自动唤醒 AI 继续推演防止牌桌假死
  if (altAction) {
    schedule(() => {
      if (altAction.type === 'swap_three' && Array.isArray(altAction.tileIds) && state.phase === 'SWAP_THREE') {
        state.swapSelectedIds = [...altAction.tileIds];
        handleConfirmSwapThree();
      } else if (altAction.type === 'pick_void' && altAction.suit && state.phase === 'SORT_AND_VOID') {
        handlePlayerPickVoid(altAction.suit);
      } else if (altAction.type === 'discard' && state.phase === 'PLAY_DISCARD' && state.turnSeat === 0) {
        const match =
          state.hands[0].find((t) => t.id === altAction.tileId) ||
          state.hands[0].find((t) => t.code === altAction.code);
        if (match) handlePlayerDiscard(match.id);
      } else if (altAction.type === 'claim' && altAction.claim && state.phase === 'CLAIM_PROMPT') {
        handlePlayerClaim(altAction.claim);
      } else if (altAction.type === 'self_action' && altAction.action && altAction.action !== 'skip') {
        handleSelfAction(altAction.action, altAction.code);
      }
    }, 260);
  } else if (state.phase === 'PLAY_DRAW' && state.turnSeat !== 0) {
    runAiDrawTurn(state.turnSeat, state.pendingKongDraw);
  } else if (state.phase === 'PLAY_DRAW' && state.turnSeat === 0 && state.tableMode === 'auto') {
    schedule(() => {
      if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
        triggerPlayerWallDraw(null);
      }
    }, getTimingDelays().playerAutoDrawMs);
  } else if (state.phase === 'PLAY_DISCARD' && state.turnSeat !== 0) {
    runAiDiscardTurn(state.turnSeat, state.lastActionWasKong);
  }
}

function resumeSavedLiveSession(session) {
  if (!session) return;
  clearAllTimers();
  clearScoreDeltas();
  state.pendingResumeSession = null;

  const { wallStacks, wallState } = restoreWallStateFromSnapshot(session);
  const { seedStr, seedInt } = normalizeSeed(session.seedStr || '');
  state.seedStr = seedStr;
  state.seedInt = typeof session.seedInt === 'number' ? session.seedInt : seedInt;
  state.rng = createRng(state.seedInt);
  state.roundNo = Math.max(1, Number(session.roundNo) || 1);
  state.dealerSeat = session.dealerSeat;
  state.countRule = session.countRule === 'min' ? 'min' : 'sum';
  state.dealerRule = session.dealerRule === 'rotate' ? 'rotate' : 'self';
  state.gameMode = 'full';
  state.coachMode = session.coachMode === 'strict' ? 'strict' : 'coach';
  state.swapThree = Boolean(session.swapThree);
  state.swapDone = Boolean(session.swapDone);
  state.taxRefund = typeof session.taxRefund === 'boolean' ? session.taxRefund : state.taxRefund;
  state.callTransfer = typeof session.callTransfer === 'boolean' ? session.callTransfer : state.callTransfer;
  state.kongPayouts = Array.isArray(session.kongPayouts) ? JSON.parse(JSON.stringify(session.kongPayouts)) : [];
  state.scoreLedger = Array.isArray(session.scoreLedger) ? JSON.parse(JSON.stringify(session.scoreLedger)) : [];
  state.swapSelectedIds = [];
  state.swapReceivedIds = Array.isArray(session.swapReceivedIds) ? [...session.swapReceivedIds] : [];
  state.swapSummary = session.swapSummary || null;

  state.scores = [...session.scores];
  state.roundStartScores = Array.isArray(session.roundStartScores) && session.roundStartScores.length === 4
    ? [...session.roundStartScores]
    : [...session.scores];
  state.hands = session.hands.map((h) => h.map((t) => ({ ...t })));
  state.melds = session.melds.map((ms) => ms.map((m) => ({ ...m, tiles: m.tiles.map((t) => ({ ...t })) })));
  state.rivers = session.rivers.map((r) => r.map((t) => ({ ...t })));
  state.voidSuits = [...session.voidSuits];
  state.huRecords = JSON.parse(JSON.stringify(session.huRecords || []));
  state.wallStacks = wallStacks;
  state.wallState = wallState;
  state.dice = session.dice ? { ...session.dice } : { d1: 1, d2: 1 };
  state.opening = session.opening ? JSON.parse(JSON.stringify(session.opening)) : null;
  state.breakPoint = session.breakPoint ? JSON.parse(JSON.stringify(session.breakPoint)) : null;
  state.turnSeat = session.turnSeat;
  state.turnCount = Math.max(0, Number(session.turnCount) || 0);
  state.phase = session.phase;
  state.drawnTileId = session.drawnTileId || null;
  state.selectedTileId = null;
  state.fastForwardActive = false;
  state.pendingKongDraw = Boolean(session.pendingKongDraw);
  state.lastActionWasKong = Boolean(session.lastActionWasKong);
  state.lastDiscard = session.lastDiscard ? JSON.parse(JSON.stringify(session.lastDiscard)) : null;
  state.pendingClaim = session.pendingClaim ? JSON.parse(JSON.stringify(session.pendingClaim)) : null;
  state._lastLiveSessionSig = '';
  state.forkMeta = session.forkMeta ? JSON.parse(JSON.stringify(session.forkMeta)) : null;
  state.roundMetrics = session.roundMetrics
    ? { ...state.roundMetrics, ...session.roundMetrics }
    : state.roundMetrics;
  state.latestDecisionStep = null;
  state.lastEpisode = null;

  state.recorder = new EpisodeRecorder({
    seedStr: state.seedStr,
    seedInt: state.seedInt,
    dealerSeat: state.dealerSeat,
    countRule: state.countRule,
    gameMode: 'full',
    coachMode: state.coachMode,
    styleProfile: getActiveStyleProfile(),
  });
  if (Array.isArray(session.recordedSteps) && session.recordedSteps.length > 0) {
    state.recorder.restoreRecordedSteps(session.recordedSteps, session.recorderTurnCounter || 0);
    const lastEvalStep = [...state.recorder.steps].reverse().find((s) => s.actorSeat === 0 && s.decisionEval);
    if (lastEvalStep) state.latestDecisionStep = lastEvalStep;
  }
  recordTrajectoryStep({
    type: 'RESUME_SESSION',
    actorSeat: 0,
    label: `恢复未完牌局（${summarizeLiveSession(session)}）`,
    beforeSnapshot: createBoardSnapshot(state),
    afterSnapshot: createBoardSnapshot(state),
  });

  renderDieFace(dom.die1, state.dice.d1);
  renderDieFace(dom.die2, state.dice.d2);
  renderPlayerHand();
  renderAll();
  showToast(`已恢复上次牌局（${summarizeLiveSession(session)}）`, 'success', 2600);

  if (state.phase === 'PLAY_DRAW' && state.turnSeat !== 0) {
    runAiDrawTurn(state.turnSeat, state.pendingKongDraw);
  } else if (state.phase === 'PLAY_DRAW' && state.turnSeat === 0 && state.tableMode === 'auto') {
    schedule(() => {
      if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
        triggerPlayerWallDraw(null);
      }
    }, getTimingDelays().playerAutoDrawMs);
  } else if (state.phase === 'PLAY_DISCARD' && state.turnSeat !== 0) {
    runAiDiscardTurn(state.turnSeat, state.lastActionWasKong);
  }
}

// ---------- 弹窗渲染：牌感与牌技成绩单 & 查叫 ----------

function openStatsModal() {
  const s = state.stats;
  const wallRate = s.wallAttempts ? `${Math.round((s.wallFirstTryHits / s.wallAttempts) * 100)}%` : '--';
  const stackRate = s.stackAttempts ? `${Math.round((s.stackFirstTryHits / s.stackAttempts) * 100)}%` : '--';
  const avgSort = s.sortSamples.length
    ? `${(s.sortSamples.reduce((a, b) => a + b.ms, 0) / s.sortSamples.length / 1000).toFixed(1)}s`
    : '--';
  const avgEval = s.evalScores?.length
    ? `${Math.round(s.evalScores.reduce((a, b) => a + b, 0) / s.evalScores.length)} 分`
    : '--';
  const unmastered = countUnmasteredMistakes(loadMistakes());
  const profile = getActiveStyleProfile();
  const h = state.styleState.habits;

  dom.statsBody.innerHTML = `
    <div class="metrics-grid">
      <div class="metric-card"><div class="m-label">开门方位一次命中率</div><div class="m-value">${wallRate}</div></div>
      <div class="metric-card"><div class="m-label">数墩起抓一次命中率</div><div class="m-value">${stackRate}</div></div>
      <div class="metric-card"><div class="m-label">平均手动理牌用时</div><div class="m-value">${avgSort}</div></div>
      <div class="metric-card"><div class="m-label">历史平均决策评测</div><div class="m-value">${avgEval}</div></div>
      <div class="metric-card"><div class="m-label">最佳连续全对</div><div class="m-value">${s.bestStreak} 局</div></div>
      <div class="metric-card"><div class="m-label">血战实战胡牌 / 待修错题</div><div class="m-value">${s.fullWins} 胡 / ${unmastered} 题</div></div>
    </div>
    <div class="rule-block">
      <h2>已学习的个人牌风画像</h2>
      <p><strong>${escapeHtml(profile.name)}</strong>（已观测 ${h.sampleCount} 次关键取舍 · 大牌倾向 ${h.bigHandAffinity}% · 防守避炮 ${h.safetyAffinity}% · 鸣牌积极度 ${h.callAffinity}%）</p>
    </div>
    <p class="phase-desc" style="text-align:left">所有记录仅存于本机浏览器 localStorage，累计开局 ${s.roundsStarted} 次。</p>
  `;
}

function openCheckWaitModal() {
  if (state.coachMode !== 'coach') return;
  const hand = state.hands[0];
  const melds = state.melds[0];
  const voidSuit = state.voidSuits[0];
  const waits = findWaitingTiles(hand, melds, voidSuit);

  if (waits.length === 0) {
    const hasVoid = hasVoidSuit(hand, melds, voidSuit);
    dom.waitBody.innerHTML = `<p class="phase-desc" style="text-align:left">${
      hasVoid
        ? `当前手上仍有缺门【${SUIT_META[voidSuit].name}】，先打完缺门才能下叫。`
        : '当前手牌尚未下叫，继续拆搭凑齐 4 面子 + 1 将（或 7 对）！'
    }</p>`;
  } else {
    const visibleCounts = getVisibleTileCounts(state.hands, state.melds, state.rivers, 0);
    dom.waitBody.innerHTML = `
      <p class="phase-desc" style="text-align:left">你已下叫！共听 <strong>${waits.length}</strong> 门牌：</p>
      <div class="wait-list">
        ${waits
          .map((w) => {
            const left = Math.max(0, 4 - (visibleCounts.get(w.code) || 0));
            return `<div class="wait-chip">${renderMiniTile(w)}<div><strong>${tileShortLabel(w)}</strong><div>${w.patterns.join('·')} · 余约 ${left} 张</div></div></div>`;
          })
          .join('')}
      </div>
    `;
  }

  if (!dom.waitDialog.open) dom.waitDialog.showModal();
}

// ---------- 事件绑定 ----------

function bindGlobalEvents() {
  installDialogClosedByFallback();
  installInvokerFallback();
  if (dom.settingCountRule) dom.settingCountRule.value = state.countRule;
  if (dom.settingDealerRule) dom.settingDealerRule.value = state.dealerRule;
  // 首次手势解锁 iOS Safari Web Audio
  const unlockOnce = () => {
    sound.unlock?.();
    document.removeEventListener('pointerdown', unlockOnce);
    document.removeEventListener('touchstart', unlockOnce);
  };
  document.addEventListener('pointerdown', unlockOnce, { passive: true });
  document.addEventListener('touchstart', unlockOnce, { passive: true });

  // 同步持久化的静音状态到桌面与移动端按钮
  dom.btnMute.textContent = sound.muted ? '音效关' : '音效开';
  dom.btnMute.setAttribute('aria-pressed', String(sound.muted));
  if (dom.btnMobileMute) {
    dom.btnMobileMute.textContent = `音效：${sound.muted ? '关' : '开'}`;
    dom.btnMobileMute.setAttribute('aria-pressed', String(sound.muted));
  }

  dom.tenpaiPill?.addEventListener('click', () => openCheckWaitModal());

  syncTableModeUI();
  syncStyleControlsUI();
  updateMistakeBadge();

  // 桌务模式切换（自动麻将桌 vs 手抓练牌感 — 清理在途定时器杜绝重复发牌/陈旧回调）
  for (const btn of document.querySelectorAll('[data-table-mode]')) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.tableMode;
      if (state.tableMode === next) return;
      clearAllTimers();
      state.demoRunning = false;
      state.tableMode = next;
      saveSettings(state.countRule, state.dealerRule, state.tableMode, state.autoSort, state.fastForwardAfterHu);
      syncTableModeUI();
      showToast(
        next === 'auto'
          ? '已切至「自动麻将桌」：自动洗牌、开门、发牌与摸牌'
          : '已切至「手抓练牌感」：恢复自判开门、自数墩切口与零自动理牌',
        'info',
        2200,
      );
      if (state.phase === 'PLAY_DRAW' && state.turnSeat === 0 && next === 'auto') {
        schedule(() => {
          if (state.tableMode === 'auto' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
            triggerPlayerWallDraw(null);
          }
        }, getTimingDelays().playerAutoDrawMs);
      } else if (state.phase === 'PLAY_DRAW' && state.turnSeat !== 0) {
        runAiDrawTurn(state.turnSeat, state.pendingKongDraw);
      } else if (state.phase === 'PLAY_DISCARD' && state.turnSeat !== 0) {
        runAiDiscardTurn(state.turnSeat, state.lastActionWasKong);
      } else if (state.phase === 'DEALING') {
        advanceDealingLoop();
      } else if (state.phase === 'PICK_WALL' && next === 'auto') {
        runAutoOpeningSequence();
      } else if (state.phase === 'PICK_STACK' && next === 'auto' && state.breakPoint) {
        state.wallState = createWallState(state.wallStacks, state.breakPoint.startGlobalIndex);
        state.dealSchedule = createDealingSchedule(state.dealerSeat);
        state.dealIndex = 0;
        state.phase = 'DEALING';
        renderAll();
        advanceDealingLoop();
      } else {
        renderAll();
      }
    });
  }

  dom.settingAutoSort?.addEventListener('change', (e) => {
    state.autoSort = e.target.value === 'auto';
    saveSettings(state.countRule, state.dealerRule, state.tableMode, state.autoSort, state.fastForwardAfterHu);
    syncTableModeUI();
    if (state.tableMode === 'auto' && state.autoSort && state.hands[0].length > 1) {
      applyAutoSortIfEnabled({ keepDrawn: state.phase === 'PLAY_DISCARD' });
      renderPlayerHand();
    }
    showToast(state.autoSort ? '自动麻将桌将自动按花色理牌' : '已切换为手动理牌（仅自动桌务）', 'info', 1800);
  });

  dom.btnMobileAutoSort?.addEventListener('click', () => {
    state.autoSort = !state.autoSort;
    saveSettings(state.countRule, state.dealerRule, state.tableMode, state.autoSort, state.fastForwardAfterHu, state.swapThree);
    syncTableModeUI();
    if (state.tableMode === 'auto' && state.autoSort && state.hands[0].length > 1) {
      applyAutoSortIfEnabled({ keepDrawn: state.phase === 'PLAY_DISCARD' });
      renderPlayerHand();
    }
    showToast(`自动理牌已${state.autoSort ? '开启' : '关闭'}`, 'info', 1600);
  });

  dom.settingSwapThree?.addEventListener('change', (e) => {
    state.swapThree = e.target.value === 'on';
    saveSettings(state.countRule, state.dealerRule, state.tableMode, state.autoSort, state.fastForwardAfterHu, state.swapThree);
    syncTableModeUI();
    showToast(
      state.swapThree ? '已开启四川「换三张」（开局发牌后生效）' : '已关闭「换三张」（发牌后直接定缺）',
      'info',
      2000,
    );
  });

  dom.settingTaxRefund?.addEventListener('change', (e) => {
    state.taxRefund = e.target.value === 'on';
    saveSettings(state.countRule, state.dealerRule);
    syncTableModeUI();
    showToast(
      state.taxRefund ? '已开启「流局退税」（流局未听牌/花猪退还本局杠钱）' : '已关闭「流局退税」',
      'info',
      2000,
    );
  });

  dom.settingCallTransfer?.addEventListener('change', (e) => {
    state.callTransfer = e.target.value === 'on';
    saveSettings(state.countRule, state.dealerRule);
    syncTableModeUI();
    showToast(
      state.callTransfer ? '已开启「呼叫转移」（杠上炮转出刚收杠钱给胡家）' : '已关闭「呼叫转移」',
      'info',
      2000,
    );
  });

  dom.btnMobileTaxRefund?.addEventListener('click', () => {
    state.taxRefund = !state.taxRefund;
    saveSettings(state.countRule, state.dealerRule);
    syncTableModeUI();
    showToast(
      state.taxRefund ? '已开启「流局退税」（未听牌/花猪退还杠钱）' : '已关闭「流局退税」',
      'info',
      2000,
    );
  });

  dom.btnMobileCallTransfer?.addEventListener('click', () => {
    state.callTransfer = !state.callTransfer;
    saveSettings(state.countRule, state.dealerRule);
    syncTableModeUI();
    showToast(
      state.callTransfer ? '已开启「呼叫转移」（杠上炮转出杠钱）' : '已关闭「呼叫转移」',
      'info',
      2000,
    );
  });

  dom.btnMobileSwapThree?.addEventListener('click', () => {
    state.swapThree = !state.swapThree;
    saveSettings(state.countRule, state.dealerRule, state.tableMode, state.autoSort, state.fastForwardAfterHu, state.swapThree);
    syncTableModeUI();
    showToast(
      state.swapThree ? '已开启四川「换三张」（开局发牌后生效）' : '已关闭「换三张」（发牌后直接定缺）',
      'info',
      2000,
    );
  });

  dom.btnSortHand?.addEventListener('click', () => handleManualAutoSortClick());
  dom.btnFastForward?.addEventListener('click', () => {
    state.fastForwardActive = !state.fastForwardActive;
    renderTouchTileBar();
  });

  // 移动端抽屉内牌风、静音与代理按钮
  dom.mobileStyleSelect?.addEventListener('change', (e) => {
    state.styleState.mode = e.target.value;
    saveStyleState(state.styleState);
    syncStyleControlsUI();
    showToast(`已切换评测牌风：${getActiveStyleProfile().name}`, 'info', 2000);
    renderPhaseUI();
  });

  dom.btnMobileMute?.addEventListener('click', () => {
    dom.btnMute.click();
  });

  for (const proxyBtn of document.querySelectorAll('[data-mobile-proxy]')) {
    proxyBtn.addEventListener('click', () => {
      const targetId = proxyBtn.dataset.mobileProxy;
      if (dom.mobileMenuDialog?.open) dom.mobileMenuDialog.close();
      const target = document.getElementById(targetId);
      target?.click();
    });
  }

  // 模式切换
  for (const btn of document.querySelectorAll('[data-game-mode]')) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.gameMode;
      if (state.gameMode === next) return;
      state.gameMode = next;
      for (const b of document.querySelectorAll('[data-game-mode]')) {
        const active = b.dataset.gameMode === next;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      showToast(next === 'drill' ? '已切至「开局牌感速练」模式' : '已切至「完整血战局」模式', 'info', 1800);
      startNewRound();
    });
  }

  // 教练 / 严苛切换
  for (const btn of document.querySelectorAll('[data-coach-mode]')) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.coachMode;
      if (state.coachMode === next) return;
      state.coachMode = next;
      for (const b of document.querySelectorAll('[data-coach-mode]')) {
        const active = b.dataset.coachMode === next;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      showToast(
        next === 'strict'
          ? '已开启「严苛实战」：关闭口诀演示、缺门角标、同牌共振、实时评测剧透与查叫'
          : '已开启「教练模式」：开启实时评测徽章、选错演示数法、同牌共振与查叫',
        'info',
        2400,
      );
      renderPlayerHand();
      renderAll();
    });
  }

  // 牌风模式下拉切换
  dom.styleModeSelect?.addEventListener('change', (e) => {
    state.styleState.mode = e.target.value;
    saveStyleState(state.styleState);
    syncStyleControlsUI();
    const p = getActiveStyleProfile();
    showToast(`已切换评测牌风：${p.name}`, 'info', 2200);
    renderPhaseUI();
  });

  // 个人牌风三轴微调滑块
  const bindSlider = (sliderEl, key) => {
    sliderEl?.addEventListener('input', (e) => {
      const val = Number(e.target.value);
      state.styleState.mode = 'custom';
      state.styleState.customWeights[key] = val;
      saveStyleState(state.styleState);
      syncStyleControlsUI();
    });
  };
  bindSlider(dom.sliderSpeed, 'speed');
  bindSlider(dom.sliderBigHand, 'bigHand');
  bindSlider(dom.sliderSafety, 'safety');

  dom.btnResetHabits?.addEventListener('click', () => {
    resetLearnedHabits(state.styleState);
    syncStyleControlsUI();
    showToast('已重置学习到的个人习惯画像，将从下一手重新观察', 'info', 2200);
  });

  // 手牌悬停同牌共振（教练模式）
  dom.playerHand.addEventListener('pointerover', (e) => {
    const tileEl = e.target.closest('.hand-tile');
    if (tileEl) applyTileResonance(tileEl.dataset.tileCode);
  });
  dom.playerHand.addEventListener('pointerleave', () => {
    const selected = dom.playerHand.querySelector('.hand-tile.is-selected');
    applyTileResonance(selected ? selected.dataset.tileCode : null);
  });

  // 四面牌墙选择按钮、整面牌墙点击 & 选墩键盘左右漫游
  for (const wrap of document.querySelectorAll('.wall-wrap')) {
    wrap.addEventListener('click', (e) => {
      const wallSeat = Number(wrap.dataset.wallSeat);
      if (state.phase === 'PICK_WALL') {
        handleSelectWall(wallSeat);
        return;
      }
      const stackBtn = e.target.closest('.wall-stack');
      if (stackBtn) {
        handleWallStackClick(Number(stackBtn.dataset.globalIndex));
      }
    });

    wrap.addEventListener('keydown', (e) => {
      if (state.phase !== 'PICK_STACK') return;
      const stackBtn = e.target.closest('.wall-stack');
      if (!stackBtn) return;
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const currGlobal = Number(stackBtn.dataset.globalIndex);
      const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
      const nextGlobal = (currGlobal + delta + state.wallStacks.length) % state.wallStacks.length;
      const nextBtn = document.querySelector(`.wall-stack[data-global-index="${nextGlobal}"]`);
      if (nextBtn) {
        stackBtn.tabIndex = -1;
        nextBtn.tabIndex = 0;
        nextBtn.focus();
      }
    });
  }

  dom.btnMute.addEventListener('click', () => {
    const nextMuted = !sound.muted;
    sound.setMuted(nextMuted);
    dom.btnMute.textContent = nextMuted ? '音效关' : '音效开';
    dom.btnMute.setAttribute('aria-pressed', String(nextMuted));
    if (dom.btnMobileMute) {
      dom.btnMobileMute.textContent = `音效：${nextMuted ? '关' : '开'}`;
      dom.btnMobileMute.setAttribute('aria-pressed', String(nextMuted));
    }
  });

  dom.btnNewRound.addEventListener('click', () => {
    state.pendingResumeSession = null;
    clearLiveSession();
    startNewRound();
  });
  dom.btnCheckWait.addEventListener('click', () => openCheckWaitModal());

  dom.btnCoachDemo.addEventListener('click', () => {
    if (state.phase === 'PICK_WALL') runCoachWallDemo();
    else if (state.phase === 'PICK_STACK') runCoachStackDemo();
  });

  // 复盘评测室 & 错题与精选残局入口
  dom.btnReviewStudio?.addEventListener('click', () => {
    const ep = buildCurrentPreviewEpisode();
    if (ep) reviewUI.openEpisode(ep, null, 'overview');
    else reviewUI.openHistory();
  });

  dom.btnMistakeDrill?.addEventListener('click', () => {
    if (typeof reviewUI.openDrillBank === 'function') {
      reviewUI.openDrillBank(buildCurrentPreviewEpisode());
    } else {
      const ep = buildCurrentPreviewEpisode();
      if (ep) reviewUI.openEpisode(ep, null, 'overview');
      else reviewUI.openHistory();
    }
  });

  // 指定种子 / 同牌山二刷弹窗
  dom.btnSeedReplay?.addEventListener('click', () => {
    if (dom.seedInput) dom.seedInput.value = state.seedStr;
    if (dom.seedDialog && !dom.seedDialog.open) dom.seedDialog.showModal();
  });

  dom.btnCopySeed?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(state.seedStr);
      showToast(`已复制牌局种子 ${state.seedStr}`, 'success', 1800);
    } catch {
      showToast(`当前种子：${state.seedStr}`, 'info', 2000);
    }
  });

  dom.seedDialog?.addEventListener('close', () => {
    const val = dom.seedDialog.returnValue;
    dom.seedDialog.returnValue = '';
    if (val === 'replay') {
      showToast(`用同一副牌山（${state.seedStr}）开始二刷对照！`, 'success', 2400);
      startNewRound(state.seedStr);
    } else if (val === 'apply') {
      const targetSeed = dom.seedInput?.value?.trim() || '';
      if (targetSeed) {
        startNewRound(targetSeed);
        showToast(`已按种子 ${state.seedStr} 铺好牌墙！`, 'success', 2200);
      } else {
        showToast('请输入非空的牌局种子码（如 SC-7K4M9P）', 'error', 2200);
      }
    }
  });

  document.getElementById('btn-stats').addEventListener('click', () => openStatsModal());
  document.getElementById('btn-reset-stats').addEventListener('click', () => {
    state.stats = {
      roundsStarted: 0,
      wallAttempts: 0,
      wallFirstTryHits: 0,
      stackAttempts: 0,
      stackFirstTryHits: 0,
      currentStreak: 0,
      bestStreak: 0,
      sortSamples: [],
      evalScores: [],
      fullWins: 0,
    };
    saveStats(state.stats);
    updateHud();
    openStatsModal();
    showToast('牌感记录已清空', 'info', 1600);
  });

  dom.settingCountRule.addEventListener('change', (e) => {
    state.countRule = e.target.value;
    saveSettings(state.countRule, state.dealerRule);
    showToast(`数墩规则已改为：${state.countRule === 'min' ? '两骰较小点数留墩' : '两骰之和留墩'}（下局生效）`, 'info', 2200);
  });

  dom.settingDealerRule.addEventListener('change', (e) => {
    state.dealerRule = e.target.value;
    saveSettings(state.countRule, state.dealerRule);
    showToast(`坐庄设置已改为：${state.dealerRule === 'self' ? '始终我坐庄' : '四家随机轮庄'}（下局生效）`, 'info', 2200);
  });

  dom.roundEndDialog.addEventListener('close', () => {
    const val = dom.roundEndDialog.returnValue;
    dom.roundEndDialog.returnValue = '';
    if (val === 'next') {
      startNewRound();
      if (state.tableMode === 'auto') {
        handleRollDice();
      }
    } else if (val === 'review') {
      const ep = buildCurrentPreviewEpisode();
      if (ep) reviewUI.openEpisode(ep, null, 'overview');
    }
  });

  dom.reviewDialog?.addEventListener('close', () => {
    updateMistakeBadge();
    syncStyleControlsUI();
  });

  // 全局高频键盘热键（不在输入框、不在弹窗打开、不抢手牌键位时生效）
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

    const key = e.key.toLowerCase();
    if (key === 'r' && (state.phase === 'READY' || state.phase === 'ROUND_END')) {
      e.preventDefault();
      if (state.phase === 'READY') handleRollDice();
      else {
        startNewRound();
        if (state.tableMode === 'auto') handleRollDice();
      }
    } else if (key === 'd' && state.phase === 'PLAY_DRAW' && state.turnSeat === 0) {
      e.preventDefault();
      triggerPlayerWallDraw(null);
    } else if (key === 'd' && state.phase === 'DEALING') {
      const step = state.dealSchedule[state.dealIndex];
      if (step && step.seat === 0) {
        e.preventDefault();
        const peek = step.isJump ? peekDealerJumpDraw(state.wallState) : peekNextHeadStacks(state.wallState, step.count);
        if (peek.stackIndices.length > 0) handleWallStackClick(peek.stackIndices[0]);
      }
    } else if (key === 'v') {
      e.preventDefault();
      const ep = buildCurrentPreviewEpisode();
      if (ep) reviewUI.openEpisode(ep, null, 'overview');
      else reviewUI.openHistory();
    } else if (state.phase === 'SORT_AND_VOID' && !handController.kbGrab && ['1', '2', '3'].includes(key)) {
      e.preventDefault();
      handlePlayerPickVoid(SUITS[Number(key) - 1]);
    } else if (state.phase === 'SWAP_THREE') {
      if (key === 's') {
        e.preventDefault();
        handleAutoPickSwapThree();
      } else if (e.key === 'Enter' && state.swapSelectedIds.length === 3 && tag !== 'BUTTON') {
        e.preventDefault();
        handleConfirmSwapThree();
      }
    } else if (state.phase === 'CLAIM_PROMPT' && state.pendingClaim) {
      const opts = state.pendingClaim.options || {};
      if (key === 'h' && opts.hu) {
        e.preventDefault();
        handlePlayerClaim('hu');
      } else if (key === 'k' && opts.kong) {
        e.preventDefault();
        handlePlayerClaim('kong');
      } else if (key === 'p' && opts.pong) {
        e.preventDefault();
        handlePlayerClaim('pong');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handlePlayerClaim('pass');
      }
    } else if (state.phase === 'PLAY_DISCARD' && state.turnSeat === 0 && !handController.kbGrab) {
      if (key === 'h') {
        const selfAvail = getAvailableSelfActions();
        if (selfAvail.hu) {
          e.preventDefault();
          handleSelfAction('hu');
        }
      } else if (key === 'k') {
        const selfAvail = getAvailableSelfActions();
        const totalKongs = selfAvail.concealedKongs.length + selfAvail.addKongs.length;
        if (totalKongs === 1) {
          e.preventDefault();
          if (selfAvail.concealedKongs.length === 1) {
            handleSelfAction('concealed_kong', selfAvail.concealedKongs[0]);
          } else {
            handleSelfAction('add_kong', selfAvail.addKongs[0]);
          }
        }
      }
    }
  });

  // 手机切后台/页面卸载兜底存档，切回前台时尝试恢复 iOS 音频上下文
  window.addEventListener('pagehide', () => {
    persistLiveSessionIfActive();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      persistLiveSessionIfActive();
    } else if (!sound.muted) {
      sound.unlock?.();
    }
  });

  // 横竖屏切换或窗口缩放时同步视口敏感控件（不覆盖用户手动切换的桌务模式）
  let resizeRafTimer = 0;
  const onViewportChange = () => {
    clearTimeout(resizeRafTimer);
    resizeRafTimer = setTimeout(() => {
      syncTableModeUI();
      renderTouchTileBar();
    }, 120);
  };
  window.addEventListener('resize', onViewportChange, { passive: true });
  window.addEventListener('orientationchange', onViewportChange, { passive: true });
}

// ---------- 启动 ----------

bindGlobalEvents();
startNewRound();
state.pendingResumeSession = loadLiveSession();
if (state.pendingResumeSession) {
  renderPhaseUI();
}

// 仅在安全上下文（HTTPS 或 localhost / 127.0.0.1）注册离线 PWA Service Worker
if (
  typeof navigator !== 'undefined' &&
  'serviceWorker' in navigator &&
  typeof location !== 'undefined' &&
  (location.protocol === 'https:' || location.hostname === '127.0.0.1' || location.hostname === 'localhost')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  });
}
