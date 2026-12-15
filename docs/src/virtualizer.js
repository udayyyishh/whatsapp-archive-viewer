/**
 * 60fps variable-height virtual scroller with ResizeObserver height caching
 * and mobile CSS scroll-height scaling for 100,000+ messages.
 */

const MAX_DOM_SCROLL_PX = 10_000_000;
const OVERSCAN_ROWS = 14;

export class VirtualScroller {
  constructor({ scrollerEl, spacerEl, viewportEl, renderRow, estimateRowHeight, onVisibleRange }) {
    this.scrollerEl = scrollerEl;
    this.spacerEl = spacerEl;
    this.viewportEl = viewportEl;
    this.renderRow = renderRow;
    this.estimateRowHeight = estimateRowHeight;
    this.onVisibleRange = onVisibleRange || null;

    this.count = 0;
    this.heights = new Float32Array(0);
    this.offsets = new Float64Array(1);
    this.totalVirtualHeight = 0;
    this.domHeight = 0;
    this.scale = 1;

    this.mounted = new Map();
    this.firstVisibleIdx = 0;
    this.rafPending = false;
    this.suppressAnchor = false;
    this.flashIndex = -1;

    this._onScroll = () => this._scheduleRender();
    this._onResize = () => this._scheduleRender();

    this.scrollerEl.addEventListener("scroll", this._onScroll, { passive: true });
    window.addEventListener("resize", this._onResize, { passive: true });

    this.resizeObserver = new ResizeObserver((entries) => {
      if (!this.count) return;
      let minDirty = this.count;
      let anchorDelta = 0;

      for (const entry of entries) {
        const el = entry.target;
        const idx = Number(el.dataset.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= this.count) continue;

        const measured = Math.ceil(entry.contentRect.height);
        if (measured <= 0) continue;

        const prev = this.heights[idx];
        if (Math.abs(measured - prev) >= 2) {
          const diff = measured - prev;
          this.heights[idx] = measured;
          if (idx < minDirty) minDirty = idx;
          if (idx < this.firstVisibleIdx) {
            anchorDelta += diff;
          }
        }
      }

      if (minDirty < this.count) {
        this._rebuildOffsets(minDirty);
        if (!this.suppressAnchor && anchorDelta !== 0) {
          this.suppressAnchor = true;
          this.scrollerEl.scrollTop += anchorDelta / this.scale;
          requestAnimationFrame(() => {
            this.suppressAnchor = false;
          });
        }
        this._scheduleRender();
      }
    });
  }

  setItems(count) {
    this.clearMounted();
    this.count = count;
    this.heights = new Float32Array(count);
    this.offsets = new Float64Array(count + 1);

    for (let i = 0; i < count; i++) {
      this.heights[i] = this.estimateRowHeight(i);
    }
    this._rebuildOffsets(0);
    this._renderNow();
  }

  clearMounted() {
    for (const el of this.mounted.values()) {
      this.resizeObserver.unobserve(el);
      el.remove();
    }
    this.mounted.clear();
  }

  _rebuildOffsets(startIdx) {
    let running = this.offsets[startIdx] || 0;
    for (let i = startIdx; i < this.count; i++) {
      this.offsets[i] = running;
      running += this.heights[i];
    }
    this.offsets[this.count] = running;
    this.totalVirtualHeight = running;

    const viewportH = Math.max(1, this.scrollerEl.clientHeight);
    if (this.totalVirtualHeight <= MAX_DOM_SCROLL_PX) {
      this.domHeight = this.totalVirtualHeight;
      this.scale = 1;
    } else {
      this.domHeight = MAX_DOM_SCROLL_PX;
      const denom = Math.max(1, MAX_DOM_SCROLL_PX - viewportH);
      this.scale = Math.max(1, (this.totalVirtualHeight - viewportH) / denom);
    }
    this.spacerEl.style.height = `${Math.max(this.domHeight, viewportH)}px`;
  }

