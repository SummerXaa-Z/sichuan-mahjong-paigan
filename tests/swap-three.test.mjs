import test from 'node:test';
import assert from 'node:assert/strict';

import { createSichuanDeck, shuffleDeck, tileCode } from '../js/tiles.js';
import { createRng, normalizeSeed } from '../js/rng.js';
import {
  buildWallStacks,
  computeBreakPoint,
  createWallState,
  createDealingSchedule,
  drawFromHead,
  drawDealerJump,
} from '../js/rules.js';
import {
  SWAP_DIRECTIONS,
  pickSwapDirection,
  findEligibleSwapSuits,
  validateSwapSelection,
  chooseAiSwapThree,
  executeSwapThree,
} from '../js/swap-three.js';

function makeTiles(codes, prefix = 'm') {
  return codes.map((c, idx) => {
    const [suit, rankStr] = c.split('-');
    const rank = Number(rankStr);
    return { id: `${prefix}${idx}`, suit, rank, code: tileCode(suit, rank) };
  });
}

function dealSeededHands(seedLabel, dealerSeat = 0) {
  const { seedInt } = normalizeSeed(seedLabel);
  const rng = createRng(seedInt);
  const deck = shuffleDeck(createSichuanDeck(), rng);
  const stacks = buildWallStacks(deck);
  const d1 = 1 + Math.floor(rng() * 6);
  const d2 = 1 + Math.floor(rng() * 6);
  const bp = computeBreakPoint(stacks, dealerSeat, d1, d2, 'sum');
  const wallState = createWallState(stacks, bp.startGlobalIndex);
  const schedule = createDealingSchedule(dealerSeat);
  const hands = [[], [], [], []];
  for (const step of schedule) {
    const drawn = step.isJump ? drawDealerJump(wallState) : drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }
  return { hands, d1, d2 };
}

test('SWAP_DIRECTIONS 与 pickSwapDirection：覆盖 2..12 全部点数与全部 36 组骰面', () => {
  assert.deepEqual(SWAP_DIRECTIONS.ccw, {
    id: 'ccw',
    label: '逆时针换（给下家 · 收上家）',
    short: '逆时针',
    giveOffset: 1,
    receiveOffset: 3,
  });
  assert.deepEqual(SWAP_DIRECTIONS.cw, {
    id: 'cw',
    label: '顺时针换（给上家 · 收下家）',
    short: '顺时针',
    giveOffset: 3,
    receiveOffset: 1,
  });
  assert.deepEqual(SWAP_DIRECTIONS.across, {
    id: 'across',
    label: '对家互换（与对家交换）',
    short: '对家换',
    giveOffset: 2,
    receiveOffset: 2,
  });

  const expectedBySum = {
    2: 'across',
    3: 'ccw',
    4: 'cw',
    5: 'across',
    6: 'ccw',
    7: 'cw',
    8: 'across',
    9: 'ccw',
    10: 'cw',
    11: 'across',
    12: 'ccw',
  };

  for (let d1 = 1; d1 <= 6; d1++) {
    for (let d2 = 1; d2 <= 6; d2++) {
      const sum = d1 + d2;
      const dir = pickSwapDirection(d1, d2);
      assert.equal(dir.id, expectedBySum[sum], `d1=${d1}, d2=${d2}, sum=${sum}`);
      assert.equal(dir, SWAP_DIRECTIONS[expectedBySum[sum]]);
    }
  }

  // 字符串数字输入也能确定性解析
  assert.equal(pickSwapDirection('2', '4').id, 'ccw');
  assert.equal(pickSwapDirection('3', '4').id, 'cw');
  assert.equal(pickSwapDirection('2', '3').id, 'across');

  // 非法输入抛出错误
  assert.throws(() => pickSwapDirection('abc', 2));
});

