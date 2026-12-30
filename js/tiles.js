/**
 * 四川麻将（血战到底）108张牌数据与高清矢量牌面生成器
 * 仅包含 万(wan)、条(tiao)、筒(tong) 三门，各 1-9，每种 4 张，共 108 张。
 */

export const SUITS = ['wan', 'tiao', 'tong'];

export const SUIT_META = {
  wan: { name: '万', fullName: '万子', color: '#b42318' },
  tiao: { name: '条', fullName: '条子', color: '#157347' },
  tong: { name: '筒', fullName: '筒子', color: '#1d4ed8' },
};

const CN_NUMS = ['', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

export function tileCode(suit, rank) {
  return `${suit}-${rank}`;
}

export function parseTileCode(code) {
  const [suit, rankStr] = code.split('-');
  return { suit, rank: Number(rankStr) };
}

export function tileLabel(tile) {
  const { suit, rank } = typeof tile === 'string' ? parseTileCode(tile) : tile;
  if (suit === 'tiao' && rank === 1) return '一条（幺鸡）';
  return `${CN_NUMS[rank]}${SUIT_META[suit].name}`;
}

export function tileShortLabel(tile) {
  const { suit, rank } = typeof tile === 'string' ? parseTileCode(tile) : tile;
  return `${CN_NUMS[rank]}${SUIT_META[suit].name}`;
}

/**
 * 生成一副标准 108 张四川麻将牌（每张有唯一 id）
 */
export function createSichuanDeck() {
  const deck = [];
  let uid = 0;
  for (const suit of SUITS) {
    for (let rank = 1; rank <= 9; rank++) {
      for (let copy = 0; copy < 4; copy++) {
        deck.push({
          id: `t${uid++}`,
          suit,
          rank,
          code: tileCode(suit, rank),
          copy,
        });
      }
    }
  }
  return deck;
}

/**
 * Fisher-Yates 洗牌（支持注入 rng 便于确定性测试）
 */
export function shuffleDeck(deck, rng = Math.random) {
  const arr = deck.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ---------- 高清内联 SVG 牌面绘制 ----------

function drawBamStick(x, y, h, color) {
  const w = 7.4;
  const rx = 3.2;
  const midY = y + h / 2;
  return `
    <g>
      <rect x="${(x - w / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${w}" height="${h.toFixed(1)}" rx="${rx}" fill="${color}" />
      <rect x="${(x - 1.3).toFixed(1)}" y="${(y + 2.5).toFixed(1)}" width="2.6" height="${Math.max(2, h - 5).toFixed(1)}" rx="1.2" fill="#f7fff9" opacity="0.45" />
      <rect x="${(x - w / 2 - 0.8).toFixed(1)}" y="${(midY - 1.4).toFixed(1)}" width="${(w + 1.6).toFixed(1)}" height="2.8" rx="1.2" fill="#fffdf6" />
      <line x1="${(x - w / 2).toFixed(1)}" y1="${midY.toFixed(1)}" x2="${(x + w / 2).toFixed(1)}" y2="${midY.toFixed(1)}" stroke="${color}" stroke-width="1.2" />
    </g>`;
}

function drawTiaoSvg(rank) {
  const G = '#147a43';
  const R = '#c62828';
  const B = '#1c3f8c';

  if (rank === 1) {
    // 经典幺鸡（孔雀/小鸟纹样）
    return `
      <g transform="translate(0, 2)">
        <ellipse cx="32" cy="57" rx="12" ry="15" fill="${G}" />
        <ellipse cx="32" cy="59" rx="7.5" ry="10" fill="#eef9f0" />
        <path d="M23 51 C16 55 15 66 21 71 C23 66 25 60 27 56 Z" fill="${R}" />
        <path d="M41 51 C48 55 49 66 43 71 C41 66 39 60 37 56 Z" fill="${B}" />
        <path d="M25 69 L21 78 M32 71 L32 80 M39 69 L43 78" stroke="${G}" stroke-width="3" stroke-linecap="round" />
        <circle cx="32" cy="36" r="8.5" fill="${G}" />
        <path d="M29 27 C27 20 31 18 32 23 C33 18 37 20 35 27" fill="${R}" />
        <path d="M39 35 L47 37.5 L39 40 Z" fill="${R}" />
        <circle cx="34.5" cy="34.5" r="2.1" fill="#fffdf6" />
        <circle cx="35.1" cy="34.5" r="1.1" fill="#1a1a1a" />
        <path d="M26 57 Q32 63 38 57" fill="none" stroke="${R}" stroke-width="2" stroke-linecap="round" />
      </g>`;
  }

  const layouts = {
    2: [
      [32, 16, 26, B],
      [32, 48, 26, G],
    ],
    3: [
      [32, 15, 25, B],
      [21, 47, 26, G],
      [43, 47, 26, G],
    ],
    4: [
      [21, 16, 25, B],
      [43, 16, 25, G],
      [21, 48, 25, G],
      [43, 48, 25, B],
    ],
    5: [
      [18, 16, 24, G],
      [46, 16, 24, B],
      [32, 32, 24, R],
      [18, 49, 24, B],
      [46, 49, 24, G],
    ],
    6: [
      [18, 16, 25, G],
      [32, 16, 25, G],
      [46, 16, 25, G],
      [18, 48, 25, B],
      [32, 48, 25, B],
      [46, 48, 25, B],
    ],
    7: [
      [32, 11, 20, R],
      [18, 34, 19, G],
      [32, 34, 19, B],
      [46, 34, 19, G],
      [18, 57, 19, G],
      [32, 57, 19, B],
      [46, 57, 19, G],
    ],
    8: [
      [17, 13, 19, G],
      [32, 13, 19, G],
      [47, 13, 19, G],
      [25, 35, 18, B],
      [39, 35, 18, B],
      [17, 56, 19, G],
      [32, 56, 19, G],
      [47, 56, 19, G],
    ],
    9: [
      [17, 12, 20, R],
      [32, 12, 20, B],
      [47, 12, 20, G],
      [17, 35, 20, R],
      [32, 35, 20, B],
      [47, 35, 20, G],
      [17, 58, 20, R],
      [32, 58, 20, B],
      [47, 58, 20, G],
    ],
  };

  return layouts[rank].map(([x, y, h, c]) => drawBamStick(x, y, h, c)).join('');
}

function drawTongDot(cx, cy, r, color) {
  return `
    <g>
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" />
      <circle cx="${cx}" cy="${cy}" r="${(r * 0.68).toFixed(1)}" fill="none" stroke="#fffdf6" stroke-width="1.5" stroke-dasharray="2.4 1.6" />
      <circle cx="${cx}" cy="${cy}" r="${(r * 0.34).toFixed(1)}" fill="#fffdf6" />
      <circle cx="${cx}" cy="${cy}" r="${(r * 0.16).toFixed(1)}" fill="${color}" />
    </g>`;
}

function drawTongSvg(rank) {
  const G = '#147a43';
  const R = '#c62828';
  const B = '#1c3f8c';

  if (rank === 1) {
    // 经典大花饼（一筒）
    const petals = Array.from({ length: 8 }, (_, i) => {
      const a = (i * Math.PI) / 4;
      const px = 32 + Math.cos(a) * 14.5;
      const py = 46 + Math.sin(a) * 14.5;
      return `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.2" fill="${i % 2 === 0 ? G : B}" />`;
    }).join('');
    return `
      <g>
        <circle cx="32" cy="46" r="22" fill="${G}" />
        <circle cx="32" cy="46" r="19" fill="#fffdf6" />
        ${petals}
        <circle cx="32" cy="46" r="10.5" fill="${R}" />
        <circle cx="32" cy="46" r="6.8" fill="none" stroke="#fffdf6" stroke-width="1.8" stroke-dasharray="2.5 1.8" />
        <circle cx="32" cy="46" r="3" fill="#fffdf6" />
      </g>`;
  }

  const layouts = {
    2: [
      [32, 28, 12.5, G],
      [32, 62, 12.5, B],
    ],
    3: [
      [19, 24, 10, B],
      [32, 46, 10, R],
      [45, 68, 10, G],
    ],
    4: [
      [21, 28, 10.5, B],
      [43, 28, 10.5, G],
      [21, 62, 10.5, G],
      [43, 62, 10.5, B],
    ],
    5: [
      [19, 25, 9.2, B],
      [45, 25, 9.2, G],
      [32, 46, 9.6, R],
      [19, 67, 9.2, G],
      [45, 67, 9.2, B],
    ],
    6: [
      [21, 23, 9, G],
      [43, 23, 9, G],
      [21, 49, 9, R],
      [43, 49, 9, R],
      [21, 69, 9, R],
      [43, 69, 9, R],
    ],
    7: [
      [17, 21, 7.6, G],
      [32, 27, 7.6, G],
      [47, 33, 7.6, G],
      [21, 51, 8.5, R],
      [43, 51, 8.5, R],
      [21, 70, 8.5, R],
      [43, 70, 8.5, R],
    ],
    8: [
      [21, 20, 7.8, B],
      [43, 20, 7.8, B],
      [21, 37, 7.8, B],
      [43, 37, 7.8, B],
      [21, 54, 7.8, B],
      [43, 54, 7.8, B],
      [21, 71, 7.8, B],
      [43, 71, 7.8, B],
    ],
    9: [
      [16, 22, 7.4, B],
      [32, 22, 7.4, B],
      [48, 22, 7.4, B],
      [16, 46, 7.4, R],
      [32, 46, 7.4, R],
      [48, 46, 7.4, R],
      [16, 70, 7.4, G],
      [32, 70, 7.4, G],
      [48, 70, 7.4, G],
    ],
  };

  return layouts[rank].map(([x, y, r, c]) => drawTongDot(x, y, r, c)).join('');
}

function drawWanSvg(rank) {
  const num = CN_NUMS[rank];
  return `
    <g>
      <text x="32" y="38" text-anchor="middle" font-family="'Kaiti SC','STKaiti','Songti SC','Noto Serif SC',serif" font-size="27" font-weight="900" fill="#1b2430">${num}</text>
      <text x="32" y="74" text-anchor="middle" font-family="'Kaiti SC','STKaiti','Songti SC','Noto Serif SC',serif" font-size="31" font-weight="900" fill="#be1e2d">萬</text>
    </g>`;
}

const SVG_CACHE = new Map();

/**
 * 返回装饰性牌面内联 SVG（父按钮负责完整无障碍名称）
 */
export function renderTileFaceSvg(suit, rank) {
  const key = `${suit}-${rank}`;
  if (SVG_CACHE.has(key)) return SVG_CACHE.get(key);

  let body = '';
  if (suit === 'wan') body = drawWanSvg(rank);
  else if (suit === 'tiao') body = drawTiaoSvg(rank);
  else if (suit === 'tong') body = drawTongSvg(rank);

  const svg = `<svg class="tile-svg" viewBox="0 0 64 88" aria-hidden="true" focusable="false">${body}</svg>`;
  SVG_CACHE.set(key, svg);
  return svg;
}
