/**
 * 四川麻将（血战到底）纯规则引擎
 * 包含：
 * 1. 掷骰逆时针开门方位计算（支持任意庄家座位）
 * 2. 四面 54 墩（108 张）真实牌墙建模、顺时针数墩留墩、跨墙顺延、头端抓牌、尾端杠补
 * 3. 逐轮手抓发牌队列（4-4-4-1 + 庄家跳牌）
 * 4. 血战到底完整胡牌判定（平胡/七对/龙七对/对对胡/清一色/金钩钓/杠上花等）、听牌（查叫）、花猪判定
 * 5. 「牌感」手动理牌整洁度与速度评分
 */

import { SUITS, parseTileCode, tileCode } from './tiles.js';

/**
 * 座位顺序（逆时针）：
 * 0 = 南（自己 / 屏幕下方）
 * 1 = 东（下家 / 屏幕右侧）
 * 2 = 北（对家 / 屏幕上方）
 * 3 = 西（上家 / 屏幕左侧）
 */
export const SEATS = [
  { index: 0, wind: '南', label: '自己（南）', short: '南家', wallName: '南墙（面前）', stacks: 14 },
  { index: 1, wind: '东', label: '下家（东）', short: '东家', wallName: '东墙（右侧）', stacks: 13 },
  { index: 2, wind: '北', label: '对家（北）', short: '北家', wallName: '北墙（对面）', stacks: 14 },
  { index: 3, wind: '西', label: '上家（西）', short: '西家', wallName: '西墙（左侧）', stacks: 13 },
];

export const TOTAL_STACKS = SEATS.reduce((sum, s) => sum + s.stacks, 0); // 54 墩 = 108 张

/**
 * 计算掷骰后的开门牌墙（从庄家算 1，逆时针数到 d1 + d2）
 * @param {number} dealerSeat 庄家座位 0..3
 * @param {number} d1 骰子1 (1..6)
 * @param {number} d2 骰子2 (1..6)
 */
export function computeOpeningWall(dealerSeat, d1, d2) {
  const sum = d1 + d2;
  const wallSeat = (dealerSeat + ((sum - 1) % 4)) % 4;
  const steps = [];
  for (let i = 1; i <= sum; i++) {
    steps.push({
      count: i,
      seat: (dealerSeat + ((i - 1) % 4)) % 4,
    });
  }
  return {
    dealerSeat,
    d1,
    d2,
    sum,
    minDie: Math.min(d1, d2),
    wallSeat,
    steps,
  };
}

/**
 * 构建顺时针连续的 54 墩牌墙（索引 0..53）。
 *
 * 物理方向约定（和线下俯视麻将桌完全一致）：
 * - 每面墙从「该面玩家视角的最右侧」开始向左侧排列（即整体围绕桌心顺时针方向前进）。
 * - 牌墙顺时针环序：南墙(0) -> 西墙(3) -> 北墙(2) -> 东墙(1) -> 回到南墙(0)。
 *   * 南墙（底边）：从右到左（右端是本墙第 1 墩，留墩从右往左数）
 *   * 西墙（左边）：从下到上（底端是本墙第 1 墩）
 *   * 北墙（顶边）：从左到右（左端是本墙第 1 墩）
 *   * 东墙（右边）：从上到下（顶端是本墙第 1 墩）
 * - 每墩有 top（上层先抓）与 bottom（下层后抓）两张牌。
 */
export const CLOCKWISE_WALL_ORDER = [0, 3, 2, 1];

export function buildWallStacks(shuffledDeck) {
  if (shuffledDeck.length !== 108) {
    throw new Error(`Expected 108 tiles for Sichuan mahjong, got ${shuffledDeck.length}`);
  }
  const stacks = [];
  let cursor = 0;
  let globalIndex = 0;

  for (const wallSeat of CLOCKWISE_WALL_ORDER) {
    const count = SEATS[wallSeat].stacks;
    for (let posInWall = 0; posInWall < count; posInWall++) {
      stacks.push({
        globalIndex,
        wallSeat,
        posInWall, // 0 = 该墙右侧起第1墩，向顺时针递增
        top: shuffledDeck[cursor++],
        bottom: shuffledDeck[cursor++],
        topTaken: false,
        bottomTaken: false,
      });
      globalIndex++;
    }
  }
  return stacks;
}

