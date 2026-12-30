import test from 'node:test';
import assert from 'node:assert/strict';

// ---------- 最小零依赖内存 DOM & 配额可控 localStorage 桩 ----------

function createMockStorage() {
  const map = new Map();
  let maxBytes = Infinity;

  const totalBytesExcluding = (skipKey) => {
    let sum = 0;
    for (const [k, v] of map.entries()) {
      if (k === skipKey) continue;
      sum += k.length + v.length;
    }
    return sum;
  };

  return {
    getItem(key) {
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      const k = String(key);
      const v = String(value);
      if (totalBytesExcluding(k) + k.length + v.length > maxBytes) {
        const err = new Error('QuotaExceededError: simulated storage limit exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
      map.set(k, v);
    },
    removeItem(key) {
      map.delete(String(key));
    },
    clear() {
      map.clear();
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    get length() {
      return map.size;
    },
    _reset() {
      map.clear();
      maxBytes = Infinity;
    },
    _setMaxBytes(limit) {
      maxBytes = limit;
    },
    _keys() {
      return Array.from(map.keys());
    },
  };
}

const mockStorage = createMockStorage();
globalThis.localStorage = mockStorage;

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr',
]);

function decodeEntities(str) {
  return String(str)
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function camelToKebab(prop) {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function kebabToCamel(attr) {
  return attr.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function splitOutsideBrackets(str, delimiterChar) {
  const parts = [];
  let buf = '';
  let bracketDepth = 0;
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < str.length) {
        buf += str[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    if (bracketDepth === 0 && ((delimiterChar === ' ' && /\s/.test(ch)) || ch === delimiterChar)) {
      if (buf.trim()) parts.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) parts.push(buf.trim());
  return parts;
}

function matchesCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  let rest = compound.trim();
  if (!rest) return false;

  const tagMatch = rest.match(/^[a-zA-Z][\w-]*/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest[0] === '#') {
      const m = rest.match(/^#([\w-]+)/);
      if (!m) return false;
      if (el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '.') {
      const m = rest.match(/^\.([\w-]+)/);
      if (!m) return false;
      if (!el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === '[') {
      let endIdx = -1;
      let q = null;
      for (let i = 1; i < rest.length; i++) {
        const ch = rest[i];
        if (q) {
          if (ch === '\\') i++;
          else if (ch === q) q = null;
        } else if (ch === '"' || ch === "'") {
          q = ch;
        } else if (ch === ']') {
          endIdx = i;
          break;
        }
      }
      if (endIdx === -1) return false;
      const inside = rest.slice(1, endIdx).trim();
      rest = rest.slice(endIdx + 1);
      const eqIdx = inside.indexOf('=');
      if (eqIdx === -1) {
        if (!el._attrs.has(inside.toLowerCase())) return false;
      } else {
        const attrName = inside.slice(0, eqIdx).trim().toLowerCase();
        let expected = inside.slice(eqIdx + 1).trim();
        if (
          (expected.startsWith('"') && expected.endsWith('"')) ||
          (expected.startsWith("'") && expected.endsWith("'"))
        ) {
          expected = expected.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\'", "'");
        }
        if (el.getAttribute(attrName) !== expected) return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1 || !selector) return false;
  const branches = splitOutsideBrackets(selector, ',');
  for (const branch of branches) {
    const chain = splitOutsideBrackets(branch, ' ');
    if (chain.length === 0) continue;
    if (!matchesCompound(el, chain[chain.length - 1])) continue;
    let cur = el.parentNode;
    let ci = chain.length - 2;
    while (ci >= 0 && cur) {
      if (matchesCompound(cur, chain[ci])) ci--;
      cur = cur.parentNode;
    }
    if (ci < 0) return true;
  }
  return false;
}

class MockTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.textContent = String(text);
    this.parentNode = null;
  }
  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

class MockElement {
  constructor(tagName, ownerDoc) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this._doc = ownerDoc;
    this._attrs = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this._listeners = new Map();
    this.open = false;
    this.returnValue = '';
    this.tabIndex = 0;
    this.style = {
      width: '',
      setProperty(k, v) {
        this[k] = v;
      },
    };
    this.classList = {
      add: (...names) => {
        const set = new Set((this.className || '').split(/\s+/).filter(Boolean));
        for (const n of names) if (n) set.add(n);
        this.className = Array.from(set).join(' ');
      },
      remove: (...names) => {
        const set = new Set((this.className || '').split(/\s+/).filter(Boolean));
        for (const n of names) set.delete(n);
        this.className = Array.from(set).join(' ');
      },
      toggle: (name, force) => {
        const has = this.classList.contains(name);
        const want = force === undefined ? !has : Boolean(force);
        if (want) this.classList.add(name);
        else this.classList.remove(name);
        return want;
      },
      contains: (name) => (this.className || '').split(/\s+/).includes(name),
    };
    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => {
          if (typeof prop !== 'string') return undefined;
          const k = `data-${camelToKebab(prop)}`;
          return this._attrs.has(k) ? this._attrs.get(k) : undefined;
        },
        set: (_, prop, val) => {
          if (typeof prop === 'string') {
            this.setAttribute(`data-${camelToKebab(prop)}`, String(val));
          }
          return true;
        },
        ownKeys: () => {
          const keys = [];
          for (const k of this._attrs.keys()) {
            if (k.startsWith('data-')) keys.push(kebabToCamel(k.slice(5)));
          }
          return keys;
        },
      },
    );
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get id() {
    return this._attrs.get('id') || '';
  }
  set id(v) {
    this.setAttribute('id', v);
  }

  get className() {
    return this._attrs.get('class') || '';
  }
  set className(v) {
    this.setAttribute('class', v);
  }

  get hidden() {
    return this._attrs.has('hidden');
  }
  set hidden(v) {
    if (v) this._attrs.set('hidden', '');
    else this._attrs.delete('hidden');
  }

  get disabled() {
    return this._attrs.has('disabled');
  }
  set disabled(v) {
    if (v) this._attrs.set('disabled', '');
    else this._attrs.delete('disabled');
  }

  get value() {
    return this._attrs.get('value') ?? '';
  }
  set value(v) {
    this._attrs.set('value', String(v));
  }

  setAttribute(name, val) {
    const k = String(name).toLowerCase();
    this._attrs.set(k, String(val));
    if (k === 'tabindex') {
      const n = Number(val);
      if (Number.isFinite(n)) this.tabIndex = n;
    }
  }

  getAttribute(name) {
    const k = String(name).toLowerCase();
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  removeAttribute(name) {
    this._attrs.delete(String(name).toLowerCase());
  }

  appendChild(node) {
    if (!node) return node;
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  prepend(node) {
    if (!node) return;
    if (node.parentNode) node.remove();
    node.parentNode = this;
    this.childNodes.unshift(node);
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent() {
    let out = '';
    for (const c of this.childNodes) {
      out += c.textContent;
    }
    return out;
  }

  set textContent(v) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v !== null && v !== undefined && String(v) !== '') {
      this.appendChild(new MockTextNode(String(v)));
    }
  }

  get innerHTML() {
    return serializeNodes(this.childNodes);
  }

  set innerHTML(html) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    const nodes = parseHtmlNodes(String(html ?? ''), this._doc);
    for (const n of nodes) this.appendChild(n);
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const results = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) continue;
        if (matchesSelector(child, selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  dispatchEvent(evt) {
    const eventObj = {
      bubbles: evt.bubbles !== false,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...evt,
      target: evt.target || this,
    };
    let cur = this;
    while (cur) {
      eventObj.currentTarget = cur;
      const list = cur._listeners?.get(eventObj.type) || [];
      for (const fn of [...list]) fn(eventObj);
      if (!eventObj.bubbles) break;
      cur = cur.parentNode;
    }
    return !eventObj.defaultPrevented;
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent({ type: 'close', bubbles: false, target: this });
  }

  focus() {
    if (this._doc) this._doc.activeElement = this;
  }

  scrollIntoView() {}

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `<MockElement ${this.tagName}${this.id ? `#${this.id}` : ''}${this.className ? `.${this.className.split(/\s+/).join('.')}` : ''}>`;
  }
}

function serializeNodes(nodes) {
  let out = '';
  for (const n of nodes) {
    if (n.nodeType === 3) {
      out += n.textContent;
    } else if (n.nodeType === 1) {
      const tag = n.tagName.toLowerCase();
      let attrs = '';
      for (const [k, v] of n._attrs.entries()) {
        attrs += v === '' && (k === 'disabled' || k === 'hidden') ? ` ${k}` : ` ${k}="${v}"`;
      }
      if (VOID_TAGS.has(tag)) {
        out += `<${tag}${attrs}>`;
      } else {
        out += `<${tag}${attrs}>${serializeNodes(n.childNodes)}</${tag}>`;
      }
    }
  }
  return out;
}

function findTagClose(str, startIdx) {
  let quote = null;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseHtmlNodes(html, ownerDoc) {
  const rootChildren = [];
  const stack = [];
  const appendToCurrent = (node) => {
    if (stack.length > 0) stack[stack.length - 1].appendChild(node);
    else rootChildren.push(node);
  };

  let pos = 0;
  const len = html.length;
  while (pos < len) {
    const lt = html.indexOf('<', pos);
    if (lt === -1) {
      const tail = html.slice(pos);
      if (tail) appendToCurrent(new MockTextNode(decodeEntities(tail)));
      break;
    }
    if (lt > pos) {
      appendToCurrent(new MockTextNode(decodeEntities(html.slice(pos, lt))));
    }
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      pos = endComment === -1 ? len : endComment + 3;
      continue;
    }
    const gt = findTagClose(html, lt + 1);
    if (gt === -1) {
      appendToCurrent(new MockTextNode(decodeEntities(html.slice(lt))));
      break;
    }
    const rawInside = html.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!rawInside) continue;

    if (rawInside.startsWith('/')) {
      const closeTag = rawInside.slice(1).trim().toUpperCase();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tagName === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = rawInside.endsWith('/');
    const body = selfClosing ? rawInside.slice(0, -1).trim() : rawInside;
    const tagMatch = body.match(/^([a-zA-Z][\w:-]*)/);
    if (!tagMatch) continue;
    const tagName = tagMatch[1];
    const el = new MockElement(tagName, ownerDoc);

    const attrStr = body.slice(tagName.length);
    const attrRegex = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let m;
    while ((m = attrRegex.exec(attrStr)) !== null) {
      const attrName = m[1].toLowerCase();
      const attrVal = m[2] ?? m[3] ?? m[4] ?? '';
      el.setAttribute(attrName, decodeEntities(attrVal));
    }

    appendToCurrent(el);
    if (!selfClosing && !VOID_TAGS.has(tagName.toLowerCase())) {
      stack.push(el);
    }
  }
  return rootChildren;
}

function createMockDocument() {
  const doc = {
    head: null,
    body: null,
    activeElement: null,
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    getElementById(id) {
      return doc.head.querySelector(`#${id}`) || doc.body.querySelector(`#${id}`);
    },
  };
  doc.head = new MockElement('head', doc);
  doc.body = new MockElement('body', doc);
  doc.activeElement = doc.body;
  return doc;
}

function setupFreshDomEnv() {
  const doc = createMockDocument();
  globalThis.document = doc;
  globalThis.window = {
    matchMedia: () => ({ matches: false }),
  };
  const dialogEl = doc.createElement('dialog');
  dialogEl.id = 'review-dialog';
  doc.body.appendChild(dialogEl);
  return { doc, dialogEl };
}

function clickElement(el) {
  assert.ok(el, 'Expected element to exist before clicking');
  assert.equal(el.disabled, false, `Attempted to click disabled element: ${el.tagName} ${el.dataset?.action || ''}`);
  el.dispatchEvent({ type: 'click', bubbles: true, target: el });
}

// 在安装 DOM / localStorage 桩之后再导入业务模块
const {
  loadEpisodeHistory,
  saveEpisodeToHistory,
  clearEpisodeHistory,
  runCounterfactual,
  buildForkState,
  reEvaluateEpisodeWithStyle,
  getAlternativeActionsForStep,
} = await import('../js/replay.js');
const {
  getCuratedScenarios,
  loadMistakes,
  saveMistakes,
  clearMistakes,
  recordMistakeRedoResult,
  countUnmasteredMistakes,
} = await import('../js/mistake-bank.js');
const {
  createDefaultStyleState,
  loadStyleState,
  saveStyleState,
  resetLearnedHabits,
  resolveStyleProfile,
} = await import('../js/style-profile.js');
const { ReviewStudioUI } = await import('../js/review-ui.js');

const EPISODES_KEY = 'mahjong-paigan-episodes-v1';
const MISTAKES_KEY = 'mahjong-paigan-mistakes-v1';
const STYLE_KEY = 'mahjong-paigan-style-profile-v1';
const SENTINEL_KEY = 'mahjong-test-sentinel';
const SENTINEL_VAL = 'INTACT-2026';

// ---------- 测试夹具工厂（全部基于 108 张守恒残局克隆，零突变污染） ----------

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function makeValidEpisode({ id = 'ep-keep-01', seedStr = 'SC-KEEP01', createdAt = '2026-04-01T10:00:00.000Z', scenarioId = 'scn-qingyise-vs-speed' } = {}) {
  const sc = getCuratedScenarios().find((s) => s.id === scenarioId);
  assert.ok(sc, `Curated scenario ${scenarioId} must exist`);
  const baseEp = cloneJson(sc.episode);
  const step0 = baseEp.steps[0];
  return {
    ...baseEp,
    id,
    seedStr,
    createdAt,
    isCurated: false,
    headline: `${seedStr} 血战实战`,
    finalScores: [112, 96, 96, 96],
    steps: [
      {
        ...step0,
        stepIndex: 0,
        decisionEval: {
          ...step0.decisionEval,
          kind: 'discard',
          score: 54,
          grade: 'C',
          isCriticalMistake: true,
          summary: '中盘拆清一色损失番型潜力',
          coachingTip: '保留万子清一色主线更具期望优势',
        },
      },
    ],
    evalSummary: {
      overallScore: 76,
      overallGrade: 'B',
      top1MatchRate: 60,
      top2MatchRate: 85,
      decisionCount: 1,
      mistakeCount: 1,
      dimensions: { opening: 88, voidChoice: 90, efficiency: 66, claimDiscipline: 80, safety: 78 },
      keyTurningPoints: [
        {
          stepIndex: 0,
          turnNumber: step0.turnNumber || 5,
          kind: 'discard',
          label: step0.label,
          score: 54,
          grade: 'C',
          summary: '中盘拆清一色损失番型潜力',
          coachingTip: '保留万子清一色主线更具期望优势',
        },
      ],
      strengths: ['定缺准确'],
      weaknesses: ['清一色路线摇摆'],
      verdict: '恢复后的有效历史档案总评',
    },
  };
}

function makeValidMistake({
  id = 'm-valid-keep',
  episodeId = 'ep-keep-01',
  seedStr = 'SC-KEEP01',
  scenarioId = 'scn-qingyise-vs-speed',
  title = '第 5 巡出牌决策 · 清一色分水岭',
  mastered = false,
  attempts = 0,
  correctStreak = 0,
} = {}) {
  const sc = getCuratedScenarios().find((s) => s.id === scenarioId);
  const step0 = cloneJson(sc.episode.steps[0]);
  return {
    id,
    episodeId,
    seedStr,
    stepIndex: 0,
    turnNumber: step0.turnNumber || 5,
    type: step0.type,
    title,
    createdAt: '2026-04-01T10:05:00.000Z',
    beforeSnapshot: step0.beforeSnapshot,
    actualActionLabel: '打二万',
    actualAction: {
      id: `discard-${step0.tile?.id || 'wan-2'}`,
      type: 'discard',
      tileId: step0.tile?.id || null,
      code: step0.tile?.code || 'wan-2',
      tile: step0.tile || null,
      label: '打出 二万',
      isActual: true,
    },
    originalEval: {
      score: 54,
      grade: 'C',
      summary: '拆清一色缓手',
      coachingTip: '改打七条保留清一色高番',
      bestLabel: '打七条',
    },
    styleModeUsed: 'balanced',
    attempts,
    correctStreak,
    mastered,
    lastResult: null,
  };
}

// ---------- 1. 混合有效 + 损坏存储的非破坏性恢复与重载持久化 ----------

test('1. episodes: 混合有效+损坏存储保留有效档案，新增保存后双双存活且清除损坏项', () => {
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);

  const validEp = makeValidEpisode({ id: 'ep-keep-01', seedStr: 'SC-KEEP01', createdAt: '2026-04-01T10:00:00.000Z' });
  mockStorage.setItem(
    EPISODES_KEY,
    JSON.stringify([null, {}, { id: 'bad', steps: 'bad' }, validEp]),
  );

  // 首次读取：保留有效档案且快照完整，过滤掉 3 个损坏兄弟项
  const recovered = loadEpisodeHistory();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].id, 'ep-keep-01');
  assert.equal(recovered[0].seedStr, 'SC-KEEP01');
  assert.equal(recovered[0].steps.length, 1);
  assert.equal(recovered[0].steps[0].beforeSnapshot.wallStacks.length, 54);
  assert.deepEqual(recovered[0].finalScores, [112, 96, 96, 96]);

  // 写入新局后重载：新旧两局完整存活，且原始 localStorage 中损坏项已被清除
  const newEp = makeValidEpisode({
    id: 'ep-new-02',
    seedStr: 'SC-NEW02',
    createdAt: '2026-04-02T12:00:00.000Z',
    scenarioId: 'scn-late-defense',
  });
  assert.equal(saveEpisodeToHistory(newEp), true);

  const afterReload = loadEpisodeHistory();
  assert.deepEqual(
    afterReload.map((e) => e.id),
    ['ep-new-02', 'ep-keep-01'],
  );
  assert.equal(afterReload[1].seedStr, 'SC-KEEP01');
  assert.equal(afterReload[1].steps[0].beforeSnapshot.wallStacks.length, 54);

  const rawPersisted = JSON.parse(mockStorage.getItem(EPISODES_KEY));
  assert.equal(rawPersisted.length, 2, 'Corrupt sibling entries must be purged upon re-save');
  assert.equal(
    rawPersisted.some((x) => !x || x.id === 'bad' || !Array.isArray(x.steps)),
    false,
  );
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
});

test('2. mistakes: 混合有效+损坏错题保留有效条目及兄弟错题，重做持久化不破坏无关 sentinel', () => {
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);

  const validKeep = makeValidMistake({ id: 'm-valid-keep', seedStr: 'SC-KEEP01' });
  const validSibling = makeValidMistake({
    id: 'm-valid-sibling',
    episodeId: 'ep-sib-02',
    seedStr: 'SC-SIB02',
    scenarioId: 'scn-late-defense',
    title: '残局防点炮兄弟错题',
  });

  mockStorage.setItem(
    MISTAKES_KEY,
    JSON.stringify([
      null,
      { id: 'm-corrupt', attempts: 1, lastResult: {} },
      validKeep,
      validSibling,
    ]),
  );

  const loaded = loadMistakes();
  const byId = new Map(loaded.map((m) => [m.id, m]));
  assert.ok(byId.has('m-valid-keep'), 'validMistake must be preserved');
  assert.ok(byId.has('m-valid-sibling'), 'sibling validMistake must be preserved');
  assert.equal(byId.get('m-valid-keep').beforeSnapshot.wallStacks.length, 54);

  // 检查 m-corrupt 规范化结果：空 lastResult 被清洗为 null，分数有限
  if (byId.has('m-corrupt')) {
    const corruptRec = byId.get('m-corrupt');
    assert.equal(corruptRec.beforeSnapshot, null);
    assert.equal(corruptRec.lastResult, null);
    assert.equal(corruptRec.attempts, 1);
    assert.ok(Number.isFinite(corruptRec.originalEval.score));
  }

  // 对 m-valid-keep 记录重做结果并重载，验证兄弟有效错题与 sentinel 零丢失
  const updated = recordMistakeRedoResult('m-valid-keep', {
    passed: true,
    chosenLabel: '打 七条',
    score: 95,
    grade: 'S',
  });
  assert.ok(updated);
  assert.equal(updated.attempts, 1);
  assert.equal(updated.correctStreak, 1);
  assert.equal(updated.mastered, true);
  assert.equal(updated.lastResult.score, 95);

  const reloaded = loadMistakes();
  const reKeep = reloaded.find((m) => m.id === 'm-valid-keep');
  const reSib = reloaded.find((m) => m.id === 'm-valid-sibling');
  assert.ok(reKeep && reKeep.mastered === true && reKeep.attempts === 1);
  assert.ok(reSib && reSib.mastered === false && reSib.attempts === 0 && reSib.beforeSnapshot.wallStacks.length === 54);

  const rawPersisted = JSON.parse(mockStorage.getItem(MISTAKES_KEY));
  assert.equal(rawPersisted.includes(null), false, 'null entry must be purged on persist');
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
});

test('3. style-profile: 混合损坏牌风字段局部恢复，精准保留有效权重/习惯/信号并跨重载稳定', () => {
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);

  mockStorage.setItem(
    STYLE_KEY,
    JSON.stringify({
      mode: 'constructor',
      customWeights: { speed: null, bigHand: 88, safety: 72 },
      habits: {
        sampleCount: 6,
        bigHandAffinity: null,
        safetyAffinity: 77,
        callAffinity: 64,
        recentSignals: [{ at: 1, text: '有效信号' }, null],
      },
    }),
  );

  const recovered = loadStyleState();
  // 仅损坏字段恢复默认
  assert.equal(recovered.mode, 'adaptive');
  assert.equal(recovered.customWeights.speed, 65);
  assert.equal(recovered.habits.bigHandAffinity, 50);
  // 有效兄弟字段全部无损保留
  assert.equal(recovered.customWeights.bigHand, 88);
  assert.equal(recovered.customWeights.safety, 72);
  assert.equal(recovered.habits.sampleCount, 6);
  assert.equal(recovered.habits.safetyAffinity, 77);
  assert.equal(recovered.habits.callAffinity, 64);
  assert.deepEqual(recovered.habits.recentSignals, [{ at: 1, text: '有效信号' }]);

  // 持久化后重载一致且解析出的自适应 / 自定义画像全为有限数
  saveStyleState(recovered);
  const reloaded = loadStyleState();
  assert.deepEqual(reloaded, recovered);

  const adaptProf = resolveStyleProfile(reloaded, 'adaptive');
  const customProf = resolveStyleProfile(reloaded, 'custom');
  for (const prof of [adaptProf, customProf]) {
    assert.ok(Number.isFinite(prof.weights.speed));
    assert.ok(Number.isFinite(prof.weights.bigHand));
    assert.ok(Number.isFinite(prof.weights.safety));
    assert.ok(Number.isFinite(prof.callBias));
    assert.ok(!prof.tagline.includes('NaN') && !prof.tagline.includes('Infinity'));
  }
  assert.equal(customProf.weights.bigHand, 88);
  assert.equal(customProf.weights.safety, 72);
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
});

test('4. localStorage 隔离性: 清空/重置/配额淘汰绝不删除无关 sentinel 键', () => {
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);

  // 4a. 清空历史、清空错题、重置习惯
  saveEpisodeToHistory(makeValidEpisode({ id: 'ep-clr-1', seedStr: 'SC-CLR001' }));
  saveMistakes([makeValidMistake({ id: 'm-clr-1' })]);
  const styleState = createDefaultStyleState();
  styleState.habits.sampleCount = 9;
  saveStyleState(styleState);

  clearEpisodeHistory();
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
  assert.deepEqual(loadEpisodeHistory(), []);

  clearMistakes();
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
  assert.deepEqual(loadMistakes(), []);

  resetLearnedHabits(styleState);
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
  assert.equal(loadStyleState().habits.sampleCount, 0);

  // 4b. 配额淘汰（历史档案）：设紧字节上限逼迫降级裁剪旧局，最新局仍应保住且 sentinel 完好
  const epA = makeValidEpisode({ id: 'ep-q-1', seedStr: 'SC-QUOTA1' });
  const epB = makeValidEpisode({ id: 'ep-q-2', seedStr: 'SC-QUOTA2', scenarioId: 'scn-late-defense' });
  const singleEpBytes = JSON.stringify([epA]).length;
  // 配额只够 1 局完整快照 + sentinel，不够 2 局完整快照
  mockStorage._setMaxBytes(singleEpBytes + SENTINEL_KEY.length + SENTINEL_VAL.length + EPISODES_KEY.length + 1200);
  assert.equal(saveEpisodeToHistory(epA), true);
  assert.equal(saveEpisodeToHistory(epB), true);

  const histAfterQuota = loadEpisodeHistory();
  assert.ok(histAfterQuota.length >= 1, 'Newest episode must survive quota eviction');
  assert.equal(histAfterQuota[0].id, 'ep-q-2');
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);

  // 4c. 配额淘汰（错题本）：优先淘汰最旧已掌握错题，保住未掌握错题且绝不碰 sentinel
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);
  const mUnmastered = makeValidMistake({ id: 'm-q-keep', mastered: false });
  const mMasteredOld = makeValidMistake({ id: 'm-q-old-mastered', mastered: true, scenarioId: 'scn-late-defense' });
  const oneMistakeBytes = JSON.stringify([mUnmastered]).length;
  mockStorage._setMaxBytes(oneMistakeBytes + SENTINEL_KEY.length + SENTINEL_VAL.length + MISTAKES_KEY.length + 800);

  saveMistakes([mUnmastered, mMasteredOld]);
  const mistakesAfterQuota = loadMistakes();
  assert.equal(mistakesAfterQuota.length, 1);
  assert.equal(mistakesAfterQuota[0].id, 'm-q-keep', 'Quota eviction must evict oldest mastered mistake first');
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
});

