/**
 * 四川麻将（血战到底）「换三张」纯规则引擎与 AI 选牌策略
 *
 * 适用阶段：发完起手牌（庄 14 张 / 闲 13 张）之后、定缺之前。
 * 座位约定（与 js/rules.js 一致，逆时针出牌顺序 0 -> 1 -> 2 -> 3）：
 *   0 = 南（你）
 *   1 = 东（下家）
 *   2 = 北（对家）
 *   3 = 西（上家）
 */

import { SUITS } from './tiles.js';

/**
 * 换三张方向元数据
 * - giveOffset：本座牌传给 (seat + giveOffset) % 4
 * - receiveOffset：本座接收来自 (seat + receiveOffset) % 4 的牌
 */
export const SWAP_DIRECTIONS = Object.freeze({
  ccw: Object.freeze({
    id: 'ccw',
    label: '逆时针换（给下家 · 收上家）',
    short: '逆时针',
    giveOffset: 1,
    receiveOffset: 3,
  }),
  cw: Object.freeze({
    id: 'cw',
    label: '顺时针换（给上家 · 收下家）',
    short: '顺时针',
    giveOffset: 3,
    receiveOffset: 1,
  }),
  across: Object.freeze({
    id: 'across',
    label: '对家互换（与对家交换）',
    short: '对家换',
    giveOffset: 2,
    receiveOffset: 2,
  }),
});

const DIRECTION_ORDER = ['ccw', 'cw', 'across'];
const VALID_SUIT_SET = new Set(SUITS);

function resolveSwapDirection(direction) {
  if (typeof direction === 'string' && Object.prototype.hasOwnProperty.call(SWAP_DIRECTIONS, direction)) {
    return SWAP_DIRECTIONS[direction];
  }
  if (
    direction &&
    typeof direction === 'object' &&
    typeof direction.id === 'string' &&
    Object.prototype.hasOwnProperty.call(SWAP_DIRECTIONS, direction.id)
  ) {
    return SWAP_DIRECTIONS[direction.id];
  }
  throw new Error(`Invalid swap direction: ${String(direction)}`);
}

/**
 * 根据两颗骰子点数确定换三张方向：
 * (Number(d1) + Number(d2)) % 3 -> 0: 'ccw', 1: 'cw', 2: 'across'
 *
 * @param {number|string} d1
 * @param {number|string} d2
 * @returns {Readonly<{ id: string, label: string, short: string, giveOffset: number, receiveOffset: number }>}
 */
export function pickSwapDirection(d1, d2) {
  const sum = Number(d1) + Number(d2);
  if (!Number.isFinite(sum)) {
    throw new Error(`Invalid dice values for pickSwapDirection: d1=${d1}, d2=${d2}`);
  }
  const mod = ((Math.trunc(sum) % 3) + 3) % 3;
  return SWAP_DIRECTIONS[DIRECTION_ORDER[mod]];
}

/**
 * 返回手牌中满足「至少 3 张」条件的可换花色列表（按 SUITS 顺序）
 *
 * @param {Array<{ id: string, suit: string, rank: number }>} handTiles
 * @returns {string[]}
 */
export function findEligibleSwapSuits(handTiles) {
  if (!Array.isArray(handTiles)) return [];
  const counts = { wan: 0, tiao: 0, tong: 0 };
  for (const tile of handTiles) {
    if (tile && VALID_SUIT_SET.has(tile.suit)) {
      counts[tile.suit]++;
    }
  }
  return SUITS.filter((suit) => counts[suit] >= 3);
}

/**
 * 校验玩家/AI 提交的换三张选牌是否合法：
 * 必须是长度为 3 的数组、包含 3 个互异且全部存在于 handTiles 中的牌 ID，且 3 张牌花色完全相同。
 *
 * @param {Array<{ id: string, suit: string, rank: number }>} handTiles
 * @param {string[]} selectedIds
 * @returns {{ valid: boolean, reason: string, suit: string|null, tiles: Array }}
 */
