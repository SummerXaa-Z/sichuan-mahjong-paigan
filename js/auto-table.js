/**
 * 自动麻将桌与移动端辅助纯函数模块（零 DOM 依赖，Node/SSR/浏览器通用）
 * 提供：
 * 1. 移动端视口检测
 * 2. 桌台模式与理牌偏好默认值 / 安全归一化
 * 3. 四川麻将标准自动理牌（支持定缺靠右 + 保留刚摸牌在最右侧）
 * 4. 纯函数单牌微调移位
 * 5. 自动麻将桌节奏时序（标准 / 减少动效 / 胡牌后快进）
 * 6. 自动开局中文播报文案生成
 */

import { SUITS } from './tiles.js';
import { SEATS } from './rules.js';

const MOBILE_MAX_WIDTH_PX = 640;
const MOBILE_MEDIA_QUERY =
  '(max-width: 640px), ((max-height: 500px) and (pointer: coarse))';
const VALID_TABLE_MODES = new Set(['auto', 'manual']);
const SUIT_ORDER = Object.fromEntries(SUITS.map((suit, index) => [suit, index]));

function compareTileIds(aId, bId) {
  const sa = String(aId ?? '');
  const sb = String(bId ?? '');
  if (sa === sb) return 0;
  return sa.localeCompare(sb, 'en', { numeric: true }) || (sa < sb ? -1 : 1);
}

function resolveSeatIndex(seat, fallback = 0) {
  if (typeof seat === 'number' && Number.isInteger(seat)) {
    return ((seat % SEATS.length) + SEATS.length) % SEATS.length;
  }
  return fallback;
}

function toFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 1. 检测当前是否为移动端窄视口（竖屏宽度 <= 640px，或横屏短边 <= 640px / 触控横屏媒体查询）
 * 在桌面端（如 1280×800）与 Node / SSR 或无 window 环境下安全返回 false。
 */
export function detectMobileViewport(win = globalThis.window) {
  if (!win || typeof win !== 'object') return false;

  try {
    const hasWidth = typeof win.innerWidth === 'number' && Number.isFinite(win.innerWidth);
    const hasHeight = typeof win.innerHeight === 'number' && Number.isFinite(win.innerHeight);

    if (hasWidth && win.innerWidth <= MOBILE_MAX_WIDTH_PX) {
      return true;
    }
    if (hasWidth && hasHeight && Math.min(win.innerWidth, win.innerHeight) <= MOBILE_MAX_WIDTH_PX) {
      return true;
    }
  } catch {
    // 忽略受限或非标准 window 对象的属性访问异常
  }

  try {
    if (typeof win.matchMedia === 'function') {
      const mql = win.matchMedia(MOBILE_MEDIA_QUERY);
      if (Boolean(mql && mql.matches)) {
        return true;
      }
    }
  } catch {
    // 忽略 matchMedia 不可用或抛错的场景
  }

  return false;
}

/**
 * 2. 生成默认麻将桌偏好配置
 * - 移动端默认：自动麻将桌 + 自动理牌 + 胡牌后快进血战
 * - 桌面端默认：手动练牌感 + 手动理牌 + 胡牌后快进血战
 */
export function createDefaultTablePrefs(isMobile = false) {
  const mobile = Boolean(isMobile);
  if (mobile) {
    return {
      tableMode: 'auto',
      autoSort: true,
      fastForwardAfterHu: true,
    };
  }
  return {
    tableMode: 'manual',
    autoSort: false,
    fastForwardAfterHu: true,
  };
}

/**
 * 3. 安全清洗/归一化本地持久化偏好对象
 */
