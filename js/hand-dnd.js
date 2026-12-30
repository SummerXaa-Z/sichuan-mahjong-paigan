/**
 * 手牌单轴拖拽理牌 + 键盘理牌 + 上滑出牌控制器
 * 遵循 Modern Web Guidance:
 * - Pointer Capture + 单一 pointerId 跟踪
 * - 基于布局中点 (offsetLeft + offsetWidth / 2) 计算落点，避免命中动画偏移
 * - 固定定位 drop marker (data-drop + --drop-x/y/w/h)，不克隆元素
 * - 使用 moveBefore() 原子移动节点（带 Safari fallback）+ FLIP 位移动画
 * - 尊重 prefers-reduced-motion
 * - 支持 Escape 取消拖拽 & Space/方向键无障碍键盘理牌 + live region 播报
 */

const REDUCED_MOTION_QUERY = window.matchMedia('(prefers-reduced-motion: reduce)');
const DRAG_THRESHOLD = 7;
const DISCARD_UP_THRESHOLD = -62;
const TOUCH_DISCARD_UP_THRESHOLD = -44;

function prefersReducedMotion() {
  return REDUCED_MOTION_QUERY.matches;
}

function atomicMove(container, item, referenceNode) {
  if ('moveBefore' in Element.prototype) {
    container.moveBefore(item, referenceNode || null);
  } else if (referenceNode) {
    referenceNode.before(item);
  } else {
    container.append(item);
  }
}

export class HandReorderController {
  /**
   * @param {Object} opts
   * @param {HTMLElement} opts.container 手牌行容器（须 position: relative 且祖先无 transform/filter/contain）
   * @param {() => boolean} opts.canDiscard 当前是否允许出牌
   * @param {(tileId: string) => void} opts.onDiscard 出牌回调
   * @param {(orderedIds: string[]) => void} opts.onReorder 顺序变更回调
   * @param {(tileId: string|null) => void} opts.onSelectChange 单击选中变化回调
   * @param {(message: string) => void} opts.announce 无障碍 live region 播报函数
   * @param {() => void} [opts.onPickSound] 拿起音效
   * @param {() => void} [opts.onSnapSound] 落位咔哒音效
   */
  constructor(opts) {
    this.container = opts.container;
    this.canDiscard = opts.canDiscard;
    this.onDiscard = opts.onDiscard;
    this.onReorder = opts.onReorder;
    this.onSelectChange = opts.onSelectChange;
    this.announce = opts.announce;
    this.onPickSound = opts.onPickSound || (() => {});
    this.onSnapSound = opts.onSnapSound || (() => {});
    this.isSwapSelecting = opts.isSwapSelecting || (() => false);
    this.onSwapToggle = opts.onSwapToggle || (() => {});

    this.selectedId = null;
    this.drag = null;
    this.kbGrab = null;
    this.announceTimer = null;

    this.bindEvents();
  }

  getTileElements() {
    return Array.from(this.container.querySelectorAll('.hand-tile'));
  }

  setSelected(tileId) {
    this.selectedId = tileId;
    for (const el of this.getTileElements()) {
      const isSel = el.dataset.tileId === tileId;
      el.classList.toggle('is-selected', isSel);
      el.dataset.selected = isSel ? 'true' : 'false';
    }
    this.onSelectChange(tileId);
  }

  clearSelection() {
    if (this.selectedId !== null) {
      this.setSelected(null);
    }
  }