export function validateSwapSelection(handTiles, selectedIds) {
  if (!Array.isArray(handTiles)) {
    return { valid: false, reason: '手牌数据无效', suit: null, tiles: [] };
  }
  if (!Array.isArray(selectedIds)) {
    return { valid: false, reason: '换三张选牌列表必须是数组', suit: null, tiles: [] };
  }
  if (selectedIds.length !== 3) {
    return {
      valid: false,
      reason: `换三张必须恰好选择 3 张牌（当前已选 ${selectedIds.length} 张）`,
      suit: null,
      tiles: [],
    };
  }

  const tileById = new Map();
  for (const tile of handTiles) {
    if (tile && tile.id != null) {
      tileById.set(tile.id, tile);
    }
  }

  const seenIds = new Set();
  const tiles = [];
  for (const id of selectedIds) {
    if (id == null || seenIds.has(id)) {
      return { valid: false, reason: '换三张不能重复选择同一张牌', suit: null, tiles: [] };
    }
    const found = tileById.get(id);
    if (!found) {
      return { valid: false, reason: `所选牌（${String(id)}）不在当前手牌中`, suit: null, tiles: [] };
    }
    if (!VALID_SUIT_SET.has(found.suit)) {
      return { valid: false, reason: '所选牌花色无效', suit: null, tiles: [] };
    }
    seenIds.add(id);
    tiles.push(found);
  }

  const suit = tiles[0].suit;
  if (!tiles.every((t) => t.suit === suit)) {
    return { valid: false, reason: '换三张必须选择同一花色的 3 张牌', suit: null, tiles: [] };
  }

  return { valid: true, reason: '', suit, tiles };
}

// ---------- AI / 智能推荐换三张启发式评分 ----------

function maxMeldsInSuitCounts(counts, start = 1) {
  let i = start;
  while (i <= 9 && counts[i] === 0) i++;
  if (i > 9) return 0;

  let best = maxMeldsInSuitCounts(counts, i + 1);
  if (counts[i] >= 3) {
    counts[i] -= 3;
    best = Math.max(best, 1 + maxMeldsInSuitCounts(counts, i));
    counts[i] += 3;
  }
  if (i <= 7 && counts[i + 1] > 0 && counts[i + 2] > 0) {
    counts[i]--;
    counts[i + 1]--;
    counts[i + 2]--;
    best = Math.max(best, 1 + maxMeldsInSuitCounts(counts, i));
    counts[i]++;
    counts[i + 1]++;
    counts[i + 2]++;
  }
  return best;
}

function rankCentrality(rank) {
  if (rank >= 4 && rank <= 6) return 1.8;
  if (rank === 3 || rank === 7) return 1.4;
  if (rank === 2 || rank === 8) return 0.7;
  return 0; // 1 和 9 边张
}

/**
 * 评估单一花色内一组牌的结构强度（越高越有成牌价值）
 */
function scoreSingleSuitCounts(counts) {
  const melds = maxMeldsInSuitCounts(counts);
  let score = melds * 30;

  for (let r = 1; r <= 9; r++) {
    const c = counts[r];
    if (c === 0) continue;

    // 刻子 / 根 / 对子
    if (c >= 4) score += 28;
    else if (c === 3) score += 20;
    else if (c === 2) score += 11;

    // 相邻连张（两面中张搭子优于边张 1-2 / 8-9）
    if (r <= 8 && counts[r + 1] > 0) {
      const isEdgeConnector = r === 1 || r === 8;
      score += isEdgeConnector ? 4 : 7;
    }
    // 嵌张联系
    if (r <= 7 && counts[r + 2] > 0) {
      score += 2.5;
    }

    // 单张中张联络价值
    score += c * rankCentrality(r);
  }

  return score;
}

function buildRankCounts(suitTiles) {
  const counts = Array(10).fill(0);
  for (const t of suitTiles) {
    if (t.rank >= 1 && t.rank <= 9) {
      counts[t.rank]++;
    }
  }
  return counts;
}

function compareTileOrder(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  return String(a.id).localeCompare(String(b.id));
}