/**
 * 计算开门后的「起抓墩」位置：
 * 在开门墙（wallSeat）从右往左留出 leaveCount 墩，顺时针下一墩即为第 1 个起抓墩！
 * @param {Array} stacks buildWallStacks 生成的 54 墩数组
 * @param {number} wallSeat 开门墙座位 0..3
 * @param {number} d1 骰子1
 * @param {number} d2 骰子2
 * @param {'sum'|'min'} countRule 数墩规则：'sum'（两骰之和留墩）或 'min'（较小点数留墩）
 */
export function computeBreakPoint(stacks, wallSeat, d1, d2, countRule = 'sum') {
  const leaveCount = countRule === 'min' ? Math.min(d1, d2) : d1 + d2;
  const wallStartGlobal = stacks.findIndex((s) => s.wallSeat === wallSeat);
  const startGlobalIndex = (wallStartGlobal + leaveCount) % TOTAL_STACKS;
  const tailGlobalIndex = (startGlobalIndex - 1 + TOTAL_STACKS) % TOTAL_STACKS;
  const startStack = stacks[startGlobalIndex];
  const tailStack = stacks[tailGlobalIndex];

  const skippedIndices = [];
  for (let i = 0; i < leaveCount; i++) {
    skippedIndices.push((wallStartGlobal + i) % TOTAL_STACKS);
  }

  return {
    wallSeat,
    countRule,
    leaveCount,
    wallStartGlobal,
    startGlobalIndex,
    tailGlobalIndex,
    startStack,
    tailStack,
    skippedIndices,
  };
}

/**
 * 创建可逐墩抓牌与摸牌的牌墙游标管理器
 * - 正常抓牌/摸牌：从 startGlobalIndex 沿顺时针递增，每墩先拿 top 再拿 bottom
 * - 庄家跳牌：开局第 4 轮庄家连抓 2 张（当前头墩 top + 隔一墩后的 top，经典「跳牌」）
 * - 杠后补牌（岭上牌）：从 tailGlobalIndex 沿逆时针递减，每墩先拿 top 再拿 bottom
 */
export function createWallState(stacks, startGlobalIndex) {
  // 生成从起抓口开始的顺时针 54 墩索引序列
  const headOrder = [];
  for (let i = 0; i < TOTAL_STACKS; i++) {
    headOrder.push((startGlobalIndex + i) % TOTAL_STACKS);
  }

  return {
    stacks,
    startGlobalIndex,
    headOrder,
    // 顺时针前端已推进的指针（以单张槽位计，但支持跳牌空洞跳过）
    headCursor: 0,
    // 尾端杠牌补牌指针（从最后1墩逆向往前）
    tailCursor: TOTAL_STACKS - 1,
    totalDrawn: 0,
  };
}

export function getRemainingWallCount(wallState) {
  let count = 0;
  for (const s of wallState.stacks) {
    if (!s.topTaken) count++;
    if (!s.bottomTaken) count++;
  }
  return count;
}

/**
 * 查看下一次常规从头端抓 N 张涉及哪些墩（用于牌墙前端高亮与玩家点击验证）
 */
export function peekNextHeadStacks(wallState, count = 4) {
  const involved = [];
  const slots = [];
  for (let idx = 0; idx < wallState.headOrder.length && slots.length < count; idx++) {
    const stack = wallState.stacks[wallState.headOrder[idx]];
    if (!stack.topTaken) {
      slots.push({ stack, layer: 'top' });
      if (!involved.includes(stack.globalIndex)) involved.push(stack.globalIndex);
      if (slots.length >= count) break;
    }
    if (!stack.bottomTaken) {
      slots.push({ stack, layer: 'bottom' });
      if (!involved.includes(stack.globalIndex)) involved.push(stack.globalIndex);
    }
  }
  return { stackIndices: involved, slots };
}

/**
 * 预览庄家第 4 轮「跳牌」：拿当前最前端未取的 top + 跳过紧邻的一墩拿下一墩的 top
 */