export function normalizeTablePrefs(raw, isMobile = false) {
  const mobile = Boolean(isMobile);
  const defaults = createDefaultTablePrefs(mobile);
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;

  const tableMode =
    src && typeof src.tableMode === 'string' && VALID_TABLE_MODES.has(src.tableMode)
      ? src.tableMode
      : defaults.tableMode;

  const autoSort =
    src && typeof src.autoSort === 'boolean'
      ? src.autoSort
      : tableMode === 'auto'
        ? mobile
        : false;

  const fastForwardAfterHu =
    src && typeof src.fastForwardAfterHu === 'boolean'
      ? src.fastForwardAfterHu
      : defaults.fastForwardAfterHu;

  return {
    tableMode,
    autoSort,
    fastForwardAfterHu,
  };
}

/**
 * 4. 四川麻将标准自动理牌（纯函数，不修改原数组与牌对象）
 * - 非定缺花色按 wan -> tiao -> tong 升序排列
 * - 定缺花色（voidSuit）始终聚拢在右侧（紧邻保留的刚摸牌左侧），方便优先打出
 * - 若传入 options.keepDrawnTileId 且命中手牌，该张牌保留在最右侧槽位
 */
export function sortHandSichuan(handTiles, voidSuit = null, options = {}) {
  if (!Array.isArray(handTiles) || handTiles.length === 0) return [];

  const keepDrawnTileId =
    options && typeof options === 'object' && options.keepDrawnTileId != null
      ? options.keepDrawnTileId
      : null;

  const activeVoidSuit =
    typeof voidSuit === 'string' && Object.prototype.hasOwnProperty.call(SUIT_ORDER, voidSuit)
      ? voidSuit
      : null;

  let heldDrawnTile = null;
  let heldIndex = -1;
  if (keepDrawnTileId !== null) {
    heldIndex = handTiles.findIndex((tile) => tile && tile.id === keepDrawnTileId);
    if (heldIndex !== -1) {
      heldDrawnTile = handTiles[heldIndex];
    }
  }

  const remaining =
    heldIndex === -1
      ? handTiles.slice()
      : handTiles.filter((_, index) => index !== heldIndex);

  const getSuitPriority = (suit) => {
    if (activeVoidSuit && suit === activeVoidSuit) {
      return SUITS.length + 1;
    }
    return Object.prototype.hasOwnProperty.call(SUIT_ORDER, suit)
      ? SUIT_ORDER[suit]
      : SUITS.length;
  };

  remaining.sort((a, b) => {
    const suitDiff = getSuitPriority(a?.suit) - getSuitPriority(b?.suit);
    if (suitDiff !== 0) return suitDiff;

    const rankDiff = (Number(a?.rank) || 0) - (Number(b?.rank) || 0);
    if (rankDiff !== 0) return rankDiff;

    return compareTileIds(a?.id, b?.id);
  });

  if (heldDrawnTile !== null) {
    remaining.push(heldDrawnTile);
  }

  return remaining;
}

/**
 * 5. 按偏移量移动单张手牌（纯函数，不修改原数组）
 * @param {Array} handTiles 手牌数组
 * @param {string} tileId 要移动的牌 id
 * @param {number} delta 移动步数（如 -1 左移，+1 右移），自动钳制到 [0, length - 1]
 */
export function moveTileByDelta(handTiles, tileId, delta) {
  if (!Array.isArray(handTiles) || handTiles.length === 0) {
    return { tiles: [], moved: false, newIndex: -1 };
  }

  const currentIndex = handTiles.findIndex((tile) => tile && tile.id === tileId);
  if (currentIndex === -1) {
    return { tiles: handTiles.slice(), moved: false, newIndex: -1 };
  }

  const step = typeof delta === 'number' && Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const maxIndex = handTiles.length - 1;
  const targetIndex = Math.max(0, Math.min(maxIndex, currentIndex + step));

  const tiles = handTiles.slice();
  if (targetIndex === currentIndex) {
    return { tiles, moved: false, newIndex: currentIndex };
  }

  const [movedTile] = tiles.splice(currentIndex, 1);
  tiles.splice(targetIndex, 0, movedTile);

  return {
    tiles,
    moved: true,
    newIndex: targetIndex,
  };
}

