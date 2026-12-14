/**
 * "Save this page as PDF" — the half that runs inside the web page.
 *
 * Injected by background.js (chrome.scripting, into the tab the user clicked
 * the button on, which `activeTab` covers). It never sends anything anywhere:
 * it moves the page's scroll position, measures, and answers the worker's
 * questions. The screenshots are taken by the worker (captureVisibleTab); this
 * file makes each one possible and records where every word and link is, so
 * the PDF built from the screenshots has real, selectable text and working
 * links on top of the pictures.
 *
 * Re-injection is harmless: the API is defined once per page.
 */
(() => {
  if (window.__pdfmacroCapture) return;

  /** Longest page captured: ~40 screens is a long article; infinite feeds stop here. */
  const MAX_SCREENS = 40;
  /** Words and links recorded, at most. A wall of text past this is still in the pictures. */
  const MAX_WORDS = 60000;
  const MAX_LINKS = 5000;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const state = { startX: 0, startY: 0, hidden: [], floating: [], scrollBehavior: "" };

  function docHeight() {
    const d = document.documentElement;
    const b = document.body;
    return Math.max(d.scrollHeight, b ? b.scrollHeight : 0, d.clientHeight);
  }

  /** The viewport as the screenshot will show it: without the scrollbar. */
  function viewport() {
    const d = document.documentElement;
    return { width: d.clientWidth || innerWidth, height: innerHeight };
  }

  async function scrollToY(y) {
    window.scrollTo(0, y);
    await frames();
    await sleep(120);
    return Math.round(window.scrollY);
  }

  /**
   * Step 1. Remember where the user was, load what loads on scroll (lazy
   * images, "load more" sections up to the cap), and come back to the top.
   */
  async function prepare() {
    state.startX = window.scrollX;
    state.startY = window.scrollY;
    /* smooth scrolling would make every scrollTo arrive late */
    state.scrollBehavior = document.documentElement.style.scrollBehavior;
    document.documentElement.style.scrollBehavior = "auto";
    const vp = viewport();
    let y = 0;
    for (let i = 0; i < MAX_SCREENS && y + vp.height < docHeight(); i++) {
      y = Math.min(y + vp.height, docHeight() - vp.height);
      await scrollToY(y);
      await sleep(80);
    }
    await scrollToY(0);
    /* images that started loading on the way down get a moment to finish */
    await waitForImages(1500);
    findFloating();
    const height = Math.min(docHeight(), vp.height * MAX_SCREENS);
    const positions = [];
    for (let top = 0; top < height; top += vp.height) positions.push(Math.min(top, Math.max(0, height - vp.height)));
    return {
      url: location.href,
      title: document.title || location.hostname,
      width: vp.width,
      viewportHeight: vp.height,
      height,
      truncated: docHeight() > height,
      dpr: window.devicePixelRatio || 1,
      positions: [...new Set(positions)],
    };
  }

  async function waitForImages(ms) {
    const pending = [...document.images].filter((img) => !img.complete && img.loading !== "lazy");
    if (pending.length === 0) return;
    await Promise.race([
      Promise.all(pending.map((img) => new Promise((r) => { img.addEventListener("load", r, { once: true }); img.addEventListener("error", r, { once: true }); }))),
      sleep(ms),
    ]);
  }

  /**
   * Fixed and sticky things (headers, cookie bars, chat bubbles) would be in
   * every screenshot, stamped down the page again and again. They stay in the
   * first screen, where they belong, and are hidden on the screens after it.
   * A sticky element is hidden only while it is actually stuck to an edge:
   * one sitting in its normal place (a table heading mid-page) is content.
   */
  function findFloating() {
    state.floating = [];
    for (const el of document.querySelectorAll("body *")) {
      const pos = getComputedStyle(el).position;
      if (pos === "fixed" || pos === "sticky") state.floating.push(el);
    }
  }

  function stuck(el) {
    const cs = getComputedStyle(el);
    if (cs.position === "fixed") return true;
    if (cs.position !== "sticky") return false;
    const r = el.getBoundingClientRect();
    const top = parseFloat(cs.top);
    const bottom = parseFloat(cs.bottom);
    if (!Number.isNaN(top) && Math.abs(r.top - top) < 2) return true;
    if (!Number.isNaN(bottom) && Math.abs(innerHeight - r.bottom - bottom) < 2) return true;
    return false;
  }

  function hideFloating() {
    for (const el of state.floating || []) {
      if (!stuck(el)) continue;
      state.hidden.push([el, el.style.getPropertyValue("visibility"), el.style.getPropertyPriority("visibility")]);
      el.style.setProperty("visibility", "hidden", "important");
    }
  }

  function showFixed() {
    for (const [el, value, prio] of state.hidden) {
      if (value) el.style.setProperty("visibility", value, prio);
      else el.style.removeProperty("visibility");
    }
    state.hidden = [];
  }

  /** Step 2, once per screen: put that part of the page in view. */
  async function screen({ index, y }) {
    showFixed();
    const actual = await scrollToY(y);
    if (index > 0) {
      hideFloating();
      await frames();
    }
    return { y: actual };
  }

  function visible(el) {
    if (!el) return false;
    if (typeof el.checkVisibility === "function") return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && s.opacity !== "0";
  }

  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "SELECT", "OPTION"]);

  /**
   * Step 3. Every word and link, in page coordinates (CSS pixels from the top
   * left of the whole page). Measured with the page at the top, fixed parts
   * shown, which is where they appear in the PDF too.
   */
  async function layout() {
    showFixed();
    await scrollToY(0);
    const sx = window.scrollX;
    const sy = window.scrollY;
    const words = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (!p || SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
        if (!n.nodeValue || !/\S/.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const range = document.createRange();
    let lastParent = null;
    let parentVisible = false;
    outer: for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.parentElement !== lastParent) {
        lastParent = n.parentElement;
        parentVisible = visible(lastParent);
      }
      if (!parentVisible) continue;
      const text = n.nodeValue;
      const re = /\S+/g;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        range.setStart(n, m.index);
        range.setEnd(n, m.index + m[0].length);
        const rects = range.getClientRects();
        if (!rects.length) continue;
        const r = rects[0];
        if (r.width < 1 || r.height < 1) continue;
        words.push({ t: m[0], x: r.left + sx, y: r.top + sy, w: r.width, h: r.height });
        if (words.length >= MAX_WORDS) break outer;
      }
    }
    const links = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.href;
      if (!/^(https?:|mailto:|tel:)/i.test(href)) continue;
      if (!visible(a)) continue;
      for (const r of a.getClientRects()) {
        if (r.width < 1 || r.height < 1) continue;
        links.push({ href, x: r.left + sx, y: r.top + sy, w: r.width, h: r.height });
      }
      if (links.length >= MAX_LINKS) break;
    }
    return { words, links };
  }

  /** Step 4: the page as the user left it. */
  async function finish() {
    showFixed();
    window.scrollTo(state.startX, state.startY);
    document.documentElement.style.scrollBehavior = state.scrollBehavior;
    return true;
  }

  window.__pdfmacroCapture = { prepare, screen, layout, finish, MAX_SCREENS };
})();
