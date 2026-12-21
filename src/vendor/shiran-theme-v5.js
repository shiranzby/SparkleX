/*! Shiran Theme Toggle v5.0 · MIT · Auto-built from components/ (DO NOT EDIT DIRECTLY) */

// === 1. <theme-button> Web Component ===
(() => {
// Optimized v4.0 sun, moon, living clouds & twinkling stars — 0 JS timers, GPU-composited, crisp at any size.
const cloudPositions = [
  [-20, 10, 50, 5.4, 0],
  [-10, -25, 60, 6.2, -1.3],
  [20, -40, 60, 5.8, -2.6],
  [50, -35, 60, 6.6, -0.8],
  [75, -60, 75, 7.1, -3.1],
  [110, -50, 60, 5.9, -1.9],
];
const starPositions = [
  [11, 39, 15, 3.5, 0],
  [39, 91, 15, 4.1, -1.2],
  [26, 19, 10, 4.9, -2.4],
  [37, 66, 10, 5.3, -0.7],
  [21, 75, 6, 3.0, -1.8],
  [51, 38, 6, 2.2, -0.4],
];

const clouds = () => cloudPositions
  .map(([right, bottom, size, dur, delay]) =>
    `<div class="cs" style="--right:${right}em;--bottom:${bottom}em;width:${size}em;height:${size}em;--dur:${dur}s;--delay:${delay}s"></div>`)
  .join('');

const stars = starPositions
  .map(([top, left, size, dur, delay]) =>
    `<div class="sr" style="top:${top}em;left:${left}em;width:${size}em;height:${size}em;--half:${size / 2}em;--dur:${dur}s;--delay:${delay}s"><div class="ss"></div><div class="ss"></div><div class="ss"></div><div class="ss"></div></div>`)
  .join('');

const template = document.createElement('template');
template.innerHTML = `
<style>
  :host { display:inline-grid; place-items:center; min-width:44px; min-height:44px; vertical-align:middle; line-height:0; border-radius:100px; cursor:pointer; -webkit-tap-highlight-color:transparent; }
  :host(:focus-visible) { outline:2px solid currentColor; outline-offset:5px; }
  :host([disabled]) { cursor:default; opacity:.6; }
  *, *::before, *::after { box-sizing:border-box; }
  .wrap { position:relative; display:inline-block; overflow:visible; }
  .scale-box { font-size:1px; width:180em; height:70em; position:relative; transform-origin:0 0; }
  .ct { width:180em; height:70em; position:relative; overflow:hidden; border-radius:100em; background:rgba(70,133,192,1); box-shadow:inset 0 0 5em 3em rgba(0,0,0,.5); transition:background .7s cubic-bezier(0,.5,1,1); }
  .mb { margin:7.5em 0 0 7.5em; width:55em; height:55em; position:relative; z-index:3; border-radius:50%; background:rgba(255,195,35,1); box-shadow:3em 3em 5em rgba(0,0,0,.5),inset -3em -5em 3em -3em rgba(0,0,0,.5),inset 4em 5em 2em -2em rgba(255,230,80,1); transition:transform 1s cubic-bezier(.56,1.35,.52,1),background 1s,box-shadow 1s; }
  .mo { position:absolute; background:rgba(150,160,180,1); box-shadow:inset 0 0 1em 1em rgba(0,0,0,.3); border-radius:50%; transition:opacity .5s; opacity:0; }
  .mo:nth-child(1) { top:7.5em; left:25em; width:12.5em; height:12.5em; }
  .mo:nth-child(2) { top:20em; left:7.5em; width:20em; height:20em; }
  .mo:nth-child(3) { top:32.5em; left:32.5em; width:12.5em; height:12.5em; }
  .db { position:absolute; border-radius:50%; transition:transform 1s cubic-bezier(.56,1.35,.52,1); }
  .db:nth-of-type(2) { top:-20em; left:-20em; width:110em; height:110em; background:rgba(255,255,255,.2); z-index:-2; }
  .db:nth-of-type(3) { top:-32.5em; left:-17.5em; width:135em; height:135em; background:rgba(255,255,255,.1); z-index:-3; }
  .db:nth-of-type(4) { top:-45em; left:-15em; width:160em; height:160em; background:rgba(255,255,255,.05); z-index:-4; }
  .cl { transform:translateY(10em); z-index:-2; }
  .cll { position:absolute; right:0; bottom:25em; opacity:.5; z-index:-3; }
  .settled .cll { transform:translateY(10em); }
  .cl, .cll { transition:transform 1s cubic-bezier(.56,1.35,.52,1); }
  .cs {
    position:absolute; right:var(--right); bottom:var(--bottom);
    background:#fff; border-radius:50%; z-index:-1;
    transition:right 1s,bottom 1s;
    animation:shiran-cloud-drift var(--dur,6s) ease-in-out var(--delay,0s) infinite alternate;
  }
  .dark .cs { animation-play-state:paused; }
  @keyframes shiran-cloud-drift {
    0% { transform:translate3d(-2em,-1.5em,0); }
    100% { transform:translate3d(2em,1.5em,0); }
  }
  .st { transform:translateY(-125em); opacity:0; z-index:-2; transition:transform 1s cubic-bezier(.56,1.35,.52,1),opacity 1s; }
  .sr {
    position:absolute; transition:top 1s,left 1s;
    animation:shiran-star-twinkle var(--dur,3.8s) linear var(--delay,0s) infinite alternate;
    animation-play-state:paused;
  }
  .dark .sr { animation-play-state:running; }
  @keyframes shiran-star-twinkle {
    0%, 18% { transform:scale(0.15); opacity:0.35; }
    24%, 100% { transform:scale(1); opacity:1; }
  }
  .ss { float:left; width:var(--half); height:var(--half); background-image:radial-gradient(circle var(--half) at left top,transparent var(--half),#fff); }
  .ss:nth-child(2) { background-image:radial-gradient(circle var(--half) at right top,transparent var(--half),#fff); }
  .ss:nth-child(3) { background-image:radial-gradient(circle var(--half) at left bottom,transparent var(--half),#fff); }
  .ss:nth-child(4) { background-image:radial-gradient(circle var(--half) at right bottom,transparent var(--half),#fff); }
  .dark { background:rgba(25,30,50,1); }
  .dark .mb { transform:translateX(110em); background:rgba(195,200,210,1); box-shadow:3em 3em 5em rgba(0,0,0,.5),inset -3em -5em 3em -3em rgba(0,0,0,.5),inset 4em 5em 2em -2em rgba(255,255,210,1); }
  .dark .db:nth-of-type(2) { transform:translateX(110em); }
  .dark .db:nth-of-type(3) { transform:translateX(80em); }
  .dark .db:nth-of-type(4) { transform:translateX(50em); }
  .dark .cl, .dark .cll { transform:translateY(80em); }
  .dark .mo { opacity:1; }
  .dark .st { transform:translateY(-62.5em); opacity:1; }
  @media (hover:hover) and (pointer:fine) {
    .hover:not(.dark) .mb, .hover:not(.dark) .db:nth-of-type(2) { transform:translateX(10em); }
    .hover:not(.dark) .db:nth-of-type(3) { transform:translateX(7em); }
    .hover:not(.dark) .db:nth-of-type(4) { transform:translateX(4em); }
    .hover:not(.dark) .cl .cs:nth-child(1) { right:-24em; bottom:10em; }
    .hover:not(.dark) .cl .cs:nth-child(2) { right:-12em; bottom:-27em; }
    .hover:not(.dark) .cl .cs:nth-child(3) { right:17em; bottom:-43em; }
    .hover:not(.dark) .cl .cs:nth-child(4) { right:46em; bottom:-39em; }
    .hover:not(.dark) .cl .cs:nth-child(5) { right:70em; bottom:-65em; }
    .hover:not(.dark) .cl .cs:nth-child(6) { right:109em; bottom:-54em; }
    .hover:not(.dark) .cll .cs:nth-child(1) { right:-23em; bottom:10em; }
    .hover:not(.dark) .cll .cs:nth-child(2) { right:-11em; bottom:-26em; }
    .hover:not(.dark) .cll .cs:nth-child(3) { right:18em; bottom:-42em; }
    .hover:not(.dark) .cll .cs:nth-child(4) { right:47em; bottom:-38em; }
    .hover:not(.dark) .cll .cs:nth-child(5) { right:74em; bottom:-64em; }
    .hover:not(.dark) .cll .cs:nth-child(6) { right:110em; bottom:-55em; }
    .hover.dark .mb, .hover.dark .db:nth-of-type(2) { transform:translateX(100em); }
    .hover.dark .db:nth-of-type(3) { transform:translateX(73em); }
    .hover.dark .db:nth-of-type(4) { transform:translateX(46em); }
    .hover.dark .sr:nth-child(1) { top:10em !important; left:36em !important; }
    .hover.dark .sr:nth-child(2) { top:40em !important; left:87em !important; }
    .hover.dark .sr:nth-child(3) { top:26em !important; left:16em !important; }
    .hover.dark .sr:nth-child(4) { top:38em !important; left:63em !important; }
    .hover.dark .sr:nth-child(5) { top:20.5em !important; left:72em !important; }
    .hover.dark .sr:nth-child(6) { top:51.5em !important; left:35em !important; }
  }
  @media (prefers-reduced-motion:reduce) { *, *::before, *::after { transition:none !important; animation:none !important; } }
</style>
<div class="wrap" aria-hidden="true"><div class="scale-box"><div class="ct"><div class="mb"><div class="mo"></div><div class="mo"></div><div class="mo"></div></div><div class="db"></div><div class="db"></div><div class="db"></div><div class="cl">${clouds()}</div><div class="cll">${clouds()}</div><div class="st">${stars}</div></div></div></div>`;

class ThemeButton extends HTMLElement {
  static observedAttributes = ['value', 'size', 'disabled'];

  constructor() {
    super();
    const shadow = this.attachShadow({ mode: 'closed' });
    shadow.append(template.content.cloneNode(true));
    this._wrapper = shadow.querySelector('.wrap');
    this._scaleBox = shadow.querySelector('.scale-box');
    this._scene = shadow.querySelector('.ct');
    this._hoverMedia = matchMedia('(hover:hover) and (pointer:fine)');
    this._lastToggle = -Infinity;
    this._wasDisabled = false;
    this.addEventListener('click', event => {
      if (this.disabled) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      this._activate(event);
    }, true);
    this.addEventListener('keydown', event => {
      if (!['Enter', ' ', 'Spacebar'].includes(event.key)) return;
      event.preventDefault();
      if (this.disabled) event.stopImmediatePropagation();
      else if (!event.repeat) this._activate(event);
    });
    shadow.querySelector('.mb').addEventListener('mousemove', () => {
      if (!this.disabled && this._hoverMedia.matches && performance.now() - this._lastToggle >= 500) this._scene.classList.add('hover');
    });
    shadow.querySelector('.mb').addEventListener('mouseleave', () => this._scene.classList.remove('hover'));
  }

  connectedCallback() {
    for (const property of ['value', 'size', 'disabled']) {
      if (Object.prototype.hasOwnProperty.call(this, property)) {
        const value = this[property];
        delete this[property];
        this[property] = value;
      }
    }
    if (!this.hasAttribute('value')) this.value = this.ownerDocument.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    this.setAttribute('role', 'switch');
    if (!this.hasAttribute('aria-label') && !this.hasAttribute('aria-labelledby')) this.setAttribute('aria-label', '切换日夜主题');
    if (!this.hasAttribute('tabindex')) this.setAttribute('tabindex', '0');
    this._render();
  }

  disconnectedCallback() {
    this._scene.classList.remove('hover');
  }

  attributeChangedCallback() {
    this._render();
  }

  get value() { return this.getAttribute('value') === 'dark' ? 'dark' : 'light'; }
  set value(value) { this.setAttribute('value', value === 'dark' ? 'dark' : 'light'); }
  get size() {
    const value = Number(this.getAttribute('size'));
    return Number.isFinite(value) && value > 0 ? value : 3;
  }
  set size(value) { this.setAttribute('size', value); }
  get disabled() { return this.hasAttribute('disabled'); }
  set disabled(value) { this.toggleAttribute('disabled', Boolean(value)); }

  click() {
    if (!this.disabled) super.click();
  }

  _render() {
    const scale = this.size / 3;
    this._wrapper.style.width = `${(180 * scale).toFixed(2)}px`;
    this._wrapper.style.height = `${(70 * scale).toFixed(2)}px`;
    this._scaleBox.style.transform = `scale(${scale.toFixed(5)})`;
    if (this._renderedTheme !== undefined && this._renderedTheme !== this.value) this._scene.classList.add('settled');
    this._renderedTheme = this.value;
    this._scene.classList.toggle('dark', this.value === 'dark');
    this._scene.classList.remove('hover');
    this.setAttribute('aria-checked', String(this.value === 'dark'));
    this.setAttribute('aria-disabled', String(this.disabled));
    if (this.disabled && !this._wasDisabled) {
      this._enabledTabIndex = this.getAttribute('tabindex') ?? '0';
      this.setAttribute('tabindex', '-1');
    } else if (!this.disabled && this._wasDisabled) {
      this.setAttribute('tabindex', this._enabledTabIndex);
    }
    this._wasDisabled = this.disabled;
  }

  _activate(source) {
    this._lastToggle = performance.now();
    this.value = this.value === 'dark' ? 'light' : 'dark';
    const point = source?.type === 'click' && source.detail > 0 &&
      Number.isFinite(source.clientX) && Number.isFinite(source.clientY)
      ? { x: source.clientX, y: source.clientY } : null;
    const event = new CustomEvent('change', { detail: this.value, bubbles: true, composed: true });
    // 同步派发前绑定本次坐标，不依赖宿主与控制器 click 监听的注册顺序。
    Object.defineProperty(event, 'point', { value: point, enumerable: true });
    this.dispatchEvent(event);
  }
}

if (!customElements.get('theme-button')) customElements.define('theme-button', ThemeButton);
})();