export function peekDealerJumpDraw(wallState) {
  // 找到当前最前端还有 top 未取的墩
  let firstIdxInOrder = -1;
  for (let i = 0; i < wallState.headOrder.length; i++) {
    const s = wallState.stacks[wallState.headOrder[i]];
    if (!s.topTaken) {
      firstIdxInOrder = i;
      break;
    }
  }
  if (firstIdxInOrder === -1) return peekNextHeadStacks(wallState, 2);

  const firstStack = wallState.stacks[wallState.headOrder[firstIdxInOrder]];
  const jumpIdxInOrder = Math.min(firstIdxInOrder + 2, wallState.headOrder.length - 1);
  const jumpStack = wallState.stacks[wallState.headOrder[jumpIdxInOrder]];

  const slots = [{ stack: firstStack, layer: 'top' }];
  const stackIndices = [firstStack.globalIndex];
  if (!jumpStack.topTaken && jumpStack !== firstStack) {
    slots.push({ stack: jumpStack, layer: 'top' });
    stackIndices.push(jumpStack.globalIndex);
  } else {
    // 兜底：若跳位已被拿，顺序取下一张
    const fallback = peekNextHeadStacks(wallState, 2);
    return fallback;
  }
  return { stackIndices, slots };
}

/**
 * 预览杠后岭上补牌（从牌墙尾端逆时针取 1 张：先上层后下层）
 */
export function peekNextTailDraw(wallState) {
  for (let idx = wallState.headOrder.length - 1; idx >= 0; idx--) {
    const stack = wallState.stacks[wallState.headOrder[idx]];
    if (!stack.topTaken) {
      return { stackIndices: [stack.globalIndex], slots: [{ stack, layer: 'top' }] };
    }
    if (!stack.bottomTaken) {
      return { stackIndices: [stack.globalIndex], slots: [{ stack, layer: 'bottom' }] };
    }
  }
  return { stackIndices: [], slots: [] };
}

/**
 * 执行按 slots 从牌墙拿牌并返回牌数组
 */
export function takeSlotsFromWall(wallState, slots) {
  const taken = [];
  for (const { stack, layer } of slots) {
    if (layer === 'top' && !stack.topTaken) {
      stack.topTaken = true;
      taken.push(stack.top);
      wallState.totalDrawn++;
    } else if (layer === 'bottom' && !stack.bottomTaken) {
      stack.bottomTaken = true;
      taken.push(stack.bottom);
      wallState.totalDrawn++;
    }
  }
  return taken;
}

export function drawFromHead(wallState, count = 1) {
  const { slots } = peekNextHeadStacks(wallState, count);
  return takeSlotsFromWall(wallState, slots);
}

export function drawDealerJump(wallState) {
  const { slots } = peekDealerJumpDraw(wallState);
  return takeSlotsFromWall(wallState, slots);
}

export function drawFromTail(wallState) {
  const { slots } = peekNextTailDraw(wallState);
  return takeSlotsFromWall(wallState, slots);
}

/**
 * 构建开局逐轮抓牌计划（逆时针从庄家起：3 轮各 4 张 + 第 4 轮庄家跳牌 2 张、三闲家各 1 张）
 * 共 16 步，发完 53 张（庄 14 张，三闲各 13 张），剩余 55 张在牌墙。
 */
export function createDealingSchedule(dealerSeat) {
  const order = [0, 1, 2, 3].map((offset) => (dealerSeat + offset) % 4);
  const steps = [];
  // 3 轮，每人每次抓 2 墩（4 张）
  for (let round = 1; round <= 3; round++) {
    for (const seat of order) {
      steps.push({ round, seat, count: 4, isJump: false });
    }
  }
  // 第 4 轮：庄家跳牌抓 2 张，其余三家各抓 1 张
  steps.push({ round: 4, seat: order[0], count: 2, isJump: true });
  for (let i = 1; i < 4; i++) {
    steps.push({ round: 4, seat: order[i], count: 1, isJump: false });
  }
  return steps;
}

// ---------- 四川血战到底：胡牌、听牌、番型与结算 ----------

function buildCounts(tiles) {
  const counts = { wan: Array(10).fill(0), tiao: Array(10).fill(0), tong: Array(10).fill(0) };
  for (const t of tiles) {
    const suit = typeof t === 'string' ? parseTileCode(t).suit : t.suit;
    const rank = typeof t === 'string' ? parseTileCode(t).rank : t.rank;
    counts[suit][rank]++;
  }
  return counts;
}

function canFormMeldsInSuit(arr) {
  // 找第一张剩余牌
  let i = 1;
  while (i <= 9 && arr[i] === 0) i++;
  if (i > 9) return true;

  // 尝试刻子
  if (arr[i] >= 3) {
    arr[i] -= 3;
    if (canFormMeldsInSuit(arr)) {
      arr[i] += 3;
      return true;
    }
    arr[i] += 3;
  }
  // 尝试顺子
  if (i <= 7 && arr[i + 1] > 0 && arr[i + 2] > 0) {
    arr[i]--;
    arr[i + 1]--;
    arr[i + 2]--;
    if (canFormMeldsInSuit(arr)) {
      arr[i]++;
      arr[i + 1]++;
      arr[i + 2]++;
      return true;
    }
    arr[i]++;
    arr[i + 1]++;
    arr[i + 2]++;
  }
  return false;
}

