import test from 'node:test';
import assert from 'node:assert/strict';

import { createSichuanDeck, shuffleDeck, tileCode } from '../js/tiles.js';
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
  evaluateWin,
  findWaitingTiles,
  evaluateHandTidiness,
} from '../js/rules.js';

function makeTiles(codes) {
  return codes.map((c, idx) => {
    const [suit, rankStr] = c.split('-');
    return { id: `m${idx}`, suit, rank: Number(rankStr), code: tileCode(suit, Number(rankStr)) };
  });
}

test('四川麻将牌库为 108 张（万/条/筒各 36 张，无字牌）', () => {
  const deck = createSichuanDeck();
  assert.equal(deck.length, 108);
  const suits = new Set(deck.map((t) => t.suit));
  assert.deepEqual([...suits].sort(), ['tiao', 'tong', 'wan']);
  const counts = new Map();
  for (const t of deck) counts.set(t.code, (counts.get(t.code) || 0) + 1);
  assert.equal(counts.size, 27);
  for (const c of counts.values()) assert.equal(c, 4);
});

test('掷骰逆时针开门方位计算（庄家=0 南）全点数 2..12 精确覆盖', () => {
  // 庄家=0: 5,9 -> 0(南); 2,6,10 -> 1(东); 3,7,11 -> 2(北); 4,8,12 -> 3(西)
  const expected = {
    2: 1,
    3: 2,
    4: 3,
    5: 0,
    6: 1,
    7: 2,
    8: 3,
    9: 0,
    10: 1,
    11: 2,
    12: 3,
  };
  for (let sum = 2; sum <= 12; sum++) {
    const d1 = Math.min(6, Math.max(1, Math.floor(sum / 2)));
    const d2 = sum - d1;
    const res = computeOpeningWall(0, d1, d2);
    assert.equal(res.wallSeat, expected[sum], `sum=${sum} should open wall ${expected[sum]}`);
    assert.equal(res.steps.length, sum);
  }
  // 当东家(1)坐庄掷 5 点：5 -> 1(东)
  assert.equal(computeOpeningWall(1, 2, 3).wallSeat, 1);
  // 当对家(2)坐庄掷 4 点：1北 2西 3南 4东 -> 1(东)
  assert.equal(computeOpeningWall(2, 1, 3).wallSeat, 1);
});

test('54 墩双层牌墙：数墩留墩、跨墙顺延、逐轮抓牌含跳牌与尾端杠补', () => {
  const deck = shuffleDeck(createSichuanDeck(), () => 0.42);
  const stacks = buildWallStacks(deck);
  assert.equal(stacks.length, TOTAL_STACKS);
  assert.equal(TOTAL_STACKS, 54);

  // 两骰 6+6=12，东墙只有 13 墩，留 12 墩从东墙最后 1 墩(posInWall=12)开始抓
  const bp1 = computeBreakPoint(stacks, 1, 6, 6, 'sum');
  assert.equal(bp1.startStack.wallSeat, 1);
  assert.equal(bp1.startStack.posInWall, 12);

  // 较小点数模式：2+6，留 2 墩，从 posInWall=2（第3墩）开抓
  const bp2 = computeBreakPoint(stacks, 0, 2, 6, 'min');
  assert.equal(bp2.leaveCount, 2);
  assert.equal(bp2.startStack.wallSeat, 0);
  assert.equal(bp2.startStack.posInWall, 2);

  // 完整开局抓牌计划（3轮*4家*4张=48 + 庄家跳牌2 + 3闲各1 = 53张）
  const wallState = createWallState(stacks, bp2.startGlobalIndex);
  const schedule = createDealingSchedule(0);
  const hands = [[], [], [], []];
  for (const step of schedule) {
    const drawn = step.isJump ? drawDealerJump(wallState) : drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }
  assert.equal(hands[0].length, 14);
  assert.equal(hands[1].length, 13);
  assert.equal(hands[2].length, 13);
  assert.equal(hands[3].length, 13);
  assert.equal(getRemainingWallCount(wallState), 55);

  // 杠后从尾端补牌 1 张
  const tailTile = drawFromTail(wallState);
  assert.equal(tailTile.length, 1);
  assert.equal(getRemainingWallCount(wallState), 54);

  // 确认没有重复牌
  const allTaken = [...hands.flat(), ...tailTile];
  assert.equal(new Set(allTaken.map((t) => t.id)).size, 54);
});

