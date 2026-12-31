import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSichuanDeck, shuffleDeck, tileCode } from '../js/tiles.js';
import * as rules from '../js/rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from '../js/rng.js';
import { chooseAiDiscard } from '../js/ai.js';
import { chooseAiSwapThree } from '../js/swap-three.js';
import * as evaluator from '../js/evaluator.js';
import { computeShanten, summarizeEpisodeEval } from '../js/evaluator.js';
import {
  EpisodeRecorder,
  createBoardSnapshot,
  getAlternativeActionsForStep,
  runCounterfactual,
  simulateBranchFromSnapshot,
} from '../js/replay.js';
import { saveLiveSession, loadLiveSession } from '../js/live-session.js';

function parseHand(spec) {
  const suitMap = { w: 'wan', t: 'tiao', p: 'tong' };
  const tiles = [];
  let uid = 0;
  for (const token of spec.trim().split(/\s+/)) {
    if (!token) continue;
    const suit = suitMap[token.slice(-1)];
    for (const ch of token.slice(0, -1)) {
      const rank = Number(ch);
      tiles.push({ id: `ai${uid++}`, suit, rank, code: tileCode(suit, rank), copy: uid % 4 });
    }
  }
  return tiles;
}

test('AI chooseAiDiscard 优先保持最小向听与最大有效进张，不再为静态结构分拆成退向听', () => {
  // 手牌 14 张（缺筒）：123w 456w 789w 34t 77t 5t
  // 注意 345t 是顺子、77t 是将，但这里构造 1 向听：123w 456w 23t 56t 88t 1w 9w -> 14 张！
  // 123w(3) + 456w(3) + 23t(2) + 56t(2) + 88t(2) + 1w(1) + 9t(1) = 14 张（缺筒）
  // - 打 9t：剩 123w 456w 1w 23t 56t 88t（13张，1 向听，听 1/4t 和 4/7t 两面进张共 16 张）
  // - 打 1w：剩 123w 456w 23t 56t 88t 9t（13张，1 向听，有 889t 复合形更优）
  // 更尖锐的反例：暗七对 5 对雏形 vs 拆对子退向听！
  // 手牌 14 张（缺筒）：11w 33w 55w 77w 99w 2t 5t 8t 4t -> 不对 14张：11w 33w 55w 77w 99w 2t 4t 6t 9t
  // 这里 5 对 + 4 孤张（2t 4t 6t 9t）是七对 1 向听！
  // 旧 scoreHandStructure 给 2-4-6t 嵌张加了联系分，但给 11w/99w 对子 +9、边张 0，
  // 试试更直接的退向听反例：123w 456w 78w 23t 56t 9t 9t? 不对那已听。
  // 构造 1 向听：123w 456w 23t 56t 99t 4w 7w（14张：4w 附着在 456w 旁形成 4456w，旧 scoreHandStructure
  // 因为 4w 有中张+2 和 44w 对子+9 和 4-5连张，会舍弃 23t 或 99t 拆掉关键搭子/雀头退成 2 向听！）
  const hand = parseHand('123w 456w 4w 23t 56t 99t 1t');
  // 123w(3)+456w(3)+4w(1)+23t(2)+56t(2)+99t(2)+1t(1) = 14 张，缺筒
  // 真实最小向听 = 1（打 1t 或 4w 保持 1 向听，其中打 1t 剩 4456w+23t+56t+99t 进张极宽；
  // 而打 9t 拆雀头或打 5t/6t 会变差！）
  // 再加个极端反例：手牌 123w 456w 789t 23t 5t 8t 9t -> 14 张：
  // 456w + 123w + 789t + 23t + 5t + 8t + 9t（已有 3 面子 + 23t 搭子，缺雀头 -> 1 向听！）
  // 23t + 789t + 8t + 9t：旧 scoreHandStructure 发现 89t 成连张、789t+8t+9t 凑对子，可能会去拆 23t 或留一堆孤张。
  // 直接验证无论怎么构造，新 AI 打完后的 shanten 必须等于全手理论最小 shanten！
  const testHands = [
    '123w 456w 4w 23t 56t 99t 1t',
    '11w 99w 11t 99t 22t 3456w',
    '11w 33w 55w 77w 99w 2t 4t 6t 9t',
    '123w 345w 567w 22t 4t 6t 8t',
    '234w 567w 88w 12t 56t 8t 9t',
  ];
  for (const spec of testHands) {
    const h = parseHand(spec);
    let minSh = 99;
    for (let i = 0; i < h.length; i++) {
      const rem = h.filter((_, idx) => idx !== i);
      const sh = computeShanten(rem, [], 'tong').shanten;
      if (sh < minSh) minSh = sh;
    }
    const chosenIdx = chooseAiDiscard(h, [], 'tong', null);
    const chosenRem = h.filter((_, idx) => idx !== chosenIdx);
    const chosenSh = computeShanten(chosenRem, [], 'tong').shanten;
    assert.equal(
      chosenSh,
      minSh,
      `Hand [${spec}] expected AI discard to preserve min shanten ${minSh}, got ${chosenSh} (discarded ${h[chosenIdx].code})`,
    );
  }
});