/**
 * 6. 计算自动麻将桌各阶段节奏延迟（毫秒）
 */
export function computeAutoTableDelays(options = {}) {
  const { reducedMotion = false, fastForward = false } =
    options && typeof options === 'object' ? options : {};

  if (fastForward) {
    return {
      shuffleMs: 40,
      diceShowMs: 60,
      wallHighlightMs: 60,
      stackCutMs: 60,
      dealStepMs: 20,
      playerAutoDrawMs: 60,
      aiDrawMs: 70,
      aiDiscardMs: 80,
      aiClaimMs: 65,
      postHuDelayMs: 260,
    };
  }

  if (reducedMotion) {
    return {
      shuffleMs: 80,
      diceShowMs: 140,
      wallHighlightMs: 160,
      stackCutMs: 140,
      dealStepMs: 30,
      playerAutoDrawMs: 120,
      aiDrawMs: 220,
      aiDiscardMs: 240,
      aiClaimMs: 180,
      postHuDelayMs: 450,
    };
  }

  return {
    shuffleMs: 260,
    diceShowMs: 360,
    wallHighlightMs: 380,
    stackCutMs: 360,
    dealStepMs: 65,
    playerAutoDrawMs: 240,
    aiDrawMs: 340,
    aiDiscardMs: 380,
    aiClaimMs: 280,
    postHuDelayMs: 700,
  };
}

/**
 * 7. 生成自动麻将桌开局播报文案（大标题 / 详情 / 紧凑状态栏）
 */
export function describeAutoOpening(dealerSeat, opening, breakPoint) {
  const safeOpening = opening && typeof opening === 'object' ? opening : {};
  const safeBreak = breakPoint && typeof breakPoint === 'object' ? breakPoint : {};

  const dealerIdx = resolveSeatIndex(
    dealerSeat ?? safeOpening.dealerSeat,
    0,
  );
  const wallIdx = resolveSeatIndex(
    safeBreak.wallSeat ?? safeOpening.wallSeat,
    dealerIdx,
  );

  const dealerInfo = SEATS[dealerIdx];
  const wallInfo = SEATS[wallIdx];

  const d1 = toFiniteNumber(safeOpening.d1);
  const d2 = toFiniteNumber(safeOpening.d2);
  const sum =
    toFiniteNumber(safeOpening.sum) ??
    (d1 !== null && d2 !== null ? d1 + d2 : null);

  let leaveCount = toFiniteNumber(safeBreak.leaveCount);
  if (leaveCount === null) {
    if (safeBreak.countRule === 'min' && d1 !== null && d2 !== null) {
      leaveCount = Math.min(d1, d2);
    } else if (sum !== null) {
      leaveCount = sum;
    }
  }

  let headline;
  if (d1 !== null && d2 !== null && sum !== null) {
    headline = `自动麻将桌：${dealerInfo.short}坐庄掷 ${d1}+${d2}=${sum} 点`;
  } else if (sum !== null) {
    headline = `自动麻将桌：${dealerInfo.short}坐庄掷 ${sum} 点`;
  } else {
    headline = `自动麻将桌：${dealerInfo.short}坐庄自动开局`;
  }

  const detail =
    leaveCount !== null
      ? `自动开${wallInfo.wallName}· 顺时针留 ${leaveCount} 墩切口发牌`
      : `自动开${wallInfo.wallName}· 自动切口发牌`;

  const compact =
    leaveCount !== null
      ? `${dealerInfo.wind}庄 ${sum !== null ? `${sum}点 · ` : ''}${wallInfo.wind}墙留${leaveCount}墩自动发牌`
      : `${dealerInfo.wind}庄 ${sum !== null ? `${sum}点 · ` : ''}${wallInfo.wind}墙自动发牌`;

  return {
    headline,
    detail,
    compact,
  };
}