test('findEligibleSwapSuits：按 canonical 顺序返回所有张数 >= 3 的花色', () => {
  const hand = makeTiles([
    'wan-1', 'wan-9',
    'tiao-2', 'tiao-5', 'tiao-8',
    'tong-1', 'tong-2', 'tong-3', 'tong-4',
  ]);
  assert.deepEqual(findEligibleSwapSuits(hand), ['tiao', 'tong']);
  assert.deepEqual(findEligibleSwapSuits([]), []);
  assert.deepEqual(findEligibleSwapSuits(makeTiles(['wan-1', 'wan-2', 'tiao-3', 'tong-4'])), []);
});

test('validateSwapSelection：拒绝不足/超出/重复/不存在/混花色，接受合法同花色 3 张', () => {
  const hand = makeTiles([
    'wan-1', 'wan-3', 'wan-7', 'wan-9',
    'tiao-2', 'tiao-5', 'tiao-8',
    'tong-4', 'tong-6',
  ]);

  // 非数组输入
  assert.equal(validateSwapSelection(hand, null).valid, false);
  assert.equal(validateSwapSelection(hand, 'm0').valid, false);

  // < 3 张
  assert.equal(validateSwapSelection(hand, []).valid, false);
  assert.equal(validateSwapSelection(hand, ['m0']).valid, false);
  assert.equal(validateSwapSelection(hand, ['m0', 'm1']).valid, false);

  // > 3 张
  assert.equal(validateSwapSelection(hand, ['m0', 'm1', 'm2', 'm3']).valid, false);

  // 重复 ID
  assert.equal(validateSwapSelection(hand, ['m0', 'm0', 'm1']).valid, false);
  assert.equal(validateSwapSelection(hand, ['m0', 'm0', 'm0']).valid, false);

  // 不存在的 ID
  assert.equal(validateSwapSelection(hand, ['m0', 'm1', 'ghost-tile']).valid, false);

  // 混合花色
  const mixed = validateSwapSelection(hand, ['m0', 'm1', 'm4']);
  assert.equal(mixed.valid, false);
  assert.equal(mixed.suit, null);
  assert.deepEqual(mixed.tiles, []);

  // 合法的 3 张同花色
  const ok = validateSwapSelection(hand, ['m0', 'm2', 'm3']);
  assert.equal(ok.valid, true);
  assert.equal(ok.reason, '');
  assert.equal(ok.suit, 'wan');
  assert.deepEqual(
    ok.tiles.map((t) => t.id),
    ['m0', 'm2', 'm3'],
  );
});

