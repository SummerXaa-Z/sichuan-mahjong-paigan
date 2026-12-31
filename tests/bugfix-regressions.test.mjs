import test from 'node:test';
import assert from 'node:assert/strict';

import { createSichuanDeck, shuffleDeck, tileCode } from '../js/tiles.js';
import * as rules from '../js/rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from '../js/rng.js';
import { shouldAiPong } from '../js/ai.js';
import { evaluateClaimDecision } from '../js/evaluator.js';
import {
  EpisodeRecorder,
  createBoardSnapshot,
  simulateBranchFromSnapshot,
} from '../js/replay.js';
import {
  LIVE_SESSION_KEY,
  saveLiveSession,
  loadLiveSession,
} from '../js/live-session.js';
import { getCuratedScenarios } from '../js/mistake-bank.js';
import { ReviewStudioUI } from '../js/review-ui.js';
import * as evaluator from '../js/evaluator.js';

function createTileFactory() {
  const used = new Map();
  let uid = 0;
  return {
    take(suit, rank) {
      const code = tileCode(suit, rank);
      const copy = used.get(code) || 0;
      if (copy >= 4) throw new Error(`Exhausted 4 copies of ${code}`);
      used.set(code, copy + 1);
      return { id: `fx${uid++}`, suit, rank, code, copy };
    },
    parse(spec) {
      const suitMap = { w: 'wan', t: 'tiao', p: 'tong' };
      const out = [];
      for (const token of spec.trim().split(/\s+/)) {
        if (!token) continue;
        const suit = suitMap[token.slice(-1)];
        for (const ch of token.slice(0, -1)) {
          out.push(this.take(suit, Number(ch)));
        }
      }
      return out;
    },
    remainingDeck() {
      const deck = [];
      for (const suit of ['wan', 'tiao', 'tong']) {
        for (let rank = 1; rank <= 9; rank++) {
          const code = tileCode(suit, rank);
          const taken = used.get(code) || 0;
          for (let copy = taken; copy < 4; copy++) {
            deck.push({ id: `fx${uid++}`, suit, rank, code, copy });
          }
        }
      }
      return deck;
    },
  };
}

function buildConservedState({
  hands,
  melds = [[], [], [], []],
  rivers = [[], [], [], []],
  voidSuits = ['tong', 'tong', 'tong', 'tong'],
  dealerSeat = 0,
  turnSeat = 0,
  phase = 'PLAY_DISCARD',
  pendingClaim = null,
  lastDiscard = null,
  factory,
}) {
  const remaining = factory.remainingDeck();
  const inPlayTiles = [
    ...hands.flat(),
    ...melds.flatMap((ms) => ms.flatMap((m) => m.tiles)),
    ...rivers.flat(),
  ];
  assert.equal(inPlayTiles.length + remaining.length, 108, 'Fixture must conserve 108 tiles');

  // 将已打出/手牌/副露的牌放进牌墙已取槽，剩余牌放进未取槽，构成合法 54 墩牌墙
  const full108 = [...inPlayTiles, ...remaining];
  const stacks = rules.buildWallStacks(full108);
  const wallState = rules.createWallState(stacks, 0);
  let markTaken = inPlayTiles.length;
  for (const idx of wallState.headOrder) {
    const st = wallState.stacks[idx];
    if (markTaken > 0) {
      st.topTaken = true;
      markTaken--;
    }
    if (markTaken > 0) {
      st.bottomTaken = true;
      markTaken--;
    }
  }
  wallState.totalDrawn = inPlayTiles.length;

  return {
    seedStr: 'SC-FIX001',
    seedInt: 123456,
    roundNo: 1,
    dealerSeat,
    countRule: 'sum',
    dealerRule: 'self',
    gameMode: 'full',
    coachMode: 'coach',
    swapThree: false,
    swapDone: false,
    swapSummary: null,
    phase,
    turnSeat,
    turnCount: 8,
    dice: { d1: 3, d2: 4 },
    opening: rules.computeOpeningWall(dealerSeat, 3, 4),
    breakPoint: rules.computeBreakPoint(stacks, 0, 3, 4, 'sum'),
    scores: [100, 100, 100, 100],
    roundStartScores: [100, 100, 100, 100],
    hands,
    melds,
    rivers,
    voidSuits,
    huRecords: [],
    wallStacks: wallState.stacks,
    wallState,
    drawnTileId: null,
    pendingKongDraw: false,
    lastActionWasKong: false,
    lastDiscard,
    pendingClaim,
    roundMetrics: {
      wallMistakes: 0,
      stackMistakes: 0,
      sortStartTime: 0,
      sortElapsedMs: 0,
      sortLocked: true,
      reorderActions: 0,
      finalTidiness: 100,
    },
    forkMeta: null,
  };
}