test('AI chooseAiDiscard 在残局面对对手清一色三副露警戒时，优先打安全牌而非送清一色生张', () => {
  // 手牌 14 张（缺筒），全手均为 >= 1 向听（2 面子 123t/678t + 2 搭 12w/56w + 雀头 22t + 孤张 9w / 4t）：
  // - 4t 在牌河已见 3 张（绝张绝对安全），且对手定缺条子；
  // - 9w 是 0 见万子生张，对手已亮 3 副万子副露（明显清一色万子听牌），牌墙仅余 8 张。
  // 不看防守的旧逻辑因 4t 毗邻 123t 且为中张会直接打 9w 送清一色大炮；升级后 AI 残局应避开 9w。
  const hand = parseHand('123t 678t 22t 12w 56w 9w 4t');
  const visible = new Map([
    ['tiao-4', 4], // 牌河 3 + 自手 1 = 4，绝张绝对安全
    ['wan-9', 1], // 仅自手 1 张，桌上 0 见生张
  ]);
  const oppMelds = [
    [
      { type: 'pong', tiles: parseHand('333w') },
      { type: 'pong', tiles: parseHand('777w') },
      { type: 'pong', tiles: parseHand('888w') },
    ],
    [],
    [],
  ];
  const rivers = [
    parseHand('4t 4t 4t'),
    [],
    [],
    [],
  ];
  const chosenIdx = chooseAiDiscard(hand, [], 'tong', visible, {
    remainingWall: 8,
    rivers,
    opponentMelds: oppMelds,
    opponentVoids: ['tiao', 'tong', 'tong'],
  });
  assert.notEqual(
    hand[chosenIdx].code,
    'wan-9',
    `AI should NOT feed unseen wan-9 into 3-meld wan flush opponent in endgame (discarded ${hand[chosenIdx].code})`,
  );
});

test('换三张决策评测（evaluateSwapThreeDecision）区分最优短门换牌与拆顺子失误，并纳入总评', () => {
  assert.equal(typeof evaluator.evaluateSwapThreeDecision, 'function', 'evaluateSwapThreeDecision should be exported');
  // 14 张手牌：6 张两副成顺万子 + 5 张连张条子 + 3 张散筒子（1p 5p 9p）
  const hand = parseHand('123w 789w 23456t 159p');
  const aiRec = chooseAiSwapThree(hand);
  assert.equal(aiRec.suit, 'tong');

  const goodEval = evaluator.evaluateSwapThreeDecision({
    handTiles: hand,
    chosenIds: aiRec.tileIds,
    direction: 'ccw',
  });
  assert.equal(goodEval.kind, 'swap_three');
  assert.equal(goodEval.bestSuit, 'tong');
  assert.equal(goodEval.chosenSuit, 'tong');
  assert.ok(goodEval.score >= 95, `Optimal swap should score >=95, got ${goodEval.score}`);
  assert.equal(goodEval.grade, 'S');
  assert.equal(goodEval.isCriticalMistake, false);
  assert.ok(Array.isArray(goodEval.options) && goodEval.options.length >= 3);

  // 拆掉成顺万子 123w 去换三张，应被判为明显失误
  const badIds = hand.filter((t) => t.suit === 'wan' && t.rank <= 3).map((t) => t.id);
  const badEval = evaluator.evaluateSwapThreeDecision({
    handTiles: hand,
    chosenIds: badIds,
    direction: 'ccw',
  });
  assert.ok(badEval.score <= 72, `Breaking 123w meld should score <=72, got ${badEval.score}`);
  assert.equal(badEval.isCriticalMistake, true);

  const summary = summarizeEpisodeEval([goodEval], {});
  assert.ok(summary.overallScore >= 95);
  assert.equal(summary.decisionCount, 1);
});