// ---------- 2. 恢复后 ReviewStudioUI / Replay / Mistake / What-If 协同一致性 ----------

test('5. ReviewStudioUI: 恢复后历史档案零幽灵行，贯通总评/回放/推演与反事实+分叉', async () => {
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);

  const validEp = makeValidEpisode({ id: 'ep-keep-01', seedStr: 'SC-KEEP01' });
  mockStorage.setItem(
    EPISODES_KEY,
    JSON.stringify([null, {}, { id: 'bad', steps: 'bad' }, validEp]),
  );

  const { dialogEl } = setupFreshDomEnv();
  const forkCalls = [];
  const ui = new ReviewStudioUI({
    dialogEl,
    onForkToLive: (ep, stepIdx, alt) => forkCalls.push({ ep, stepIdx, alt }),
  });

  // 打开历史档案：精确渲染 1 行 SC-KEEP01，零幽灵行
  ui.openHistory();
  assert.equal(dialogEl.open, true);
  const historyRows = ui.rootEl.querySelectorAll('tr.rs-history-row');
  assert.equal(historyRows.length, 1, 'History table must render 1 valid row and 0 ghost rows');
  assert.ok(historyRows[0].textContent.includes('SC-KEEP01'));
  assert.ok(!ui.rootEl.textContent.includes('NaN'));
  assert.ok(!ui.rootEl.textContent.includes('undefined'));

  // 点击历史行「打开复盘」进入 Overview
  const openBtn = historyRows[0].querySelector('button[data-action="history-open"][data-tab="overview"]');
  clickElement(openBtn);
  assert.equal(ui.activeTab, 'overview');
  assert.equal(ui.episode.seedStr, 'SC-KEEP01');
  const overviewPanel = ui.rootEl.querySelector('[data-panel-body="overview"]');
  assert.ok(overviewPanel.textContent.includes('SC-KEEP01'));
  assert.ok(!overviewPanel.textContent.includes('NaN'));

  // 切换到 Replay
  const replayTabBtn = ui.rootEl.querySelector('#rs-tab-replay');
  clickElement(replayTabBtn);
  assert.equal(ui.activeTab, 'replay');
  const replayPanel = ui.rootEl.querySelector('[data-panel-body="replay"]');
  assert.ok(replayPanel.querySelector('[data-role="replay-table-wrap"]'));
  assert.ok(replayPanel.querySelector('[data-action="fork-current"]'));

  // 切换到 What-If 并运行真实反事实推演与 buildForkState
  const whatifTabBtn = ui.rootEl.querySelector('#rs-tab-whatif');
  clickElement(whatifTabBtn);
  assert.equal(ui.activeTab, 'whatif');
  assert.ok(ui.whatIfAlts.length >= 2);
  const pickedAlt = ui.whatIfAlts.find((a) => a.key === ui.selectedAltKey && !a.isActual)
    || ui.whatIfAlts.find((a) => !a.isActual);
  assert.ok(pickedAlt, 'Must have a non-actual alternative action on recovered episode');

  const cfRes = await runCounterfactual(ui.episode, ui.whatIfStepIndex, pickedAlt.rawAction, {
    monteCarloRuns: 4,
  });
  assert.equal(cfRes.exactWall.alt.finalScores.reduce((a, b) => a + b, 0), 400);
  assert.ok(Number.isFinite(cfRes.monteCarlo.altAvgScore));

  // 通过 UI 点击「按替代打法接管重打」验证 buildForkState 108 张守恒
  const forkAltBtn = ui.rootEl.querySelector('button[data-action="fork-whatif-alt"]');
  // 若还未把结果渲染进 panel，直接对原位分叉按钮验证（结果面板外始终有 fork-whatif-orig）
  const forkOrigBtn = ui.rootEl.querySelector('button[data-action="fork-whatif-orig"]');
  clickElement(forkAltBtn || forkOrigBtn);
  assert.equal(forkCalls.length, 1);
  const fork = buildForkState(forkCalls[0].ep, forkCalls[0].stepIdx, pickedAlt.rawAction);
  assert.ok(fork && fork.snapshot);
  assert.equal(fork.wallStacks.length, 54);
  assert.equal(fork.forkMeta.sourceSeedStr, 'SC-KEEP01');
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
});