function isStandardWin(counts) {
  for (const suit of SUITS) {
    for (let r = 1; r <= 9; r++) {
      if (counts[suit][r] >= 2) {
        counts[suit][r] -= 2;
        const ok = SUITS.every((s) => canFormMeldsInSuit(counts[s]));
        counts[suit][r] += 2;
        if (ok) return true;
      }
    }
  }
  return false;
}

function isAllPungsStandard(counts) {
  let pairFound = false;
  for (const suit of SUITS) {
    for (let r = 1; r <= 9; r++) {
      const c = counts[suit][r];
      if (c === 0 || c === 3) continue;
      if (c === 2 && !pairFound) {
        pairFound = true;
        continue;
      }
      return false;
    }
  }
  return pairFound;
}

function checkSevenPairs(counts, handLength) {
  if (handLength !== 14) return { isSevenPairs: false, dragonCount: 0 };
  let pairs = 0;
  let dragons = 0;
  for (const suit of SUITS) {
    for (let r = 1; r <= 9; r++) {
      const c = counts[suit][r];
      if (c === 0) continue;
      if (c === 2) pairs += 1;
      else if (c === 4) {
        pairs += 2;
        dragons += 1;
      } else {
        return { isSevenPairs: false, dragonCount: 0 };
      }
    }
  }
  return { isSevenPairs: pairs === 7, dragonCount: dragons };
}

/**
 * 统计玩家是否有定缺花色（血战到底硬性要求：有缺门牌不能胡）
 */
export function hasVoidSuit(handTiles, melds, voidSuit) {
  if (!voidSuit) return false;
  if (handTiles.some((t) => t.suit === voidSuit)) return true;
  for (const m of melds) {
    if (m.tiles.some((t) => t.suit === voidSuit)) return true;
  }
  return false;
}

/**
 * 判定一组手牌（含刚摸/点炮牌，共 2/5/8/11/14 张）+ 明暗副露是否满足四川血战胡牌，并返回番型和总番数
 */
export function evaluateWin(handTiles, melds = [], voidSuit = null, context = {}) {
  if (handTiles.length % 3 !== 2) return null;
  if (hasVoidSuit(handTiles, melds, voidSuit)) return null;

  const counts = buildCounts(handTiles);
  const { isSevenPairs, dragonCount } = checkSevenPairs(counts, handTiles.length);
  const stdWin = isStandardWin(counts);
  if (!stdWin && !isSevenPairs) return null;

  const allTiles = [...handTiles, ...melds.flatMap((m) => m.tiles)];
  const suitsUsed = new Set(allTiles.map((t) => t.suit));
  const isQingYiSe = suitsUsed.size === 1;
  const isDuiDuiHu = stdWin && !isSevenPairs && isAllPungsStandard(counts);
  const isJinGouDiao = stdWin && handTiles.length === 2;

  // 计算“根”（手牌 + 副露中 4 张相同的牌数；并拦截不可能的第 5 张同牌胡牌）
  const totalByCode = new Map();
  for (const t of allTiles) {
    const next = (totalByCode.get(t.code) || 0) + 1;
    if (next > 4) return null;
    totalByCode.set(t.code, next);
  }
  let genCount = 0;
  for (const c of totalByCode.values()) {
    if (c === 4) genCount++;
  }

  const patterns = [];
  let fan = 0;

  if (isSevenPairs) {
    if (dragonCount > 0) {
      patterns.push(dragonCount >= 3 ? '三龙七对' : dragonCount === 2 ? '双龙七对' : '龙七对');
      fan += 2 + dragonCount; // 七对(2) + 龙(每龙+1)
      genCount = Math.max(0, genCount - dragonCount);
    } else {
      patterns.push('暗七对');
      fan += 2;
    }
  } else if (isJinGouDiao) {
    patterns.push('金钩钓');
    fan += 2;
  } else if (isDuiDuiHu) {
    patterns.push('对对胡');
    fan += 1;
  }

  if (isQingYiSe) {
    patterns.push('清一色');
    fan += 2;
  }

  if (patterns.length === 0) {
    patterns.push('平胡');
  }

  if (genCount > 0) {
    patterns.push(`${genCount}根`);
    fan += genCount;
  }

  if (context.isGangShangHua) {
    patterns.push('杠上开花');
    fan += 1;
  }
  if (context.isGangShangPao) {
    patterns.push('杠上炮');
    fan += 1;
  }
  if (context.isQiangGang) {
    patterns.push('抢杠胡');
    fan += 1;
  }
  if (context.isZimo) {
    patterns.push('自摸');
    // 血战常见“自摸加底/加番”，这里按自摸 +1 番
    fan += 1;
  }

  const cappedFan = Math.min(fan, 5); // 血战常见 4-5 番封顶（这里设 5 番 32 倍封顶）
  const multiplier = Math.pow(2, cappedFan);

  return {
    canWin: true,
    fan: cappedFan,
    rawFan: fan,
    multiplier,
    patterns,
  };
}

