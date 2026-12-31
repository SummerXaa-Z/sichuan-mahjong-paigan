/**
 * 四川血战到底 AI 对手策略
 * 负责：定缺选择、出牌评估（先清缺门、保留搭子/对子、尽量听牌）、碰/杠决策
 */

import { SUITS, tileCode } from './tiles.js';
import { evaluateWin, findWaitingTiles } from './rules.js';
import { computeShanten } from './evaluator.js';

/**
 * AI 选择定缺花色（选张数最少、且成搭质量最弱的一门）
 */
export function chooseAiVoidSuit(handTiles) {
  let bestSuit = SUITS[0];
  let lowestPower = Infinity;

  for (const suit of SUITS) {
    const tiles = handTiles.filter((t) => t.suit === suit);
    const ranks = tiles.map((t) => t.rank).sort((a, b) => a - b);
    let power = tiles.length * 10;
    for (let i = 1; i < ranks.length; i++) {
      const diff = ranks[i] - ranks[i - 1];
      if (diff === 0) power += 5; // 对子加权
      else if (diff === 1) power += 4; // 连张加权
      else if (diff === 2) power += 2; // 嵌张加权
    }
    if (power < lowestPower) {
      lowestPower = power;
      bestSuit = suit;
    }
  }
  return bestSuit;
}

/**
 * 评估一组手牌（除缺门外）的结构分，越高越容易成牌
 */
function scoreHandStructure(handTiles, voidSuit) {
  let score = 0;
  for (const suit of SUITS) {
    if (suit === voidSuit) continue;
    const cnt = Array(10).fill(0);
    for (const t of handTiles) {
      if (t.suit === suit) cnt[t.rank]++;
    }
    for (let r = 1; r <= 9; r++) {
      if (cnt[r] >= 3) score += 18;
      else if (cnt[r] === 2) score += 9;
      if (cnt[r] > 0 && r <= 8 && cnt[r + 1] > 0) score += 6;
      if (cnt[r] > 0 && r <= 7 && cnt[r + 2] > 0) score += 2.5;
      // 中张（3-7）比边张（1,9）更有联络价值
      if (cnt[r] > 0) {
        score += r >= 3 && r <= 7 ? 2 : r === 2 || r === 8 ? 1 : 0;
      }
    }
  }
  return score;
}

function getSeenCount(visibleCounts, code) {
  if (!visibleCounts) return 0;
  if (typeof visibleCounts.get === 'function') return visibleCounts.get(code) || 0;
  return visibleCounts[code] || 0;
}

