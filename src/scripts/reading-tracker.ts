// src/scripts/reading-tracker.ts
//
// Habr-style per-article reading analytics. Fires Umami custom events:
//   scroll-25 / scroll-50 / scroll-75 / scroll-100  (доскролл: reached this depth)
//   read-25 / read-50 / read-75 / read-100          (дочтение: read this quarter slowly enough)
//   time-on-page  { seconds }                        (visible-tab time up to the first tab-hide or exit)
//   time-on-page-return  { seconds }                 (visible-tab time added since the previous time event)
//
// Scoped to blog posts (requires #article). Re-inits on Astro View Transitions:
// init() on astro:page-load, teardown() on astro:before-swap.

type Milestone = 25 | 50 | 75 | 100;
const MILESTONES: Milestone[] = [25, 50, 75, 100];

const DEFAULT_READ_CHARS_PER_SEC = 60; // дочтение velocity gate (Habr/Yandex), tunable
const READ_QUARTER_FRACTION = 0.6; // share of a quarter's chars to credit before it counts

interface TrackerState {
  article: HTMLElement;
  url: string;
  totalChars: number;
  articleHeight: number;
  charsPerPixel: number;
  readCps: number;
  sentinels: HTMLElement[];
  scrollFired: Set<Milestone>;
  readFired: Set<Milestone>;
  quarterReadChars: Record<Milestone, number>;
  lastY: number;
  lastT: number;
  readBudget: number; // chars the time on screen can still vouch for
  rafScheduled: boolean;
  visibleMs: number;
  visibleSince: number | null;
  sentSeconds: number | null; // null until time-on-page goes out
}

let state: TrackerState | null = null;
let io: IntersectionObserver | null = null;
let ro: ResizeObserver | null = null;

// ---- debug helpers (inert unless ?trackerDebug=1 or localStorage flag) ----

function debugEnabled(): boolean {
  try {
    return (
      localStorage.getItem("reading-tracker.debug") === "1" ||
      new URLSearchParams(location.search).get("trackerDebug") === "1"
    );
  } catch {
    return false;
  }
}

function readCpsOverride(): number {
  if (!debugEnabled()) return DEFAULT_READ_CHARS_PER_SEC;
  const raw = new URLSearchParams(location.search).get("trackerReadCps");
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_READ_CHARS_PER_SEC;
}

// ---- event emission ----

function emit(name: string, data?: Record<string, number>) {
  // On browser Back, Umami already points at the next page when teardown() runs,
  // so name the article explicitly.
  const url = state?.url;
  window.umami?.track(props => ({ ...props, name, data, url }));
  if (debugEnabled()) {
    (window.__readingTrackerEvents ??= []).push({
      name,
      data,
      t: Math.round(performance.now()),
    });
    // eslint-disable-next-line no-console -- debug aid, gated behind debugEnabled()
    console.debug("[reading-tracker]", name, data ?? "");
  }
}

// ---- scroll milestones ----

function buildSentinels(article: HTMLElement): HTMLElement[] {
  if (getComputedStyle(article).position === "static") {
    article.style.position = "relative";
  }
  const frag = document.createDocumentFragment();
  const sentinels: HTMLElement[] = [];
  for (const pct of MILESTONES) {
    const s = document.createElement("div");
    s.dataset.readingMilestone = String(pct);
    // top:% is relative to the article's height, so sentinels auto-reposition
    // when lazy images/embeds change the height — no manual repositioning needed.
    s.style.cssText = `position:absolute;left:0;width:1px;height:1px;top:${pct}%;pointer-events:none;`;
    sentinels.push(s);
    frag.appendChild(s);
  }
  article.appendChild(frag);
  return sentinels;
}

function onIntersect(entries: IntersectionObserverEntry[]) {
  if (!state) return;
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const pct = Number(
      (e.target as HTMLElement).dataset.readingMilestone
    ) as Milestone;
    if (state.scrollFired.has(pct)) continue;
    state.scrollFired.add(pct);
    emit(`scroll-${pct}`);
    io?.unobserve(e.target);
    maybeFireRead(pct);
  }
}

// ---- read milestones (velocity gate) ----

function onScroll() {
  if (!state || state.rafScheduled) return;
  state.rafScheduled = true;
  requestAnimationFrame(sampleReading);
}

// Readers hold still, then scroll, so the speed of a single frame says nothing.
// Visible time earns a budget of characters and scrolling spends it, whether
// the page moves in one jump or over many frames. The budget grows at
// READ_QUARTER_FRACTION of the gate speed, so a quarter reaches that fraction
// when its average speed stays within the gate. It never exceeds one screen:
// a long pause doesn't vouch for a jump across the article.
function sampleReading() {
  if (!state) return;
  state.rafScheduled = false;
  const now = visibleTime(state);
  const y = window.scrollY;
  const earned =
    ((now - state.lastT) / 1000) * state.readCps * READ_QUARTER_FRACTION;
  const screen = window.innerHeight * state.charsPerPixel;
  state.readBudget = Math.min(state.readBudget + earned, screen);
  const chars = Math.abs(y - state.lastY) * state.charsPerPixel;
  if (chars > 0) {
    const read = Math.min(chars, state.readBudget);
    state.readBudget -= read;
    creditRead(state, y, read / chars);
  }
  state.lastY = y;
  state.lastT = now;

  // Bottom-of-document fallback: if the sentinel at top:100% doesn't intersect
  // (short screen / layout edge case), ensure scroll-100 still fires.
  if (
    !state.scrollFired.has(100) &&
    window.scrollY + window.innerHeight >=
      document.documentElement.scrollHeight - 2
  ) {
    state.scrollFired.add(100);
    emit("scroll-100");
    maybeFireRead(100);
  }
}