  _findIndexAtOffset(virtualY) {
    if (this.count === 0) return 0;
    const target = Math.max(0, Math.min(virtualY, this.totalVirtualHeight - 1));
    let lo = 0;
    let hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const start = this.offsets[mid];
      const end = this.offsets[mid + 1];
      if (target < start) {
        hi = mid - 1;
      } else if (target >= end) {
        lo = mid + 1;
      } else {
        return mid;
      }
    }
    return Math.max(0, Math.min(lo, this.count - 1));
  }

  _scheduleRender() {
    if (this.rafPending) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this._renderNow();
    });
  }

  _renderNow() {
    if (this.count === 0) {
      this.clearMounted();
      return;
    }

    const viewportH = this.scrollerEl.clientHeight || window.innerHeight;
    const scrollTop = this.scrollerEl.scrollTop;
    const virtualScrollTop = scrollTop * this.scale;

    const firstVis = this._findIndexAtOffset(virtualScrollTop);
    const lastVis = this._findIndexAtOffset(virtualScrollTop + viewportH);
    this.firstVisibleIdx = firstVis;

    const startIdx = Math.max(0, firstVis - OVERSCAN_ROWS);
    const endIdx = Math.min(this.count - 1, lastVis + OVERSCAN_ROWS);

    // Unmount rows outside active window.
    for (const [idx, el] of this.mounted.entries()) {
      if (idx < startIdx || idx > endIdx) {
        this.resizeObserver.unobserve(el);
        el.remove();
        this.mounted.delete(idx);
      }
    }

    const frag = document.createDocumentFragment();
    for (let i = startIdx; i <= endIdx; i++) {
      const y = this.offsets[i] - virtualScrollTop;
      let el = this.mounted.get(i);
      if (!el) {
        el = this.renderRow(i, i === this.flashIndex);
        el.dataset.index = String(i);
        el.style.transform = `translate3d(0, ${y}px, 0)`;
        this.mounted.set(i, el);
        this.resizeObserver.observe(el);
        frag.appendChild(el);
      } else {
        el.style.transform = `translate3d(0, ${y}px, 0)`;
      }
    }

    if (frag.childNodes.length > 0) {
      this.viewportEl.appendChild(frag);
    }

    if (this.onVisibleRange) {
      const maxScroll = Math.max(0, this.domHeight - viewportH);
      const distanceFromBottom = maxScroll - scrollTop;
      this.onVisibleRange({
        firstVisibleIdx: firstVis,
        lastVisibleIdx: lastVis,
        distanceFromBottom,
      });
    }
  }

  refreshVisible() {
    if (!this.count) return;
    const activeIndices = Array.from(this.mounted.keys());
    const scrollTop = this.scrollerEl.scrollTop;
    const virtualScrollTop = scrollTop * this.scale;

    for (const idx of activeIndices) {
      const oldEl = this.mounted.get(idx);
      if (!oldEl) continue;
      this.resizeObserver.unobserve(oldEl);
      const newEl = this.renderRow(idx, idx === this.flashIndex);
      newEl.dataset.index = String(idx);
      newEl.style.transform = `translate3d(0, ${this.offsets[idx] - virtualScrollTop}px, 0)`;
      oldEl.replaceWith(newEl);
      this.mounted.set(idx, newEl);
      this.resizeObserver.observe(newEl);
    }
  }

  scrollToIndex(index, align = "center", flash = false) {
    if (!this.count) return;
    const clamped = Math.max(0, Math.min(this.count - 1, index));
    const viewportH = this.scrollerEl.clientHeight || window.innerHeight;
    const rowTop = this.offsets[clamped];
    const rowH = this.heights[clamped];

    let targetVirtualTop = rowTop;
    if (align === "center") {
      targetVirtualTop = rowTop - Math.max(0, (viewportH - rowH) / 2);
    } else if (align === "end") {
      targetVirtualTop = rowTop + rowH - viewportH;
    } else {
      targetVirtualTop = Math.max(0, rowTop - 48);
    }

    const maxVirtualTop = Math.max(0, this.totalVirtualHeight - viewportH);
    targetVirtualTop = Math.max(0, Math.min(maxVirtualTop, targetVirtualTop));

    this.flashIndex = flash ? clamped : -1;
    this.suppressAnchor = true;
    this.scrollerEl.scrollTop = targetVirtualTop / this.scale;
    this._renderNow();

    if (flash) {
      this.refreshVisible();
      setTimeout(() => {
        if (this.flashIndex === clamped) {
          this.flashIndex = -1;
        }
      }, 1600);
    }

    requestAnimationFrame(() => {
      this.suppressAnchor = false;
    });
  }

  scrollToBottom() {
    if (!this.count) return;
    this.suppressAnchor = true;
    this.scrollerEl.scrollTop = this.domHeight;
    this._renderNow();
    requestAnimationFrame(() => {
      this.suppressAnchor = false;
    });
  }

  destroy() {
    this.scrollerEl.removeEventListener("scroll", this._onScroll);
    window.removeEventListener("resize", this._onResize);
    this.resizeObserver.disconnect();
    this.clearMounted();
  }
}