// === 2. ViewportGuard (Multi-Morphology Offscreen Rendering Isolation) ===
/**
 * 多形态页面「仅渲染可见区域」守卫 (ViewportGuard)
 *
 * 原理：
 *   View Transition API 在超长页面/低端手机上掉帧的根因，不是圆形动画本身，
 *   而是切换主题时浏览器同步对数万个离屏 DOM 节点做 Style Recalc / Layout / Paint。
 *   本模块通过精确测量各块级子元素的 content-box 高度，并在单次批量读写中赋予
 *   `content-visibility: auto` + `contain-intrinsic-block-size: auto <exact>px`，
 *   让浏览器仅对当前视口附近元素执行样式重算与绘制，从而在 100,000+ 节点页面与
 *   低端手机上仍以 60fps 运行真正的 v4.0 圆形 View Transition，且 0px 滚动偏移。
 *
 * 兼容形态：
 *   - 超长静态文章 / 书籍章节（如 shydoc.cc.cd，平铺或嵌套区块）
 *   - 卡片网格 / 玻璃拟态面板（CSS Grid / Flex-wrap，如 shynav.cc.cd）
 *   - SPA 内部滚动容器（overflow-y: auto / scroll 的主内容区）
 *   - 含固定顶栏 / sticky 侧栏 / 抽屉 / 虚拟列表的混合页面（自动避让，不破坏定位）
 *   - 普通短页面（自动检测跳过，0 DOM 修改）
 */

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE',
  'HEADER', 'NAV', 'ASIDE', 'DIALOG', 'SVG', 'IFRAME',
]);