test('chooseAiSwapThree：优先最短合法花色、同长度优先弱结构，且在 4+ 张中保护对子/顺子/刻子', () => {
  // 1. 最短合法花色优先（wan 2 张不可换，tiao 3 张应优先于 tong 8 张）
  const shortestHand = makeTiles([
    'wan-1', 'wan-9',
    'tiao-4', 'tiao-5', 'tiao-6',
    'tong-1', 'tong-2', 'tong-3', 'tong-5', 'tong-5', 'tong-7', 'tong-8', 'tong-9',
  ]);
  const rShortest = chooseAiSwapThree(shortestHand);
  assert.equal(rShortest.suit, 'tiao');
  assert.equal(validateSwapSelection(shortestHand, rShortest.tileIds).valid, true);

  // 2. 等长花色按最弱结构打破平局（wan 3 张散牌 1/5/9 弱于 tiao 3 张顺子 4/5/6）
  const tieHand = makeTiles([
    'wan-1', 'wan-5', 'wan-9',
    'tiao-4', 'tiao-5', 'tiao-6',
    'tong-2', 'tong-3', 'tong-4', 'tong-5', 'tong-6', 'tong-7', 'tong-8',
  ]);
  const rTie = chooseAiSwapThree(tieHand);
  assert.equal(rTie.suit, 'wan');

  // 3. 5 张短门含 1 个对子 + 3 张散牌：应保留对子 [5, 5]，换出 [1, 8, 9]
  const keepPairHand = makeTiles([
    'wan-1', 'wan-5', 'wan-5', 'wan-8', 'wan-9',
    'tiao-2', 'tiao-3', 'tiao-4', 'tiao-6', 'tiao-7', 'tiao-8',
    'tong-1', 'tong-9',
  ]);
  const rPair = chooseAiSwapThree(keepPairHand);
  assert.equal(rPair.suit, 'wan');
  assert.deepEqual(
    rPair.tiles.map((t) => t.rank).sort((a, b) => a - b),
    [1, 8, 9],
  );

  // 4. 6 张花色含完整顺子 [4, 5, 6] + 边张 [1, 8, 9]：应保留顺子 [4, 5, 6]，换出 [1, 8, 9]
  const keepRunHand = makeTiles([
    'wan-1', 'wan-4', 'wan-5', 'wan-6', 'wan-8', 'wan-9',
    'tiao-2', 'tiao-3', 'tiao-4', 'tiao-5', 'tiao-6', 'tiao-7', 'tiao-8',
  ]);
  const rRun = chooseAiSwapThree(keepRunHand);
  assert.equal(rRun.suit, 'wan');
  assert.deepEqual(
    rRun.tiles.map((t) => t.rank).sort((a, b) => a - b),
    [1, 8, 9],
  );

  // 5. 6 张花色含刻子 [5, 5, 5] + 孤张 [1, 3, 9]：应保留刻子 [5, 5, 5]，换出 [1, 3, 9]
  const keepTripHand = makeTiles([
    'tiao-1', 'tiao-3', 'tiao-5', 'tiao-5', 'tiao-5', 'tiao-9',
    'tong-2', 'tong-3', 'tong-4', 'tong-5', 'tong-6', 'tong-7', 'tong-8',
  ]);
  const rTrip = chooseAiSwapThree(keepTripHand);
  assert.equal(rTrip.suit, 'tiao');
  assert.deepEqual(
    rTrip.tiles.map((t) => t.rank).sort((a, b) => a - b),
    [1, 3, 9],
  );

  // 6. 4 张花色 [2, 3, 4, 9]：不可白送整副顺子 [2, 3, 4] 且保留中张
  const fourTileHand = makeTiles([
    'tong-2', 'tong-3', 'tong-4', 'tong-9',
    'wan-2', 'wan-3', 'wan-4', 'wan-5', 'wan-6', 'wan-7', 'wan-8',
    'tiao-1', 'tiao-9',
  ]);
  const rFour = chooseAiSwapThree(fourTileHand);
  assert.equal(rFour.suit, 'tong');
  const pickedRanks = rFour.tiles.map((t) => t.rank).sort((a, b) => a - b);
  assert.notDeepEqual(pickedRanks, [2, 3, 4]);
  assert.ok(pickedRanks.includes(9));

  // 7. 无可用花色时抛出清晰错误
  assert.throws(() => chooseAiSwapThree(makeTiles(['wan-1', 'wan-2', 'tiao-3', 'tiao-4', 'tong-5', 'tong-6'])));
});

test('chooseAiSwapThree：20 副确定性种子牌局（80 手牌）全部不抛错且通过校验', () => {
  for (let i = 0; i < 20; i++) {
    const { hands } = dealSeededHands(`SWAP-SEED-${i + 1}`, i % 4);
    for (let seat = 0; seat < 4; seat++) {
      const before = structuredClone(hands[seat]);
      const pick = chooseAiSwapThree(hands[seat]);
      assert.equal(pick.tileIds.length, 3);
      assert.equal(pick.tiles.length, 3);
      assert.deepEqual(
        pick.tileIds,
        pick.tiles.map((t) => t.id),
      );
      const check = validateSwapSelection(hands[seat], pick.tileIds);
      assert.equal(check.valid, true, `seed ${i + 1} seat ${seat} invalid: ${check.reason}`);
      assert.equal(check.suit, pick.suit);
      // 确认没有修改原手牌
      assert.deepEqual(hands[seat], before);
    }
  }
});