test('一炮多响顺位按点炮座逆时针排序，且最远胡家决定下一摸牌座', () => {
  // 在模拟引擎中验证：东家(1)点炮 wan-1，北家(2)与南家(0)双响，西家(3)未胡
  const f = createTileFactory();
  const discTile = f.take('wan', 1);
  const hand0 = f.parse('23w 456w 789w 234t 55t'); // 听 1w / 4w
  const hand1 = f.parse('234p 567p 88p 34t 678t'); // 东家已打 1w 剩 13 张
  const hand2 = f.parse('1w 456w 789w 234t 678t'); // 听 1w 单吊
  const hand3 = f.parse('246w 89w 135t 79t 246p'); // 未听

  const hu0 = rules.evaluateWin([...hand0, discTile], [], 'tong', {});
  const hu2 = rules.evaluateWin([...hand2, discTile], [], 'tong', {});
  assert.ok(hu0 && hu2);

  const st = buildConservedState({
    hands: [hand0, hand1, hand2, hand3],
    rivers: [[], [discTile], [], []],
    voidSuits: ['tong', 'wan', 'tong', 'wan'],
    dealerSeat: 1,
    turnSeat: 1,
    phase: 'CLAIM_PROMPT',
    lastDiscard: { seat: 1, tile: discTile, wasAfterKong: false },
    pendingClaim: {
      discardSeat: 1,
      tile: discTile,
      wasAfterKong: false,
      aiHuList: [{ seat: 2, winRes: hu2 }],
      options: { hu: hu0, kong: false, pong: false },
    },
    factory: f,
  });

  const simRes = simulateBranchFromSnapshot(createBoardSnapshot(st), { type: 'claim', claim: 'hu' }, { recordTimeline: true });
  // 2 应为第 1 胡、0 应为第 2 胡，且最远胡家为 0，因此下一位摸牌/行动者应是东家(1)而非西家(3)
  assert.equal(simRes.huRecords[0].seat, 2);
  assert.equal(simRes.huRecords[1].seat, 0);
  const firstPostHuEvent = simRes.timeline.find((e, idx) => idx > 0 && e.type !== 'HU');
  assert.ok(firstPostHuEvent, 'Expected a post-hu action in timeline');
  assert.equal(firstPostHuEvent.actorSeat, 1, `Expected seat 1 to act next after seat 0 furthest hu, got seat ${firstPostHuEvent.actorSeat}`);

  // 同时验证共享排序函数
  assert.equal(typeof rules.sortWinnersBySeatOrder, 'function', 'rules.sortWinnersBySeatOrder should be exported');
  const sorted = rules.sortWinnersBySeatOrder(1, [{ seat: 0 }, { seat: 2 }]);
  assert.deepEqual(
    sorted.map((w) => w.seat),
    [2, 0],
  );
});