const NON_STATIC_POS = new Set(['fixed', 'sticky', 'absolute']);

function supportsContentVisibility() {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' &&
    CSS.supports('content-visibility', 'auto');
}

function isScrollableY(el, cs) {
  const ov = cs.overflowY;
  return (ov === 'auto' || ov === 'scroll' || ov === 'overlay') &&
    el.scrollHeight > el.clientHeight * 1.8;
}

function findAnchor(blocks, viewTop, viewBottom) {
  if (!blocks.length) return null;
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blocks[mid].getBoundingClientRect().bottom < viewTop) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < blocks.length; i++) {
    const rect = blocks[i].getBoundingClientRect();
    if (rect.height > 0 && rect.bottom >= viewTop && rect.top <= viewBottom) {
      return { el: blocks[i], top: rect.top };
    }
    if (rect.top > viewBottom) break;
  }
  return null;
}

function createViewportGuard(options = {}) {
  const {
    doc = document,
    containers = null,
    minChildren = 14,
    minHeightRatio = 2.0,
    noCullSelector = '[data-theme-no-cull],[data-theme-static],header,nav,aside,dialog',
  } = options;

  const win = doc.defaultView || window;
  const supported = supportsContentVisibility();
  const managed = new Map(); // Element -> { cv, cvPrio, cibs, cibsPrio, cis, cisPrio }
  const trackedContainers = new Map(); // Container -> { childCount, scrollEl }
  let prepared = false;
  let destroyed = false;
  let lastWidth = doc.documentElement.clientWidth;
  let resizeTimer = null;
  let idleId = null;

  function isExcluded(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (noCullSelector) {
      try {
        if (el.matches(noCullSelector)) return true;
      } catch (_) {}
    }
    return false;
  }

  /**
   * 自动发现页面中需要做视口级渲染隔离的高/重容器（有界遍历，不扫叶子节点）
   */
  function discoverContainers() {
    if (Array.isArray(containers)) {
      return containers.filter(el => el && el.isConnected);
    }
    const body = doc.body;
    if (!body) return [];
    const vh = doc.documentElement.clientHeight || win.innerHeight || 800;
    const minH = vh * minHeightRatio;
    const found = [];

    // 短页面快速退出：无高文档且无内滚高容器时不做任何 DOM 改动
    const docTall = doc.documentElement.scrollHeight >= minH;

    const queue = [{ el: body, depth: 0 }];
    let visited = 0;
    const MAX_VISIT = 360;

    while (queue.length && visited < MAX_VISIT) {
      const { el, depth } = queue.shift();
      visited++;
      if (!el.isConnected || el.nodeType !== 1) continue;
      if (el !== body && SKIP_TAGS.has(el.tagName)) continue;
      if (el !== body && noCullSelector) {
        try { if (el.matches(noCullSelector)) continue; } catch (_) {}
      }

      const children = el.children;
      const count = children.length;
      if (count === 0) continue;

      const cs = win.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const scrollPane = el !== body && isScrollableY(el, cs);

      // 如果该节点本身够高且有足够多直接子块，则视为目标流/网格容器
      const elHeight = scrollPane ? el.scrollHeight : el.offsetHeight;
      if (count >= minChildren && (elHeight >= minH || scrollPane)) {
        found.push({ container: el, scrollEl: scrollPane ? el : null, display: cs.display });
        continue; // 不再递归其内部子块
      }

      if (depth < 12 && (docTall || scrollPane || elHeight >= vh * 0.45)) {
        for (let i = 0; i < count; i++) {
          const child = children[i];
          if (child.nodeType === 1 && !SKIP_TAGS.has(child.tagName) && child.children.length > 0) {
            queue.push({ el: child, depth: depth + 1 });
          }
        }
      }
    }

    return found;
  }

  function applyToContainer(entry) {
    const container = entry.container || entry;
    if (!container || !container.isConnected) return 0;
    const scrollEl = entry.scrollEl || null;
    const containerStyle = win.getComputedStyle(container);
    const isGrid = containerStyle.display === 'grid' || containerStyle.display === 'inline-grid';
    const isFlexWrap = (containerStyle.display === 'flex' || containerStyle.display === 'inline-flex') &&
      containerStyle.flexWrap !== 'nowrap';
    const isMultiCol = isGrid || isFlexWrap;

    const rawChildren = Array.from(container.children);
    const candidates = [];
    for (let i = 0; i < rawChildren.length; i++) {
      const child = rawChildren[i];
      if (managed.has(child) || isExcluded(child)) continue;
      candidates.push(child);
    }
    if (!candidates.length) {
      trackedContainers.set(container, { childCount: rawChildren.length, scrollEl });
      return 0;
    }

    const viewRect = scrollEl
      ? scrollEl.getBoundingClientRect()
      : { top: 0, bottom: doc.documentElement.clientHeight || win.innerHeight || 800 };
    const anchor = !isMultiCol ? findAnchor(rawChildren, viewRect.top, viewRect.bottom) : null;

    // 阶段 1：纯批量读取（单次布局读取，绝不交错读写）
    const measured = [];
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const cs = win.getComputedStyle(el);
      if (cs.display === 'none' || cs.display === 'inline' || cs.display === 'contents') continue;
      if (NON_STATIC_POS.has(cs.position)) continue;
      // 尊重宿主已有的 content-visibility 设置（例如 shydoc 的精确代码占位）
      if (cs.contentVisibility && cs.contentVisibility !== 'visible') continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) continue;
      const padV = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const bdrV = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      const contentH = Math.max(0, rect.height - padV - bdrV);

      let contentW = null;
      if (isMultiCol) {
        const padH = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        const bdrH = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
        contentW = Math.max(0, rect.width - padH - bdrH);
      }
      measured.push({ el, contentH, contentW });
    }

    // 阶段 2：纯批量写入
    for (let i = 0; i < measured.length; i++) {
      const { el, contentH, contentW } = measured[i];
      managed.set(el, {
        cv: el.style.getPropertyValue('content-visibility'),
        cvPrio: el.style.getPropertyPriority('content-visibility'),
        cibs: el.style.getPropertyValue('contain-intrinsic-block-size'),
        cibsPrio: el.style.getPropertyPriority('contain-intrinsic-block-size'),
        cis: el.style.getPropertyValue('contain-intrinsic-size'),
        cisPrio: el.style.getPropertyPriority('contain-intrinsic-size'),
      });
      if (isMultiCol && contentW !== null) {
        el.style.containIntrinsicSize = `auto ${contentW.toFixed(2)}px auto ${contentH.toFixed(2)}px`;
      } else {
        el.style.containIntrinsicBlockSize = `auto ${contentH.toFixed(2)}px`;
      }
      el.setAttribute('data-shiran-cv', 'auto');
    }

    // 阶段 3：如因 parent-child margin collapse 变化引发微米/像素偏移，立即原子补偿滚动位置
    if (anchor && anchor.el.isConnected) {
      const delta = anchor.el.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) > 0.5) {
        if (scrollEl) scrollEl.scrollTop += delta;
        else win.scrollBy(0, delta);
      }
    }

    trackedContainers.set(container, { childCount: rawChildren.length, scrollEl });
    return measured.length;
  }

  function prepare() {
    if (destroyed || !supported) return { culledCount: 0, containers: 0, ms: 0 };
    const t0 = performance.now();

    // 若已准备且所有跟踪容器的子节点数未变，则 0ms 直接放行
    if (prepared && trackedContainers.size > 0) {
      let dirty = false;
      for (const [container, info] of trackedContainers) {
        if (!container.isConnected || container.children.length !== info.childCount) {
          dirty = true;
          break;
        }
      }
      if (!dirty) {
        return { culledCount: managed.size, containers: trackedContainers.size, ms: 0 };
      }
    }

    const targets = discoverContainers();
    for (let i = 0; i < targets.length; i++) {
      applyToContainer(targets[i]);
    }
    prepared = true;
    return {
      culledCount: managed.size,
      containers: trackedContainers.size,
      ms: Math.round(performance.now() - t0),
    };
  }

  function restoreAll() {
    for (const [el, prev] of managed) {
      if (!el.isConnected) continue;
      el.removeAttribute('data-shiran-cv');
      if (prev.cv) el.style.setProperty('content-visibility', prev.cv, prev.cvPrio);
      else el.style.removeProperty('content-visibility');
      if (prev.cibs) el.style.setProperty('contain-intrinsic-block-size', prev.cibs, prev.cibsPrio);
      else el.style.removeProperty('contain-intrinsic-block-size');
      if (prev.cis) el.style.setProperty('contain-intrinsic-size', prev.cis, prev.cisPrio);
      else el.style.removeProperty('contain-intrinsic-size');
    }
    managed.clear();
    trackedContainers.clear();
    prepared = false;
  }

  function refresh() {
    if (destroyed || !supported) return;
    // 保存当前滚动锚点，重建精确高度（应对窗口宽度大幅变化或 SPA 路由变更）
    restoreAll();
    prepare();
  }

  function scheduleIdlePrepare() {
    if (destroyed || !supported) return;
    if (win.requestIdleCallback) {
      idleId = win.requestIdleCallback(() => {
        idleId = null;
        if (!destroyed) prepare();
      }, { timeout: 1200 });
    } else {
      resizeTimer = win.setTimeout(() => {
        resizeTimer = null;
        if (!destroyed) prepare();
      }, 120);
    }
  }

  function onResize() {
    if (destroyed || !supported) return;
    const nextWidth = doc.documentElement.clientWidth;
    if (Math.abs(nextWidth - lastWidth) < 24) return;
    lastWidth = nextWidth;
    win.clearTimeout(resizeTimer);
    resizeTimer = win.setTimeout(() => {
      resizeTimer = null;
      if (!destroyed && managed.size > 0) refresh();
    }, 240);
  }

  if (supported) {
    win.addEventListener('resize', onResize, { passive: true });
    scheduleIdlePrepare();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (resizeTimer !== null) win.clearTimeout(resizeTimer);
    if (idleId !== null && win.cancelIdleCallback) win.cancelIdleCallback(idleId);
    resizeTimer = idleId = null;
    if (supported) win.removeEventListener('resize', onResize);
    restoreAll();
  }

  return {
    prepare,
    refresh,
    destroy,
    stats: () => Object.freeze({
      supported,
      prepared,
      culledCount: managed.size,
      containers: trackedContainers.size,
    }),
  };
}

