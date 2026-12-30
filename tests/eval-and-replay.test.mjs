import test from 'node:test';
import assert from 'node:assert/strict';

import { createSichuanDeck, shuffleDeck, tileCode } from '../js/tiles.js';
import {
  buildWallStacks,
  computeBreakPoint,
  computeOpeningWall,
  createWallState,
  evaluateWin,
  findWaitingTiles,
  getVisibleTileCounts,
} from '../js/rules.js';
import { normalizeSeed, createRng, rollDiceWithRng } from '../js/rng.js';
import { findAiSelfKong } from '../js/ai.js';
import {
  createDefaultStyleState,
  loadStyleState,
  resolveStyleProfile,
  updateHabitsFromDecision,
} from '../js/style-profile.js';
import {
  computeShanten,
  analyzeDiscardCandidates,
  evaluateDiscardDecision,
  evaluateVoidDecision,
  evaluateClaimDecision,
  evaluateSelfActionDecision,
  summarizeEpisodeEval,
} from '../js/evaluator.js';
import {
  EpisodeRecorder,
  getAlternativeActionsForStep,
  runCounterfactual,
  reEvaluateEpisodeWithStyle,
  buildForkState,
  loadEpisodeHistory,
  saveEpisodeToHistory,
} from '../js/replay.js';
import {
  getCuratedScenarios,
  captureMistakesFromEpisode,
  recordMistakeRedoResult,
  loadMistakes,
  clearMistakes,
} from '../js/mistake-bank.js';

// Mock localStorage in Node
const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => memStorage.set(k, String(v)),
  removeItem: (k) => memStorage.delete(k),
  clear: () => memStorage.clear(),
};

function parseHand(spec) {
  const suitMap = { w: 'wan', t: 'tiao', p: 'tong' };
  const tiles = [];
  let uid = 0;
  for (const token of spec.trim().split(/\s+/)) {
    const suit = suitMap[token.slice(-1)];
    for (const ch of token.slice(0, -1)) {
      const rank = Number(ch);
      tiles.push({ id: `u${uid++}`, suit, rank, code: tileCode(suit, rank), copy: uid % 4 });
    }
  }
  return tiles;
}

test('四川血战正统番型与 5 张同牌幻影听牌/幻影胡防线', () => {
  // 已有 4 张一万的隔离四张，不能判听第 5 张一万
  const quadHand = parseHand('1111w 555w 345t 678t');
  assert.deepEqual(findWaitingTiles(quadHand, [], 'tong'), []);
  assert.equal(computeShanten(quadHand, [], 'tong').shanten, 1);

  // 显式塞入第 5 张一万不能胡
  const fiveCopyHand = parseHand('11111w 555w 345t 678t');
  assert.equal(evaluateWin(fiveCopyHand, [], 'tong', {}), null);

  // 三龙七对标签与 5 番封顶（无多余根、无断幺九/门前清）
  const sanLong = parseHand('1111w 3333w 5555t 99t');
  const res = evaluateWin(sanLong, [], 'tong', {});
  assert.ok(res && res.canWin);
  assert.ok(res.patterns.includes('三龙七对'));
  assert.equal(res.fan, 5);
  assert.equal(res.multiplier, 32);
  assert.ok(!res.patterns.some((p) => /断幺|门前清|门清/.test(p)));
});

test('缺门向听下界严格单调 & AI 暗杠不毁龙七对或听牌', () => {
  const completePlus3Void = parseHand('123w 456w 789t 234t 55t 123p');
  const s3 = computeShanten(completePlus3Void, [], 'tong').shanten;
  const s2 = computeShanten(completePlus3Void.slice(0, -1), [], 'tong').shanten;
  const s1 = computeShanten(completePlus3Void.slice(0, -2), [], 'tong').shanten;
  assert.ok(s3 >= 3 && s2 >= 2 && s1 >= 1, `Expected >=3,>=2,>=1 got ${s3},${s2},${s1}`);
  assert.ok(s3 > s2 && s2 > s1, `Expected strict decrease got ${s3}->${s2}->${s1}`);

  // AI 暗杠不应拆断 123w 听牌，也不应破坏龙七对
  assert.equal(findAiSelfKong(parseHand('111123w 456t 789t 25t'), [], 'tong'), null);
  assert.equal(findAiSelfKong(parseHand('1111w 33w 55w 77t 88t 2t 6t'), [], 'tong'), null);
});

