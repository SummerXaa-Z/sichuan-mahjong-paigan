/**
 * 个人牌风人格与习惯自适应学习引擎（Playstyle & Habit Learner）
 *
 * 设计理念：
 * 麻将不是只有一种“唯一正确”的冰冷打法——有人偏爱稳健小胡快上岸，
 * 有人宁可输也要做清一色/大对儿/龙七对。
 * 本模块提供：
 * 1. 四种核心牌风模式（均衡实效 / 稳健小胡 / 极致大牌 / 顺我习惯自适应）
 * 2. 自定义三轴权重微调（速度 speed / 大牌 bigHand / 防守 safety，各自 0..100）
 * 3. 从真实对局分岔口中持续学习你的个人习惯画像（大牌倾向、攻守倾向、鸣牌积极度），
 *    并在「自适应模式」下顺着你的习惯演化评测目标，同时提供跨风格柔性对照。
 */

const PROFILE_STORAGE_KEY = 'mahjong-paigan-style-profile-v1';

export const PLAYSTYLE_PRESETS = {
  balanced: {
    id: 'balanced',
    name: '均衡实效流',
    shortName: '均衡流',
    tagline: '速度、番型与安全均衡兼顾，稳中求进',
    weights: { speed: 65, bigHand: 55, safety: 60 },
    shantenTolerance: 0, // 不轻易为追大牌退向听
    callBias: 0,
  },
  fast_safe: {
    id: 'fast_safe',
    name: '稳健小胡流',
    shortName: '快胡稳健',
    tagline: '讲究最快下叫、落袋为安与中后盘防点炮，不强追大牌',
    weights: { speed: 92, bigHand: 22, safety: 85 },
    shantenTolerance: 0,
    callBias: 6, // 能碰听/加速快胡更积极
  },
  big_hand: {
    id: 'big_hand',
    name: '极致大牌流',
    shortName: '大牌狂热',
    tagline: '专攻清一色、大对儿、七对与杠根，不做大牌宁可输',
    weights: { speed: 32, bigHand: 96, safety: 30 },
    shantenTolerance: 1, // 早中巡允许为冲清一色/大对儿/七对牺牲 1 向听
    callBias: -4, // 除非助大对儿/清一色/杠，否则不轻易为平胡破坏大牌结构
  },
  adaptive: {
    id: 'adaptive',
    name: '顺我习惯（自适应）',
    shortName: '自适应跟学',
    tagline: '持续学习你在分岔口的真实偏好，按你的牌风量身评测与建议',
    weights: { speed: 65, bigHand: 55, safety: 60 },
    shantenTolerance: 0,
    callBias: 0,
  },
  custom: {
    id: 'custom',
    name: '自定义牌风',
    shortName: '自定义',
    tagline: '由你自己微调速度、大牌与安全三轴偏好权重',
    weights: { speed: 65, bigHand: 55, safety: 60 },
    shantenTolerance: 0,
    callBias: 0,
  },
};

function clamp(v, lo, hi, fallback = lo) {
  if (v === null || v === undefined || v === '') return fallback;
  const num = Number(v);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(lo, Math.min(hi, num));
}

function isKnownPreset(mode) {
  return typeof mode === 'string' && Object.hasOwn(PLAYSTYLE_PRESETS, mode);
}

export function createDefaultStyleState() {
  return {
    mode: 'adaptive', // 'balanced' | 'fast_safe' | 'big_hand' | 'adaptive' | 'custom'
    customWeights: { speed: 65, bigHand: 55, safety: 60 },
    // 长期学习到的玩家习惯统计（指数滑动均值 + 样本计数）
    habits: {
      sampleCount: 0,
      bigHandAffinity: 50, // 0=纯粹快胡小牌，100=宁输也要大牌
      safetyAffinity: 50, // 0=硬冲对攻，100=谨慎避炮
      callAffinity: 50, // 0=偏好不碰保持牌型自由，100=积极碰杠
      voidAggression: 50, // 0=保守定最少门，100=敢为清一色定掉较多的一门
      recentSignals: [], // 最近 12 条习惯观察标签，用于展示给玩家看“AI 读懂了你的哪些习惯”
    },
  };
}