test('换三张（SWAP_THREE）支持复盘室枚举备选换牌与同牌山/蒙特卡洛反事实推演', async () => {
  const { seedStr, seedInt } = normalizeSeed('SC-SWAPCF1');
  const rng = createRng(seedInt);
  const deck = shuffleDeck(createSichuanDeck(), rng);
  const { d1, d2 } = rollDiceWithRng(rng);
  const stacks = rules.buildWallStacks(deck);
  const opening = rules.computeOpeningWall(0, d1, d2);
  const breakPoint = rules.computeBreakPoint(stacks, opening.wallSeat, d1, d2, 'sum');
  const wallState = rules.createWallState(stacks, breakPoint.startGlobalIndex);
  const hands = [[], [], [], []];
  for (const step of rules.createDealingSchedule(0)) {
    const drawn = step.isJump ? rules.drawDealerJump(wallState) : rules.drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }

  const swapState = {
    seedStr,
    seedInt,
    dealerSeat: 0,
    countRule: 'sum',
    phase: 'SWAP_THREE',
    turnSeat: 0,
    dice: { d1, d2 },
    opening,
    breakPoint,
    scores: [100, 100, 100, 100],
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
  };

  const beforeSnap = createBoardSnapshot(swapState);
  const rec = chooseAiSwapThree(hands[0]);
  const recorder = new EpisodeRecorder({ seedStr, seedInt, dealerSeat: 0 });
  recorder.recordStep({
    type: 'SWAP_THREE',
    actorSeat: 0,
    label: '换三张',
    detail: '测试换三张',
    beforeSnapshot: beforeSnap,
    afterSnapshot: beforeSnap,
    decisionEval: evaluator.evaluateSwapThreeDecision?.({
      handTiles: hands[0],
      chosenIds: rec.tileIds,
      direction: 'ccw',
    }) || { kind: 'swap_three', chosenIds: rec.tileIds, chosenSuit: rec.suit, score: 95, grade: 'S' },
  });
  const episode = recorder.finalize({ headline: '换三张测试局' });

  const alts = getAlternativeActionsForStep(episode, 0);
  assert.ok(alts.length >= 2, `Expected >=2 swap alternatives, got ${alts.length}`);
  assert.ok(alts.every((a) => a.type === 'swap_three' && Array.isArray(a.tileIds) && a.tileIds.length === 3));
  const altPick = alts.find((a) => !a.isActual) || alts[0];

  const cf = await runCounterfactual(episode, 0, altPick, { monteCarloRuns: 4 });
  assert.equal(cf.exactWall.alt.finalScores.reduce((a, b) => a + b, 0), 400);
  assert.equal(cf.monteCarlo.runs, 4);
});

test('四川血战进阶规则：呼叫转移（applyCallTransfer）与流局退税（applyTaxRefund）精确零和守恒', () => {
  assert.equal(typeof rules.applyCallTransfer, 'function', 'rules.applyCallTransfer should be exported');
  assert.equal(typeof rules.applyTaxRefund, 'function', 'rules.applyTaxRefund should be exported');

  // 1) 呼叫转移：东家(1)暗杠收三家各 2 分（共 6 分），杠上炮被北家(2)与南家(0)双响 -> 转给首位胡家北家(2)
  const scores = [98, 106, 98, 98];
  const kongPayouts = [
    {
      seat: 1,
      kongType: 'concealed',
      transfers: [
        { from: 0, amount: 2 },
        { from: 2, amount: 2 },
        { from: 3, amount: 2 },
      ],
      totalAmount: 6,
      transferred: false,
      refunded: false,
    },
  ];
  const ct = rules.applyCallTransfer(scores, kongPayouts, 1, [{ seat: 0 }, { seat: 2 }]);
  assert.ok(ct && ct.amount === 6);
  assert.equal(ct.recipientSeat, 2); // 东家(1)点炮，逆时针首位为北家(2)
  assert.deepEqual(scores, [98, 100, 104, 98]);
  assert.equal(scores.reduce((a, b) => a + b, 0), 400);
  assert.equal(kongPayouts[0].transferred, true);

  // 2) 流局退税：东家(1)有 1 笔已呼叫转移（不重复退）+ 1 笔未转移点杠（2 分，应退给南家 0）；
  //    西家(3)已听牌（不退税）
  const refundScores = [97, 101, 99, 103];
  const refundLog = [
    { ...kongPayouts[0], transferred: true, refunded: false },
    {
      seat: 1,
      kongType: 'point',
      transfers: [{ from: 0, amount: 2 }],
      totalAmount: 2,
      transferred: false,
      refunded: false,
    },
    {
      seat: 3,
      kongType: 'add',
      transfers: [
        { from: 0, amount: 1 },
        { from: 1, amount: 1 },
        { from: 2, amount: 1 },
      ],
      totalAmount: 3,
      transferred: false,
      refunded: false,
    },
  ];
  const statusBySeat = new Map([
    [0, { isHuaZhu: false, hasWait: true, maxMult: 2 }],
    [1, { isHuaZhu: false, hasWait: false, maxMult: 0 }],
    [2, { isHuaZhu: false, hasWait: true, maxMult: 1 }],
    [3, { isHuaZhu: false, hasWait: true, maxMult: 4 }],
  ]);
  const tr = rules.applyTaxRefund(refundScores, refundLog, statusBySeat);
  assert.equal(tr.lines.length, 1);
  assert.deepEqual(refundScores, [99, 99, 99, 103]); // 仅东家未转移的 2 分退还南家，西家听牌不退
  assert.equal(refundScores.reduce((a, b) => a + b, 0), 400);
  assert.equal(refundLog[1].refunded, true);
  assert.equal(refundLog[2].refunded, false);
});