/**
 * 查叫（听牌分析）：输入 1/4/7/10/13 张手牌，返回所有能胡的牌及其最大番型
 */
export function findWaitingTiles(handTiles, melds = [], voidSuit = null) {
  if (handTiles.length % 3 !== 1) return [];
  if (hasVoidSuit(handTiles, melds, voidSuit)) return [];

  const ownedCounts = new Map();
  for (const t of handTiles) {
    ownedCounts.set(t.code, (ownedCounts.get(t.code) || 0) + 1);
  }
  for (const m of melds) {
    for (const t of m.tiles) {
      ownedCounts.set(t.code, (ownedCounts.get(t.code) || 0) + 1);
    }
  }

  const waits = [];
  for (const suit of SUITS) {
    if (suit === voidSuit) continue;
    for (let rank = 1; rank <= 9; rank++) {
      const code = tileCode(suit, rank);
      if ((ownedCounts.get(code) || 0) >= 4) continue;
      const candidate = { suit, rank, code };
      const res = evaluateWin([...handTiles, candidate], melds, voidSuit, {});
      if (res) {
        waits.push({
          suit,
          rank,
          code: candidate.code,
          fan: res.fan,
          multiplier: res.multiplier,
          patterns: res.patterns,
        });
      }
    }
  }
  return waits;
}

/**
 * 牌感体检：评估玩家“手动理牌”的整齐度（0-100 分）
 * 衡量维度：
 * 1. 同花色是否聚合（花色切换次数越少越整齐，3 门最多切 2 次）
 * 2. 同花色内部是否基本有序（支持升序或降序，兼容个人理牌习惯！）
 * 3. 若已定缺，是否把缺门集中放在一侧（左端或右端）方便出牌
 */
export function evaluateHandTidiness(handTiles, voidSuit = null) {
  if (handTiles.length <= 1) return { score: 100, suitRuns: 1, inOrderRatio: 1, voidGrouped: true };

  // 1. 花色分段数
  let runs = 1;
  const seenSuits = new Set([handTiles[0].suit]);
  for (let i = 1; i < handTiles.length; i++) {
    seenSuits.add(handTiles[i].suit);
    if (handTiles[i].suit !== handTiles[i - 1].suit) runs++;
  }
  const idealRuns = seenSuits.size;
  const extraSplits = Math.max(0, runs - idealRuns);
  const groupScore = Math.max(0, 50 - extraSplits * 12);

  // 2. 花色内单调性（允许玩家按升序或降序摆牌，取较佳者）
  let monoTotal = 0;
  let monoGood = 0;
  for (const suit of seenSuits) {
    const ranks = handTiles.filter((t) => t.suit === suit).map((t) => t.rank);
    if (ranks.length <= 1) continue;
    let asc = 0;
    let desc = 0;
    for (let i = 1; i < ranks.length; i++) {
      if (ranks[i] >= ranks[i - 1]) asc++;
      if (ranks[i] <= ranks[i - 1]) desc++;
    }
    monoTotal += ranks.length - 1;
    monoGood += Math.max(asc, desc);
  }
  const inOrderRatio = monoTotal === 0 ? 1 : monoGood / monoTotal;
  const orderScore = Math.round(inOrderRatio * 40);

  // 3. 缺门聚合加分（若已定缺且手里还有缺门牌，放在一侧加 10 分）
  let voidGrouped = true;
  let voidScore = 10;
  if (voidSuit) {
    const voidIndices = handTiles
      .map((t, idx) => (t.suit === voidSuit ? idx : -1))
      .filter((idx) => idx >= 0);
    if (voidIndices.length > 0) {
      const contiguous = voidIndices[voidIndices.length - 1] - voidIndices[0] + 1 === voidIndices.length;
      const onEdge = voidIndices[0] === 0 || voidIndices[voidIndices.length - 1] === handTiles.length - 1;
      voidGrouped = contiguous && onEdge;
      voidScore = voidGrouped ? 10 : contiguous ? 6 : 0;
    }
  }

  return {
    score: Math.min(100, groupScore + orderScore + voidScore),
    suitRuns: runs,
    idealRuns,
    inOrderRatio,
    voidGrouped,
  };
}

