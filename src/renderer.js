(() => {
  'use strict';

  const api = window.cardAPI;
  if (!api) return;

  const byId = (id) => document.getElementById(id);

  const card = byId('card');
  const bgLayers = [byId('bgA'), byId('bgB')];
  const quoteEl = byId('quote');
  const subEl = byId('sub');
  const subRow = byId('subRow');
  const textBox = byId('textBox');
  const toastEl = byId('toast');

  const DEFAULT_INTERVAL = 10000;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  let state = { cards: [], interval: DEFAULT_INTERVAL, error: null };
  let index = 0;
  let timer = null;
  let renderToken = 0;
  let ready = false;

  // Background crossfade state
  let bgToken = 0;
  let bgCurrent = -1;
  let shownBg; // `undefined` until the first card is drawn

  let toastTimer = null;
  let dragging = false;
  let dragPointerId = null;

  // ── Helpers ──────────────────────────────────────────────────────────────

  function cardsSignature(cards) {
    return cards
      .map((item) => [item.text, item.subText || '', item.background || ''].join('\u0001'))
      .join('\u0002');
  }

  function showToast(message, duration = 4200) {
    clearTimeout(toastTimer);
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), duration);
  }

  // ── Background ───────────────────────────────────────────────────────────

  function swapBackground(url) {
    const src = url || null;
    if (src === shownBg) return;
    shownBg = src;
    const token = ++bgToken;

    if (!src) {
      bgLayers.forEach((layer) => layer.classList.remove('is-visible'));
      bgCurrent = -1;
      return;
    }

    const nextIndex = bgCurrent === -1 ? 0 : 1 - bgCurrent;
    const nextLayer = bgLayers[nextIndex];
    const prevLayer = bgLayers[1 - nextIndex];

    // Load off-screen first so a broken path never leaves a half-faded layer.
    const probe = new Image();
    probe.decoding = 'async';
    probe.onload = () => {
      if (token !== bgToken) return;
      nextLayer.src = src;
      requestAnimationFrame(() => {
        if (token !== bgToken) return;
        nextLayer.classList.add('is-visible');
        prevLayer.classList.remove('is-visible');
        bgCurrent = nextIndex;
      });
    };
    probe.onerror = () => {
      if (token !== bgToken) return;
      // Missing / unreadable image: fall back to the built-in gradient.
      bgLayers.forEach((layer) => layer.classList.remove('is-visible'));
      bgCurrent = -1;
    };
    probe.src = src;
  }

  // ── Text ─────────────────────────────────────────────────────────────────

  function applyCardText(item) {
    quoteEl.textContent = item.text;

    const hasSub = Boolean(item.subText);
    subRow.hidden = !hasSub;
    subEl.textContent = hasSub ? item.subText : '';

    const length = [...item.text].length;
    card.classList.toggle('len-medium', length > 24 && length <= 40);
    card.classList.toggle('len-long', length > 40 && length <= 80);
    card.classList.toggle('len-xlong', length > 80);
  }

  // ── Card rendering ───────────────────────────────────────────────────────

  function renderEmptyState() {
    renderToken += 1;
    clearTimeout(timer);
    timer = null;

    swapBackground(null);
    card.classList.remove('len-medium', 'len-long', 'len-xlong');
    card.classList.add('is-empty');

    quoteEl.textContent = '这里还没有卡片';
    subRow.hidden = false;
    subEl.textContent = '在 config.js 里添加一张吧';

    if (!ready && !reducedMotion.matches) {
      textBox.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, easing: 'ease-out' });
    }
    ready = true;
  }

  async function renderCard(target, { immediate = false } = {}) {
    const total = state.cards.length;
    if (!total) {
      renderEmptyState();
      return;
    }

    const token = ++renderToken;
    index = ((target % total) + total) % total;
    const item = state.cards[index];

    swapBackground(item.background);

    const reduce = reducedMotion.matches;
    const animateSwitch = !immediate && !reduce && ready;

    if (animateSwitch) {
      const out = textBox.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: 180,
        easing: 'ease-in',
        fill: 'forwards',
      });
      try {
        await out.finished;
      } catch {
        /* animation was cancelled */
      }
      if (token !== renderToken) return; // a newer switch won the race
      out.cancel();
    }

    applyCardText(item);
    card.classList.remove('is-empty');

    if (!reduce && (animateSwitch || !ready)) {
      textBox.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: animateSwitch ? 420 : 600,
        easing: 'ease-out',
      });
    }
    ready = true;

    resetTimer();
  }

  // ── State ────────────────────────────────────────────────────────────────

  function applyState(next, { initial = false } = {}) {
    const incoming = {
      cards: Array.isArray(next && next.cards) ? next.cards : [],
      interval: next && Number.isFinite(next.interval) ? next.interval : DEFAULT_INTERVAL,
      error: next && next.error ? String(next.error) : null,
    };

    const previous = state;
    const sameCards =
      previous.cards.length > 0 &&
      cardsSignature(previous.cards) === cardsSignature(incoming.cards);
    state = incoming;

    if (incoming.error) showToast(incoming.error, 5200);

    if (!incoming.cards.length) {
      index = 0;
      renderEmptyState();
      return;
    }

    if (sameCards) {
      // Same content (e.g. only an image file or the interval changed).
      index = Math.min(index, incoming.cards.length - 1);
      swapBackground(state.cards[index].background);
      resetTimer();
      return;
    }

    index = 0;
    renderCard(0, { immediate: initial });
  }

  // ── Auto-rotation ────────────────────────────────────────────────────────
  // Only rotates when there are 2+ cards; a single card simply stays put.

  function resetTimer() {
    clearTimeout(timer);
    timer = null;
    if (state.cards.length < 2) return;
    if (!(state.interval > 0)) return;

    timer = setTimeout(() => {
      timer = null;
      renderCard(index + 1);
    }, state.interval);
  }

  // ── Dragging ─────────────────────────────────────────────────────────────
  // The main process moves the window based on the real cursor position; the
  // renderer only reports when a drag starts, continues and ends.

  function beginDrag(event) {
    if (event.button !== 0 || event.isPrimary === false) return;

    dragging = true;
    dragPointerId = event.pointerId;
    card.classList.add('is-dragging');
    try {
      card.setPointerCapture(event.pointerId);
    } catch {
      /* pointer capture is best-effort */
    }
    api.dragStart();
    event.preventDefault();
  }

  function endDrag(event) {
    if (!dragging) return;
    if (event && typeof event.pointerId === 'number' && event.pointerId !== dragPointerId) return;

    dragging = false;
    dragPointerId = null;
    card.classList.remove('is-dragging');
    if (event && typeof event.pointerId === 'number') {
      try {
        card.releasePointerCapture(event.pointerId);
      } catch {
        /* already released */
      }
    }
    api.dragEnd();
  }

  function bindEvents() {
    card.addEventListener('pointerdown', beginDrag);
    card.addEventListener('pointermove', (event) => {
      if (!dragging || event.pointerId !== dragPointerId) return;
      if (event.buttons === 0) {
        // The button was released somewhere we did not hear about.
        endDrag(event);
        return;
      }
      api.dragMove();
    });
    card.addEventListener('pointerup', endDrag);
    card.addEventListener('pointercancel', endDrag);
    card.addEventListener('lostpointercapture', endDrag);
    card.addEventListener('dragstart', (event) => event.preventDefault());
  }

  async function init() {
    bindEvents();

    try {
      const initial = await api.getState();
      applyState(initial, { initial: true });
    } catch (err) {
      showToast(`读取配置失败：${err && err.message ? err.message : err}`, 6000);
    }

    api.onState((next) => applyState(next, { initial: false }));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
