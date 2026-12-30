import test from 'node:test';
import assert from 'node:assert/strict';

import { createSichuanDeck, shuffleDeck } from '../js/tiles.js';
import {
  TOTAL_STACKS,
  computeOpeningWall,
  buildWallStacks,
  computeBreakPoint,
  createWallState,
  createDealingSchedule,
  drawFromHead,
  drawDealerJump,
  drawFromTail,
  getRemainingWallCount,
} from '../js/rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from '../js/rng.js';
import {
  LIVE_SESSION_KEY,
  LIVE_SESSION_VERSION,
  RESUMABLE_PHASES,
  isResumablePhase,
  serializeLiveSession,
  validateLiveSession,
  saveLiveSession,
  loadLiveSession,
  clearLiveSession,
  summarizeLiveSession,
} from '../js/live-session.js';

// ---------- 内存 storage 桩（支持模拟 QuotaExceededError 与 SecurityError） ----------

function createMockStorage({ quotaError = false, throwOnRead = false, throwOnRemove = false } = {}) {
  const map = new Map();
  return {
    getItem(key) {
      if (throwOnRead) {
        const err = new Error('SecurityError: storage read blocked');
        err.name = 'SecurityError';
        throw err;
      }
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      if (quotaError) {
        const err = new Error('QuotaExceededError: simulated quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(String(key), String(value));
    },
    removeItem(key) {
      if (throwOnRemove) {
        const err = new Error('SecurityError: storage remove blocked');
        err.name = 'SecurityError';
        throw err;
      }
      map.delete(String(key));
    },
    _entries() {
      return Object.fromEntries(map.entries());
    },
    _rawSet(key, value) {
      map.set(String(key), String(value));
    },
    _has(key) {
      return map.has(String(key));
    },
  };
}

// ---------- 构造真实 108 张发牌后的完整对局状态 ----------

function createDealtMatchState({
  seed = 'SC-LIVE01',
  phase = 'SORT_AND_VOID',
  dealerSeat = 0,
  roundNo = 2,
  countRule = 'sum',
  dealerRule = 'rotate',
  gameMode = 'full',
  coachMode = 'coach',
  swapThree = false,
  swapDone = false,
  swapSummary = null,
} = {}) {
  const { seedStr, seedInt } = normalizeSeed(seed);
  const rng = createRng(seedInt);
  const deck = shuffleDeck(createSichuanDeck(), rng);
  const { d1, d2 } = rollDiceWithRng(rng);
  const stacks = buildWallStacks(deck);
  const opening = computeOpeningWall(dealerSeat, d1, d2);
  const breakPoint = computeBreakPoint(stacks, opening.wallSeat, d1, d2, countRule);
  const wallState = createWallState(stacks, breakPoint.startGlobalIndex);

  const hands = [[], [], [], []];
  for (const step of createDealingSchedule(dealerSeat)) {
    const drawn = step.isJump ? drawDealerJump(wallState) : drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }

  return {
    seedStr,
    seedInt,
    roundNo,
    dealerSeat,
    countRule,
    dealerRule,
    gameMode,
    coachMode,
    swapThree,
    swapDone,
    swapSummary,
    phase,
    turnSeat: dealerSeat,
    turnCount: 0,
    dice: { d1, d2 },
    opening,
    breakPoint,
    scores: [100, 100, 100, 100],
    roundStartScores: [100, 100, 100, 100],
    hands,
    melds: [[], [], [], []],
    rivers: [[], [], [], []],
    voidSuits: [null, null, null, null],
    huRecords: [],
    wallStacks: wallState.stacks,
    wallState,
    drawnTileId: hands[dealerSeat][hands[dealerSeat].length - 1]?.id ?? null,
    pendingKongDraw: false,
    lastActionWasKong: false,
    lastDiscard: null,
    pendingClaim: null,
    roundMetrics: {
      wallMistakes: 0,
      stackMistakes: 1,
      sortStartTime: 1234,
      sortElapsedMs: 5400,
      sortLocked: false,
      reorderActions: 4,
      finalTidiness: 88,
    },
    forkMeta: null,
  };
}

function advanceIntoPlayDiscardState() {
  const state = createDealtMatchState({
    seed: 'SC-MIDGAME9',
    phase: 'PLAY_DISCARD',
    dealerSeat: 0,
    roundNo: 3,
    swapThree: true,
    swapDone: true,
    swapSummary: { direction: 'clockwise', count: 3, givenCodes: ['wan-1', 'wan-2', 'wan-3'] },
  });

  state.voidSuits = ['tong', 'wan', 'tiao', 'wan'];
  state.roundStartScores = [96, 104, 100, 100];
  state.scores = [108, 96, 98, 98];
  state.turnSeat = 0;
  state.turnCount = 7;

  // Seat 1 打出一张进牌河
  const s1Disc = state.hands[1].pop();
  state.rivers[1].push(s1Disc);
  // Seat 2 碰一副（取手牌前 2 张 + Seat 3 打出的 1 张，保证 108 张守恒）
  const s3Disc = state.hands[3].pop();
  const s2Pair = state.hands[2].splice(0, 2);
  state.melds[2].push({ type: 'pong', tiles: [...s2Pair, s3Disc] });
  // Seat 0 从牌墙尾端补一张杠牌并模拟一次弃牌
  const s0Disc = state.hands[0].shift();
  state.rivers[0].push(s0Disc);
  const kongDraw = drawFromTail(state.wallState);
  state.hands[0].push(...kongDraw);
  state.drawnTileId = kongDraw[0].id;
  state.pendingKongDraw = false;
  state.lastActionWasKong = true;
  state.lastDiscard = { seat: 1, tile: s1Disc, wasAfterKong: false };
  state.huRecords = [
    {
      seat: 3,
      fromSeat: 1,
      tile: s1Disc,
      winRes: { canWin: true, fan: 2, rawFan: 2, multiplier: 4, patterns: ['对对胡', '1根'] },
      order: 1,
    },
  ];
  state.forkMeta = {
    sourceEpisodeId: 'ep-1700000000-SC-MIDGAME9',
    sourceSeedStr: 'SC-MIDGAME9',
    forkedFromStep: 5,
    appliedAltAction: { type: 'DISCARD', code: 'tong-9', label: '打九筒' },
  };
  return state;
}

// ---------- 测试用例 ----------

test('常量与可恢复阶段判定准确覆盖 5 个中盘阶段并排除非可恢复阶段', () => {
  assert.equal(LIVE_SESSION_KEY, 'mahjong-paigan-live-session-v1');
  assert.equal(LIVE_SESSION_VERSION, 1);
  assert.deepEqual(
    [...RESUMABLE_PHASES].sort(),
    ['CLAIM_PROMPT', 'PLAY_DISCARD', 'PLAY_DRAW', 'SORT_AND_VOID', 'SWAP_THREE'],
  );

  for (const p of ['SWAP_THREE', 'SORT_AND_VOID', 'PLAY_DRAW', 'PLAY_DISCARD', 'CLAIM_PROMPT']) {
    assert.equal(isResumablePhase(p), true);
  }
  for (const p of ['READY', 'PICK_WALL', 'PICK_STACK', 'DEALING', 'ROUND_END', '', null, undefined, 123]) {
    assert.equal(isResumablePhase(p), false);
  }
});

test('真实 108 张对局在 SWAP_THREE / SORT_AND_VOID / PLAY_DISCARD / CLAIM_PROMPT 下完整往返保真', () => {
  const storage = createMockStorage();

  // 1. SWAP_THREE 阶段
  const swapState = createDealtMatchState({
    seed: 'SC-SWAP01',
    phase: 'SWAP_THREE',
    roundNo: 1,
    swapThree: true,
    swapDone: false,
    swapSummary: null,
  });
  assert.equal(saveLiveSession(swapState, storage), true);
  const loadedSwap = loadLiveSession(storage);
  assert.ok(loadedSwap);
  assert.equal(loadedSwap.version, 1);
  assert.equal(loadedSwap.phase, 'SWAP_THREE');
  assert.equal(loadedSwap.swapThree, true);
  assert.equal(loadedSwap.swapDone, false);
  assert.equal(loadedSwap.swapSummary, null);
  assert.equal(loadedSwap.remainingWall, 55);
  assert.equal(loadedSwap.wallStacks.length, TOTAL_STACKS);
  assert.deepEqual(loadedSwap.hands, swapState.hands);
  assert.deepEqual(loadedSwap.scores, swapState.scores);

  // 2. SORT_AND_VOID 阶段（含换三张摘要 + 深拷贝隔离）
  const sortState = createDealtMatchState({
    seed: 'SC-VOID02',
    phase: 'SORT_AND_VOID',
    roundNo: 2,
    dealerSeat: 2,
    swapThree: true,
    swapDone: true,
    swapSummary: { direction: 'counterclockwise', count: 3 },
  });
  assert.equal(saveLiveSession(sortState, storage), true);
  // 写入后突变原状态，确认已存档数据完全隔离
  sortState.scores[0] = -999;
  sortState.swapSummary.direction = 'mutated';
  const loadedSort = loadLiveSession(storage);
  assert.ok(loadedSort);
  assert.equal(loadedSort.phase, 'SORT_AND_VOID');
  assert.equal(loadedSort.dealerSeat, 2);
  assert.equal(loadedSort.scores[0], 100);
  assert.deepEqual(loadedSort.swapSummary, { direction: 'counterclockwise', count: 3 });
  assert.equal(loadedSort.remainingWall, getRemainingWallCount(sortState.wallState));

  // 3. PLAY_DISCARD 中盘实战阶段（含牌河、副露、杠补尾牌、胡牌记录、分叉元数据与全部指标）
  const midState = advanceIntoPlayDiscardState();
  const serializedMid = serializeLiveSession(midState);
  assert.ok(serializedMid);
  assert.equal(serializedMid.remainingWall, getRemainingWallCount(midState.wallState));
  assert.equal(saveLiveSession(midState, storage), true);

  const loadedMid = loadLiveSession(storage);
  assert.ok(loadedMid);
  assert.equal(loadedMid.version, LIVE_SESSION_VERSION);
  assert.equal(loadedMid.seedStr, midState.seedStr);
  assert.equal(loadedMid.seedInt, midState.seedInt);
  assert.equal(loadedMid.roundNo, midState.roundNo);
  assert.equal(loadedMid.dealerSeat, midState.dealerSeat);
  assert.equal(loadedMid.countRule, midState.countRule);
  assert.equal(loadedMid.dealerRule, midState.dealerRule);
  assert.equal(loadedMid.gameMode, 'full');
  assert.equal(loadedMid.coachMode, midState.coachMode);
  assert.equal(loadedMid.swapThree, true);
  assert.equal(loadedMid.swapDone, true);
  assert.deepEqual(loadedMid.swapSummary, midState.swapSummary);
  assert.equal(loadedMid.phase, 'PLAY_DISCARD');
  assert.equal(loadedMid.turnSeat, midState.turnSeat);
  assert.equal(loadedMid.turnCount, midState.turnCount);
  assert.deepEqual(loadedMid.dice, midState.dice);
  assert.deepEqual(loadedMid.opening, midState.opening);
  assert.deepEqual(loadedMid.breakPoint, midState.breakPoint);
  assert.deepEqual(loadedMid.scores, midState.scores);
  assert.deepEqual(loadedMid.roundStartScores, midState.roundStartScores);
  assert.deepEqual(loadedMid.hands, midState.hands);
  assert.deepEqual(loadedMid.melds, midState.melds);
  assert.deepEqual(loadedMid.rivers, midState.rivers);
  assert.deepEqual(loadedMid.voidSuits, midState.voidSuits);
  assert.deepEqual(loadedMid.huRecords, midState.huRecords);
  assert.deepEqual(loadedMid.wallStacks, midState.wallState.stacks);
  assert.equal(loadedMid.wallStartGlobalIndex, midState.wallState.startGlobalIndex);
  assert.equal(loadedMid.wallTotalDrawn, midState.wallState.totalDrawn);
  assert.equal(loadedMid.remainingWall, getRemainingWallCount(midState.wallState));
  assert.equal(loadedMid.drawnTileId, midState.drawnTileId);
  assert.equal(loadedMid.pendingKongDraw, midState.pendingKongDraw);
  assert.equal(loadedMid.lastActionWasKong, midState.lastActionWasKong);
  assert.deepEqual(loadedMid.lastDiscard, midState.lastDiscard);
  assert.equal(loadedMid.pendingClaim, null);
  assert.deepEqual(loadedMid.roundMetrics, midState.roundMetrics);
  assert.deepEqual(loadedMid.forkMeta, midState.forkMeta);

  // 4. PLAY_DRAW 与 CLAIM_PROMPT 阶段（含字符串 swapSummary 与有效 pendingClaim）
  const drawState = createDealtMatchState({
    seed: 'SC-DRAW04',
    phase: 'PLAY_DRAW',
    swapThree: true,
    swapDone: true,
    swapSummary: '逆时针换（给下家 · 收上家）',
  });
  drawState.voidSuits = ['wan', 'tong', 'tiao', 'tong'];
  assert.equal(saveLiveSession(drawState, storage), true);
  const loadedDraw = loadLiveSession(storage);
  assert.ok(loadedDraw);
  assert.equal(loadedDraw.phase, 'PLAY_DRAW');
  assert.equal(loadedDraw.swapSummary, '逆时针换（给下家 · 收上家）');

  const claimState = createDealtMatchState({ seed: 'SC-CLAIM04', phase: 'CLAIM_PROMPT' });
  const claimTile = claimState.hands[1].pop();
  claimState.rivers[1].push(claimTile);
  claimState.voidSuits = ['wan', 'tong', 'tiao', 'tong'];
  claimState.pendingClaim = {
    discardSeat: 1,
    tile: claimTile,
    wasAfterKong: false,
    aiHuList: [],
    options: { hu: null, kong: false, pong: true },
  };
  assert.equal(saveLiveSession(claimState, storage), true);
  const loadedClaim = loadLiveSession(storage);
  assert.ok(loadedClaim);
  assert.equal(loadedClaim.phase, 'CLAIM_PROMPT');
  assert.deepEqual(loadedClaim.pendingClaim, claimState.pendingClaim);
});

test('严格校验拒绝损坏 JSON、错误版本、非可恢复阶段、107张/重复ID/非法花色点数、NaN 分数及缺失 pendingClaim', () => {
  const storage = createMockStorage();
  const baseState = createDealtMatchState({ seed: 'SC-BAD01', phase: 'PLAY_DISCARD' });
  const validPayload = serializeLiveSession(baseState);
  assert.ok(validateLiveSession(validPayload));

  // 1. 损坏 JSON / 非对象 JSON
  for (const broken of ['{corrupt-json', '', 'null', '[]', '"hello"', '42']) {
    storage._rawSet(LIVE_SESSION_KEY, broken);
    assert.equal(loadLiveSession(storage), null, `should reject raw storage value: ${broken}`);
  }

  // 2. 错误版本
  assert.equal(validateLiveSession({ ...validPayload, version: 2 }), null);
  assert.equal(validateLiveSession({ ...validPayload, version: '1' }), null);
  assert.equal(validateLiveSession({ ...validPayload, version: 0 }), null);

  // 3. 非可恢复阶段（READY / ROUND_END / DEALING）及 drill 模式
  for (const phase of ['READY', 'ROUND_END', 'DEALING', 'PICK_WALL', 'UNKNOWN']) {
    assert.equal(validateLiveSession({ ...validPayload, phase }), null);
    const nonResumable = { ...baseState, phase };
    assert.equal(serializeLiveSession(nonResumable), null);
    assert.equal(saveLiveSession(nonResumable, storage), false);
  }
  assert.equal(serializeLiveSession({ ...baseState, gameMode: 'drill' }), null);
  assert.equal(validateLiveSession({ ...validPayload, gameMode: 'drill' }), null);

  // 4. 篡改 107 张牌（手牌少一张 / 牌墙被清空一张）
  const missingHandTile = structuredClone(validPayload);
  missingHandTile.hands[0].pop();
  assert.equal(validateLiveSession(missingHandTile), null);

  const missingWallTile = structuredClone(validPayload);
  const firstUntaken = missingWallTile.wallStacks.find((s) => !s.topTaken);
  firstUntaken.top = null;
  assert.equal(validateLiveSession(missingWallTile), null);

  const flippedTakenWall = structuredClone(validPayload);
  const untaken2 = flippedTakenWall.wallStacks.find((s) => !s.topTaken);
  untaken2.topTaken = true;
  assert.equal(validateLiveSession(flippedTakenWall), null);

  // 5. 重复牌 ID（即使总数保持 108）
  const dupIdInHands = structuredClone(validPayload);
  dupIdInHands.hands[1][0] = { ...dupIdInHands.hands[0][0] };
  assert.equal(validateLiveSession(dupIdInHands), null);

  const dupIdInWall = structuredClone(validPayload);
  const untaken3 = dupIdInWall.wallStacks.find((s) => !s.topTaken);
  untaken3.top = { ...dupIdInWall.hands[0][0] };
  assert.equal(validateLiveSession(dupIdInWall), null);

  // 6. 非法花色 / 非法点数 / 空 ID
  const badSuit = structuredClone(validPayload);
  badSuit.hands[0][0] = { ...badSuit.hands[0][0], suit: 'feng', code: 'feng-1' };
  assert.equal(validateLiveSession(badSuit), null);

  const badRank = structuredClone(validPayload);
  badRank.hands[0][0] = { ...badRank.hands[0][0], rank: 10, code: 'wan-10' };
  assert.equal(validateLiveSession(badRank), null);

  const emptyId = structuredClone(validPayload);
  emptyId.hands[0][0] = { ...emptyId.hands[0][0], id: '   ' };
  assert.equal(validateLiveSession(emptyId), null);

  // 7. NaN / Infinity / 长度错误分数与非法座位/牌墙索引
  assert.equal(validateLiveSession({ ...validPayload, scores: [NaN, 100, 100, 100] }), null);
  assert.equal(validateLiveSession({ ...validPayload, scores: [Infinity, 100, 100, 100] }), null);
  assert.equal(validateLiveSession({ ...validPayload, scores: [100, 100, 100] }), null);
  assert.equal(validateLiveSession({ ...validPayload, dealerSeat: 4 }), null);
  assert.equal(validateLiveSession({ ...validPayload, turnSeat: -1 }), null);
  assert.equal(validateLiveSession({ ...validPayload, wallStartGlobalIndex: 54 }), null);
  assert.equal(validateLiveSession({ ...validPayload, wallTotalDrawn: 109 }), null);
  assert.equal(validateLiveSession({ ...validPayload, wallStacks: validPayload.wallStacks.slice(0, 53) }), null);

  // 8. CLAIM_PROMPT 缺失或损坏 pendingClaim
  assert.equal(validateLiveSession({ ...validPayload, phase: 'CLAIM_PROMPT', pendingClaim: null }), null);
  assert.equal(
    validateLiveSession({ ...validPayload, phase: 'CLAIM_PROMPT', pendingClaim: { options: { pong: true } } }),
    null,
  );
  assert.equal(
    validateLiveSession({
      ...validPayload,
      phase: 'CLAIM_PROMPT',
      pendingClaim: { tile: validPayload.hands[0][0], options: null },
    }),
    null,
  );
});

test('存储操作绝不触碰无关哨兵键，且优雅扛住 QuotaExceededError 与 SecurityError', () => {
  const sentinels = {
    'mahjong-paigan-stats-v1': '{"roundsStarted":12}',
    'mahjong-paigan-settings-v1': '{"countRule":"sum"}',
    'mahjong-paigan-episodes-v1': '[{"id":"ep-keep"}]',
    'unrelated-app-key': 'keep-me-intact',
  };

  const storage = createMockStorage();
  for (const [k, v] of Object.entries(sentinels)) {
    storage._rawSet(k, v);
  }

  const assertSentinelsIntact = () => {
    for (const [k, v] of Object.entries(sentinels)) {
      assert.equal(storage.getItem(k), v, `sentinel key ${k} must remain untouched`);
    }
  };

  const matchState = createDealtMatchState({ seed: 'SC-SAFE01', phase: 'PLAY_DISCARD' });

  // save -> load -> clear 全流程均不得修改或删除哨兵键
  assert.equal(saveLiveSession(matchState, storage), true);
  assertSentinelsIntact();
  assert.ok(loadLiveSession(storage));
  assertSentinelsIntact();

  // 损坏 live-session 负载在 loadLiveSession 时也绝不删除任何键
  storage._rawSet(LIVE_SESSION_KEY, '{broken');
  assert.equal(loadLiveSession(storage), null);
  assert.equal(storage._has(LIVE_SESSION_KEY), true);
  assertSentinelsIntact();

  // clearLiveSession 仅移除 LIVE_SESSION_KEY
  assert.equal(clearLiveSession(storage), true);
  assert.equal(storage._has(LIVE_SESSION_KEY), false);
  assertSentinelsIntact();

  // QuotaExceededError：返回 false，不抛异常，不破坏哨兵键
  const quotaStorage = createMockStorage({ quotaError: true });
  for (const [k, v] of Object.entries(sentinels)) {
    quotaStorage._rawSet(k, v);
  }
  assert.equal(saveLiveSession(matchState, quotaStorage), false);
  assert.deepEqual(quotaStorage._entries(), sentinels);

  // SecurityError / 无 storage 句柄：全部安全降级不抛异常
  const blockedStorage = createMockStorage({ throwOnRead: true, throwOnRemove: true });
  assert.equal(loadLiveSession(blockedStorage), null);
  assert.equal(clearLiveSession(blockedStorage), false);
  assert.equal(saveLiveSession(matchState, null), false);
  assert.equal(loadLiveSession(null), null);
  assert.equal(clearLiveSession(null), false);
});

test('summarizeLiveSession 生成简洁中文状态摘要并对缺失字段安全兜底', () => {
  const midState = advanceIntoPlayDiscardState();
  const session = serializeLiveSession(midState);
  const label = summarizeLiveSession(session);
  assert.equal(label, `第 3 局 · 余 ${session.remainingWall} 张 · 缺筒 · 108分`);

  const swapSession = serializeLiveSession(
    createDealtMatchState({ seed: 'SC-SUM1', phase: 'SWAP_THREE', roundNo: 1, swapThree: true }),
  );
  assert.equal(summarizeLiveSession(swapSession), '第 1 局 · 余 55 张 · 换三张 · 100分');

  const sortSession = serializeLiveSession(
    createDealtMatchState({ seed: 'SC-SUM2', phase: 'SORT_AND_VOID', roundNo: 4 }),
  );
  assert.equal(summarizeLiveSession(sortSession), '第 4 局 · 余 55 张 · 待定缺 · 100分');

  // 缺失或空字段安全兜底不抛异常
  assert.equal(summarizeLiveSession({}), '第 1 局 · 余 0 张 · 100分');
  assert.equal(summarizeLiveSession(null), '第 1 局 · 余 0 张 · 100分');
  assert.equal(summarizeLiveSession(undefined), '第 1 局 · 余 0 张 · 100分');
  assert.equal(
    summarizeLiveSession({ roundNo: 5, remainingWall: 12, voidSuits: ['wan'], scores: [84] }),
    '第 5 局 · 余 12 张 · 缺万 · 84分',
  );
});