/**
 * AI / 一键「智能推荐换3张」纯启发式选牌：
 * 1. 在所有满足 >= 3 张的花色中，优先选择张数最少的花色（3~4 张短门换走后极易自然成缺门）；
 *    若张数相同，按花色结构分最弱者优先（对子、刻子、顺子/搭子越少越适合换出）。
 * 2. 在选定花色内枚举 3 张组合，优先保留成面子、对子、中张连张，
 *    优先换出孤张边牌（1/9）与孤立散张，最后才拆对子/刻子。
 *
 * @param {Array<{ id: string, suit: string, rank: number }>} handTiles
 * @returns {{ suit: string, tileIds: string[], tiles: Array }}
 */
export function chooseAiSwapThree(handTiles) {
  const eligibleSuits = findEligibleSwapSuits(handTiles);
  if (eligibleSuits.length === 0) {
    throw new Error('手牌中没有任何花色达到 3 张，无法执行换三张');
  }

  // 1. 选目标花色：先比张数最少，再比结构最弱
  let chosenSuit = eligibleSuits[0];
  let chosenSuitTiles = [];
  let bestCount = Infinity;
  let bestStructure = Infinity;

  for (const suit of eligibleSuits) {
    const suitTiles = handTiles.filter((t) => t.suit === suit).sort(compareTileOrder);
    const count = suitTiles.length;
    const structure = scoreSingleSuitCounts(buildRankCounts(suitTiles));
    if (count < bestCount || (count === bestCount && structure < bestStructure)) {
      bestCount = count;
      bestStructure = structure;
      chosenSuit = suit;
      chosenSuitTiles = suitTiles;
    }
  }

  // 2. 若恰好 3 张，直接全选
  if (chosenSuitTiles.length === 3) {
    return {
      suit: chosenSuit,
      tileIds: chosenSuitTiles.map((t) => t.id),
      tiles: chosenSuitTiles.slice(),
    };
  }

  // 3. >= 4 张：枚举所有 3 张组合（按点数三元组去重，保证高效与确定性）
  const totalCounts = buildRankCounts(chosenSuitTiles);
  const keptCounts = totalCounts.slice();
  const givenCounts = Array(10).fill(0);
  const seenTriples = new Set();

  let bestCombo = null;
  let bestObjective = -Infinity;
  let bestEdgeBias = -Infinity;

  const n = chosenSuitTiles.length;
  for (let i = 0; i < n - 2; i++) {
    const t1 = chosenSuitTiles[i];
    for (let j = i + 1; j < n - 1; j++) {
      const t2 = chosenSuitTiles[j];
      for (let k = j + 1; k < n; k++) {
        const t3 = chosenSuitTiles[k];
        const tripleKey = `${t1.rank}-${t2.rank}-${t3.rank}`;
        if (seenTriples.has(tripleKey)) continue;
        seenTriples.add(tripleKey);

        keptCounts[t1.rank]--;
        keptCounts[t2.rank]--;
        keptCounts[t3.rank]--;
        givenCounts[t1.rank]++;
        givenCounts[t2.rank]++;
        givenCounts[t3.rank]++;

        const keptScore = scoreSingleSuitCounts(keptCounts);
        const givenScore = scoreSingleSuitCounts(givenCounts);
        // 主目标：最大化己方剩余结构；次目标：尽量不把成搭/对子/顺子白送给对手
        const objective = keptScore - 0.1 * givenScore;
        // 同分偏好：优先送出远离中张 5 的边张（1/9 > 2/8 > ...）
        const edgeBias = Math.abs(t1.rank - 5) + Math.abs(t2.rank - 5) + Math.abs(t3.rank - 5);

        const isBetter =
          objective > bestObjective + 1e-9 ||
          (Math.abs(objective - bestObjective) <= 1e-9 && edgeBias > bestEdgeBias);

        if (isBetter) {
          bestObjective = objective;
          bestEdgeBias = edgeBias;
          bestCombo = [t1, t2, t3];
        }

        keptCounts[t1.rank]++;
        keptCounts[t2.rank]++;
        keptCounts[t3.rank]++;
        givenCounts[t1.rank]--;
        givenCounts[t2.rank]--;
        givenCounts[t3.rank]--;
      }
    }
  }

  return {
    suit: chosenSuit,
    tileIds: bestCombo.map((t) => t.id),
    tiles: bestCombo.slice(),
  };
}