test('模拟器与 live-session 完整支持 callTransfer / taxRefund 与 kongPayouts 往返保真', () => {
  const { seedStr, seedInt } = normalizeSeed('SC-CTRF01');
  const rng = createRng(seedInt);
  const deck = shuffleDeck(createSichuanDeck(), rng);
  const { d1, d2 } = rollDiceWithRng(rng);
  const stacks = rules.buildWallStacks(deck);
  const opening = rules.computeOpeningWall(0, d1, d2);
  const breakPoint = rules.computeBreakPoint(stacks, opening.wallSeat, d1, d2, 'sum');
  const wallState = rules.createWallState(stacks, breakPoint.startGlobalIndex);
  const hands = [[], [], [], []];
  for (const step of rules.createDealingSchedule(0)) {
    const drawn = step.isJump ? rules.drawDealerJump(wallState) : rules.drawFromHead(wallState, step.count);
    hands[step.seat].push(...drawn);
  }
  const kongPayouts = [
    {
      seat: 1,
      kongType: 'concealed',
      transfers: [
        { from: 0, amount: 2 },
        { from: 2, amount: 2 },
        { from: 3, amount: 2 },
      ],
      totalAmount: 6,
      transferred: false,
      refunded: false,
    },
  ];
  const st = {
    seedStr,
    seedInt,
    roundNo: 1,
    dealerSeat: 0,
    countRule: 'sum',
    dealerRule: 'self',
    gameMode: 'full',
    coachMode: 'coach',
    swapThree: false,
    swapDone: false,
    swapSummary: null,
    taxRefund: true,
    callTransfer: true,
    kongPayouts,
    phase: 'PLAY_DISCARD',
    turnSeat: 0,
    turnCount: 2,
    dice: { d1, d2 },
    opening,
    breakPoint,
    scores: [98, 106, 98, 98],
    roundStartScores: [100, 100, 100, 100],
    hands,
    melds: [[], [], [], []],
    rivers: [[], [], [], []],
    voidSuits: ['tong', 'wan', 'tiao', 'wan'],
    huRecords: [],
    wallStacks: wallState.stacks,
    wallState,
    drawnTileId: hands[0][hands[0].length - 1].id,
    pendingKongDraw: false,
    lastActionWasKong: false,
    lastDiscard: null,
    pendingClaim: null,
    roundMetrics: { wallMistakes: 0, stackMistakes: 0, sortElapsedMs: 500, finalTidiness: 90 },
    forkMeta: null,
  };

  const map = new Map();
  const mockStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  assert.equal(saveLiveSession(st, mockStorage), true);
  const loaded = loadLiveSession(mockStorage);
  assert.ok(loaded);
  assert.equal(loaded.taxRefund, true);
  assert.equal(loaded.callTransfer, true);
  assert.equal(loaded.kongPayouts.length, 1);
  assert.equal(loaded.kongPayouts[0].totalAmount, 6);

  // 模拟器跑完一整局依然严格零和守恒
  const simRes = simulateBranchFromSnapshot(createBoardSnapshot(st), null, {});
  assert.equal(simRes.finalScores.reduce((a, b) => a + b, 0), 400);
});

test('离线 PWA sw.js 预缓存清单完整覆盖全部运行时静态资源与 JS 模块且无死链', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const swText = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
  const match = swText.match(/PRECACHE_ASSETS\s*=\s*\[([\s\S]*?)\];/);
  assert.ok(match, 'sw.js should declare PRECACHE_ASSETS');
  const entries = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(entries.length >= 20, `Expected >=20 precache entries, got ${entries.length}`);

  const entrySet = new Set(entries);
  for (const rel of entries) {
    if (rel === './') continue;
    const full = path.join(rootDir, rel.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(full), `Precache asset missing on disk: ${rel}`);
  }

  // 所有 js/*.js 必须全部包含在预缓存清单中，防止断网离线白屏
  const jsFiles = fs.readdirSync(path.join(rootDir, 'js')).filter((f) => f.endsWith('.js'));
  for (const f of jsFiles) {
    const key = `./js/${f}`;
    assert.ok(entrySet.has(key), `Missing JS module in sw.js PRECACHE_ASSETS: ${key}`);
  }
  for (const core of ['./index.html', './styles.css', './review.css', './mobile.css', './manifest.webmanifest', './assets/icon.svg']) {
    assert.ok(entrySet.has(core), `Missing core asset in sw.js PRECACHE_ASSETS: ${core}`);
  }
});