test('牌风人格分岔（稳健小胡流 vs 极致大牌流）与损坏存储 NaN 防护', () => {
  const styleState = createDefaultStyleState();
  const fastSafe = resolveStyleProfile(styleState, 'fast_safe');
  const bigHand = resolveStyleProfile(styleState, 'big_hand');

  // 清一色 vs 瞬听平胡
  const forkHand = parseHand('123456789w 225w 77t');
  const fsRes = analyzeDiscardCandidates({ handTiles: forkHand, melds: [], voidSuit: 'tong', styleProfile: fastSafe });
  const bhRes = analyzeDiscardCandidates({ handTiles: forkHand, melds: [], voidSuit: 'tong', styleProfile: bigHand });
  assert.notEqual(fsRes.bestCandidate.code, bhRes.bestCandidate.code);
  assert.equal(bhRes.bestCandidate.suit, 'tiao');

  // 评估暗杠接口（snake_case 键名与对象 chosenAction）
  const kongHand = parseHand('1111w 456w 789t 22t 56t');
  const selfEval = evaluateSelfActionDecision({
    handTiles: kongHand,
    melds: [],
    voidSuit: 'tong',
    availableActions: { hu: null, concealed_kong: ['wan-1'], add_kong: [] },
    chosenAction: { action: 'concealed_kong', code: 'wan-1' },
    visibleCounts: getVisibleTileCounts([kongHand, [], [], []], [[], [], [], []], [[], [], [], []], 0),
    remainingWall: 40,
    styleProfile: bigHand,
  });
  assert.ok(selfEval.score >= 85);

  // 损坏 localStorage 绝不产生 NaN
  localStorage.setItem(
    'mahjong-paigan-style-profile-v1',
    JSON.stringify({
      mode: 'custom',
      customWeights: { speed: 'bad', bigHand: null, safety: 999 },
      habits: { sampleCount: 'oops', bigHandAffinity: null, safetyAffinity: -20, callAffinity: 250 },
    }),
  );
  const recovered = loadStyleState();
  const profCustom = resolveStyleProfile(recovered, 'custom');
  const profAdapt = resolveStyleProfile(recovered, 'adaptive');
  assert.ok(Number.isFinite(profCustom.weights.speed));
  assert.ok(Number.isFinite(profAdapt.weights.bigHand));

  // updateHabitsFromDecision 对缺失字段候选不产生 NaN
  updateHabitsFromDecision(recovered, {
    kind: 'discard',
    decisionEval: {
      chosenCode: 'wan-1',
      candidates: [
        { code: 'wan-1', totalAcceptance: 10, safetyScore: 80 },
        { code: 'tiao-9', totalAcceptance: 2, safetyScore: 20 },
      ],
    },
  });
  assert.ok(Number.isFinite(recovered.habits.bigHandAffinity));
});

test('种子确定性、6 道精选残局 108 张守恒、反事实平行宇宙与错题本闭环', async () => {
  // 同种子两次洗牌与掷骰完全一致
  const s1 = normalizeSeed(' sc-7k4m9p ');
  const s2 = normalizeSeed('SC-7K4M9P');
  assert.equal(s1.seedStr, s2.seedStr);
  assert.equal(s1.seedInt, s2.seedInt);
  const rA = createRng(s1.seedInt);
  const rB = createRng(s2.seedInt);
  assert.deepEqual(
    shuffleDeck(createSichuanDeck(), rA).map((t) => t.id),
    shuffleDeck(createSichuanDeck(), rB).map((t) => t.id),
  );
  assert.deepEqual(rollDiceWithRng(rA), rollDiceWithRng(rB));

  // 6 道精选残局 108 张守恒 + 反事实确定性 + 不可变性
  const scenarios = getCuratedScenarios();
  assert.equal(scenarios.length, 6);
  for (const sc of scenarios) {
    const snap = sc.episode.steps[0].beforeSnapshot;
    const seenIds = new Set();
    for (const h of snap.hands) for (const t of h) seenIds.add(t.id);
    for (const ms of snap.melds) for (const m of ms) for (const t of m.tiles) seenIds.add(t.id);
    for (const r of snap.rivers) for (const t of r) seenIds.add(t.id);
    for (const st of snap.wallStacks) {
      if (!st.topTaken) seenIds.add(st.top.id);
      if (!st.bottomTaken) seenIds.add(st.bottom.id);
    }
    assert.equal(seenIds.size, 108, `${sc.id} must conserve 108 unique tile IDs`);
  }

  // 对清一色 vs 快胡残局执行两次反事实推演验证比特级一致 + 零突变 + 四家零和
  const scQing = scenarios.find((s) => s.id === 'scn-qingyise-vs-speed');
  const beforeJson = JSON.stringify(scQing.episode);
  const alts = getAlternativeActionsForStep(scQing.episode, 0);
  const altPick = alts.find((a) => !a.isActual) || alts[0];
  const cf1 = await runCounterfactual(scQing.episode, 0, altPick, { monteCarloRuns: 8 });
  const cf2 = await runCounterfactual(scQing.episode, 0, altPick, { monteCarloRuns: 8 });
  assert.equal(JSON.stringify(scQing.episode), beforeJson);
  assert.deepEqual(cf1.monteCarlo, cf2.monteCarlo);
  assert.equal(
    cf1.exactWall.alt.finalScores.reduce((a, b) => a + b, 0),
    400,
  );

  // 非法/越界步骤优雅防护
  assert.equal(buildForkState(scQing.episode, 999), null);
  assert.equal(buildForkState({ ...scQing.episode, snapshotsTrimmed: true }, 0), null);
  await assert.rejects(() => runCounterfactual(scQing.episode, 999, altPick));

  // 错题本收录与盲测掌握流转
  clearMistakes();
  const reScored = reEvaluateEpisodeWithStyle(scQing.episode, resolveStyleProfile(createDefaultStyleState(), 'big_hand'));
  assert.ok(reScored.evalSummary);
  const badEp = {
    ...scQing.episode,
    id: 'ep-test-mistake',
    steps: [
      {
        ...scQing.episode.steps[0],
        decisionEval: {
          kind: 'discard',
          score: 48,
          grade: 'D',
          isCriticalMistake: true,
          summary: '测试失误',
          coachingTip: '测试提示',
        },
      },
    ],
  };
  const cap = captureMistakesFromEpisode(badEp);
  assert.equal(cap.addedCount, 1);
  const saved = loadMistakes();
  assert.equal(saved.length, 1);
  const mastered = recordMistakeRedoResult(saved[0].id, { passed: true, chosenLabel: '七条', score: 95, grade: 'S' });
  assert.equal(mastered.mastered, true);
});