function findBestThreeInSuit(suitTiles) {
  const sorted = suitTiles.slice().sort(compareTileOrder);
  if (sorted.length === 3) {
    return { tiles: sorted, tileIds: sorted.map((t) => t.id) };
  }
  const totalCounts = buildRankCounts(sorted);
  const keptCounts = totalCounts.slice();
  const givenCounts = Array(10).fill(0);
  const seenTriples = new Set();

  let bestCombo = sorted.slice(0, 3);
  let bestObjective = -Infinity;
  let bestEdgeBias = -Infinity;

  const n = sorted.length;
  for (let i = 0; i < n - 2; i++) {
    const t1 = sorted[i];
    for (let j = i + 1; j < n - 1; j++) {
      const t2 = sorted[j];
      for (let k = j + 1; k < n; k++) {
        const t3 = sorted[k];
        const tripleKey = `${t1.rank}-${t2.rank}-${t3.rank}`;
        if (seenTriples.has(tripleKey)) continue;
        seenTriples.add(tripleKey);

        keptCounts[t1.rank]--;
        keptCounts[t2.rank]--;
        keptCounts[t3.rank]--;
        givenCounts[t1.rank]++;
        givenCounts[t2.rank]++;
        givenCounts[t3.rank]++;

        const keptScore = scoreSingleSuitCounts(keptCounts);
        const givenScore = scoreSingleSuitCounts(givenCounts);
        const objective = keptScore - 0.1 * givenScore;
        const edgeBias = Math.abs(t1.rank - 5) + Math.abs(t2.rank - 5) + Math.abs(t3.rank - 5);

        if (
          objective > bestObjective + 1e-9 ||
          (Math.abs(objective - bestObjective) <= 1e-9 && edgeBias > bestEdgeBias)
        ) {
          bestObjective = objective;
          bestEdgeBias = edgeBias;
          bestCombo = [t1, t2, t3];
        }

        keptCounts[t1.rank]++;
        keptCounts[t2.rank]++;
        keptCounts[t3.rank]++;
        givenCounts[t1.rank]--;
        givenCounts[t2.rank]--;
        givenCounts[t3.rank]--;
      }
    }
  }
  return { tiles: bestCombo.slice(), tileIds: bestCombo.map((t) => t.id) };
}

/**
 * 评估手牌中某组同花色 3 张换牌方案的战略分值（用于换三张评测与复盘对比）
 */
export function scoreSwapCombo(handTiles, selectedIds) {
  const check = validateSwapSelection(handTiles, selectedIds);
  if (!check.valid) return null;
  const suit = check.suit;
  const suitTiles = handTiles.filter((t) => t.suit === suit);
  const selectedSet = new Set(selectedIds);
  const keptTiles = suitTiles.filter((t) => !selectedSet.has(t.id));

  const beforeCounts = buildRankCounts(suitTiles);
  const keptCounts = buildRankCounts(keptTiles);
  const givenCounts = buildRankCounts(check.tiles);

  const meldsBefore = maxMeldsInSuitCounts(beforeCounts.slice());
  const meldsKept = maxMeldsInSuitCounts(keptCounts.slice());
  const breaksMeld = meldsKept < meldsBefore;

  const suitBefore = scoreSingleSuitCounts(beforeCounts);
  const suitKept = scoreSingleSuitCounts(keptCounts);
  const givenScore = scoreSingleSuitCounts(givenCounts);
  const structLoss = Math.max(0, suitBefore - suitKept);

  const suitCount = suitTiles.length;
  const remCount = keptTiles.length;
  const shortBonus =
    remCount === 0
      ? 42
      : remCount === 1
        ? 24
        : remCount === 2
          ? 10
          : Math.max(-8, 4 - (remCount - 2) * 3);

  const lossWeight = remCount === 0 ? 0.45 : 1.05;
  const edgeBias = check.tiles.reduce((acc, t) => acc + Math.abs(t.rank - 5), 0);
  const rawValue = shortBonus - structLoss * lossWeight - givenScore * 0.35 + edgeBias * 0.4;

  const sortedTiles = check.tiles.slice().sort(compareTileOrder);
  return {
    suit,
    suitCount,
    remCount,
    tileIds: sortedTiles.map((t) => t.id),
    tiles: sortedTiles,
    breaksMeld,
    structLoss: Number(structLoss.toFixed(1)),
    givenScore: Number(givenScore.toFixed(1)),
    rawValue: Number(rawValue.toFixed(2)),
  };
}