function scoreAiDiscardSafety(tile, visibleCounts, tableContext) {
  let safety = 55;
  const code = tile.code;
  const suit = tile.suit;
  const rank = tile.rank;

  const oppMelds = Array.isArray(tableContext?.opponentMelds) ? tableContext.opponentMelds : [];
  const oppVoids = Array.isArray(tableContext?.opponentVoids) ? tableContext.opponentVoids : [];
  const rivers = Array.isArray(tableContext?.rivers) ? tableContext.rivers : [];
  const remainingWall = Number.isFinite(tableContext?.remainingWall) ? tableContext.remainingWall : 40;

  let seenInRivers = 0;
  for (const r of rivers) {
    if (!Array.isArray(r)) continue;
    for (const t of r) {
      if (t?.code === code) seenInRivers++;
    }
  }
  let seenInOppMelds = 0;
  let maxOppMelds = 0;
  let flushThreat = 0;
  for (const om of oppMelds) {
    if (!Array.isArray(om)) continue;
    if (om.length > maxOppMelds) maxOppMelds = om.length;
    const meldSuits = new Set();
    for (const m of om) {
      if (!m || m.type === 'concealed_kong') continue;
      for (const t of m.tiles || []) {
        if (t?.suit) meldSuits.add(t.suit);
        if (t?.code === code) seenInOppMelds++;
      }
    }
    if (om.length >= 2 && meldSuits.size === 1 && meldSuits.has(suit)) {
      flushThreat = Math.max(flushThreat, om.length);
    }
  }

  let voidOpps = 0;
  for (const v of oppVoids) {
    if (v === suit) voidOpps++;
  }
  if (oppVoids.length >= 3 && voidOpps >= 3) {
    return { safety: 96, maxOppMelds, flushThreat, remainingWall };
  }
  safety += voidOpps * 8;

  const seenOnTable = seenInRivers + seenInOppMelds;
  const totalVisible = Math.max(seenOnTable, getSeenCount(visibleCounts, code));
  if (seenOnTable >= 3) safety += 26;
  else if (seenOnTable === 2) safety += 14;
  else if (seenOnTable === 1) safety += 6;
  else if (totalVisible >= 4) safety += 14;

  const highPressure = remainingWall < 24 || maxOppMelds >= 2;
  if (seenOnTable === 0) {
    if (rank >= 4 && rank <= 6) safety -= highPressure ? 16 : 6;
    else if (rank === 3 || rank === 7) safety -= highPressure ? 10 : 4;
    else if (rank === 1 || rank === 9) safety += 5;
  } else if (rank === 1 || rank === 9) {
    safety += 4;
  }

  if (flushThreat >= 2 && seenOnTable < 3) {
    safety -= flushThreat >= 3 ? 38 : 24;
  }

  return {
    safety: Math.max(5, Math.min(99, safety)),
    maxOppMelds,
    flushThreat,
    remainingWall,
  };
}

function computeAiUkeire(remaining, melds, voidSuit, shantenAfter, visibleCounts) {
  if (shantenAfter > 2) return 0;
  let total = 0;
  for (const suit of SUITS) {
    if (suit === voidSuit) continue;
    for (let rank = 1; rank <= 9; rank++) {
      const code = tileCode(suit, rank);
      const left = Math.max(0, 4 - getSeenCount(visibleCounts, code));
      if (left <= 0) continue;
      const nextSh = computeShanten([...remaining, { suit, rank, code }], melds, voidSuit).shanten;
      if (nextSh < shantenAfter) total += left;
    }
  }
  return total;
}

/**
 * AI 选择要打出的牌（返回 handTiles 中的索引）
 * @param {Array} handTiles
 * @param {Array} melds
 * @param {string|null} voidSuit
 * @param {Map<string, number>|Record<string, number>|null} [visibleCounts=null] 可选桌面可见张数，用于避开已绝张的死叫与计算有效进张
 * @param {{ remainingWall?: number, rivers?: Array, opponentMelds?: Array, opponentVoids?: Array }|null} [tableContext=null]
 */
