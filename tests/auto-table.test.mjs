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
  evaluateHandTidiness,
  getRemainingWallCount,
} from '../js/rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from '../js/rng.js';
import {
  detectMobileViewport,
  createDefaultTablePrefs,
  normalizeTablePrefs,
  sortHandSichuan,
  moveTileByDelta,
  computeAutoTableDelays,
  describeAutoOpening,
} from '../js/auto-table.js';
import { simulateBranchFromSnapshot } from '../js/replay.js';
import { chooseAiVoidSuit } from '../js/ai.js';

function makeHand(spec) {
  const map = { w: 'wan', t: 'tiao', p: 'tong' };
  const out = [];
  let i = 0;
  for (const tok of spec.trim().split(/\s+/)) {
    const suit = map[tok.slice(-1)];
    for (const ch of tok.slice(0, -1)) {
      const rank = Number(ch);
      out.push({ id: `a${i++}`, suit, rank, code: tileCode(suit, rank), copy: i % 4 });
    }
  }
  return out;
}

test('移动端视口检测与桌务偏好默认值/损坏容错', () => {
  assert.equal(detectMobileViewport(undefined), false);
  assert.equal(detectMobileViewport({ innerWidth: 390 }), true);
  assert.equal(detectMobileViewport({ innerWidth: 1280 }), false);

  assert.deepEqual(createDefaultTablePrefs(true), {
    tableMode: 'auto',
    autoSort: true,
    fastForwardAfterHu: true,
  });
  assert.deepEqual(createDefaultTablePrefs(false), {
    tableMode: 'manual',
    autoSort: false,
    fastForwardAfterHu: true,
  });

  // 损坏与非法枚举安全回退，同时保留有效布尔字段
  assert.deepEqual(normalizeTablePrefs(null, true), {
    tableMode: 'auto',
    autoSort: true,
    fastForwardAfterHu: true,
  });
  assert.deepEqual(
    normalizeTablePrefs({ tableMode: 'weird', autoSort: false, fastForwardAfterHu: 'bad' }, true),
    { tableMode: 'auto', autoSort: false, fastForwardAfterHu: true },
  );
  assert.deepEqual(
    normalizeTablePrefs({ tableMode: 'auto', autoSort: 'bad', fastForwardAfterHu: false }, true),
    { tableMode: 'auto', autoSort: true, fastForwardAfterHu: false },
  );
});

test('四川分色自动理牌：非缺门有序、缺门自动归右、进张固定最右且不突变原数组', () => {
  const raw = makeHand('9p 3t 7w 1p 2w 8t 4p 5w 1t 6w');
  const drawn = raw[raw.length - 1]; // 6w 作为刚摸进张
  const rawCopy = raw.map((t) => t.id);

  // 定缺为条，且保留新摸 6w 在最右侧进张位
  const sorted = sortHandSichuan(raw, 'tiao', { keepDrawnTileId: drawn.id });
  assert.deepEqual(raw.map((t) => t.id), rawCopy); // 零突变
  assert.equal(sorted[sorted.length - 1].id, drawn.id); // 进张在最右
  const body = sorted.slice(0, -1);
  assert.deepEqual(
    body.map((t) => t.code),
    ['wan-2', 'wan-5', 'wan-7', 'tong-1', 'tong-4', 'tong-9', 'tiao-1', 'tiao-3', 'tiao-8'],
  );

  // 全部理牌（不留进张）后整洁度应达 100 分
  const fullSorted = sortHandSichuan(raw, 'tiao', { keepDrawnTileId: null });
  assert.equal(evaluateHandTidiness(fullSorted, 'tiao').score, 100);
});

test('触控左右移牌边界夹紧与自动桌节拍/播报文案', () => {
  const hand = makeHand('1w 2w 3w');
  const leftEdge = moveTileByDelta(hand, hand[0].id, -1);
  assert.equal(leftEdge.moved, false);
  const moved = moveTileByDelta(hand, hand[0].id, 1);
  assert.equal(moved.moved, true);
  assert.deepEqual(moved.tiles.map((t) => t.code), ['wan-2', 'wan-1', 'wan-3']);

  const normal = computeAutoTableDelays({ reducedMotion: false, fastForward: false });
  const ff = computeAutoTableDelays({ reducedMotion: false, fastForward: true });
  assert.ok(ff.aiDrawMs < normal.aiDrawMs && ff.aiDiscardMs < normal.aiDiscardMs);

  const opening = computeOpeningWall(0, 2, 4);
  const stacks = buildWallStacks(createSichuanDeck());
  const bp = computeBreakPoint(stacks, opening.wallSeat, 2, 4, 'sum');
  const desc = describeAutoOpening(0, opening, bp);
  assert.ok(desc.headline.includes('6'));
  assert.ok(desc.detail.includes('东墙'));
});

test('自动麻将桌完整开局至血战到底端到端流程（同种子 108 张与零和守恒）', () => {
  const { seedStr, seedInt } = normalizeSeed('SC-AUTO99');
  const rng = createRng(seedInt);
  const deck = shuffleDeck(createSichuanDeck(), rng);
  const { d1, d2 } = rollDiceWithRng(rng);
  const stacks = buildWallStacks(deck);
  const opening = computeOpeningWall(0, d1, d2);
  const bp = computeBreakPoint(stacks, opening.wallSeat, d1, d2, 'sum');
  const wallState = createWallState(stacks, bp.startGlobalIndex);

  const hands = [[], [], [], []];
  for (const step of createDealingSchedule(0)) {
    const drawn = step.isJump ? drawDealerJump(wallState) : drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }
  assert.equal(hands[0].length, 14);
  assert.equal(getRemainingWallCount(wallState), 55);

  const voidSuits = hands.map((h) => chooseAiVoidSuit(h));
  hands[0] = sortHandSichuan(hands[0], voidSuits[0]);
  assert.equal(evaluateHandTidiness(hands[0], voidSuits[0]).score, 100);

  // 完整血战到底推演至终局
  const snap = {
    phase: 'PLAY_DISCARD',
    gameMode: 'full',
    countRule: 'sum',
    dealerSeat: 0,
    turnSeat: 0,
    dice: { d1, d2 },
    opening,
    breakPoint: bp,
    scores: [100, 100, 100, 100],
    hands,
    melds: [[], [], [], []],
    rivers: [[], [], [], []],
    voidSuits,
    huRecords: [],
    wallStacks: wallState.stacks,
    wallStartGlobalIndex: wallState.startGlobalIndex,
    wallTotalDrawn: wallState.totalDrawn,
    drawnTileId: null,
    pendingKongDraw: false,
    lastActionWasKong: false,
    lastDiscard: null,
    pendingClaim: null,
    remainingWall: getRemainingWallCount(wallState),
  };

  const outcome = simulateBranchFromSnapshot(snap, null, {
    useEvaluatorForSeat0: true,
    recordTimeline: true,
    seedStr,
  });
  assert.ok(['blood_battle', 'exhaustion'].includes(outcome.endReason));
  assert.equal(
    outcome.finalScores.reduce((a, b) => a + b, 0),
    400,
  );
  assert.ok(Array.isArray(outcome.timeline) && outcome.timeline.length > 10);
});