/**
 * 枚举每门满足 >= 3 张的可换花色及其门内最优 3 张换牌方案（按战略分降序）
 */
export function evaluateSwapSuitChoices(handTiles) {
  const eligible = findEligibleSwapSuits(handTiles);
  const results = [];
  for (const suit of eligible) {
    const suitTiles = handTiles.filter((t) => t.suit === suit);
    const best = findBestThreeInSuit(suitTiles);
    const scored = scoreSwapCombo(handTiles, best.tileIds);
    if (scored) results.push(scored);
  }
  results.sort((a, b) => b.rawValue - a.rawValue);
  return results;
}

/**
 * 原子执行四家「换三张」：
 * 校验四家各自选牌合法后，按指定方向同时移除各家送出的 3 张牌，
 * 并将来自 fromSeat = (seat + dir.receiveOffset) % 4 的 3 张牌加入本家手牌。
 * 保证不修改任何输入数组，每家手牌张数与全局 53 张牌 ID 严格守恒。
 *
 * @param {Array<Array>} hands 四家手牌数组（长度 4）
 * @param {Array<string[]>} selectionsBySeat 四家所选 3 张牌 ID 数组（长度 4）
 * @param {'ccw'|'cw'|'across'|{ id: string }} direction 换牌方向
 * @returns {{ direction: object, nextHands: Array<Array>, givenBySeat: Array<Array>, receivedBySeat: Array<Array> }}
 */
export function executeSwapThree(hands, selectionsBySeat, direction) {
  const dir = resolveSwapDirection(direction);

  if (!Array.isArray(hands) || hands.length !== 4) {
    throw new Error(`executeSwapThree requires hands for 4 seats, got ${Array.isArray(hands) ? hands.length : typeof hands}`);
  }
  if (!Array.isArray(selectionsBySeat) || selectionsBySeat.length !== 4) {
    throw new Error(
      `executeSwapThree requires selectionsBySeat for 4 seats, got ${Array.isArray(selectionsBySeat) ? selectionsBySeat.length : typeof selectionsBySeat}`,
    );
  }

  const givenBySeat = [];
  const givenIdSets = [];

  for (let seat = 0; seat < 4; seat++) {
    const check = validateSwapSelection(hands[seat], selectionsBySeat[seat]);
    if (!check.valid) {
      throw new Error(`Seat ${seat} invalid swap selection: ${check.reason}`);
    }
    givenBySeat.push(check.tiles.slice());
    givenIdSets.push(new Set(selectionsBySeat[seat]));
  }

  const receivedBySeat = [];
  const nextHands = [];

  for (let seat = 0; seat < 4; seat++) {
    const fromSeat = (seat + dir.receiveOffset) % 4;
    const incoming = givenBySeat[fromSeat].slice();
    const removedSet = givenIdSets[seat];
    const remaining = hands[seat].filter((t) => !removedSet.has(t.id));

    receivedBySeat.push(incoming);
    nextHands.push([...remaining, ...incoming]);
  }

  return {
    direction: dir,
    nextHands,
    givenBySeat,
    receivedBySeat,
  };
}