test('executeSwapThree：三种方向路由精确、53 张牌 ID 100% 守恒、手牌张数不变、零输入修改', () => {
  const { hands } = dealSeededHands('SWAP-CONSERVATION-2026', 0);
  assert.deepEqual(
    hands.map((h) => h.length),
    [14, 13, 13, 13],
  );

  const selectionsBySeat = hands.map((h) => chooseAiSwapThree(h).tileIds);
  const handsSnapshot = structuredClone(hands);
  const selectionsSnapshot = structuredClone(selectionsBySeat);
  const originalAllIds = hands
    .flat()
    .map((t) => t.id)
    .sort();
  assert.equal(originalAllIds.length, 53);
  assert.equal(new Set(originalAllIds).size, 53);

  const expectedReceivers = {
    ccw: [3, 0, 1, 2], // 0<-3, 1<-0, 2<-1, 3<-2 (给下家、收上家)
    cw: [1, 2, 3, 0], // 0<-1, 1<-2, 2<-3, 3<-0 (给上家、收下家)
    across: [2, 3, 0, 1], // 0<->2, 1<->3 (对家互换)
  };

  for (const dirKey of ['ccw', 'cw', 'across']) {
    // 测试同时支持字符串方向与方向元数据对象
    const dirArg = dirKey === 'across' ? SWAP_DIRECTIONS.across : dirKey;
    const result = executeSwapThree(hands, selectionsBySeat, dirArg);

    assert.equal(result.direction, SWAP_DIRECTIONS[dirKey]);
    assert.deepEqual(
      result.nextHands.map((h) => h.length),
      [14, 13, 13, 13],
    );

    // 53 张牌 ID 完全守恒（零重复、零丢失）
    const nextAllIds = result.nextHands
      .flat()
      .map((t) => t.id)
      .sort();
    assert.equal(nextAllIds.length, 53);
    assert.equal(new Set(nextAllIds).size, 53);
    assert.deepEqual(nextAllIds, originalAllIds);

    // 逐座校验精确方向路由
    for (let seat = 0; seat < 4; seat++) {
      const fromSeat = expectedReceivers[dirKey][seat];
      const toSeat = (seat + SWAP_DIRECTIONS[dirKey].giveOffset) % 4;

      assert.deepEqual(
        result.receivedBySeat[seat].map((t) => t.id),
        result.givenBySeat[fromSeat].map((t) => t.id),
        `${dirKey}: seat ${seat} should receive from seat ${fromSeat}`,
      );
      assert.deepEqual(
        result.givenBySeat[seat].map((t) => t.id),
        result.receivedBySeat[toSeat].map((t) => t.id),
        `${dirKey}: seat ${seat} should give to seat ${toSeat}`,
      );

      const nextIdSet = new Set(result.nextHands[seat].map((t) => t.id));
      for (const givenTile of result.givenBySeat[seat]) {
        assert.equal(nextIdSet.has(givenTile.id), false, `${dirKey}: seat ${seat} still has given tile`);
      }
      for (const recvTile of result.receivedBySeat[seat]) {
        assert.equal(nextIdSet.has(recvTile.id), true, `${dirKey}: seat ${seat} missing received tile`);
      }
    }

    // 确认输入数组零修改
    assert.deepEqual(hands, handsSnapshot);
    assert.deepEqual(selectionsBySeat, selectionsSnapshot);
  }
});

test('executeSwapThree：非法方向或任一座位非法选牌抛出明确错误', () => {
  const { hands } = dealSeededHands('SWAP-ERROR-CHECK', 0);
  const validSelections = hands.map((h) => chooseAiSwapThree(h).tileIds);

  assert.throws(() => executeSwapThree(hands, validSelections, 'diagonal'), /Invalid swap direction/);
  assert.throws(() => executeSwapThree(hands.slice(0, 3), validSelections, 'ccw'), /4 seats/);
  assert.throws(() => executeSwapThree(hands, validSelections.slice(0, 3), 'ccw'), /4 seats/);

  const badSelections = validSelections.map((s) => s.slice());
  badSelections[2] = badSelections[2].slice(0, 2);
  assert.throws(() => executeSwapThree(hands, badSelections, 'ccw'), /Seat 2/);
});