export function chooseAiDiscard(handTiles, melds, voidSuit, visibleCounts = null, tableContext = null) {
  // 1. 血战硬规则：手上有缺门牌，必须先打缺门
  const voidIndices = [];
  for (let i = 0; i < handTiles.length; i++) {
    if (handTiles[i].suit === voidSuit) voidIndices.push(i);
  }
  if (voidIndices.length > 0) {
    const endgame = Number.isFinite(tableContext?.remainingWall) && tableContext.remainingWall < 24;
    voidIndices.sort((a, b) => {
      if (endgame) {
        const sa = scoreAiDiscardSafety(handTiles[a], visibleCounts, tableContext).safety;
        const sb = scoreAiDiscardSafety(handTiles[b], visibleCounts, tableContext).safety;
        if (sa !== sb) return sb - sa;
      }
      const distA = Math.abs(handTiles[a].rank - 5);
      const distB = Math.abs(handTiles[b].rank - 5);
      return distB - distA;
    });
    return voidIndices[0];
  }

  // 2. 无缺门：枚举打哪张后能直接听牌（优先活张叫口多、番数高，残局兼顾安全度，避开绝张死叫）
  let bestWaitIdx = -1;
  let bestWaitScore = -Infinity;
  const seenWaitCodes = new Set();
  for (let i = 0; i < handTiles.length; i++) {
    const code = handTiles[i].code;
    if (seenWaitCodes.has(code)) continue;
    seenWaitCodes.add(code);
    const remaining = handTiles.filter((_, idx) => idx !== i);
    const waits = findWaitingTiles(remaining, melds, voidSuit);
    if (waits.length > 0) {
      let waitScore = visibleCounts
        ? waits.reduce((acc, w) => {
            const left = Math.max(0, 4 - getSeenCount(visibleCounts, w.code));
            // 活张按剩余张数加权；绝张保留微弱分值以便无活叫时仍保住听牌防查叫
            return acc + (left > 0 ? left * (10 + w.multiplier) : 0.01 * w.multiplier);
          }, 0)
        : waits.reduce((acc, w) => acc + 10 + w.multiplier, 0);
      if (tableContext) {
        const sInfo = scoreAiDiscardSafety(handTiles[i], visibleCounts, tableContext);
        const safeBonus = sInfo.remainingWall < 20 || sInfo.flushThreat >= 2 ? 0.3 : 0.06;
        waitScore += sInfo.safety * safeBonus;
      }
      if (waitScore > bestWaitScore) {
        bestWaitScore = waitScore;
        bestWaitIdx = i;
      }
    }
  }
  if (bestWaitIdx !== -1) return bestWaitIdx;

  // 3. 未听牌：基于精确向听 + 有效进张 + 结构决胜 + 残局清一色/生张避炮综合选牌
  const candidates = [];
  let minSh = 99;
  const seenCodes = new Set();
  for (let i = 0; i < handTiles.length; i++) {
    const tile = handTiles[i];
    if (seenCodes.has(tile.code)) continue;
    seenCodes.add(tile.code);
    const remaining = handTiles.filter((_, idx) => idx !== i);
    const sh = computeShanten(remaining, melds, voidSuit).shanten;
    if (sh < minSh) minSh = sh;
    candidates.push({ idx: i, tile, remaining, sh });
  }

  let bestIdx = candidates[0]?.idx ?? 0;
  let bestScore = -Infinity;
  const remWall = Number.isFinite(tableContext?.remainingWall) ? tableContext.remainingWall : 40;
  const maxOppMeldsCtx = Array.isArray(tableContext?.opponentMelds)
    ? Math.max(0, ...tableContext.opponentMelds.map((m) => (Array.isArray(m) ? m.length : 0)))
    : 0;
  const safetyByCode = new Map();
  let maxFlushThreatCtx = 0;
  if (tableContext || visibleCounts) {
    for (const c of candidates) {
      const sInfo = scoreAiDiscardSafety(c.tile, visibleCounts, tableContext);
      safetyByCode.set(c.tile.code, sInfo);
      if (sInfo.flushThreat > maxFlushThreatCtx) maxFlushThreatCtx = sInfo.flushThreat;
    }
  }
  const endgameHighThreat = Boolean(tableContext) && remWall < 16 && maxOppMeldsCtx >= 2;
  const tableSafeWeight =
    maxFlushThreatCtx >= 3 && remWall < 18
      ? 1.15
      : maxFlushThreatCtx >= 2 || (remWall < 18 && maxOppMeldsCtx >= 2)
        ? 0.55
        : remWall < 24 || maxOppMeldsCtx >= 2
          ? 0.25
          : 0.06;

  for (const c of candidates) {
    if (c.sh > minSh + (endgameHighThreat ? 1 : 0)) continue;
    const ukeire =
      c.sh === minSh ? computeAiUkeire(c.remaining, melds, voidSuit, c.sh, visibleCounts) : 0;
    const structScore = scoreHandStructure(c.remaining, voidSuit);
    let score = -(c.sh - minSh) * 32 + ukeire * 2.2 + structScore * 0.22;

    const sInfo = safetyByCode.get(c.tile.code);
    if (sInfo) {
      score += sInfo.safety * tableSafeWeight;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = c.idx;
    }
  }
  return bestIdx;
}