  bindEvents() {
    this.container.addEventListener('pointerdown', (e) => this.handlePointerDown(e));
    document.addEventListener('pointermove', (e) => this.handlePointerMove(e));
    document.addEventListener('pointerup', (e) => this.handlePointerUp(e));
    document.addEventListener('pointercancel', (e) => this.handlePointerCancel(e));
    this.container.addEventListener('lostpointercapture', (e) => this.handleLostCapture(e));

    this.container.addEventListener('keydown', (e) => this.handleKeyDown(e));
    this.container.addEventListener('focusout', (e) => this.handleFocusOut(e));
    this.container.addEventListener('focusin', (e) => this.handleFocusIn(e));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.drag?.active) {
        e.preventDefault();
        this.cancelPointerDrag(true);
      }
    });
  }

  handlePointerDown(e) {
    if (e.button !== 0) return;
    if (this.drag) return; // 仅跟踪单一 pointerId

    const tile = e.target.closest('.hand-tile');
    if (!tile || !this.container.contains(tile)) return;

    // 取消可能正在进行的键盘抓取
    if (this.kbGrab) this.endKeyboardGrab(false);

    tile.getAnimations().forEach((a) => a.finish());

    const isTouch = e.pointerType === 'touch';
    const isSwapMode = this.isSwapSelecting();
    const touchDragAllowed = !isSwapMode && (!isTouch || tile.classList.contains('is-selected'));

    this.drag = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      touchDragAllowed,
      tile,
      tileId: tile.dataset.tileId,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      startScrollLeft: this.container.scrollLeft,
      active: false,
      discardArmed: false,
      targetRef: null,
      rafId: 0,
      lastFrameTime: 0,
    };

    if (touchDragAllowed) {
      try {
        tile.setPointerCapture(e.pointerId);
      } catch {
        // 忽略虚拟事件无法 capture 的情况
      }
    }
  }

  handlePointerMove(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;

    d.lastX = e.clientX;
    d.lastY = e.clientY;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;

    if (!d.touchDragAllowed) {
      // 触屏未选中态：允许手牌行原生横滑与页面竖滑，仅当明显滑动时放弃点击
      if (Math.hypot(dx, dy) >= DRAG_THRESHOLD) {
        this.cleanupDragState();
      }
      return;
    }

    if (!d.active) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      d.active = true;
      d.tile.classList.add('is-dragging');
      document.documentElement.classList.add('is-tile-dragging');
      this.onPickSound();
      this.startAutoScrollLoop();
    }

    const scrollDelta = this.container.scrollLeft - d.startScrollLeft;
    d.tile.style.translate = `${dx + scrollDelta}px ${dy}px`;

    // 判断是否进入“上滑出牌”意图（移动端触控采用更顺手的 -44px 阈值）
    const upThreshold = d.pointerType === 'touch' ? TOUCH_DISCARD_UP_THRESHOLD : DISCARD_UP_THRESHOLD;
    const allowDiscard = this.canDiscard() && dy < upThreshold && Math.abs(dy) > Math.abs(dx) * 0.85;
    if (allowDiscard !== d.discardArmed) {
      d.discardArmed = allowDiscard;
      d.tile.classList.toggle('is-discard-armed', allowDiscard);
      this.container.classList.toggle('is-discard-zone-armed', allowDiscard);
    }

    if (allowDiscard) {
      this.clearDropMarker();
      d.targetRef = null;
    } else {
      this.updateDropSpot(e.clientX, e.clientY);
    }
  }

  handlePointerUp(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;

    if (!d.active) {
      // 换三张多选阶段：轻点直接切换该牌的换牌勾选态
      const tileId = d.tileId;
      this.cleanupDragState();
      if (this.isSwapSelecting()) {
        this.onPickSound();
        this.onSwapToggle(tileId);
        return;
      }
      // 普通点击：未选中则选中抬起，已选中且可出牌则直接打出！
      if (this.canDiscard() && this.selectedId === tileId) {
        this.clearSelection();
        this.onDiscard(tileId);
      } else if (this.selectedId === tileId) {
        this.clearSelection();
      } else {
        this.onPickSound();
        this.setSelected(tileId);
      }
      return;
    }

    // 正在拖拽释放
    if (d.discardArmed && this.canDiscard()) {
      const tileId = d.tileId;
      this.cleanupDragState();
      this.clearSelection();
      this.onDiscard(tileId);
      return;
    }

    const tile = d.tile;
    const targetRef = d.targetRef;
    const releaseRect = tile.getBoundingClientRect();

    this.stopAutoScrollLoop();
    this.clearDropMarker();
    document.documentElement.classList.remove('is-tile-dragging');

    const isNoOp = targetRef === tile || targetRef === tile.nextElementSibling || (targetRef === null && tile === this.container.lastElementChild);

    if (!isNoOp && targetRef !== undefined) {
      this.moveTileWithFlip(tile, targetRef, releaseRect);
      this.onSnapSound();
      const orderedIds = this.getTileElements().map((el) => el.dataset.tileId);
      this.onReorder(orderedIds);
      this.announcePosition(tile);
    } else {
      // 回到原位平滑回弹
      tile.style.translate = '';
      tile.classList.remove('is-dragging', 'is-discard-armed');
      this.animateSingleFromRect(tile, releaseRect);
    }

    this.drag = null;
  }

  handlePointerCancel(e) {
    if (!this.drag || e.pointerId !== this.drag.pointerId) return;
    this.cancelPointerDrag(false);
  }

  handleLostCapture(e) {
    if (!this.drag || e.pointerId !== this.drag.pointerId) return;
    if (this.drag.active) {
      this.cancelPointerDrag(false);
    } else {
      this.cleanupDragState();
    }
  }

  cancelPointerDrag(shouldAnnounce) {
    const d = this.drag;
    if (!d) return;
    const tile = d.tile;
    const releaseRect = tile.getBoundingClientRect();
    this.cleanupDragState();
    tile.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.animateSingleFromRect(tile, releaseRect);
    if (shouldAnnounce) {
      this.debouncedAnnounce(`已取消移动${tile.dataset.tileLabel || '手牌'}，已回到原位`);
    }
  }

  cleanupDragState() {
    const d = this.drag;
    if (!d) return;
    this.stopAutoScrollLoop();
    this.clearDropMarker();
    d.tile.style.translate = '';
    d.tile.classList.remove('is-dragging', 'is-discard-armed');
    this.container.classList.remove('is-discard-zone-armed');
    document.documentElement.classList.remove('is-tile-dragging');
    this.drag = null;
  }

  /**
   * 通过布局中点计算落点并更新固定定位金色插槽标线（同时支持单行桌面与 2 行 7+7 移动端手牌）
   */
  updateDropSpot(clientX, clientY = null) {
    const d = this.drag;
    if (!d) return;
    const containerRect = this.container.getBoundingClientRect();
    const clampedClientX = Math.max(containerRect.left, Math.min(containerRect.right, clientX));
    const pointerInContentX =
      clampedClientX - containerRect.left - this.container.clientLeft + this.container.scrollLeft;

    const siblings = this.getTileElements();
    if (siblings.length === 0) return;

    // 检测是否换行成多行（例如移动端 7+7 双排手牌），若是则按最近行筛选
    let rowSiblings = siblings;
    const firstTop = siblings[0].offsetTop;
    const isWrapped = siblings.some((el) => Math.abs(el.offsetTop - firstTop) > el.offsetHeight * 0.45);
    if (isWrapped && typeof clientY === 'number') {
      const pointerInContentY =
        clientY - containerRect.top - this.container.clientTop + this.container.scrollTop;
      const rows = [];
      for (const item of siblings) {
        const centerY = item.offsetTop + item.offsetHeight / 2;
        let group = rows.find((r) => Math.abs(r.centerY - centerY) < item.offsetHeight * 0.5);
        if (!group) {
          group = { centerY, items: [] };
          rows.push(group);
        }
        group.items.push(item);
      }
      rows.sort((a, b) => Math.abs(a.centerY - pointerInContentY) - Math.abs(b.centerY - pointerInContentY));
      if (rows[0]) rowSiblings = rows[0].items;
    }

    let refNode = null;
    for (const item of rowSiblings) {
      const midpoint = item.offsetLeft + item.offsetWidth / 2;
      if (pointerInContentX < midpoint) {
        refNode = item;
        break;
      }
    }
    // 若落在某一行（非最后一行）末尾，插入点应为该行最后一张的下一兄弟节点（而非整组末尾）
    if (refNode === null && rowSiblings !== siblings) {
      const lastInRow = rowSiblings[rowSiblings.length - 1];
      refNode = lastInRow.nextElementSibling || null;
    }

    d.targetRef = refNode;

    // 落在原位不显示标线
    if (refNode === d.tile || refNode === d.tile.nextElementSibling || (refNode === null && d.tile === siblings[siblings.length - 1])) {
      this.clearDropMarker();
      return;
    }

    // 计算标线精确位置（邻居 getBoundingClientRect 间隙中点）
    let markerX;
    let markerTop;
    let markerHeight;

    if (refNode && rowSiblings.includes(refNode)) {
      const nextRect = refNode.getBoundingClientRect();
      const idxInRow = rowSiblings.indexOf(refNode);
      const prevEl = idxInRow > 0 ? rowSiblings[idxInRow - 1] : null;
      if (prevEl && prevEl !== d.tile) {
        const prevRect = prevEl.getBoundingClientRect();
        markerX = (prevRect.right + nextRect.left) / 2;
      } else if (prevEl === d.tile && idxInRow > 1) {
        const prev2Rect = rowSiblings[idxInRow - 2].getBoundingClientRect();
        markerX = (prev2Rect.right + nextRect.left) / 2;
      } else {
        markerX = nextRect.left - 3;
      }
      markerTop = nextRect.top;
      markerHeight = nextRect.height;
    } else {
      const last = rowSiblings[rowSiblings.length - 1];
      const lastRect = last.getBoundingClientRect();
      markerX = lastRect.right + 4;
      markerTop = lastRect.top;
      markerHeight = lastRect.height;
    }

    this.container.setAttribute('data-drop', 'inline');
    this.container.style.setProperty('--drop-x', `${markerX.toFixed(1)}px`);
    this.container.style.setProperty('--drop-y', `${markerTop.toFixed(1)}px`);
    this.container.style.setProperty('--drop-h', `${markerHeight.toFixed(1)}px`);
  }

  clearDropMarker() {
    this.container.removeAttribute('data-drop');
    this.container.style.removeProperty('--drop-x');
    this.container.style.removeProperty('--drop-y');
    this.container.style.removeProperty('--drop-h');
  }

  startAutoScrollLoop() {
    const tick = (now) => {
      const d = this.drag;
      if (!d || !d.active) return;
      if (!d.lastFrameTime) d.lastFrameTime = now;
      const dt = Math.min(40, now - d.lastFrameTime);
      d.lastFrameTime = now;

      if (this.container.scrollWidth > this.container.clientWidth + 2) {
        const rect = this.container.getBoundingClientRect();
        const zone = Math.min(d.tile.offsetWidth, rect.width / 3);
        let speed = 0;
        if (d.lastX < rect.left + zone) {
          const depth = Math.min(2, (rect.left + zone - d.lastX) / zone);
          speed = -0.35 * depth * dt;
        } else if (d.lastX > rect.right - zone) {
          const depth = Math.min(2, (d.lastX - (rect.right - zone)) / zone);
          speed = 0.35 * depth * dt;
        }
        if (speed !== 0) {
          const before = this.container.scrollLeft;
          this.container.scrollLeft += speed;
          if (this.container.scrollLeft !== before) {
            const dx = d.lastX - d.startX;
            const dy = d.lastY - d.startY;
            const scrollDelta = this.container.scrollLeft - d.startScrollLeft;
            d.tile.style.translate = `${dx + scrollDelta}px ${dy}px`;
            if (!d.discardArmed) this.updateDropSpot(d.lastX, d.lastY);
          }
        }
      }
      d.rafId = requestAnimationFrame(tick);
    };
    this.drag.rafId = requestAnimationFrame(tick);
  }

  stopAutoScrollLoop() {
    if (this.drag?.rafId) {
      cancelAnimationFrame(this.drag.rafId);
      this.drag.rafId = 0;
    }
  }

  /**
   * 原子移动 DOM 节点并用 FLIP 动画平滑过渡所有受影响兄弟牌与被拖牌
   */
  moveTileWithFlip(tile, referenceNode, draggedReleaseRect = null) {
    const items = this.getTileElements();
    const beforeRects = new Map();
    for (const el of items) {
      el.getAnimations().forEach((a) => a.finish());
      beforeRects.set(el, el.getBoundingClientRect());
    }

    tile.style.translate = '';
    atomicMove(this.container, tile, referenceNode);
    tile.scrollIntoView({ block: 'nearest', inline: 'nearest' });

    if (prefersReducedMotion()) {
      tile.classList.remove('is-dragging', 'is-discard-armed');
      return;
    }

    for (const el of items) {
      const first = el === tile && draggedReleaseRect ? draggedReleaseRect : beforeRects.get(el);
      const last = el.getBoundingClientRect();
      const dx = first.left - last.left;
      const dy = first.top - last.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

      const anim = el.animate(
        [{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }],
        {
          duration: el === tile ? 210 : 185,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        },
      );
      if (el === tile) {
        anim.onfinish = () => {
          if (this.drag?.tile !== tile) {
            tile.classList.remove('is-dragging', 'is-discard-armed');
          }
        };
      }
    }

    // 若释放位置与最终位置几乎重合，直接卸除拖拽态
    if (draggedReleaseRect) {
      const finalRect = tile.getBoundingClientRect();
      if (Math.abs(draggedReleaseRect.left - finalRect.left) < 0.5 && Math.abs(draggedReleaseRect.top - finalRect.top) < 0.5) {
        tile.classList.remove('is-dragging', 'is-discard-armed');
      }
    }
  }

  animateSingleFromRect(tile, fromRect) {
    if (prefersReducedMotion()) return;
    const toRect = tile.getBoundingClientRect();
    const dx = fromRect.left - toRect.left;
    const dy = fromRect.top - toRect.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    tile.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }], {
      duration: 180,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });
  }

  // ---------- 键盘无障碍理牌（Space 抓起，←/→ 移位，Space 放下，Esc 取消，Enter 打牌） ----------

  handleFocusIn(e) {
    const tile = e.target.closest('.hand-tile');
    if (!tile) return;
    if (tile.matches(':focus-visible') && tile.getAnimations().length === 0) {
      tile.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  handleFocusOut(e) {
    if (!this.kbGrab) return;
    if (this.kbGrab.ignoreBlur) return;
    const leaving = e.target.closest('.hand-tile');
    if (leaving === this.kbGrab.tile) {
      this.endKeyboardGrab(false);
    }
  }

  handleKeyDown(e) {
    const tile = e.target.closest('.hand-tile');
    if (!tile || !this.container.contains(tile)) return;

    // 空格：切换键盘抓牌理牌状态
    if (e.key === ' ') {
      e.preventDefault();
      if (this.kbGrab && this.kbGrab.tile === tile) {
        this.endKeyboardGrab(false);
      } else {
        this.startKeyboardGrab(tile);
      }
      return;
    }

    // Enter：换三张阶段切换勾选；抓牌状态下放下；非抓牌且轮到出牌则打出该牌
    if (e.key === 'Enter') {
      e.preventDefault();
      if (this.isSwapSelecting()) {
        this.onPickSound();
        this.onSwapToggle(tile.dataset.tileId);
      } else if (this.kbGrab && this.kbGrab.tile === tile) {
        this.endKeyboardGrab(false);
      } else if (this.canDiscard()) {
        this.clearSelection();
        this.onDiscard(tile.dataset.tileId);
      } else {
        this.setSelected(tile.dataset.tileId);
      }
      return;
    }

    if (e.key === 'Escape' && this.kbGrab) {
      e.preventDefault();
      this.endKeyboardGrab(true);
      return;
    }

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (this.kbGrab && this.kbGrab.tile === tile) {
        e.preventDefault();
        this.moveKeyboardTile(tile, e.key === 'ArrowLeft' ? -1 : 1);
      } else {
        // 非抓取态：左右键切换焦点到相邻手牌
        const target = e.key === 'ArrowLeft' ? tile.previousElementSibling : tile.nextElementSibling;
        if (target?.classList.contains('hand-tile')) {
          e.preventDefault();
          target.focus();
        }
      }
    }
  }

  startKeyboardGrab(tile) {
    const siblings = this.getTileElements();
    this.kbGrab = {
      tile,
      originalIndex: siblings.indexOf(tile),
      moved: false,
      ignoreBlur: false,
    };
    tile.classList.add('is-kb-grabbed');
    tile.setAttribute('aria-pressed', 'true');
    this.onPickSound();
    this.debouncedAnnounce(
      `已拿起${tile.dataset.tileLabel || '手牌'}，按左右方向键移动位置，按空格放下，按 Esc 取消`,
    );
  }

  moveKeyboardTile(tile, delta) {
    const siblings = this.getTileElements();
    const idx = siblings.indexOf(tile);
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= siblings.length) return;

    const refNode = delta < 0 ? siblings[nextIdx] : siblings[nextIdx].nextElementSibling;
    this.kbGrab.ignoreBlur = true;
    this.moveTileWithFlip(tile, refNode);
    tile.focus({ preventScroll: true });
    this.kbGrab.ignoreBlur = false;
    this.kbGrab.moved = true;

    this.onSnapSound();
    const orderedIds = this.getTileElements().map((el) => el.dataset.tileId);
    this.onReorder(orderedIds);
    this.announcePosition(tile);
  }

  endKeyboardGrab(restoreOriginal) {
    const g = this.kbGrab;
    if (!g) return;
    const { tile, originalIndex, moved } = g;

    if (restoreOriginal && moved) {
      const siblings = this.getTileElements();
      const without = siblings.filter((el) => el !== tile);
      const refNode = without[originalIndex] || null;
      g.ignoreBlur = true;
      this.moveTileWithFlip(tile, refNode);
      tile.focus({ preventScroll: true });
      g.ignoreBlur = false;
      const orderedIds = this.getTileElements().map((el) => el.dataset.tileId);
      this.onReorder(orderedIds);
      this.debouncedAnnounce(`已取消移动${tile.dataset.tileLabel || '手牌'}，回到第 ${originalIndex + 1} 位`);
    } else {
      const pos = this.getTileElements().indexOf(tile) + 1;
      this.debouncedAnnounce(`已放下${tile.dataset.tileLabel || '手牌'}在第 ${pos} 位`);
    }

    tile.classList.remove('is-kb-grabbed');
    tile.setAttribute('aria-pressed', 'false');
    this.kbGrab = null;
  }

  announcePosition(tile) {
    const list = this.getTileElements();
    const pos = list.indexOf(tile) + 1;
    this.debouncedAnnounce(`${tile.dataset.tileLabel || '手牌'}已移至第 ${pos} / ${list.length} 位`);
  }

  debouncedAnnounce(text) {
    clearTimeout(this.announceTimer);
    this.announce('');
    this.announceTimer = setTimeout(() => {
      this.announce(text);
    }, 120);
  }
}