// ---------- 状态克隆与信息集（可见/未知牌池）辅助函数 ----------

/**
 * 浅克隆单张牌对象
 */
export function cloneTile(t) {
  return t ? { ...t } : t;
}

/**
 * 深克隆全部 54 墩牌墙数组
 */
export function cloneWallStacks(stacks) {
  return stacks.map((s) => ({
    globalIndex: s.globalIndex,
    wallSeat: s.wallSeat,
    posInWall: s.posInWall,
    top: cloneTile(s.top),
    bottom: cloneTile(s.bottom),
    topTaken: Boolean(s.topTaken),
    bottomTaken: Boolean(s.bottomTaken),
  }));
}

/**
 * 深克隆牌墙游标状态（包含 stacks 与 headOrder 副本）
 */
export function cloneWallState(wallState) {
  if (!wallState) return null;
  return {
    ...wallState,
    stacks: cloneWallStacks(wallState.stacks),
    headOrder: wallState.headOrder.slice(),
  };
}

/**
 * 统计指定视角（viewerSeat）可见的各牌面张数：
 * - 包含：viewerSeat 的手牌、四家牌河、四家全部明副露、以及 viewerSeat 自己的暗杠
 * - 不包含：其他三家暗手牌、其他三家的暗杠
 * @returns {Map<string, number>}
 */
export function getVisibleTileCounts(hands, melds, rivers, viewerSeat = 0) {
  const counts = new Map();
  const bump = (t) => {
    if (!t) return;
    const code = typeof t === 'string' ? t : t.code;
    if (!code) return;
    counts.set(code, (counts.get(code) || 0) + 1);
  };

  if (Array.isArray(hands) && Array.isArray(hands[viewerSeat])) {
    for (const t of hands[viewerSeat]) bump(t);
  }

  if (Array.isArray(rivers)) {
    for (const river of rivers) {
      if (!Array.isArray(river)) continue;
      for (const t of river) bump(t);
    }
  }

  if (Array.isArray(melds)) {
    for (let s = 0; s < melds.length; s++) {
      const seatMelds = melds[s];
      if (!Array.isArray(seatMelds)) continue;
      for (const m of seatMelds) {
        if (!m || !Array.isArray(m.tiles)) continue;
        if (m.type === 'concealed_kong' && s !== viewerSeat) continue;
        for (const t of m.tiles) bump(t);
      }
    }
  }

  return counts;
}

/**
 * 收集指定视角（viewerSeat）下可用于蒙特卡洛重采样的未知牌池：
 * - 包含：除 viewerSeat 外的其余三家当前手牌 + 牌墙中全部未抓的 top/bottom 牌
 * - 返回全部克隆后的牌对象数组（不影响原状态）
 */
export function collectUnseenTiles(hands, wallState, viewerSeat = 0) {
  const pool = [];
  if (Array.isArray(hands)) {
    for (let s = 0; s < hands.length; s++) {
      if (s === viewerSeat) continue;
      const hand = hands[s];
      if (!Array.isArray(hand)) continue;
      for (const t of hand) {
        if (t) pool.push(cloneTile(t));
      }
    }
  }
  if (wallState && Array.isArray(wallState.stacks)) {
    for (const stack of wallState.stacks) {
      if (!stack.topTaken && stack.top) {
        pool.push(cloneTile(stack.top));
      }
      if (!stack.bottomTaken && stack.bottom) {
        pool.push(cloneTile(stack.bottom));
      }
    }
  }
  return pool;
}

/**
 * 按点炮/补杠者的逆时针顺位（offset 1..3）排列一炮多响赢家列表，
 * 保证胡牌顺位（order）与最远胡家决定下一摸牌座的规则在主牌桌与模拟器中完全一致。
 */