function estimateWaitQuality(waits, handTiles, melds, visibleCounts = null) {
  if (!Array.isArray(waits) || waits.length === 0) {
    return { waitKinds: 0, liveTotal: 0, maxFan: -1 };
  }
  const ownedCounts = new Map();
  for (const t of handTiles) ownedCounts.set(t.code, (ownedCounts.get(t.code) || 0) + 1);
  for (const m of melds) {
    for (const t of m.tiles || []) ownedCounts.set(t.code, (ownedCounts.get(t.code) || 0) + 1);
  }
  let liveTotal = 0;
  let maxFan = -1;
  for (const w of waits) {
    const seen = Math.max(ownedCounts.get(w.code) || 0, getSeenCount(visibleCounts, w.code));
    liveTotal += Math.max(0, 4 - seen);
    if (w.fan > maxFan) maxFan = w.fan;
  }
  return { waitKinds: waits.length, liveTotal, maxFan };
}

/**
 * AI 决定是否碰某张别人打出的牌
 * @param {Array} handTiles
 * @param {Array} melds
 * @param {string|null} voidSuit
 * @param {object} tile
 * @param {Map<string, number>|Record<string, number>|null} [visibleCounts=null]
 */
export function shouldAiPong(handTiles, melds, voidSuit, tile, visibleCounts = null) {
  if (!tile || tile.suit === voidSuit) return false;
  // 如果手上还有 3 张及以上缺门，先不急着碰
  const voidCount = handTiles.filter((t) => t.suit === voidSuit).length;
  if (voidCount >= 3) return false;

  const sameCount = handTiles.filter((t) => t.code === tile.code).length;
  if (sameCount < 2) return false;

  // 无副露且已有 >= 5 对（七对/龙七对雏形或已听七对），不轻易碰牌毁七对
  if (melds.length === 0) {
    const codeCnt = new Map();
    for (const t of handTiles) {
      if (t.suit === voidSuit) continue;
      codeCnt.set(t.code, (codeCnt.get(t.code) || 0) + 1);
    }
    let pairCount = 0;
    for (const c of codeCnt.values()) pairCount += Math.floor(c / 2);
    if (pairCount >= 5) return false;
  }

  const beforeWaits = findWaitingTiles(handTiles, melds, voidSuit);
  const beforeQual = estimateWaitQuality(beforeWaits, handTiles, melds, visibleCounts);

  let removed = 0;
  const takenTiles = [];
  const afterPong = [];
  for (const t of handTiles) {
    if (t.code === tile.code && removed < 2) {
      removed++;
      takenTiles.push(t);
    } else {
      afterPong.push(t);
    }
  }
  const nextMelds = [...melds, { type: 'pong', tiles: [...takenTiles, tile] }];

  let bestAfterQual = { waitKinds: 0, liveTotal: 0, maxFan: -1 };
  const seenDiscard = new Set();
  for (let i = 0; i < afterPong.length; i++) {
    const code = afterPong[i].code;
    if (seenDiscard.has(code)) continue;
    seenDiscard.add(code);
    const rem = afterPong.filter((_, idx) => idx !== i);
    const waits = findWaitingTiles(rem, nextMelds, voidSuit);
    if (waits.length === 0) continue;
    const qual = estimateWaitQuality(waits, rem, nextMelds, visibleCounts);
    if (
      qual.liveTotal > bestAfterQual.liveTotal ||
      (qual.liveTotal === bestAfterQual.liveTotal && qual.maxFan > bestAfterQual.maxFan) ||
      (qual.liveTotal === bestAfterQual.liveTotal &&
        qual.maxFan === bestAfterQual.maxFan &&
        qual.waitKinds > bestAfterQual.waitKinds)
    ) {
      bestAfterQual = qual;
    }
  }

  // 若碰前已听牌，只在碰后仍有活叫且番型或听口实质变好时才碰，避免把宽听/大番拆成单吊或死叫
  if (beforeQual.waitKinds > 0) {
    if (bestAfterQual.waitKinds === 0 || bestAfterQual.liveTotal === 0) return false;
    if (bestAfterQual.maxFan > beforeQual.maxFan && bestAfterQual.liveTotal >= Math.min(2, beforeQual.liveTotal)) {
      return true;
    }
    return bestAfterQual.maxFan >= beforeQual.maxFan && bestAfterQual.liveTotal > beforeQual.liveTotal;
  }

  // 碰前未听牌：碰完能形成有活张的听牌才直接碰，避免碰进全绝张死叫
  if (bestAfterQual.waitKinds > 0) {
    return bestAfterQual.liveTotal > 0;
  }

  // 否则按手牌结构分判断（仅两张成对且不拆强联络）
  return sameCount === 2 && scoreHandStructure(afterPong, voidSuit) >= scoreHandStructure(handTiles, voidSuit) - 10;
}