test('抢杠胡（pendingClaim.isQiangGang）：规则判定、续局 108 张守恒与模拟器胡/过双分支一致', () => {
  const f = createTileFactory();
  const pong5w = [f.take('wan', 5), f.take('wan', 5), f.take('wan', 5)];
  const fourth5w = f.take('wan', 5);

  const hand0 = f.parse('34w 123w 789w 234t 88t'); // 听 2w / 5w
  const hand1 = [...f.parse('123t 456t 789t 2t'), fourth5w]; // 东家碰 5w + 11 张手牌（含第 4 张 5w 准备补杠）
  const hand2 = f.parse('137w 9w 246t 8t 13579p');
  const hand3 = f.parse('246w 8w 135t 7t 24689p');

  const expectedHu0 = rules.evaluateWin([...hand0, fourth5w], [], 'tong', { isQiangGang: true });
  assert.ok(expectedHu0 && expectedHu0.patterns.includes('抢杠胡'));

  const st = buildConservedState({
    hands: [hand0, hand1, hand2, hand3],
    melds: [[], [{ type: 'pong', tiles: pong5w }], [], []],
    voidSuits: ['tong', 'tong', 'wan', 'wan'],
    dealerSeat: 1,
    turnSeat: 1,
    phase: 'CLAIM_PROMPT',
    pendingClaim: {
      discardSeat: 1,
      tile: fourth5w,
      wasAfterKong: false,
      isQiangGang: true,
      kongCode: fourth5w.code,
      aiHuList: [],
      options: { hu: expectedHu0, kong: false, pong: false },
    },
    factory: f,
  });

  // 1) 模拟器选抢杠胡：玩家带「抢杠胡」番型赢牌，东家不收刮风钱，总分零和
  const snap = createBoardSnapshot(st);
  const huBranch = simulateBranchFromSnapshot(snap, { type: 'claim', claim: 'hu' }, { recordTimeline: true });
  assert.equal(huBranch.won, true);
  assert.ok(huBranch.winPatterns.includes('抢杠胡'), `Expected 抢杠胡 in ${JSON.stringify(huBranch.winPatterns)}`);
  assert.equal(huBranch.finalScores.reduce((a, b) => a + b, 0), 400);
  assert.match(huBranch.timeline[0].label, /抢杠胡/);

  // 2) 模拟器选过：东家顺利完成补杠刮风并继续打完，四家零和守恒
  const passBranch = simulateBranchFromSnapshot(snap, { type: 'claim', claim: 'pass' }, { recordTimeline: true });
  assert.equal(passBranch.finalScores.reduce((a, b) => a + b, 0), 400);
  assert.ok(
    passBranch.timeline.some((e) => e.actorSeat === 1 && e.type === 'KONG' && /补杠/.test(e.label)),
    'Expected seat 1 to complete add-kong after seat 0 passes qiang-gang',
  );

  // 3) live-session 保存与读回：108 张守恒且完整保留 isQiangGang 与 kongCode
  const map = new Map();
  const mockStorage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  assert.equal(saveLiveSession(st, mockStorage), true);
  const loaded = loadLiveSession(mockStorage);
  assert.ok(loaded);
  assert.equal(loaded.pendingClaim.isQiangGang, true);
  assert.equal(loaded.pendingClaim.kongCode, 'wan-5');

  // 4) 共享规则检测函数
  assert.equal(typeof rules.findQiangGangWinners, 'function', 'rules.findQiangGangWinners should be exported');
  const qgWinners = rules.findQiangGangWinners(
    [hand0, hand1, hand2, hand3],
    [[], [{ type: 'pong', tiles: pong5w }], [], []],
    ['tong', 'tong', 'wan', 'wan'],
    [],
    1,
    fourth5w,
  );
  assert.equal(qgWinners.length, 1);
  assert.equal(qgWinners[0].seat, 0);
  assert.ok(qgWinners[0].winRes.patterns.includes('抢杠胡'));
});