test('6. ReviewStudioUI: 错题盲测重考、揭晓后二次探索点击不覆写掌握度、新实例重载精确回读', () => {
  mockStorage._reset();
  mockStorage.setItem(SENTINEL_KEY, SENTINEL_VAL);

  const validEp = makeValidEpisode({ id: 'ep-keep-01', seedStr: 'SC-KEEP01' });
  const mValidKeep = makeValidMistake({ id: 'm-valid-keep', episodeId: 'ep-keep-01', seedStr: 'SC-KEEP01' });
  const mValidSibling = makeValidMistake({
    id: 'm-valid-sibling',
    episodeId: 'ep-sib-02',
    seedStr: 'SC-SIB02',
    scenarioId: 'scn-late-defense',
    title: '残局防点炮 · 兄弟错题',
  });

  mockStorage.setItem(EPISODES_KEY, JSON.stringify([null, { id: 'bad', steps: 'bad' }, validEp]));
  mockStorage.setItem(
    MISTAKES_KEY,
    JSON.stringify([
      null,
      { id: 'm-corrupt', attempts: 1, lastResult: {} },
      mValidKeep,
      mValidSibling,
    ]),
  );

  // 第 1 个 ReviewStudioUI 实例：打开 Tab 5 错题特训
  const env1 = setupFreshDomEnv();
  const ui1 = new ReviewStudioUI({ dialogEl: env1.dialogEl });
  ui1.openDrillBank(null);

  const drillPanel1 = ui1.rootEl.querySelector('[data-panel-body="drillbank"]');
  const drillHtml1 = drillPanel1.innerHTML;
  assert.ok(!drillHtml1.includes('undefined分'), 'Must not render undefined分');
  assert.ok(!drillHtml1.includes('null分'), 'Must not render null分');
  assert.ok(!drillHtml1.includes('NaN'), 'Must not render NaN');

  // 验证 m-valid-keep 可重考，m-corrupt 安全禁用且无法进入测验
  const keepRedoBtn = drillPanel1.querySelector('button[data-action="drill-start-mistake"][data-mistake-id="m-valid-keep"]');
  assert.ok(keepRedoBtn && keepRedoBtn.disabled === false, 'm-valid-keep redo button must be enabled');

  const corruptRedoBtn = drillPanel1.querySelector('button[data-action="drill-start-mistake"][data-mistake-id="m-corrupt"]');
  const corruptWhatIfBtn = drillPanel1.querySelector('button[data-action="drill-mistake-whatif"][data-mistake-id="m-corrupt"]');
  if (corruptRedoBtn) {
    assert.equal(corruptRedoBtn.disabled, true, 'm-corrupt redo button must be safely disabled');
    assert.equal(corruptWhatIfBtn.disabled, true, 'm-corrupt whatif button must be safely disabled');
  }
  ui1._startMistakeQuiz('m-corrupt');
  assert.equal(ui1.activeQuiz, null, 'Corrupt snapshot-less mistake must not launch quiz stage');

  // 点击进入 m-valid-keep 盲测重考
  clickElement(keepRedoBtn);
  assert.ok(ui1.activeQuiz && ui1.activeQuiz.id === 'm-valid-keep');
  assert.equal(ui1.activeQuiz.godMode, false);
  assert.equal(ui1.activeQuiz.hasRecordedBlindAttempt, false);

  // 找出当前牌风下最优的打牌选项（高分 >= 90）和另一个次优选项用于二次探索点击
  const activeProf = ui1.activeStyleProfile;
  const altsByScore = getAlternativeActionsForStep(ui1.activeQuiz.episode, ui1.activeQuiz.stepIndex, activeProf);
  const bestCode = altsByScore[0].code;
  const worstCode = altsByScore[altsByScore.length - 1].code;
  assert.notEqual(bestCode, worstCode);

  const bestOpt = ui1.activeQuiz.options.find((o) => o.tile?.code === bestCode);
  const worstOpt = ui1.activeQuiz.options.find((o) => o.tile?.code === worstCode);
  assert.ok(bestOpt && worstOpt);

  // 首次盲测点击最优项 -> 记入掌握度
  const bestBtn = ui1.rootEl.querySelector(`button[data-action="quiz-pick-option"][data-key="${bestOpt.key}"]`);
  clickElement(bestBtn);
  assert.equal(ui1.activeQuiz.hasRecordedBlindAttempt, true);
  assert.ok(ui1.activeQuiz.evalResult.score >= 90, `Expected optimal pick >=90, got ${ui1.activeQuiz.evalResult.score}`);

  const afterFirstClick = loadMistakes().find((m) => m.id === 'm-valid-keep');
  assert.equal(afterFirstClick.attempts, 1);
  assert.equal(afterFirstClick.correctStreak, 1);
  assert.equal(afterFirstClick.mastered, true);
  const firstRecordedResult = cloneJson(afterFirstClick.lastResult);
  assert.equal(firstRecordedResult.passed, true);

  // 揭晓答案后二次探索点击次优选项 -> UI 允许切换试评，但绝不可覆写持久化 attempts / mastery / lastResult！
  const worstBtn = ui1.rootEl.querySelector(`button[data-action="quiz-pick-option"][data-key="${worstOpt.key}"]`);
  clickElement(worstBtn);
  assert.equal(ui1.activeQuiz.chosenKey, worstOpt.key, 'Exploratory click should still preview chosen option');

  const afterExploreClick = loadMistakes().find((m) => m.id === 'm-valid-keep');
  assert.equal(afterExploreClick.attempts, 1, 'Second exploratory click must NOT increment attempts');
  assert.equal(afterExploreClick.correctStreak, 1, 'Second exploratory click must NOT reset correctStreak');
  assert.equal(afterExploreClick.mastered, true, 'Second exploratory click must NOT overwrite mastery');
  assert.deepEqual(afterExploreClick.lastResult, firstRecordedResult, 'Second exploratory click must NOT overwrite lastResult');

  // 兄弟错题不受影响
  const sibPersisted = loadMistakes().find((m) => m.id === 'm-valid-sibling');
  assert.equal(sibPersisted.attempts, 0);
  assert.equal(sibPersisted.mastered, false);

  // 第 2 个全新 ReviewStudioUI 实例（模拟页面刷新重载）：精确回读掌握状态与历史档案
  const env2 = setupFreshDomEnv();
  const ui2 = new ReviewStudioUI({ dialogEl: env2.dialogEl });
  ui2.openDrillBank(null);

  const reloadedKeep = ui2.cachedMistakes.find((m) => m.id === 'm-valid-keep');
  assert.equal(reloadedKeep.mastered, true);
  assert.equal(reloadedKeep.attempts, 1);
  assert.deepEqual(reloadedKeep.lastResult, firstRecordedResult);

  const drillPanel2 = ui2.rootEl.querySelector('[data-panel-body="drillbank"]');
  assert.ok(drillPanel2.textContent.includes('已掌握'));
  assert.ok(drillPanel2.textContent.includes('已重考 1 次'));

  ui2.openHistory();
  const rows2 = ui2.rootEl.querySelectorAll('tr.rs-history-row');
  assert.equal(rows2.length, 1);
  assert.ok(rows2[0].textContent.includes('SC-KEEP01'));
  assert.equal(mockStorage.getItem(SENTINEL_KEY), SENTINEL_VAL);
});