// Credits the share of text read since the last sample to each quarter that
// crossed the bottom of the screen.
function creditRead(s: TrackerState, y: number, share: number) {
  const top = s.article.getBoundingClientRect().top + window.scrollY;
  const fold = window.innerHeight - top;
  const from = Math.min(s.lastY, y) + fold;
  const to = Math.max(s.lastY, y) + fold;
  const quarter = s.articleHeight / 4;
  MILESTONES.forEach((pct, i) => {
    const px = Math.min(to, (i + 1) * quarter) - Math.max(from, i * quarter);
    if (px <= 0) return;
    s.quarterReadChars[pct] += px * s.charsPerPixel * share;
    maybeFireRead(pct);
  });
}

function maybeFireRead(pct: Milestone) {
  if (!state || state.readFired.has(pct)) return;
  if (!state.scrollFired.has(pct)) return; // must have reached this depth first
  const budget = (state.totalChars / 4) * READ_QUARTER_FRACTION;
  if (budget <= 0) return;
  if (state.quarterReadChars[pct] >= budget) {
    state.readFired.add(pct);
    emit(`read-${pct}`);
  }
}

// ---- active time + flush ----

function visibleTime(s: TrackerState): number {
  if (s.visibleSince == null) return s.visibleMs;
  return s.visibleMs + performance.now() - s.visibleSince;
}

function accumulateVisible() {
  if (!state || state.visibleSince == null) return;
  state.visibleMs += performance.now() - state.visibleSince;
  state.visibleSince = null;
}

function onVisibilityChange() {
  if (!state) return;
  if (document.visibilityState === "hidden") {
    flush();
  } else {
    state.visibleSince = performance.now();
  }
}

// A hidden tab may never come back, so every hide reports the time so far.
// Later reports carry only the added seconds under their own name: summing both
// events gives the total, and time-on-page still counts each visit once.
function flush() {
  if (!state) return;
  accumulateVisible();
  const total = Math.round(state.visibleMs / 1000);
  if (state.sentSeconds == null) {
    emit("time-on-page", { seconds: total });
  } else if (total > state.sentSeconds) {
    emit("time-on-page-return", { seconds: total - state.sentSeconds });
  }
  state.sentSeconds = total;
}

// ---- lifecycle ----

export function init() {
  teardown(); // idempotent: never stack handlers across soft navigations

  const article = document.getElementById("article");
  if (!article) return; // only run on blog post pages

  const totalChars = (article.textContent || "").length;
  const articleHeight = article.scrollHeight || 1;

  state = {
    article,
    // No hash: a visit that starts at a section still counts for the article.
    url: location.origin + location.pathname + location.search,
    totalChars,
    articleHeight,
    charsPerPixel: totalChars / articleHeight,
    readCps: readCpsOverride(),
    sentinels: [],
    scrollFired: new Set(),
    readFired: new Set(),
    quarterReadChars: { 25: 0, 50: 0, 75: 0, 100: 0 },
    lastY: window.scrollY,
    lastT: 0,
    readBudget: 0,
    rafScheduled: false,
    visibleMs: 0,
    visibleSince:
      document.visibilityState === "visible" ? performance.now() : null,
    sentSeconds: null,
  };

  state.sentinels = buildSentinels(article);
  io = new IntersectionObserver(onIntersect, { threshold: 0 });
  state.sentinels.forEach(s => io!.observe(s));

  ro = new ResizeObserver(() => {
    if (!state) return;
    state.articleHeight = state.article.scrollHeight || 1;
    state.charsPerPixel = state.totalChars / state.articleHeight;
  });
  ro.observe(article);

  window.addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", flush);

  if (debugEnabled()) {
    window.__readingTrackerEvents = [];
    window.__readingTrackerState = () =>
      state && {
        totalChars: state.totalChars,
        articleHeight: state.articleHeight,
        charsPerPixel: state.charsPerPixel,
        readCps: state.readCps,
        scrollFired: [...state.scrollFired],
        readFired: [...state.readFired],
        quarterReadChars: { ...state.quarterReadChars },
        visibleMs: Math.round(state.visibleMs),
        sentSeconds: state.sentSeconds,
      };
  }
}

export function teardown() {
  if (io) {
    io.disconnect();
    io = null;
  }
  if (ro) {
    ro.disconnect();
    ro = null;
  }
  window.removeEventListener("scroll", onScroll);
  window.removeEventListener("pagehide", flush);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  flush(); // don't lose data on soft navigation
  if (state) state.sentinels.forEach(s => s.remove());
  state = null;
}