export function loadStyleState() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return createDefaultStyleState();
    const parsed = JSON.parse(raw);
    const def = createDefaultStyleState();
    return {
      mode: isKnownPreset(parsed.mode) ? parsed.mode : def.mode,
      customWeights: {
        speed: clamp(parsed.customWeights?.speed, 0, 100, def.customWeights.speed),
        bigHand: clamp(parsed.customWeights?.bigHand, 0, 100, def.customWeights.bigHand),
        safety: clamp(parsed.customWeights?.safety, 0, 100, def.customWeights.safety),
      },
      habits: {
        sampleCount: Math.max(0, Math.floor(clamp(parsed.habits?.sampleCount, 0, 100000, 0))),
        bigHandAffinity: clamp(parsed.habits?.bigHandAffinity, 0, 100, def.habits.bigHandAffinity),
        safetyAffinity: clamp(parsed.habits?.safetyAffinity, 0, 100, def.habits.safetyAffinity),
        callAffinity: clamp(parsed.habits?.callAffinity, 0, 100, def.habits.callAffinity),
        voidAggression: clamp(parsed.habits?.voidAggression, 0, 100, def.habits.voidAggression),
        recentSignals: Array.isArray(parsed.habits?.recentSignals)
          ? parsed.habits.recentSignals
              .filter((item) => item && typeof item.text === 'string')
              .slice(-12)
          : [],
      },
    };
  } catch {
    return createDefaultStyleState();
  }
}

export function saveStyleState(styleState) {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(styleState));
  } catch {
    // ignore storage failures
  }
}

export function resetLearnedHabits(styleState) {
  const fresh = createDefaultStyleState();
  styleState.habits = fresh.habits;
  saveStyleState(styleState);
  return styleState;
}

/**
 * 将 styleState（或临时视角 overrideMode）解析为评测引擎可直接消费的标准化 styleProfile
 * @param {Object} styleState
 * @param {string|null} [overrideMode=null] 如复盘室内临时切视角 'fast_safe' | 'big_hand' | 'balanced' | 'adaptive'
 */
export function resolveStyleProfile(styleState, overrideMode = null) {
  const def = createDefaultStyleState();
  const safeState = styleState && typeof styleState === 'object' ? styleState : def;
  const mode = isKnownPreset(overrideMode)
    ? overrideMode
    : isKnownPreset(safeState.mode)
      ? safeState.mode
      : 'adaptive';

  if (mode === 'balanced' || mode === 'fast_safe' || mode === 'big_hand') {
    const p = PLAYSTYLE_PRESETS[mode];
    return {
      mode: p.id,
      name: p.name,
      shortName: p.shortName,
      tagline: p.tagline,
      weights: { ...p.weights },
      shantenTolerance: p.shantenTolerance,
      callBias: p.callBias,
      isLearned: false,
      habitConfidence: 0,
      personaLabel: p.name,
    };
  }

  if (mode === 'custom') {
    const rawW = safeState.customWeights || def.customWeights;
    const w = {
      speed: Math.round(clamp(rawW.speed, 0, 100, def.customWeights.speed)),
      bigHand: Math.round(clamp(rawW.bigHand, 0, 100, def.customWeights.bigHand)),
      safety: Math.round(clamp(rawW.safety, 0, 100, def.customWeights.safety)),
    };
    const bigLead = w.bigHand - w.speed;
    return {
      mode: 'custom',
      name: '自定义牌风',
      shortName: '自定义',
      tagline: `速度 ${w.speed} / 大牌 ${w.bigHand} / 安全 ${w.safety}`,
      weights: w,
      shantenTolerance: w.bigHand >= 78 && bigLead >= 25 ? 1 : 0,
      callBias: Math.round((w.speed - w.bigHand) * 0.08),
      isLearned: false,
      habitConfidence: 0,
      personaLabel: describeCustomPersona(w),
    };
  }

  // mode === 'adaptive'：根据已学习的习惯画像平滑融合出个性化目标权重
  const rawH = safeState.habits && typeof safeState.habits === 'object' ? safeState.habits : def.habits;
  const h = {
    sampleCount: Math.max(0, Math.floor(clamp(rawH.sampleCount, 0, 100000, 0))),
    bigHandAffinity: clamp(rawH.bigHandAffinity, 0, 100, def.habits.bigHandAffinity),
    safetyAffinity: clamp(rawH.safetyAffinity, 0, 100, def.habits.safetyAffinity),
    callAffinity: clamp(rawH.callAffinity, 0, 100, def.habits.callAffinity),
    voidAggression: clamp(rawH.voidAggression, 0, 100, def.habits.voidAggression),
    recentSignals: Array.isArray(rawH.recentSignals) ? rawH.recentSignals.slice(-12) : [],
  };
  // 样本量从 0 -> 12 逐步提升习惯权重占比（0.25 -> 1.0），冷启动温和不跑偏
  const confidence = clamp(h.sampleCount / 12, 0, 1, 0);
  const blend = 0.25 + 0.75 * confidence;

  const learnedBig = clamp(h.bigHandAffinity, 10, 96, 55);
  const learnedSpeed = clamp(108 - h.bigHandAffinity * 0.78, 22, 95, 65);
  const learnedSafety = clamp(h.safetyAffinity, 18, 94, 60);

  const weights = {
    speed: Math.round(65 * (1 - blend) + learnedSpeed * blend),
    bigHand: Math.round(55 * (1 - blend) + learnedBig * blend),
    safety: Math.round(60 * (1 - blend) + learnedSafety * blend),
  };

  const shantenTolerance = weights.bigHand >= 74 && weights.bigHand - weights.speed >= 18 ? 1 : 0;
  const callBias = Math.round((h.callAffinity - 50) * 0.16 * blend);
  const personaLabel =
    h.sampleCount < 3
      ? '自适应观察中（再打几手即可刻画牌风）'
      : describeCustomPersona(weights);

  return {
    mode: 'adaptive',
    name: `顺我习惯 · ${personaLabel}`,
    shortName: h.sampleCount < 3 ? '观察习惯中' : personaLabel,
    tagline:
      h.sampleCount < 3
        ? '系统正在观察你的取舍倾向（小胡稳进 vs 做大牌），你也可以随时切预设或手动调权重。'
        : `基于你最近 ${h.sampleCount} 次关键取舍自动贴合：速度 ${weights.speed} · 大牌 ${weights.bigHand} · 安全 ${weights.safety}`,
    weights,
    shantenTolerance,
    callBias,
    isLearned: true,
    habitConfidence: Math.round(confidence * 100),
    personaLabel,
    habits: { ...h },
  };
}

