/**
 * 牌感 · 四川血战麻将离线 PWA Service Worker（零依赖）
 * 策略：
 * - install 预缓存全部静态资源与 ES 模块，支持添加到主屏幕后断网离线练牌
 * - fetch 采用同源 GET 网络优先 + 缓存兜底（联网自动更新，断网秒开）
 * - activate 自动清理旧版本缓存
 */

const CACHE_NAME = 'paigan-mahjong-v20261231-2';

const PRECACHE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './review.css',
  './mobile.css',
  './manifest.webmanifest',
  './assets/icon.svg',
  './js/ai.js',
  './js/app.js',
  './js/auto-table.js',
  './js/evaluator.js',
  './js/hand-dnd.js',
  './js/live-session.js',
  './js/mistake-bank.js',
  './js/replay.js',
  './js/review-ui.js',
  './js/rng.js',
  './js/rules.js',
  './js/sound.js',
  './js/style-profile.js',
  './js/swap-three.js',
  './js/tiles.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(request)
      .then((networkRes) => {
        if (networkRes && networkRes.ok && networkRes.type === 'basic') {
          const copy = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return networkRes;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === 'navigate') {
          const fallback = await caches.match('./index.html');
          if (fallback) return fallback;
        }
        return new Response('离线状态下未找到该资源，请联网后刷新一次完成预缓存。', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }),
  );
});