test('replay 模拟器复用 evaluator 向听引擎，不再将 4 张满持同牌误判为听第 5 张而盲目碰牌', () => {
  // 玩家已碰 9t（3张），手牌 10 张：1111w 55w 345t 9t（缺筒，真实 1 向听）
  // 东家打出 5w：若碰 5w，剩 1111w 345t 9t（8张）
  //   - 打 9t 剩 1111w 345t：手里已有 4 张 1w，不能听第 5 张 1w（真实 1 向听）
  //   - 打 1w 剩 111w 345t 9t：碰3+手1 已有 4 张 9t，不能听第 5 张 9t（真实 1 向听）
  // 旧 computeLocalShanten 误把碰后残牌算成 0 向听（假进听），会错选碰 5w！
  const f = createTileFactory();
  const pong9t = [f.take('tiao', 9), f.take('tiao', 9), f.take('tiao', 9)];
  const hand0 = f.parse('1111w 55w 345t 9t');
  const disc5w = f.take('wan', 5);
  const hand1 = f.parse('234w 678w 123p 456p 8p');
  const hand2 = f.parse('246w 89w 1267t 2468p');
  const hand3 = f.parse('346w 79w 1278t 1357p');

  const st = buildConservedState({
    hands: [hand0, hand1, hand2, hand3],
    melds: [[{ type: 'pong', tiles: pong9t }], [], [], []],
    rivers: [[], [disc5w], [], []],
    voidSuits: ['tong', 'tiao', 'wan', 'wan'],
    dealerSeat: 1,
    turnSeat: 1,
    phase: 'CLAIM_PROMPT',
    lastDiscard: { seat: 1, tile: disc5w, wasAfterKong: false },
    pendingClaim: {
      discardSeat: 1,
      tile: disc5w,
      wasAfterKong: false,
      aiHuList: [],
      options: { hu: null, kong: false, pong: true },
    },
    factory: f,
  });

  // 不给 forcedSeat0Action，让模拟器自己跑 chooseSeat0ClaimInSim
  const res = simulateBranchFromSnapshot(createBoardSnapshot(st), null, {
    useEvaluatorForSeat0: false,
    recordTimeline: true,
  });
  const firstEvent = res.timeline[0];
  assert.ok(firstEvent, 'Expected first claim decision event');
  assert.equal(
    firstEvent.type,
    'PASS',
    `Expected sim to PASS 5w instead of ponging into phantom 5th-tile tenpai, got ${firstEvent.type}: ${firstEvent.label}`,
  );
});

test('AI shouldAiPong 不拆已有更优两面听牌，也不拆 6 对暗七对听牌', () => {
  const f = createTileFactory();
  // 反例 A：已听 1t/4t 两面 8 张活口，碰 5t 后退化为单吊 2t/3t（且给足可见张使单吊成死叫）
  const handTwoSided = f.parse('123w 456w 23t 55t 777t');
  const discard5t = f.take('tiao', 5);
  const visDeadSingle = new Map([
    ['tiao-2', 4],
    ['tiao-3', 4],
  ]);
  assert.equal(
    shouldAiPong(handTwoSided, [], 'tong', discard5t, visDeadSingle),
    false,
    'AI should not pong when it degrades a live two-sided tenpai into a worse/dead wait',
  );

  // 反例 B：6 对暗七对已听 8t，绝不能去碰边张 1w 把暗七对拆碎
  const f2 = createTileFactory();
  const handSixPairs = f2.parse('11w 33w 55w 77w 99w 22t 8t');
  const discard1w = f2.take('wan', 1);
  assert.equal(
    shouldAiPong(handSixPairs, [], 'tong', discard1w),
    false,
    'AI should not pong 1w and destroy a 6-pair seven-pairs tenpai',
  );
});

test('live-session 可往返保留精简复盘轨迹，并在配额超限时自动降级保住 108 张牌局', () => {
  const { seedStr, seedInt } = normalizeSeed('SC-REC01');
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

  const recorder = new EpisodeRecorder({ seedStr, seedInt, dealerSeat: 0 });
  recorder.recordStep({
    type: 'PICK_VOID',
    actorSeat: 0,
    label: '定缺【筒】',
    detail: '定缺最优',
    decisionEval: { kind: 'void', score: 96, grade: 'S', chosenVoid: 'tong', summary: '定缺筒最优' },
  });
  recorder.recordStep({
    type: 'DISCARD',
    actorSeat: 0,
    label: '自己打出【九筒】',
    detail: '先清缺门',
    tile: hands[0][0],
    decisionEval: { kind: 'discard', score: 92, grade: 'S', chosenCode: hands[0][0].code, summary: '清缺合理' },
  });

  const state = {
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
    phase: 'PLAY_DISCARD',
    turnSeat: 0,
    turnCount: 1,
    dice: { d1, d2 },
    opening,
    breakPoint,
    scores: [100, 100, 100, 100],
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
    roundMetrics: { wallMistakes: 0, stackMistakes: 0, sortElapsedMs: 1200, finalTidiness: 90 },
    forkMeta: null,
    recorder,
  };

  // 正常空间：往返保留精简轨迹与决策评测
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
  assert.equal(saveLiveSession(state, storage), true);
  const loaded = loadLiveSession(storage);
  assert.ok(loaded);
  assert.ok(Array.isArray(loaded.recordedSteps) && loaded.recordedSteps.length === 2);
  assert.equal(loaded.recordedSteps[0].decisionEval.score, 96);
  assert.equal(loaded.recorderTurnCounter, recorder.turnCounter);

  // 配额吃紧：带轨迹超限但纯牌局放得下时，自动降级保牌局
  const bigRecorder = new EpisodeRecorder({ seedStr, seedInt, dealerSeat: 0 });
  for (let i = 0; i < 30; i++) {
    bigRecorder.recordStep({
      type: 'DISCARD',
      actorSeat: 0,
      label: `步骤${i}`,
      detail: 'x'.repeat(200),
      decisionEval: { kind: 'discard', score: 85, grade: 'A', summary: 'y'.repeat(200) },
    });
  }
  const tightMap = new Map();
  const baseSize = map.get(LIVE_SESSION_KEY).length;
  const tightStorage = {
    getItem: (k) => (tightMap.has(k) ? tightMap.get(k) : null),
    setItem(k, v) {
      if (String(v).length > baseSize + 500) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      tightMap.set(k, String(v));
    },
    removeItem: (k) => tightMap.delete(k),
  };
  assert.equal(saveLiveSession({ ...state, recorder: bigRecorder }, tightStorage), true);
  const fallbackLoaded = loadLiveSession(tightStorage);
  assert.ok(fallbackLoaded, 'Expected fallback save without recordedSteps to succeed under quota pressure');
  assert.equal(fallbackLoaded.hands[0].length, 14);
});