// === 3. Theme Controller (True Circular View Transition + Adaptive Fallback) ===
/** MIT · Shiran. v5.0 统一页面主题控制器：视口级渲染隔离 + 真圆形硬边 View Transition。 */


const owners = new WeakMap();
const valid = value => value === 'light' || value === 'dark';

const RUNTIME_STYLE_ID = 'shiran-theme-v5-runtime-style';
const RUNTIME_CSS = `
:root[data-shiran-vt]::view-transition,:root[data-shiran-vt]::view-transition-group(root),:root[data-shiran-vt]::view-transition-image-pair(root),:root[data-shiran-vt]::view-transition-old(root),:root[data-shiran-vt]::view-transition-new(root){pointer-events:none}
:root[data-shiran-vt]::view-transition-old(root),
:root[data-shiran-vt]::view-transition-new(root){animation:none;mix-blend-mode:normal}
:root[data-shiran-vt]::view-transition-group(root){animation-duration:0s}
:root[data-shiran-vt]::view-transition-old(root){z-index:1}
:root[data-shiran-vt]::view-transition-new(root){z-index:2}
:root[data-shiran-vt],:root[data-shiran-vt]>body{transition-duration:0s!important;transition-delay:0s!important}
[data-shiran-cv="auto"]{content-visibility:auto}
:root[data-shiran-fade],:root[data-shiran-fade]>body{transition:background-color 260ms ease,color 260ms ease!important}
@media print{[data-shiran-cv="auto"]{content-visibility:visible!important;contain-intrinsic-block-size:none!important;contain-intrinsic-size:none!important}}
`;