/**
 * AI 决定是否明杠（点杠）别人打出的牌
 */
export function shouldAiMingKong(handTiles, melds, voidSuit, tile) {
  if (!tile || tile.suit === voidSuit) return false;

  const sameCount = handTiles.filter((t) => t.code === tile.code).length;
  if (sameCount < 3) return false;

  const currentWaits = findWaitingTiles(handTiles, melds, voidSuit);
  if (currentWaits.length === 0) return true;

  let removed = 0;
  const removedTiles = [];
  const afterKong = [];
  for (const t of handTiles) {
    if (t.code === tile.code && removed < 3) {
      removed++;
      removedTiles.push(t);
    } else {
      afterKong.push(t);
    }
  }
  const nextMelds = [...melds, { type: 'kong', tiles: [...removedTiles, tile] }];
  const afterWaits = findWaitingTiles(afterKong, nextMelds, voidSuit);
  // 4 张同牌均已入杠，牌池中不再有该牌
  const liveAfterWaits = afterWaits.filter((w) => w.code !== tile.code);

  if (currentWaits.length >= 2) {
    return liveAfterWaits.length >= currentWaits.length;
  }
  return liveAfterWaits.length >= 1;
}

function maxMeldsInSuit(arr, start = 1) {
  let i = start;
  while (i <= 9 && arr[i] === 0) i++;
  if (i > 9) return 0;

  let best = maxMeldsInSuit(arr, i + 1);
  if (arr[i] >= 3) {
    arr[i] -= 3;
    best = Math.max(best, 1 + maxMeldsInSuit(arr, i));
    arr[i] += 3;
  }
  if (i <= 7 && arr[i + 1] > 0 && arr[i + 2] > 0) {
    arr[i]--;
    arr[i + 1]--;
    arr[i + 2]--;
    best = Math.max(best, 1 + maxMeldsInSuit(arr, i));
    arr[i]++;
    arr[i + 1]++;
    arr[i + 2]++;
  }
  return best;
}

function getSuitCounts(handTiles, suit) {
  const arr = Array(10).fill(0);
  for (const t of handTiles) {
    if (t.suit === suit) arr[t.rank]++;
  }
  return arr;
}

function getBestTenpaiAfterDiscard(handTiles, melds, voidSuit) {
  let bestWaitCount = 0;
  let bestFan = -1;
  if (handTiles.length % 3 !== 2) return { bestWaitCount, bestFan };

  const seenCodes = new Set();
  for (let i = 0; i < handTiles.length; i++) {
    const code = handTiles[i].code;
    if (seenCodes.has(code)) continue;
    seenCodes.add(code);
    const rem = handTiles.filter((_, idx) => idx !== i);
    const waits = findWaitingTiles(rem, melds, voidSuit);
    if (waits.length > 0) {
      const topFan = Math.max(...waits.map((w) => w.fan));
      if (waits.length > bestWaitCount) bestWaitCount = waits.length;
      if (topFan > bestFan) bestFan = topFan;
    }
  }
  return { bestWaitCount, bestFan };
}

