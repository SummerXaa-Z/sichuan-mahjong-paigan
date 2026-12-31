import test from 'node:test';
import assert from 'node:assert/strict';

import { createSichuanDeck, shuffleDeck, tileCode } from '../js/tiles.js';
import {
  computeOpeningWall,
  buildWallStacks,
  computeBreakPoint,
  createWallState,
  createDealingSchedule,
  drawFromHead,
  drawDealerJump,
  analyzeDiscardTenpaiMap,
  appendScoreLedgerEntry,
  sumScoreLedgerDeltas,
} from '../js/rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from '../js/rng.js';
import { serializeLiveSession, validateLiveSession } from '../js/live-session.js';

function makeTiles(codes) {
  return codes.map((c, idx) => {
    const [suit, rankStr] = c.split('-');
    return { id: `u${idx}`, suit, rank: Number(rankStr), code: tileCode(suit, Number(rankStr)) };
  });
}

test('analyzeDiscardTenpaiMap 准确识别打出即听牌的候选张、余张与最高番数', () => {
  // 14 张（缺筒）：打 wan-9 听 wan-1/wan-4（双面），打 wan-2 或 wan-3 不听
  const hand = makeTiles([
    'wan-2', 'wan-3',
    'wan-5', 'wan-6', 'wan-7',
    'tiao-2', 'tiao-3', 'tiao-4',
    'tiao-6', 'tiao-7', 'tiao-8',
    'tiao-9', 'tiao-9',
    'wan-9',
  ]);
  const visible = new Map([
    ['wan-1', 1], // 余 3 张
    ['wan-4', 2], // 余 2 张
  ]);
  const map = analyzeDiscardTenpaiMap(hand, [], 'tong', visible);
  assert.equal(map.has('wan-9'), true);
  assert.equal(map.has('wan-2'), false);
  const info = map.get('wan-9');
  assert.equal(info.waitCount, 2);
  assert.deepEqual(info.waits.map((w) => w.code).sort(), ['wan-1', 'wan-4']);
  assert.equal(info.liveTotal, 5);
  assert.equal(info.maxFan, 0);
  assert.equal(info.maxMultiplier, 1);

  // 13 张非出牌态或未定缺时返回空 Map
  assert.equal(analyzeDiscardTenpaiMap(hand.slice(0, 13), [], 'tong', visible).size, 0);
  assert.equal(analyzeDiscardTenpaiMap(hand, [], null, visible).size, 0);
});

test('analyzeDiscardTenpaiMap 严格遵守四川血战“有缺先打缺”规则', () => {
  // 手中恰有 1 张缺门牌 tong-5，打出 tong-5 即听 wan-1 / wan-4
  const oneVoidHand = makeTiles([
    'wan-2', 'wan-3',
    'wan-5', 'wan-6', 'wan-7',
    'tiao-2', 'tiao-3', 'tiao-4',
    'tiao-6', 'tiao-7', 'tiao-8',
    'tiao-9', 'tiao-9',
    'tong-5',
  ]);
  const map1 = analyzeDiscardTenpaiMap(oneVoidHand, [], 'tong', new Map());
  assert.deepEqual([...map1.keys()], ['tong-5']);
  assert.equal(map1.get('tong-5').waitCount, 2);
  assert.equal(map1.get('tong-5').liveTotal, 8);

  // 手中有 2 张缺门牌，任意打一张后仍有缺门 -> 必不可能听牌
  const twoVoidHand = makeTiles([
    'wan-2', 'wan-3', 'wan-4',
    'wan-5', 'wan-6', 'wan-7',
    'tiao-2', 'tiao-3', 'tiao-4',
    'tiao-6', 'tiao-7', 'tiao-8',
    'tong-5', 'tong-8',
  ]);
  assert.equal(analyzeDiscardTenpaiMap(twoVoidHand, [], 'tong', new Map()).size, 0);
});

test('appendScoreLedgerEntry 与 sumScoreLedgerDeltas 严格汇总四座净盈亏并保持零和', () => {
  const ledger = [];
  assert.equal(appendScoreLedgerEntry(ledger, '无变动', [0, 0, 0, 0]), null);
  assert.equal(ledger.length, 0);

  appendScoreLedgerEntry(ledger, '自己暗杠【五万】下雨', [6, -2, -2, -2]);
  appendScoreLedgerEntry(ledger, '东家接炮胡【对对胡】', [-2, 2, 0, 0]);
  appendScoreLedgerEntry(ledger, '流局未听牌退税', [-6, 2, 2, 2]);

  assert.equal(ledger.length, 3);
  const totals = sumScoreLedgerDeltas(ledger);
  assert.deepEqual(totals, [-2, 2, 0, 0]);
  assert.equal(totals.reduce((a, b) => a + b, 0), 0);
});

test('live-session 可选持久化 swapReceivedIds 与 scoreLedger 且不破坏旧版无此字段负载', () => {
  const { seedStr, seedInt } = normalizeSeed('SC-UXLIVE');
  const rng = createRng(seedInt);
  const deck = shuffleDeck(createSichuanDeck(), rng);
  const { d1, d2 } = rollDiceWithRng(rng);
  const stacks = buildWallStacks(deck);
  const opening = computeOpeningWall(0, d1, d2);
  const breakPoint = computeBreakPoint(stacks, opening.wallSeat, d1, d2, 'sum');
  const wallState = createWallState(stacks, breakPoint.startGlobalIndex);
  const hands = [[], [], [], []];
  for (const step of createDealingSchedule(0)) {
    const drawn = step.isJump ? drawDealerJump(wallState) : drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }

  const state = {
    seedStr,
    seedInt,
    roundNo: 1,
    dealerSeat: 0,
    countRule: 'sum',
    dealerRule: 'self',
    gameMode: 'full',
    coachMode: 'coach',
    swapThree: true,
    swapDone: true,
    swapSummary: '顺时针换牌：送出 一万、二万、三万 → 收到 四条、五条、六条',
    swapReceivedIds: [hands[0][0].id, hands[0][1].id, hands[0][2].id],
    scoreLedger: [{ reason: '自己暗杠【一条】下雨', deltas: [6, -2, -2, -2] }],
    taxRefund: true,
    callTransfer: true,
    kongPayouts: [],
    phase: 'SORT_AND_VOID',
    turnSeat: 0,
    turnCount: 0,
    dice: { d1, d2 },
    opening,
    breakPoint,
    scores: [106, 98, 98, 98],
    roundStartScores: [100, 100, 100, 100],
    hands,
    melds: [[], [], [], []],
    rivers: [[], [], [], []],
    voidSuits: [null, null, null, null],
    huRecords: [],
    wallStacks: wallState.stacks,
    wallState,
    drawnTileId: null,
    pendingKongDraw: false,
    lastActionWasKong: false,
    lastDiscard: null,
    pendingClaim: null,
    roundMetrics: null,
    forkMeta: null,
  };

  const payload = serializeLiveSession(state);
  assert.ok(payload);
  const restored = validateLiveSession(payload);
  assert.ok(restored);
  assert.deepEqual(restored.swapReceivedIds, state.swapReceivedIds);
  assert.deepEqual(restored.scoreLedger, state.scoreLedger);

  // 缺省旧负载也能正常通过校验且返回空数组
  const legacyPayload = { ...payload };
  delete legacyPayload.swapReceivedIds;
  delete legacyPayload.scoreLedger;
  const restoredLegacy = validateLiveSession(legacyPayload);
  assert.ok(restoredLegacy);
  assert.deepEqual(restoredLegacy.swapReceivedIds, []);
  assert.deepEqual(restoredLegacy.scoreLedger, []);
});