test('7. ReviewStudioUI: 进行中反事实推演竞态取消（切替代牌 / 改 MC 局数 / 切至 Tab 5 错题特训）', async () => {
  mockStorage._reset();
  const validEp = makeValidEpisode({ id: 'ep-race-01', seedStr: 'SC-RACE01' });
  const { dialogEl } = setupFreshDomEnv();
  const ui = new ReviewStudioUI({ dialogEl });

  // 轻量捕获真实 _runWhatIfSimulation 返回的 Promise（不替换其任何内部逻辑）
  let pendingSimPromise = null;
  const origRun = ui._runWhatIfSimulation.bind(ui);
  ui._runWhatIfSimulation = (...args) => {
    const p = origRun(...args);
    pendingSimPromise = p;
    return p;
  };

  ui.openEpisode(validEp, 0, 'whatif');
  const nonActualAlts = ui.whatIfAlts.filter((a) => !a.isActual);
  assert.ok(nonActualAlts.length >= 2, 'Need at least 2 non-actual alts to test race cancellation');
  const alt1 = nonActualAlts[0];
  const alt2 = nonActualAlts[1];

  // 切到 12 局快速采样（runCounterfactual 每 4 局 setTimeout(0) 让出事件循环，必定存在真实进行中窗口）
  clickElement(ui.rootEl.querySelector('button[data-action="whatif-set-mc"][data-count="12"]'));
  clickElement(ui.rootEl.querySelector(`button[data-action="whatif-pick-alt"][data-key="${alt1.key}"]`));

  // 场景 A：推演进行中触发 whatif-pick-alt 切换替代方案
  clickElement(ui.rootEl.querySelector('button[data-action="whatif-run"]'));
  assert.equal(ui.isSimulating, true, 'Simulation must be in-flight before yielding');
  const simA = pendingSimPromise;

  clickElement(ui.rootEl.querySelector(`button[data-action="whatif-pick-alt"][data-key="${alt2.key}"]`));
  assert.equal(ui.selectedAltKey, alt2.key);
  assert.equal(ui.isSimulating, false);
  await simA;

  assert.equal(ui.selectedAltKey, alt2.key, 'Stale simulation must not revert newly picked alt');
  assert.equal(ui.cfResult, null, 'Stale simulation must not write cfResult after whatif-pick-alt');
  assert.equal(ui.isSimulating, false);

  // 场景 B：推演进行中触发 whatif-set-mc 改变采样局数
  clickElement(ui.rootEl.querySelector('button[data-action="whatif-run"]'));
  assert.equal(ui.isSimulating, true);
  const simB = pendingSimPromise;

  clickElement(ui.rootEl.querySelector('button[data-action="whatif-set-mc"][data-count="20"]'));
  assert.equal(ui.mcCount, 20);
  assert.equal(ui.isSimulating, false);
  await simB;

  assert.equal(ui.mcCount, 20);
  assert.equal(ui.cfResult, null, 'Stale simulation must not write cfResult after whatif-set-mc');
  assert.equal(ui.isSimulating, false);

  // 场景 C：推演进行中切换至 Tab 5（drillbank），旧推演落盘不得劫持或覆写 Tab 5 视图
  clickElement(ui.rootEl.querySelector('button[data-action="whatif-set-mc"][data-count="12"]'));
  clickElement(ui.rootEl.querySelector('button[data-action="whatif-run"]'));
  assert.equal(ui.isSimulating, true);
  const simC = pendingSimPromise;

  clickElement(ui.rootEl.querySelector('#rs-tab-drillbank'));
  assert.equal(ui.activeTab, 'drillbank');
  assert.equal(ui.isSimulating, false);
  await simC;

  assert.equal(ui.activeTab, 'drillbank', 'Stale simulation must not hijack activeTab');
  assert.equal(ui.cfResult, null, 'Stale simulation must not populate cfResult after switching tab');
  assert.equal(ui.isSimulating, false);
  const drillBody = ui.rootEl.querySelector('[data-panel-body="drillbank"]');
  assert.ok(drillBody.querySelector('.drillbank-layout'), 'Tab 5 DrillBank DOM must stay intact');
});