/**
 * AI 决定是否暗杠或补杠
 */
export function findAiSelfKong(handTiles, melds, voidSuit) {
  const { bestWaitCount: bestWaitsBefore, bestFan: bestFanBefore } = getBestTenpaiAfterDiscard(
    handTiles,
    melds,
    voidSuit,
  );

  // 1. 暗杠：手牌 4 张同牌（非缺门）
  const map = new Map();
  for (const t of handTiles) {
    if (t.suit === voidSuit) continue;
    map.set(t.code, (map.get(t.code) || 0) + 1);
  }
  let pairCount = 0;
  for (const c of map.values()) {
    pairCount += Math.floor(c / 2);
  }

  for (const [code, c] of map.entries()) {
    if (c !== 4) continue;

    const kongTiles = [];
    const handWithout4 = [];
    for (const t of handTiles) {
      if (t.code === code) kongTiles.push(t);
      else handWithout4.push(t);
    }
    const nextMelds = [...melds, { type: 'concealed_kong', tiles: kongTiles }];
    const afterWaits = findWaitingTiles(handWithout4, nextMelds, voidSuit);
    const afterBestFan = afterWaits.length > 0 ? Math.max(...afterWaits.map((w) => w.fan)) : -1;

    // 不可因暗杠把已可听牌的手牌破坏掉，或减少叫口/降低最高番数（如破坏龙七对）
    if (bestWaitsBefore > 0) {
      if (afterWaits.length < bestWaitsBefore || afterBestFan < bestFanBefore) continue;
    }

    // 无副露且已有 >= 5 对（含该四张作两对）的七对/龙七对雏形，不暗杠毁七对
    if (melds.length === 0 && pairCount >= 5 && afterWaits.length === 0) {
      continue;
    }

    // 不拆散依赖第 4 张牌组成的顺子（如 111123w -> 111w + 123w）
    const sample = kongTiles[0];
    const suitArr = getSuitCounts(handTiles, sample.suit);
    const meldsBefore = maxMeldsInSuit(suitArr);
    suitArr[sample.rank] = 0;
    const meldsAfter = 1 + maxMeldsInSuit(suitArr);
    if (meldsAfter < meldsBefore) continue;

    return { type: 'concealed', code };
  }

  // 2. 补杠：已碰牌且手里摸到第 4 张
  for (const m of melds) {
    if (m.type !== 'pong') continue;
    const code = m.tiles[0].code;
    const matchIdx = handTiles.findIndex((t) => t.code === code);
    if (matchIdx === -1) continue;
    const match = handTiles[matchIdx];
    if (match.suit === voidSuit) continue;

    const handWithout1 = handTiles.filter((_, idx) => idx !== matchIdx);
    const nextMelds = melds.map((x) =>
      x === m ? { ...x, type: 'kong', tiles: [...x.tiles, match] } : x,
    );
    const afterWaits = findWaitingTiles(handWithout1, nextMelds, voidSuit);
    const afterBestFan = afterWaits.length > 0 ? Math.max(...afterWaits.map((w) => w.fan)) : -1;

    if (bestWaitsBefore > 0) {
      if (afterWaits.length < bestWaitsBefore || afterBestFan < bestFanBefore) continue;
    }

    const suitArr = getSuitCounts(handTiles, match.suit);
    const meldsBefore = maxMeldsInSuit(suitArr);
    suitArr[match.rank]--;
    const meldsAfter = maxMeldsInSuit(suitArr);
    if (meldsAfter < meldsBefore) continue;

    return { type: 'add', code };
  }
  return null;
}

export function canAiHuOnDiscard(handTiles, melds, voidSuit, tile, ctx = {}) {
  return evaluateWin([...handTiles, tile], melds, voidSuit, ctx);
}