export function sortWinnersBySeatOrder(fromSeat, winners) {
  if (!Array.isArray(winners) || winners.length <= 1) {
    return Array.isArray(winners) ? winners.slice() : [];
  }
  const baseSeat = Number.isInteger(fromSeat) ? ((fromSeat % 4) + 4) % 4 : 0;
  return winners.slice().sort((a, b) => {
    const offA = ((a.seat - baseSeat) % 4 + 4) % 4 || 4;
    const offB = ((b.seat - baseSeat) % 4 + 4) % 4 || 4;
    return offA - offB;
  });
}

/**
 * 检查某座补杠时，其他未胡座位中可「抢杠胡」的赢家列表（按逆时针顺位排列）
 */
export function findQiangGangWinners(hands, melds, voidSuits, huRecords, kongSeat, tile) {
  if (!tile) return [];
  const winners = [];
  const huSeatSet = new Set((huRecords || []).map((r) => r.seat));
  for (let offset = 1; offset <= 3; offset++) {
    const seat = (kongSeat + offset) % 4;
    if (huSeatSet.has(seat)) continue;
    const seatHand = hands?.[seat];
    if (!Array.isArray(seatHand)) continue;
    const winRes = evaluateWin([...seatHand, tile], melds?.[seat] || [], voidSuits?.[seat] ?? null, {
      isQiangGang: true,
    });
    if (winRes) winners.push({ seat, winRes });
  }
  return winners;
}

/**
 * 优先按进张 ID 解析自摸胡牌张（兼容手动拖拽把刚摸牌插入手牌中段的情况）
 */
export function resolveZimoWinTile(handTiles, drawnTileId = null) {
  if (!Array.isArray(handTiles) || handTiles.length === 0) return null;
  if (drawnTileId) {
    const found = handTiles.find((t) => t && t.id === drawnTileId);
    if (found) return found;
  }
  return handTiles[handTiles.length - 1];
}

/**
 * 记录一次实际落账的刮风下雨杠钱，供「呼叫转移」与「流局退税」严格零和结算使用
 */
export function recordKongPayout(kongPayouts, seat, kongType, transfers) {
  if (!Array.isArray(kongPayouts) || !Array.isArray(transfers) || transfers.length === 0) return null;
  const cleanTransfers = transfers
    .filter((t) => t && Number.isInteger(t.from) && t.from >= 0 && t.from <= 3 && Number.isFinite(t.amount) && t.amount > 0)
    .map((t) => ({ from: t.from, amount: Number(t.amount) }));
  if (cleanTransfers.length === 0) return null;
  const totalAmount = cleanTransfers.reduce((sum, t) => sum + t.amount, 0);
  const entry = {
    seat,
    kongType: kongType === 'concealed' || kongType === 'add' ? kongType : 'point',
    transfers: cleanTransfers,
    totalAmount,
    transferred: false,
    refunded: false,
  };
  kongPayouts.push(entry);
  return entry;
}

/**
 * 四川血战「呼叫转移」：杠上炮时把放炮者刚收的最近一笔未转移杠钱转给胡牌者（一炮多响按逆时针首位）
 */
export function applyCallTransfer(scores, kongPayouts, fromSeat, winners) {
  if (!Array.isArray(scores) || !Array.isArray(kongPayouts) || !Array.isArray(winners) || winners.length === 0) {
    return null;
  }
  const ordered = sortWinnersBySeatOrder(fromSeat, winners);
  const recipientSeat = ordered[0]?.seat;
  if (!Number.isInteger(recipientSeat) || recipientSeat === fromSeat) return null;

  for (let i = kongPayouts.length - 1; i >= 0; i--) {
    const entry = kongPayouts[i];
    if (!entry || entry.seat !== fromSeat || entry.transferred || entry.refunded) continue;
    const amount = Number(entry.totalAmount) || 0;
    if (amount <= 0) continue;
    entry.transferred = true;
    scores[fromSeat] -= amount;
    scores[recipientSeat] += amount;
    const deltas = [0, 0, 0, 0];
    deltas[fromSeat] -= amount;
    deltas[recipientSeat] += amount;
    return {
      amount,
      fromSeat,
      recipientSeat,
      deltas,
      summaryLine: `呼叫转移：${SEATS[fromSeat].short}杠上炮转出刚收杠钱 ${amount} 分给${SEATS[recipientSeat].short}`,
    };
  }
  return null;
}

/**
 * 四川血战「流局退税」：牌墙摸空流局时，未胡且未听牌（含花猪）玩家把本局未转移的杠钱原路退还付钱者
 */