test('8. reEvaluateEpisodeWithStyle: null 步骤、缺失 beforeSnapshot、残缺 pendingClaim.options.hu={} 无崩溃且汇总一致', () => {
  const scDiscard = getCuratedScenarios().find((s) => s.id === 'scn-qingyise-vs-speed');
  const scClaim = getCuratedScenarios().find((s) => s.id === 'scn-qidui-vs-pong');
  const validDiscardStep = cloneJson(scDiscard.episode.steps[0]);
  const partialClaimStep = cloneJson(scClaim.episode.steps[0]);
  // 注入残缺 pendingClaim.options.hu = {}（缺 patterns / multiplier / fan）
  partialClaimStep.beforeSnapshot.pendingClaim = {
    ...partialClaimStep.beforeSnapshot.pendingClaim,
    options: {
      hu: {},
      pong: false,
      kong: false,
    },
  };

  const missingSnapStep = {
    stepIndex: 1,
    turnNumber: 2,
    type: 'DISCARD',
    actorSeat: 0,
    label: '缺失快照的历史步',
    beforeSnapshot: null,
    afterSnapshot: null,
    decisionEval: {
      kind: 'discard',
      score: 78,
      grade: 'A',
      isCriticalMistake: false,
      summary: '快照缺失但保留原评分',
      coachingTip: '稳健过渡',
    },
  };

  const damagedEp = {
    ...cloneJson(scDiscard.episode),
    id: 'ep-reeval-edge',
    seedStr: 'SC-EDGE01',
    steps: [
      null,
      missingSnapStep,
      { ...partialClaimStep, stepIndex: 2 },
      { ...validDiscardStep, stepIndex: 3 },
    ],
  };

  for (const mode of ['big_hand', 'fast_safe', 'balanced']) {
    const profile = resolveStyleProfile(null, mode);
    const res = reEvaluateEpisodeWithStyle(damagedEp, profile);
    assert.equal(res.steps.length, 3, 'null step must be stripped');
    assert.ok(res.evalSummary, 'evalSummary must be computed');
    assert.ok(Number.isFinite(res.evalSummary.overallScore));
    assert.ok(!res.evalSummary.verdict.includes('NaN'));

    // 缺失快照步骤保留原评分，残缺 hu:{} 的 CLAIM 步骤正常重评无崩溃
    assert.equal(res.steps[0].decisionEval.score, 78);
    assert.ok(res.steps[1].decisionEval && Number.isFinite(res.steps[1].decisionEval.score));
    assert.ok(res.steps[2].decisionEval && Number.isFinite(res.steps[2].decisionEval.score));

    for (const val of Object.values(res.evalSummary.dimensions)) {
      assert.ok(Number.isFinite(val), `Dimension score must be finite in ${mode} mode`);
    }
    for (const pt of res.evalSummary.keyTurningPoints) {
      assert.ok(Number.isFinite(pt.score), `keyTurningPoints score must be finite in ${mode} mode`);
    }
  }
});