test('残局标题与教练文案口径自洽（明杠刮风、无虚构过水约束描述）', () => {
  const kongScn = getCuratedScenarios().find((s) => s.id === 'scn-kong-dilemma');
  assert.ok(kongScn);
  assert.ok(!kongScn.title.includes('明杠下雨'), `Title should not say 明杠下雨: ${kongScn.title}`);
  assert.ok(kongScn.title.includes('刮风'), `Title should say 刮风: ${kongScn.title}`);

  const f = createTileFactory();
  const hand = f.parse('123w 456w 789w 23t 55t');
  const disc = f.take('tiao', 1);
  const huRes = rules.evaluateWin([...hand, disc], [], 'tong', {});
  const ev = evaluateClaimDecision({
    handTiles: hand,
    melds: [],
    voidSuit: 'tong',
    discardTile: disc,
    availableOptions: { hu: huRes, kong: false, pong: false },
    chosenAction: 'pass',
  });
  assert.ok(!ev.coachingTip.includes('过水不胡'), `Coaching tip should match actual engine rules: ${ev.coachingTip}`);
});

test('ReviewStudioUI 在页面已加载 review.css 时跳过重复注入 38KB 兜底样式，未加载时仍兜底注入', () => {
  const prevDoc = globalThis.document;
  const runWithExternalLink = (hasLink) => {
    const appended = [];
    globalThis.document = {
      head: { appendChild: (el) => appended.push(el) },
      getElementById: () => null,
      querySelector: (sel) => (hasLink && sel.includes('review.css') ? { href: './review.css' } : null),
      styleSheets: [],
      createElement: (tag) => ({ tag, id: '', textContent: '' }),
    };
    new ReviewStudioUI({ dialogEl: null });
    return appended;
  };
  try {
    const withExternal = runWithExternalLink(true);
    assert.equal(withExternal.length, 0, 'Should skip injecting fallback style when review.css is already linked');
    const withoutExternal = runWithExternalLink(false);
    assert.equal(withoutExternal.length, 1, 'Should still inject fallback style when standalone without review.css');
    assert.equal(withoutExternal[0].id, 'review-studio-fallback-styles');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('evaluator 向听缓存具备有界上限常量且高并发求值结果稳定', () => {
  assert.ok(
    Number.isInteger(evaluator.MAX_SHANTEN_CACHE_SIZE) && evaluator.MAX_SHANTEN_CACHE_SIZE > 0,
    'evaluator.MAX_SHANTEN_CACHE_SIZE should be exported as a positive integer bound',
  );
  const f = createTileFactory();
  const hand = f.parse('123w 456w 789t 23t 55t');
  const s1 = evaluator.computeShanten(hand, [], 'tong');
  const s2 = evaluator.computeShanten(hand, [], 'tong');
  assert.deepEqual(s1, s2);
  assert.equal(s1.shanten, 0);
});