export function describeCustomPersona(w) {
  if (w.bigHand >= 76 && w.bigHand - w.speed >= 18) {
    return w.safety >= 65 ? '稳守大牌派' : '铁血大牌派';
  }
  if (w.speed >= 76 && w.speed - w.bigHand >= 20) {
    return w.safety >= 68 ? '稳健快胡派' : '疾风进攻派';
  }
  if (w.safety >= 76) return '铁壁防守派';
  if (w.bigHand >= 65 && w.speed >= 65) return '攻守兼备大牌手';
  return '均衡实效派';
}

/**
 * 在玩家完成一次决策后，从真实分岔口更新个人习惯画像（EMA 平滑更新，不因单手偶发震荡）
 * @param {Object} styleState
 * @param {Object} observation
 * @param {'discard'|'void'|'claim'|'self_action'} observation.kind
 * @param {Object} observation.decisionEval 评测结果对象
 */
export function updateHabitsFromDecision(styleState, observation) {
  if (!styleState || !observation || !observation.decisionEval) return null;
  const h = styleState.habits;
  const ev = observation.decisionEval;
  const alpha = h.sampleCount < 6 ? 0.28 : 0.16;
  let signalText = null;

  if (observation.kind === 'discard' && Array.isArray(ev.candidates) && ev.candidates.length >= 2) {
    const chosen = ev.candidates.find((c) => c.code === ev.chosenCode);
    if (chosen) {
      const getBigScore = (c) => {
        if (Number.isFinite(c?.bigHandScore)) return c.bigHandScore;
        if (Number.isFinite(c?.avgWaitFan)) return c.avgWaitFan * 20;
        return 0;
      };
      // 找最偏“大牌”的候选与最偏“速度/进张”的候选，看玩家站在哪一边
      const maxBig = Math.max(...ev.candidates.map(getBigScore));
      const minBig = Math.min(...ev.candidates.map(getBigScore));
      const maxAcc = Math.max(...ev.candidates.map((c) => (Number.isFinite(c?.totalAcceptance) ? c.totalAcceptance : 0)));
      const minAcc = Math.min(...ev.candidates.map((c) => (Number.isFinite(c?.totalAcceptance) ? c.totalAcceptance : 0)));
      const maxSafe = Math.max(...ev.candidates.map((c) => (Number.isFinite(c?.safetyScore) ? c.safetyScore : 50)));
      const minSafe = Math.min(...ev.candidates.map((c) => (Number.isFinite(c?.safetyScore) ? c.safetyScore : 50)));

      const chosenBig = getBigScore(chosen);

      // 1. 大牌 vs 速度分岔口信号
      if (maxBig - minBig >= 15 && maxAcc - minAcc >= 2) {
        const bigRel = (chosenBig - minBig) / (maxBig - minBig);
        const speedRel = (chosen.totalAcceptance - minAcc) / (maxAcc - minAcc);
        const targetBig = clamp(50 + (bigRel - speedRel) * 50, 5, 98);
        h.bigHandAffinity = Math.round(h.bigHandAffinity * (1 - alpha) + targetBig * alpha);
        h.sampleCount++;
        if (bigRel > 0.72 && speedRel < 0.55) {
          signalText = '舍进张追大牌（清一色/大对儿/七对倾向 +）';
        } else if (speedRel > 0.78 && bigRel < 0.45) {
          signalText = '优先最大进张快胡（稳健速度倾向 +）';
        }
      }

      // 2. 中后盘攻守安全分岔口信号
      if (maxSafe - minSafe >= 18) {
        const safeRel = (chosen.safetyScore - minSafe) / (maxSafe - minSafe);
        const targetSafe = clamp(safeRel * 100, 5, 98);
        h.safetyAffinity = Math.round(h.safetyAffinity * (1 - alpha) + targetSafe * alpha);
        if (safeRel > 0.75 && !signalText) {
          signalText = '中后盘主动选安全牌避炮（防守意识 +）';
        } else if (safeRel < 0.25 && !signalText) {
          signalText = '无惧生张硬冲进攻（对攻魄力 +）';
        }
      }
    }
  } else if (observation.kind === 'claim' && Array.isArray(ev.options)) {
    const hasPongOrKong = ev.options.some((o) => o.action === 'pong' || o.action === 'kong');
    if (hasPongOrKong && ev.chosenAction !== 'hu') {
      const targetCall = ev.chosenAction === 'pass' ? 20 : 84;
      h.callAffinity = Math.round(h.callAffinity * (1 - alpha) + targetCall * alpha);
      h.sampleCount++;
      signalText = ev.chosenAction === 'pass' ? '选择忍碰留牌型自由度' : `果断${ev.chosenAction === 'kong' ? '开杠' : '碰牌'}提速/加番`;
    }
  } else if (observation.kind === 'void' && Array.isArray(ev.options) && ev.options.length === 3) {
    const chosenOpt = ev.options.find((o) => o.suit === ev.chosenVoid);
    const minTileCount = Math.min(...ev.options.map((o) => o.tileCount));
    if (chosenOpt) {
      if (chosenOpt.tileCount > minTileCount && chosenOpt.potentialTags?.some((t) => t.includes('清一色') || t.includes('七对') || t.includes('对对胡'))) {
        h.bigHandAffinity = Math.round(h.bigHandAffinity * (1 - alpha) + 88 * alpha);
        h.voidAggression = Math.round(h.voidAggression * (1 - alpha) + 85 * alpha);
        h.sampleCount++;
        signalText = '定缺敢舍多张门追大牌牌型';
      } else if (chosenOpt.tileCount === minTileCount) {
        h.voidAggression = Math.round(h.voidAggression * (1 - alpha) + 32 * alpha);
      }
    }
  }

  if (signalText) {
    h.recentSignals.push({
      at: Date.now(),
      text: signalText,
    });
    if (h.recentSignals.length > 12) h.recentSignals.shift();
  }

  saveStyleState(styleState);
  return signalText;
}

/**
 * 供对比不同牌风的预设列表
 */
export function listComparisonStyles(styleState) {
  return [
    resolveStyleProfile(styleState, 'adaptive'),
    resolveStyleProfile(styleState, 'fast_safe'),
    resolveStyleProfile(styleState, 'big_hand'),
    resolveStyleProfile(styleState, 'balanced'),
  ];
}