// ---------- 3. 生产一致性缺陷回归探针（精确锁定跨模块状态不一致） ----------

test('9. [一致性缺陷探针 #1] 快照缺失的损坏错题不可重考，掌握全部可重考错题后 Tab 5 角标与未掌握计数不应虚增', () => {
  mockStorage._reset();
  const mValidKeep = makeValidMistake({ id: 'm-valid-keep', seedStr: 'SC-KEEP01' });

  // 混合存储：仅 1 道可重考有效错题 + 1 道无快照损坏错题 m-corrupt
  mockStorage.setItem(
    MISTAKES_KEY,
    JSON.stringify([
      null,
      { id: 'm-corrupt', attempts: 1, lastResult: {} },
      mValidKeep,
    ]),
  );

  const { dialogEl } = setupFreshDomEnv();
  const ui = new ReviewStudioUI({ dialogEl });
  ui.openDrillBank(null);

  // 通过盲测掌握唯一可重考的 m-valid-keep
  clickElement(ui.rootEl.querySelector('button[data-action="drill-start-mistake"][data-mistake-id="m-valid-keep"]'));
  const alts = getAlternativeActionsForStep(ui.activeQuiz.episode, ui.activeQuiz.stepIndex, ui.activeStyleProfile);
  const bestOpt = ui.activeQuiz.options.find((o) => o.tile?.code === alts[0].code);
  clickElement(ui.rootEl.querySelector(`button[data-action="quiz-pick-option"][data-key="${bestOpt.key}"]`));

  // 此时唯一可重考错题已掌握，m-corrupt 按钮永久 disabled 且永远无法被掌握
  assert.equal(loadMistakes().find((m) => m.id === 'm-valid-keep').mastered, true);

  // 断言 1：Tab 5 红色警告角标应清零（移除），不应被不可重考的 m-corrupt 永久卡在 "1"
  const tabBadge = ui.rootEl.querySelector('#rs-tab-drillbank .rs-tab-count.is-alert');
  const tabBadgeText = tabBadge ? tabBadge.textContent : null;
  assert.equal(
    tabBadgeText,
    null,
    `Tab 5 alert badge falsely inflated to "${tabBadgeText}" by non-redoable corrupt mistake (beforeSnapshot: null)`,
  );

  // 断言 2：app.js / mistake-bank.js 未掌握角标统计不应被不可重考的损坏条目虚增
  const appBadgeUnmastered = countUnmasteredMistakes(loadMistakes());
  assert.equal(
    appBadgeUnmastered,
    0,
    `unmastered badge count (${appBadgeUnmastered}) falsely counts snapshot-less un-redoable corrupt mistake`,
  );
});