test('损坏存储、原型键、非有限数值与重复收录幂等性防线', () => {
  // 1. style-profile 原型键与 null/NaN/Infinity
  localStorage.setItem(
    'mahjong-paigan-style-profile-v1',
    JSON.stringify({ mode: 'toString', customWeights: { speed: null, bigHand: Infinity, safety: 'bad' }, habits: { bigHandAffinity: null } }),
  );
  const st = loadStyleState();
  assert.equal(st.mode, 'adaptive');
  assert.equal(st.habits.bigHandAffinity, 50); // null 不再强转为 0
  const directCustom = resolveStyleProfile({ mode: 'custom', customWeights: { speed: NaN, bigHand: Infinity, safety: null } });
  assert.ok(Number.isFinite(directCustom.weights.speed) && Number.isFinite(directCustom.callBias));
  assert.ok(!directCustom.tagline.includes('NaN') && !directCustom.tagline.includes('Infinity'));

  // 2. replay 过滤损坏历史与 null step
  localStorage.setItem('mahjong-paigan-episodes-v1', '[null, {}, {"id":"old","steps":"bad"}, {"id":"ok","seedStr":"SC-OK1234","steps":[null]}]');
  const hist = loadEpisodeHistory();
  assert.equal(hist.length, 1);
  assert.deepEqual(hist[0].steps, []);
  const reEvalNull = reEvaluateEpisodeWithStyle({ id: 'x', steps: [null] }, resolveStyleProfile(null, 'balanced'));
  assert.deepEqual(reEvalNull.steps, []);
  saveEpisodeToHistory({ seedStr: 'SC-NOID', createdAt: 1000, steps: [] });
  saveEpisodeToHistory({ seedStr: 'SC-NOID', createdAt: 1000, steps: [] });
  assert.equal(loadEpisodeHistory().filter((e) => e.seedStr === 'SC-NOID').length, 1);

  // 3. evaluator 字符串 "NaN" 分数不泄漏进 verdict
  const sumBad = summarizeEpisodeEval([{ kind: 'unknown', score: 'NaN' }], {});
  assert.ok(Number.isFinite(sumBad.overallScore));
  assert.ok(!sumBad.verdict.includes('NaN'));

  // 4. mistake-bank 过滤 Infinity 分数与空 lastResult，且无 id 重复收录幂等
  localStorage.setItem(
    'mahjong-paigan-mistakes-v1',
    JSON.stringify([{ id: 'm1', attempts: 1, originalEval: { score: 'bad' }, lastResult: {} }]),
  );
  const loadedM = loadMistakes();
  assert.equal(loadedM[0].lastResult, null);
  assert.ok(Number.isFinite(loadedM[0].originalEval.score));
  const infRes = recordMistakeRedoResult('m1', { passed: true, chosenLabel: '一万', score: Infinity, grade: 'S' });
  assert.equal(infRes.mastered, false);
  assert.equal(infRes.lastResult.score, 0);
});
