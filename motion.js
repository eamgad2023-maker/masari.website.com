/* =============================================================
   StudyPath Motion System — reusable JS animation utilities.
   Vanilla JS only (CSS transforms/opacity, Web Animations API,
   IntersectionObserver). No animation libraries.

   Exposes a single global `Motion` object so every page/screen
   reuses the same primitives instead of one-off animations.
   ============================================================= */
(function () {
  'use strict';

  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  const state = { reduced: media.matches };
  media.addEventListener('change', (e) => { state.reduced = e.matches; });

  function cssMs(varName, fallback) {
    if (typeof document === 'undefined') return fallback;
    const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  }

  /**
   * Thin wrapper around Element.animate(). Instantly jumps to the final
   * keyframe when the user prefers reduced motion, otherwise plays as
   * normal. Always returns a Promise that resolves when settled so
   * callers can sequence steps (`await Motion.animate(...)`).
   *
   * By default the animation is *cancelled* once it finishes rather than
   * left sitting on the element with `fill: both` — a finished-but-not-
   * cancelled Web Animation keeps compositing on top of the element,
   * which would otherwise permanently block CSS (e.g. a later `:hover`
   * rule trying to animate the same `transform` property). Pass
   * `persist: true` for the rare case where the animated end-state has
   * no CSS backing it and must stay applied after playback.
   */
  function animate(el, keyframes, options) {
    if (!el) return Promise.resolve(null);
    const opts = typeof options === 'number' ? { duration: options } : (options || {});
    if (state.reduced) {
      const last = Array.isArray(keyframes) ? keyframes[keyframes.length - 1] : keyframes;
      if (last) Object.assign(el.style, last);
      return Promise.resolve(null);
    }
    const fill = opts.fill || 'both';
    const anim = el.animate(keyframes, { duration: 320, easing: 'cubic-bezier(.16,.84,.32,1)', ...opts, fill });
    return anim.finished.catch(() => {}).then(() => {
      if (!opts.persist) anim.cancel();
      return anim;
    });
  }

  /**
   * Plays the same (or per-element) keyframes across a list of elements
   * with an increasing delay, for "appearing one after another" groups
   * (result cards, suggestion pills, info tiles, feature grids...).
   */
  function stagger(els, keyframesOrFn, options) {
    const list = Array.from(els || []);
    const opts = options || {};
    const each = opts.each != null ? opts.each : cssMs('--mo-stagger-step', 55);
    const base = opts.baseDelay || 0;
    const promises = list.map((el, i) => {
      const kf = typeof keyframesOrFn === 'function' ? keyframesOrFn(el, i) : keyframesOrFn;
      const delay = state.reduced ? 0 : base + i * each;
      return animate(el, kf, { ...opts, delay });
    });
    return Promise.all(promises);
  }

  /**
   * IntersectionObserver-driven scroll reveal. Elements matching
   * `selector` (or an explicit NodeList/array) get `.is-visible` added
   * once they enter the viewport; siblings sharing a `data-reveal-group`
   * are staggered by DOM order. One-shot — unobserves after reveal.
   */
  function revealOnScroll(selector, options) {
    const opts = options || {};
    const root = opts.root || null;
    const threshold = opts.threshold != null ? opts.threshold : 0.15;
    const els = typeof selector === 'string' ? Array.from(document.querySelectorAll(selector)) : Array.from(selector || []);
    if (!els.length) return;

    if (state.reduced || typeof IntersectionObserver === 'undefined') {
      els.forEach((el) => el.classList.add('is-visible'));
      return;
    }

    // Group by data-reveal-group (falls back to a shared default group)
    // so each group's members stagger relative to one another.
    const groups = new Map();
    els.forEach((el) => {
      const key = el.getAttribute('data-reveal-group') || '__default__';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(el);
    });
    groups.forEach((members) => {
      members.forEach((el, i) => {
        el.style.transitionDelay = (i * (opts.each || 70)) + 'ms';
      });
    });

    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      });
    }, { root, threshold, rootMargin: opts.rootMargin || '0px 0px -8% 0px' });

    els.forEach((el) => io.observe(el));
  }

  /**
   * Classic FLIP for a set of elements whose layout is about to change
   * (e.g. filter pills reordering, a list re-rendering in place).
   * `mutate` performs the DOM/layout change synchronously; elements are
   * matched First→Last by a `key(el)` function (defaults to identity,
   * i.e. the same node before/after — use this when nodes are reused).
   */
  function flip(els, mutate, options) {
    const opts = options || {};
    const list = Array.from(els || []);
    if (state.reduced) { mutate(); return; }
    const first = list.map((el) => el.getBoundingClientRect());
    mutate();
    list.forEach((el, i) => {
      const last = el.getBoundingClientRect();
      const f = first[i];
      if (!f) return;
      const dx = f.left - last.left;
      const dy = f.top - last.top;
      const sx = f.width / (last.width || 1);
      const sy = f.height / (last.height || 1);
      if (!dx && !dy && sx === 1 && sy === 1) return;
      animate(el, [
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
        { transform: 'none' }
      ], { duration: opts.duration || cssMs('--mo-slow', 520), easing: opts.easing || 'cubic-bezier(.22,1.26,.36,1)' });
    });
  }

  /**
   * Shared-element FLIP across a DOM swap (e.g. a results card expanding
   * into the Details hero card). Capture the source element's rect
   * *before* the swap with `Motion.captureRect(sourceEl)`, render the
   * destination screen, then call `Motion.flipFrom(destEl, capturedRect)`.
   */
  // Rects are captured in *document* coordinates (viewport rect + current
  // scroll offset) rather than viewport coordinates, so the FLIP still
  // lines up correctly even if something (e.g. a screen change resetting
  // scroll to top) scrolls the page between capture and playback.
  function captureRect(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left + window.scrollX, top: r.top + window.scrollY,
      width: r.width, height: r.height
    };
  }

  function flipFrom(destEl, fromRect, options) {
    if (!destEl || !fromRect || state.reduced) return Promise.resolve(null);
    const opts = options || {};
    const toViewport = destEl.getBoundingClientRect();
    const to = {
      left: toViewport.left + window.scrollX, top: toViewport.top + window.scrollY,
      width: toViewport.width, height: toViewport.height
    };
    if (!to.width || !to.height) return Promise.resolve(null);
    const dx = fromRect.left - to.left;
    const dy = fromRect.top - to.top;
    const sx = fromRect.width / to.width;
    const sy = fromRect.height / to.height;
    const radiusFrom = opts.radiusFrom || '24px';
    const radiusTo = opts.radiusTo || getComputedStyle(destEl).borderRadius || '24px';
    return animate(destEl, [
      { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, borderRadius: radiusFrom, filter: 'blur(0px)' },
      { transform: 'none', borderRadius: radiusTo, filter: 'blur(0px)' }
    ], { duration: opts.duration || cssMs('--mo-slow', 520), easing: opts.easing || 'cubic-bezier(.16,.84,.32,1)' });
  }

  /**
   * Eased number count-up. Formats each frame via `formatter` (defaults
   * to a plain integer). Jumps straight to the end value when reduced
   * motion is requested.
   */
  function countUp(el, options) {
    if (!el) return;
    const opts = options || {};
    const to = opts.to != null ? opts.to : 0;
    const from = opts.from != null ? opts.from : 0;
    const duration = opts.duration != null ? opts.duration : 900;
    const formatter = opts.formatter || ((n) => String(Math.round(n)));
    if (state.reduced || duration <= 0) { el.textContent = formatter(to); return; }
    const start = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3); // ease-out-cubic
    function frame(now) {
      const t = Math.min(1, (now - start) / duration);
      const val = from + (to - from) * ease(t);
      el.textContent = formatter(val);
      if (t < 1) requestAnimationFrame(frame);
      else el.textContent = formatter(to);
    }
    requestAnimationFrame(frame);
  }

  /**
   * Wires up `Motion.countUp` for every element matching `selector` that
   * carries a `data-count-to` attribute, firing once each scrolls into
   * view (a "discovery" moment for stat rows, not a permanent animation).
   */
  function countUpOnScroll(selector, options) {
    const opts = options || {};
    const els = typeof selector === 'string' ? Array.from(document.querySelectorAll(selector)) : Array.from(selector || []);
    if (!els.length) return;
    const run = (el) => countUp(el, { to: parseFloat(el.getAttribute('data-count-to')), duration: opts.duration != null ? opts.duration : 900, formatter: opts.formatter });
    if (state.reduced || typeof IntersectionObserver === 'undefined') { els.forEach(run); return; }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) { run(entry.target); io.unobserve(entry.target); }
      });
    }, { threshold: opts.threshold != null ? opts.threshold : 0.4 });
    els.forEach((el) => io.observe(el));
  }

  window.Motion = {
    get reduced() { return state.reduced; },
    animate,
    stagger,
    revealOnScroll,
    flip,
    captureRect,
    flipFrom,
    countUp,
    countUpOnScroll
  };
})();