test('10. [一致性缺陷探针 #2] 剥离 null 步骤后的恢复牌局在 ReviewStudioUI 点击接管分叉不得因残留旧 stepIndex 越界失败', () => {
  mockStorage._reset();
  const baseEp = makeValidEpisode({ id: 'ep-null-shift', seedStr: 'SC-SHIFT1' });
  const shiftedEp = {
    ...baseEp,
    steps: [
      null,
      { ...baseEp.steps[0], stepIndex: 1 },
    ],
  };
  mockStorage.setItem(EPISODES_KEY, JSON.stringify([shiftedEp]));

  const [recovered] = loadEpisodeHistory();
  assert.equal(recovered.steps.length, 1);

  const { dialogEl } = setupFreshDomEnv();
  const forkInvocations = [];
  const ui = new ReviewStudioUI({
    dialogEl,
    onForkToLive: (ep, stepIdx, alt) => forkInvocations.push({ ep, stepIdx, alt }),
  });

  ui.openEpisode(recovered, 0, 'replay');
  const forkBtn = ui.rootEl.querySelector('button[data-action="fork-current"]');
  clickElement(forkBtn);
  assert.equal(forkInvocations.length, 1);

  // 模拟 app.js:2491 调用 buildForkState(episode, stepIndex, altAction)
  const { ep, stepIdx, alt } = forkInvocations[0];
  const fork = buildForkState(ep, stepIdx, alt);
  assert.ok(
    fork !== null,
    `buildForkState(episode, ${stepIdx}) returned null because stale stepIndex=${stepIdx} exceeded recovered steps.length=${ep.steps.length}`,
  );
});