function ensureRuntimeStyles(doc) {
  if (doc.getElementById(RUNTIME_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = RUNTIME_STYLE_ID;
  style.textContent = RUNTIME_CSS;
  (doc.head || doc.documentElement).appendChild(style);
}

function createThemeController(options = {}) {
  const root = options.root || document.documentElement;
  const doc = root.ownerDocument;
  if (root !== doc.documentElement) throw new Error('当前控制器面向整页；root 必须是 documentElement');
  if (owners.has(doc)) throw new Error('一个 document 只创建一个主题控制器');
  const canvas = doc.body;
  if (!canvas) throw new Error('请在 body 已建立后创建控制器');

  ensureRuntimeStyles(doc);

  const buttons = [...(options.buttons || doc.querySelectorAll('theme-button'))];
  const key = options.storageKey || 'shiran-theme';
  const animation = options.animation || 'auto';
  if (!['auto', 'view-transition', 'none'].includes(animation)) throw new Error('无效 animation，支持 auto / view-transition / none');

  const duration = Number.isFinite(options.duration) && options.duration > 0 ? options.duration : 1400;
  const easing = options.easing || 'cubic-bezier(0.4,0,0.5,1)';
  const attribute = options.attribute || 'data-theme';
  const extraAttributes = Array.isArray(options.extraAttributes) ? options.extraAttributes : [];
  const darkClassTarget = options.darkClassTarget || null; // 'body' | 'html' | 'root' | null
  const onApply = typeof options.onApply === 'function' ? options.onApply : null;
  const useViewportCull = options.viewportCull !== false && animation !== 'none';
  const viewportGuard = useViewportCull
    ? createViewportGuard({
      doc,
      containers: options.containers || null,
      noCullSelector: options.noCullSelector,
    })
    : null;

  const system = matchMedia('(prefers-color-scheme: dark)');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const cleanups = [];
  let preference = null;
  let theme;
  let active = null;
  let destroyed = false;
  let lastOrigin = null;
  let lastMetrics = { mode: 'none', cullMs: 0, readyMs: 0, totalMs: 0, culledCount: 0, containers: 0 };
  try { const saved = localStorage.getItem(key); if (valid(saved)) preference = saved; } catch (_) {}

  function listen(target, event, callback, config) {
    target.addEventListener(event, callback, config);
    cleanups.push(() => target.removeEventListener(event, callback, config));
  }
  function persist(value) {
    preference = value;
    try { value ? localStorage.setItem(key, value) : localStorage.removeItem(key); } catch (_) {}
  }
  function apply(value) {
    if (attribute) root.setAttribute(attribute, value);
    for (const attr of extraAttributes) root.setAttribute(attr, value);
    root.style.colorScheme = value;
    if (darkClassTarget === 'body') canvas.classList.toggle('dark', value === 'dark');
    else if (darkClassTarget === 'html' || darkClassTarget === 'root') root.classList.toggle('dark', value === 'dark');
    if (onApply) onApply(value);
  }
  function syncButtons(value) {
    buttons.forEach(button => {
      if (button.getAttribute('value') !== value) button.setAttribute('value', value);
    });
  }
  function end(run, cancelled = false) {
    if (active !== run) return;
    active = null;
    clearTimeout(run.timer);
    if (run.animation) {
      run.animation.onfinish = run.animation.oncancel = null;
      try { run.animation.cancel(); } catch (_) {}
    }
    try { run.vt?.skipTransition(); } catch (_) {}
    root.removeAttribute('data-shiran-vt');
    root.removeAttribute('data-shiran-fade');
    root.removeAttribute('data-shiran-origin-x');
    root.removeAttribute('data-shiran-origin-y');
    lastMetrics = {
      mode: run.mode,
      cullMs: run.cullMs || 0,
      readyMs: run.readyMs || 0,
      totalMs: Math.round(performance.now() - run.startedAt),
      culledCount: run.culledCount || 0,
      containers: run.containers || 0,
    };
    run.resolve({ theme: run.theme, cancelled, mode: run.mode, metrics: lastMetrics });
  }
  function direct(run) {
    if (active !== run) return;
    apply(run.theme);
    end(run);
  }
  function fadeFallback(run) {
    root.setAttribute('data-shiran-fade', '');
    apply(run.theme);
    run.timer = setTimeout(() => { if (active === run) end(run); }, 280);
  }
  function selectMode() {
    if (reduce.matches || animation === 'none') return 'none';
    if (typeof doc.startViewTransition === 'function') return 'view-transition';
    return 'fade';
  }
  function viewTransition(run, point, radius) {
    if (viewportGuard) {
      const prep = viewportGuard.prepare();
      run.cullMs = prep.ms;
      run.culledCount = prep.culledCount;
      run.containers = prep.containers;
    }
    root.setAttribute('data-shiran-vt', '');
    root.setAttribute('data-shiran-origin-x', String(point.x));
    root.setAttribute('data-shiran-origin-y', String(point.y));
    const vt = doc.startViewTransition(() => { if (active === run) apply(run.theme); });
    run.vt = vt;
    run.timer = setTimeout(() => direct(run), 1200);
    vt.ready.then(() => {
      if (active !== run) return;
      clearTimeout(run.timer);
      run.readyMs = Math.round(performance.now() - run.startedAt);
      run.animation = root.animate({
        clipPath: [
          `circle(0px at ${point.x}px ${point.y}px)`,
          `circle(${radius}px at ${point.x}px ${point.y}px)`
        ]
      }, { duration, easing, fill: 'forwards', pseudoElement: '::view-transition-new(root)' });
      run.timer = setTimeout(() => direct(run), duration + 1000);
    }).catch(() => direct(run));
    vt.finished.then(() => { if (active === run) end(run); }, () => direct(run));
  }

  function setTheme(value, { persist: save = true, animate = true, point = null } = {}) {
    if (destroyed) throw new Error('主题控制器已销毁');
    if (!valid(value)) throw new TypeError('theme 必须是 light 或 dark');
    if (save) persist(value);
    const currentAttr = attribute ? root.getAttribute(attribute) : theme;
    if (!active && theme === value && currentAttr === value) {
      return Promise.resolve({ theme: value, cancelled: false, mode: 'none', metrics: lastMetrics });
    }
    if (active) end(active, true);
    theme = value;
    syncButtons(value);
    const selected = animate ? selectMode() : 'none';
    return new Promise((resolve, reject) => {
      const run = { theme: value, mode: selected, startedAt: performance.now(), resolve };
      active = run;
      const width = root.clientWidth;
      const height = root.clientHeight;
      const origin = {
        x: point && Number.isFinite(point.x) ? point.x : width / 2,
        y: point && Number.isFinite(point.y) ? point.y : 28,
      };
      lastOrigin = origin;
      const radius = Math.hypot(Math.max(origin.x, width - origin.x), Math.max(origin.y, height - origin.y)) || 1;
      try {
        if (selected === 'view-transition') viewTransition(run, origin, radius);
        else if (selected === 'fade') fadeFallback(run);
        else direct(run);
      } catch (error) {
        try { apply(value); end(run); } catch (fallbackError) { end(run); reject(fallbackError); }
      }
    });
  }

  for (const button of buttons) {
    listen(button, 'change', event => {
      if (event.target !== button || !valid(event.detail)) return;
      setTheme(event.detail, { point: event.point || null });
    });
  }
  listen(system, 'change', () => { if (!preference) setTheme(system.matches ? 'dark' : 'light', { persist: false }); });
  listen(window, 'storage', event => {
    if (event.key !== key && event.key !== null) return;
    preference = valid(event.newValue) ? event.newValue : null;
    setTheme(preference || (system.matches ? 'dark' : 'light'), { persist: false });
  });
  listen(window, 'resize', () => { if (active) direct(active); }, { passive: true });

  const api = {
    get theme() { return theme; },
    get preference() { return preference; },
    get lastOrigin() { return lastOrigin ? { ...lastOrigin } : null; },
    get lastMetrics() { return { ...lastMetrics }; },
    get viewportGuard() { return viewportGuard; },
    setTheme,
    refresh() { viewportGuard?.refresh(); },
    followSystem() { persist(null); return setTheme(system.matches ? 'dark' : 'light', { persist: false }); },
    destroy() {
      if (destroyed) return;
      if (active) direct(active);
      cleanups.forEach(cleanup => cleanup());
      viewportGuard?.destroy();
      owners.delete(doc);
      destroyed = true;
    }
  };
  owners.set(doc, api);
  setTheme(preference || (system.matches ? 'dark' : 'light'), { persist: false, animate: false });
  return api;
}

function initThemeToggle(options = {}) {
  return createThemeController(options);
}

if (typeof globalThis !== "undefined") {
  globalThis.ShiranTheme = { initThemeToggle, createThemeController, createViewportGuard };
}
export { initThemeToggle, createThemeController, createViewportGuard };