export function applyTaxRefund(scores, kongPayouts, statusBySeat) {
  const deltas = [0, 0, 0, 0];
  const lines = [];
  if (!Array.isArray(scores) || !Array.isArray(kongPayouts) || !(statusBySeat instanceof Map)) {
    return { deltas, lines };
  }

  for (const [seat, st] of statusBySeat.entries()) {
    if (!st || st.hasWait) continue;
    let refundedTotal = 0;
    for (const entry of kongPayouts) {
      if (!entry || entry.seat !== seat || entry.transferred || entry.refunded) continue;
      if (!Array.isArray(entry.transfers)) continue;
      for (const tr of entry.transfers) {
        if (!tr || !Number.isInteger(tr.from) || tr.from < 0 || tr.from > 3) continue;
        const amt = Number(tr.amount) || 0;
        if (amt <= 0) continue;
        scores[seat] -= amt;
        scores[tr.from] += amt;
        deltas[seat] -= amt;
        deltas[tr.from] += amt;
        refundedTotal += amt;
      }
      entry.refunded = true;
    }
    if (refundedTotal > 0) {
      lines.push(`${SEATS[seat].label} 流局未听牌退税，原路退还本局杠钱共 ${refundedTotal} 分`);
    }
  }
  return { deltas, lines };
}

/**
 * 教练模式辅助：分析 2/5/8/11/14 张手牌中，打出哪些合法候选张后可直接听牌（含余张与最高番数）
 * 严格遵守四川血战“有缺先打缺”规则，避免给出非法出牌提示。
 */
export function analyzeDiscardTenpaiMap(handTiles, melds = [], voidSuit = null, visibleCounts = null) {
  const result = new Map();
  if (!Array.isArray(handTiles) || handTiles.length % 3 !== 2 || !voidSuit) {
    return result;
  }

  const hasVoidInHand = handTiles.some((t) => t && t.suit === voidSuit);
  const seenCodes = new Set();

  for (let i = 0; i < handTiles.length; i++) {
    const tile = handTiles[i];
    if (!tile || !tile.code) continue;
    if (hasVoidInHand && tile.suit !== voidSuit) continue;
    if (seenCodes.has(tile.code)) continue;
    seenCodes.add(tile.code);

    const rest = handTiles.slice(0, i).concat(handTiles.slice(i + 1));
    const waits = findWaitingTiles(rest, melds, voidSuit);
    if (waits.length === 0) continue;

    let liveTotal = 0;
    let maxFan = 0;
    let maxMultiplier = 1;
    const enrichedWaits = waits.map((w) => {
      const seen = visibleCounts instanceof Map ? visibleCounts.get(w.code) || 0 : 0;
      const left = Math.max(0, 4 - seen);
      liveTotal += left;
      if (w.fan > maxFan) maxFan = w.fan;
      if (w.multiplier > maxMultiplier) maxMultiplier = w.multiplier;
      return { ...w, left };
    });

    result.set(tile.code, {
      waitCount: enrichedWaits.length,
      liveTotal,
      maxFan,
      maxMultiplier,
      waits: enrichedWaits,
    });
  }

  return result;
}

/**
 * 记录一条本局收支流水（跳过全零变动），用于单局结算明细展示
 */
export function appendScoreLedgerEntry(ledger, reason, deltas) {
  if (!Array.isArray(ledger) || !Array.isArray(deltas) || deltas.length !== 4) return null;
  const cleanDeltas = deltas.map((d) => (Number.isFinite(Number(d)) ? Number(d) : 0));
  if (cleanDeltas.every((d) => d === 0)) return null;
  const entry = {
    reason: typeof reason === 'string' && reason.trim() ? reason.trim() : '积分变动',
    deltas: cleanDeltas,
  };
  ledger.push(entry);
  return entry;
}

/**
 * 汇总收支流水得到四家本局净盈亏，校验零和账目
 */
export function sumScoreLedgerDeltas(ledger) {
  const totals = [0, 0, 0, 0];
  if (!Array.isArray(ledger)) return totals;
  for (const item of ledger) {
    if (!item || !Array.isArray(item.deltas) || item.deltas.length !== 4) continue;
    for (let s = 0; s < 4; s++) {
      totals[s] += Number.isFinite(Number(item.deltas[s])) ? Number(item.deltas[s]) : 0;
    }
  }
  return totals;
}