test('11. [一致性缺陷探针 #3] 缺失快照步骤携带损坏字符串分数 "NaN" 时，reEvaluateEpisodeWithStyle 产出的 keyTurningPoints 分数不得为 NaN', () => {
  const baseEp = makeValidEpisode({ id: 'ep-nan-turn', seedStr: 'SC-NAN001' });
  const epWithBadScore = {
    ...baseEp,
    steps: [
      {
        stepIndex: 0,
        turnNumber: 3,
        type: 'DISCARD',
        actorSeat: 0,
        label: '缺失快照且分数损坏的记录',
        beforeSnapshot: null,
        afterSnapshot: null,
        decisionEval: {
          kind: 'discard',
          score: 'NaN',
          summary: '历史损坏评分',
        },
      },
    ],
  };

  const reEval = reEvaluateEpisodeWithStyle(epWithBadScore, resolveStyleProfile(null, 'balanced'));
  assert.ok(
    Number.isFinite(reEval.evalSummary.overallScore),
    `Expected finite evalSummary.overallScore, got ${reEval.evalSummary.overallScore}`,
  );
  assert.ok(
    Number.isFinite(reEval.evalSummary.dimensions.safety),
    `Expected finite evalSummary.dimensions.safety, got ${reEval.evalSummary.dimensions.safety}`,
  );
  assert.equal(
    reEval.evalSummary.verdict.includes('NaN'),
    false,
    `evalSummary.verdict leaked "NaN": ${reEval.evalSummary.verdict}`,
  );
  assert.ok(reEval.evalSummary.keyTurningPoints.length === 1);
  assert.ok(
    Number.isFinite(reEval.evalSummary.keyTurningPoints[0].score),
    `Expected finite keyTurningPoints[0].score, got ${reEval.evalSummary.keyTurningPoints[0].score}`,
  );
});