test('四川血战到底胡牌判定：平胡、对对胡、清一色、七对、龙七对、有缺门禁止胡', () => {
  // 1. 平胡（缺筒）
  const pinghu = makeTiles([
    'wan-1', 'wan-2', 'wan-3',
    'wan-4', 'wan-5', 'wan-6',
    'tiao-2', 'tiao-3', 'tiao-4',
    'tiao-7', 'tiao-8', 'tiao-9',
    'wan-9', 'wan-9',
  ]);
  const r1 = evaluateWin(pinghu, [], 'tong', {});
  assert.ok(r1 && r1.canWin);
  assert.ok(r1.patterns.includes('平胡'));

  // 同手牌若定缺为万 -> 禁止胡牌！
  assert.equal(evaluateWin(pinghu, [], 'wan', {}), null);

  // 2. 清一色 + 对对胡 + 1根
  const qingDui = makeTiles([
    'tiao-1', 'tiao-1', 'tiao-1',
    'tiao-3', 'tiao-3', 'tiao-3',
    'tiao-5', 'tiao-5', 'tiao-5',
    'tiao-8', 'tiao-8',
  ]);
  const melds = [{ type: 'kong', tiles: makeTiles(['tiao-9', 'tiao-9', 'tiao-9', 'tiao-9']) }];
  const r2 = evaluateWin(qingDui, melds, 'wan', { isZimo: true });
  assert.ok(r2 && r2.canWin);
  assert.ok(r2.patterns.includes('对对胡'));
  assert.ok(r2.patterns.includes('清一色'));
  assert.ok(r2.patterns.includes('1根'));
  assert.ok(r2.patterns.includes('自摸'));

  // 3. 龙七对
  const longQiDui = makeTiles([
    'tong-1', 'tong-1', 'tong-1', 'tong-1',
    'tong-2', 'tong-2',
    'tong-4', 'tong-4',
    'tong-6', 'tong-6',
    'tong-8', 'tong-8',
    'wan-5', 'wan-5',
  ]);
  const r3 = evaluateWin(longQiDui, [], 'tiao', {});
  assert.ok(r3 && r3.canWin);
  assert.ok(r3.patterns.includes('龙七对'));

  // 4. 听牌分析（双面听万1/万4）
  const waitingHand = makeTiles([
    'wan-2', 'wan-3',
    'wan-5', 'wan-6', 'wan-7',
    'tiao-2', 'tiao-3', 'tiao-4',
    'tiao-6', 'tiao-7', 'tiao-8',
    'tiao-9', 'tiao-9',
  ]);
  const waits = findWaitingTiles(waitingHand, [], 'tong').map((w) => w.code).sort();
  assert.deepEqual(waits, ['wan-1', 'wan-4']);
});

test('手动理牌整洁度评分：乱序得分低，同花色有序+缺门靠边满分', () => {
  const messy = makeTiles([
    'wan-8', 'tiao-2', 'tong-9', 'wan-1', 'tiao-7', 'tong-3', 'wan-5', 'tiao-1', 'tong-6',
  ]);
  const tidy = makeTiles([
    'wan-1', 'wan-5', 'wan-8',
    'tiao-1', 'tiao-2', 'tiao-7',
    'tong-3', 'tong-6', 'tong-9',
  ]);
  const sMessy = evaluateHandTidiness(messy, 'tong');
  const sTidy = evaluateHandTidiness(tidy, 'tong');
  assert.ok(sTidy.score === 100, `Expected tidy=100, got ${sTidy.score}`);
  assert.ok(sMessy.score < 50, `Expected messy<50, got ${sMessy.score}`);
});
