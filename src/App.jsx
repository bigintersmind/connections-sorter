import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fitTileFonts } from "./fitTileFont.js";
import { KeepFocus } from "./KeepFocus.jsx";
import {
  ArrowUpIcon,
  CloseIcon,
  ExternalIcon,
  LockIcon,
  LockOpenIcon,
  MoreIcon,
} from "./icons.jsx";
import {
  DRAG_LIFT_SCALE,
  DROP_TARGET_SCALE,
  dropTargetIndex,
  dropTargetRow,
  passedDragThreshold,
  ROW_DRIFT,
  ROW_LIFT_SCALE,
  ROW_SCALES,
  SETTLE_GLIDE_MS,
  SETTLE_MS,
  settleTransforms,
  shouldCancelPointerPress,
  swapRows,
  toPageRect,
} from "./dragSwap.js";
import { SITE_URL, sharePayload } from "./share.js";
import {
  THEME_COLORS,
  THEME_KEY,
  THEME_OPTIONS,
  parseThemePreference,
  resolveTheme,
  serializeThemePreference,
} from "./theme.js";
import { windowDates } from "../shared/puzzleDates.js";
import {
  CUSTOM_KEY,
  activate,
  decideLaunch,
  emptyStore,
  loadFailure,
  loadStatus,
  parseStore,
  placeFetched,
  resetActive,
  retryKey,
  serializeStore,
  setCustom,
  switcherEntries,
  todayLocal,
  updateActive,
} from "./savedPuzzle.js";

// theme.test.js reads this literal as text for the row name's contrast checks
// and pins DESIGN.md's `row-*` copies to it, so keep its shape: `[` ending the
// first line, `];` starting the last, and each entry opening with `name`, `bg`
// and `text` in that order.
const ROW_COLORS = [
  { name: "Yellow", bg: "#f9df6d", text: "#1a1a1a", glow: "rgba(249,223,109,0.6)" },
  { name: "Green", bg: "#a0c35a", text: "#1a1a1a", glow: "rgba(160,195,90,0.6)" },
  { name: "Blue", bg: "#b0c4ef", text: "#1a1a1a", glow: "rgba(176,196,239,0.6)" },
  { name: "Purple", bg: "#ba81c5", text: "#1a1a1a", glow: "rgba(186,129,197,0.6)" },
];

const STORAGE_KEY = "connections-puzzle";

// The gap between a row's tiles and the width of a tile's border, in px. Named
// because a locked row's tiles widen their borders to cover the gap (see the
// tile render), so the two styles and that sum have to agree.
const TILE_GAP = 6;
const TILE_BORDER = 1.5;

const OFFICIAL_GAME_URL = "https://www.nytimes.com/games/connections";

// Abort reason for a load the app itself replaced (the player tapped another
// day, or switched to a saved one), so it can be told apart from a timeout or a
// real failure — a superseded request must stay silent.
const SUPERSEDED = "superseded";

const FETCH_TIMEOUT_MS = 9000;

// Phones, and Safari and Chrome on macOS, have a native share sheet; Firefox
// and Chrome on Linux don't, and get the clipboard instead. Decided once —
// it's a platform property, not something that changes mid-session.
const CAN_NATIVE_SHARE = typeof navigator !== "undefined" && typeof navigator.share === "function";

// Stable empty fallbacks for a board-less render. Module constants rather than
// fresh literals so effect dependency arrays don't see a "new" value every
// render while the board is loading.
const NO_TILES = [];
const NO_LOCKS = [false, false, false, false];

function parseTiles(text) {
  if (!text) return null;
  try {
    const cleaned = text.replace(/```json/g, "").replace(/```/g, "").trim();
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed) && parsed.length === 16) {
      return parsed.map(w => String(w).toUpperCase().trim());
    }
  } catch {
    // fall through to delimiter parsing
  }
  const words = text
    .split(/[,\n]+/)
    .map(w => w.replace(/["[\]{}]/g, "").trim().toUpperCase())
    .filter(Boolean);
  if (words.length === 16) return words;
  return null;
}

// Read the saved store, or null. All shape knowledge — including migrating the
// older two-slot and flat saves — lives in savedPuzzle.js; the try/catch here
// only covers localStorage itself being unavailable (private mode, storage
// disabled).
//
// "Save existed but didn't parse" is not the same as "no save": treating it as
// no-save is the designed recovery, but the first successful persist then
// overwrites the main key, making "my board vanished" undebuggable. Keep the
// evidence under a side key and leave a console trace.
function loadSaved(todayISO) {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const store = parseStore(raw, todayISO);
    if (raw != null && !store) {
      console.warn(`connections: discarding unreadable save (${raw.length} chars), kept at ${STORAGE_KEY}.bad`);
      try {
        localStorage.setItem(`${STORAGE_KEY}.bad`, raw);
      } catch {
        // best effort — the warning above still fired
      }
    }
    return store;
  } catch {
    return null;
  }
}

// The swap note that follows `prev` (see swapNote), built so a repeat is still
// spoken. The id re-keys the spoken span, so every note is a new node, which
// is what NVDA in Chrome needs. VoiceOver drops an announcement whose text
// equals the last one however the DOM changed, so a note that would repeat
// the last one's words (a drag straight back) gets a trailing no-break space.
// That toggles rather than piles up: a third identical note compares against
// the spaced one, differs, and goes back to plain.
const nextSwapNote = (prev, key, text) => ({
  key,
  text: prev?.text === text ? `${text}\u00a0` : text,
  id: (prev?.id ?? 0) + 1,
});

// Every element's box in page coordinates (see toPageRect); null for one that
// hasn't mounted.
const pageRects = (elements) =>
  elements.map((el) =>
    el ? toPageRect(el.getBoundingClientRect(), window.scrollX, window.scrollY) : null,
  );

const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// The Appearance preference. <html data-theme> always holds the *resolved*
// scheme: the pre-paint script in index.html stamps it before the first frame,
// and this hook owns it from then on — re-stamping when the preference changes
// and, while following the system, when the OS flips (sunset with the tab
// open). The theme-color meta rides along so the browser chrome matches. The
// rules themselves are in theme.js; this is only the DOM and storage glue.
const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

function readThemePreference() {
  try {
    return parseThemePreference(localStorage.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

function useTheme() {
  const [pref, setPref] = useState(readThemePreference);

  useEffect(() => {
    const query = window.matchMedia(DARK_SCHEME_QUERY);
    const apply = () => {
      const resolved = resolveTheme(pref, query.matches);
      document.documentElement.dataset.theme = resolved;
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", THEME_COLORS[resolved]);
    };
    apply();
    // Listening even under an override costs nothing and keeps one code path:
    // resolveTheme ignores the OS unless the preference is "system".
    query.addEventListener("change", apply);
    return () => query.removeEventListener("change", apply);
  }, [pref]);

  const choose = useCallback((next) => {
    setPref(next);
    try {
      const stored = serializeThemePreference(next);
      if (stored) localStorage.setItem(THEME_KEY, stored);
      else localStorage.removeItem(THEME_KEY);
    } catch {
      // Storage unavailable: the choice still holds for this visit.
    }
  }, []);

  return [pref, choose];
}

// How long the status line keeps its old words once a dialog has closed. Chrome
// passes changes on to a screen reader in batches, as much as 150ms apart, or
// 350ms while the page is still loading. Closing the dialog brings the line
// back, and if its words change in the same batch, Chrome reports a new line
// rather than a change, which a screen reader needn't read out.
const STATUS_HOLD_MS = 500;

// What the status line says: `status`, except around a dialog. A modal dialog
// hides everything behind it from a screen reader, the line included, so words
// that changed there would never be heard (#55). The line keeps the words it
// had until a moment after the dialog has closed, and then catches up.
function useSpokenStatus(status, dialogOpen) {
  // The words being kept, or null while the line is free to change.
  const [kept, setKept] = useState(null);
  if (dialogOpen && kept === null) setKept(status);
  useEffect(() => {
    if (dialogOpen || kept === null) return;
    const timer = setTimeout(() => setKept(null), STATUS_HOLD_MS);
    return () => clearTimeout(timer);
  }, [dialogOpen, kept]);
  return kept ?? status;
}

export default function ConnectionsOrganizer() {
  // The save and the launch decision are taken once, at mount — a re-render
  // after midnight must not re-decide and yank a board mid-play. (A tab left
  // open across midnight is handled by the visibilitychange effect below, which
  // only re-labels the switcher.)
  const [{ initialStore, launch }] = useState(() => {
    const todayISO = todayLocal();
    const saved = loadSaved(todayISO);
    return { initialStore: saved ?? emptyStore(), launch: decideLaunch(saved, todayISO) };
  });

  // The one source of truth for the board: tiles and locks are DERIVED from
  // the active board below, never mirrored into their own state. Every
  // play action writes through the store (updateActive/resetActive), so
  // switching days can't strand half of a board's state behind.
  const [store, setStore] = useState(initialStore);
  // The player's date, which the switcher labels itself against. Refreshed on
  // refocus so a tab left open overnight re-labels ("Today" becomes
  // "Yesterday") — see the visibilitychange effect. Activations never read
  // this: they call todayLocal() themselves, so a stamp can't be written from
  // a stale render.
  const [today, setToday] = useState(todayLocal);
  const [screen, setScreen] = useState("board");
  // The launch fetch blanks the board area until it settles. On a new day the
  // store may still point at YESTERDAY's board (its key survived, only
  // activeDate went stale); showing it while today loads would look like the
  // app opened on the wrong puzzle. Cleared by the first landing — after that,
  // switching days keeps the outgoing board on screen instead of blanking.
  const [launching, setLaunching] = useState(launch === "fetch-today");
  // Key of the day currently being fetched (drives the segment spinner), or
  // null.
  const [fetchingKey, setFetchingKey] = useState(null);
  // { key, wasToday } for the last failed load: the day, and whether it was
  // today's puzzle when it was asked for. Rendered as a one-line notice when a
  // board is on screen, or inside the empty state when there is none. Not the
  // sentence itself, which is worded at render: a message fixed when the load
  // failed would name the wrong day after midnight (#47).
  const [loadError, setLoadError] = useState(null);
  // The day the player's last load brought in, so the status line can say it
  // worked (#43), or null. Null too for the launch fetch and for a switch that
  // needed no fetch, and again as soon as another load begins.
  const [loadedKey, setLoadedKey] = useState(null);
  // The date moving on clears it as well. The line is worded from `today`, so
  // it would turn from "Loaded today's puzzle." to "Loaded yesterday's puzzle."
  // and be read out again, hours late. Cleared during render, not in an effect,
  // so the reworded line never reaches the page.
  const [loadedOn, setLoadedOn] = useState(today);
  if (loadedOn !== today) {
    setLoadedOn(today);
    setLoadedKey(null);
  }
  const [selected, setSelected] = useState(null);
  // The locked row picked up by tap, or null: the row counterpart of
  // `selected`, and never set at the same time as it.
  const [heldRow, setHeldRow] = useState(null);
  // Whether a row has been traded since the app opened. Until it has, the
  // hint teaches the gesture, since nothing else on screen shows it.
  const [rowMoved, setRowMoved] = useState(false);
  // The last swap in words, for a screen reader: { key, text, id }. Every
  // swap writes one, tap or drag, and the hint's live region speaks it (#32).
  // A keyboard swap is why: it leaves focus on a tile whose word has just
  // changed, and nothing else says so. Keyed to the board it happened on, so
  // a tap swap whose 200ms commit lands after a day switch never speaks over
  // the new board. Cleared when a tile or a row is picked up by tap, a row
  // drag starts, a lock is toggled, the board is reset, a shuffle moves the
  // words, or a board lands (which also keeps a late note off the old board
  // after a switch back); a committed drag replaces it. The region is atomic,
  // so a note left standing would be read out again whenever the resting text
  // after it changed, which it does with the locks and with a row drag. Built by
  // nextSwapNote: `id` re-keys the spoken span and the text toggles a
  // trailing no-break space, so a note repeating the last one's words (a drag
  // straight back) is both a new node and new text, and still announced.
  const [swapNote, setSwapNote] = useState(null);
  const [flashRow, setFlashRow] = useState(null);
  const [swapAnim, setSwapAnim] = useState(null);
  // The drag in progress, or null. Only set once the press has cleared
  // DRAG_THRESHOLD_PX — a press that hasn't is still a tap and renders like
  // one. { from, dx, dy, over }: the tile being carried, how far it has
  // travelled from the press, and the tile it would land on (null when the
  // release point wouldn't swap anything). A locked row travels as one piece:
  // then `rows` is true and `from`/`over` are row numbers. The bookkeeping
  // that doesn't need a render — pointer id, press origin, the measured boxes —
  // lives in dragRef instead.
  const [drag, setDrag] = useState(null);
  // The settle after a committed drop or a row trade made by tap, or null. The
  // swap is already in the store by the time this is set — this is only what
  // the two tiles LOOK like on the way to their new cells. { from, over, seeds,
  // phase }: the two indices that traded, the pair of transforms from
  // settleTransforms, and which of the three phases is on screen.
  //
  // Phase one ("seeded", one frame) renders both tiles at the seeds, wearing
  // the looks they had on the last held frame, with the transition off — the
  // commit frame is then a pure re-seat and nothing moves. Phase two
  // ("gliding", SETTLE_GLIDE_MS) drops both, and .tile's transitions carry
  // each tile to rest; the tiles keep only their lift so they ride above the
  // neighbours they cross. Phase three ("landed", the rest of SETTLE_MS) is
  // the lift alone, held while the box-shadows finish fading, with both tiles
  // at rest. The displaced tile is out of hit-testing (.tile-crossing) for
  // phases one and two together — the whole span it spends lifted away from
  // its own cell, so a press meant for a cell it is crossing reaches the tile
  // resting under it — and takes presses again at "landed". Then this clears
  // to null.
  //
  // A row's settle is the same thing with `rows` true and row numbers for
  // indices. A trade made by tap settles as a drop does, from no travel, so
  // the two rows cross. A row let go on nothing settles too, onto itself
  // (from === over): a slab the width of the board gliding home has to stay
  // above the rows it crosses, which a plain transition wouldn't give it.
  const [settle, setSettle] = useState(null);
  const [manualText, setManualText] = useState("");
  const [manualError, setManualError] = useState(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [howOpen, setHowOpen] = useState(false);
  const [themePref, chooseTheme] = useTheme();
  // Outcome of the last "Share this site" tap that ended on the clipboard
  // path: "copied" | "failed" | null. Shown as the item's hint; cleared
  // whenever the sheet closes so the next open starts fresh.
  const [shareStatus, setShareStatus] = useState(null);
  const autoLoadedRef = useRef(false);
  const fetchAbortRef = useRef(null);
  // The live press, from pointerdown to pointerup: { pointerId, key, from,
  // startX, startY, rects, rows }. `rows` is true when the press landed on a
  // locked row, whose `from` is then a row number. `key` is the board the
  // press started on, so the swap it ends in takes the same same-day guard a
  // tap swap does. `rects` is null until the press clears the drag threshold
  // and doubles as the "this is a drag now" flag.
  const dragRef = useRef(null);
  // Set for one task after a drag ends, to swallow the click that follows it.
  const suppressClickRef = useRef(false);
  // The settle's pending callbacks — the frame that unseeds it, and the one
  // timeout slot its two later phase steps share (only ever one is pending) —
  // so whatever is scheduled can be called off if the board goes away under
  // it.
  const settleTimersRef = useRef({ raf: 0, timeout: 0 });
  const tileRefs = useRef([]);
  const rowRefs = useRef([]);
  const gridRef = useRef(null);
  const segsRef = useRef(null);
  const overflowRef = useRef(null);
  const moreBtnRef = useRef(null);
  const noticeRef = useRef(null);
  const manualItemRef = useRef(null);
  const howRef = useRef(null);

  const activeKey = store.active;
  const activeBoard = activeKey ? store.boards[activeKey] ?? null : null;
  const board = launching ? null : activeBoard;
  const tiles = board?.tiles ?? NO_TILES;
  const lockedRows = board?.lockedRows ?? NO_LOCKS;
  const entries = switcherEntries(store, today);
  const load = { hasBoard: Boolean(board), fetchingKey, loadError, loadedKey };
  const status = loadStatus(load, today);
  const spokenStatus = useSpokenStatus(status, overflowOpen || howOpen);

  // Shrink-to-fit every tile's font once the board is on screen and whenever
  // the words change. `screen` is a dep so tiles get fit on the way back from
  // manual entry; `activeKey` because a day switch replaces the board.
  useLayoutEffect(() => {
    // fitAll reads the live tileRefs, so a late call after a re-render is
    // harmless (unmounted tiles are null and skipped).
    const fitAll = () => fitTileFonts(tileRefs.current);
    fitAll();

    // Libre Franklin is self-hosted and loads async. index.html preloads the
    // latin subset so it's normally in before the first render, but on a cold
    // cache the pass above can still measure the fallback face, whose metrics
    // differ. Ask for the faces the board's words need — the tile text picks
    // up latin-ext when a word has an accent — and re-fit once they're in.
    // fonts.load over fonts.ready because it names the faces: ready can
    // resolve before a load the next layout is about to start, and it's the
    // layout that starts one. A rejected load (the file failed to arrive)
    // means the fallback is what's on screen, so the sizes already fitted to
    // it are the right ones — nothing to do.
    const first = tileRefs.current.find(Boolean);
    if (first && document.fonts?.load) {
      const { fontWeight, fontFamily } = getComputedStyle(first);
      document.fonts.load(`${fontWeight} 1em ${fontFamily}`, tiles.join(" ")).then(fitAll, () => {});
    }

    // Re-fit when the tiles change size: rotation, a window drag, a scrollbar
    // appearing. A ResizeObserver rather than the resize event because it
    // fires only when the grid's box actually changed, once per frame, after
    // layout and before paint — so the geometry reads inside fitTileFonts
    // are free and the new sizes land in the same frame, with no throttle
    // of our own. (Its first notification, on observe, is a redundant pass;
    // fitTileFonts skips the writes when nothing changed.)
    const observer = new ResizeObserver(fitAll);
    if (gridRef.current) observer.observe(gridRef.current);
    return () => observer.disconnect();
  }, [tiles, screen, activeKey]);

  // Persist the whole store on every change. Writing through serializeStore
  // means a migrated save is rewritten in the v2 shape on its first persist —
  // the migration is this effect doing its normal job. An empty store is worth
  // writing too: it's what a cleared board looks like.
  useEffect(() => {
    // Serialized outside the try so the catch below covers only localStorage
    // being unavailable, never a bug in the serializer.
    const payload = serializeStore(store);
    try {
      localStorage.setItem(STORAGE_KEY, payload);
    } catch (err) {
      // Storage unavailable or full (private mode, quota): the session keeps
      // working but nothing survives a reload — leave the only diagnostic
      // trace a "my board vanished" report will ever have.
      console.warn("connections: couldn't persist the board:", err?.name ?? err);
    }
  }, [store]);

  // A tab left open overnight comes back with yesterday's board still mounted.
  // Nothing is fetched and nothing moves: we just re-read the date so the
  // switcher re-labels itself (the board the player is on slides from "Today"
  // to "Yesterday", and a "Today" segment appears alongside it). Both
  // visibilitychange (tab switch, phone unlock) and window focus (clicking
  // back into an already-visible window) count as "coming back"; a tab that
  // stays visible and focused across midnight is left alone until the player
  // touches the switcher (see loadDay). setToday with an unchanged value is a
  // no-op in React, so this is free on every other refocus. If the day that
  // drops out of the switcher had focus, KeepFocus passes it on (#48).
  useEffect(() => {
    const relabel = () => {
      if (document.visibilityState === "visible") setToday(todayLocal());
    };
    document.addEventListener("visibilitychange", relabel);
    window.addEventListener("focus", relabel);
    return () => {
      document.removeEventListener("visibilitychange", relabel);
      window.removeEventListener("focus", relabel);
    };
  }, []);

  // The switcher is sized to fit every segment down to 320px, but it scrolls
  // rather than collide if a font ever blows that budget (see .segs in
  // index.css) — in which case the day you just switched to has to be the one
  // you can see. Deliberately not scrollIntoView: that also moves Chrome's
  // sequential-focus starting point, so the first Tab of a fresh load would
  // land *after* Today. Nudging scrollLeft has no such side effect. The
  // "nearest" arithmetic below is self-limiting — when the pill fits, the
  // active segment is already inside it and neither branch runs.
  useEffect(() => {
    const segs = segsRef.current;
    const active = segs?.querySelector('[aria-pressed="true"]');
    if (!segs || !active) return;
    const s = segs.getBoundingClientRect();
    const a = active.getBoundingClientRect();
    if (a.left < s.left) segs.scrollLeft += a.left - s.left;
    else if (a.right > s.right) segs.scrollLeft += a.right - s.right;
  }, [activeKey]);

  // Call off whatever the settle still has pending. Cheap to call when there
  // is nothing scheduled: both ids start at 0, which cancelAnimationFrame and
  // clearTimeout ignore.
  const clearSettleTimers = useCallback(() => {
    cancelAnimationFrame(settleTimersRef.current.raf);
    clearTimeout(settleTimersRef.current.timeout);
    settleTimersRef.current = { raf: 0, timeout: 0 };
  }, []);

  // A press doesn't outlive the grid it was measured against. The grid is
  // keyed on activeKey and isn't rendered at all on the manual-entry screen,
  // so a fetch landing mid-drag (or a switch away) remounts every tile under
  // the finger. Nothing tells the handlers: the pointerup goes to the removed
  // element (a finger's up is bound to its touchstart target, and for a mouse
  // the capture is simply gone), and NO pointercancel fires for a removed
  // capture. commitSwap's same-day guard isn't enough on its own — it protects
  // the store write, not the press in dragRef or the `drag` state that renders
  // a tile as carried, and left alone those would paint the NEW tile at that
  // index translated, ringed and showing the other day's word until the next
  // press. A layout effect so the stale transform never reaches the screen.
  // A settle in flight goes the same way and for the same reason: its seeds
  // are inline transforms measured against the OLD board, and the tile that
  // takes that index on the new one would wear them — and past that frame
  // the classes are the problem, since a .tile-crossing left behind would
  // make a fresh board's tile refuse presses for the rest of the settle.
  useLayoutEffect(() => () => {
    dragRef.current = null;
    setDrag(null);
    clearSettleTimers();
    setSettle(null);
  }, [activeKey, screen, clearSettleTimers]);

  // Back and Load Puzzle unmount the manual screen from under the button just
  // pressed, which drops focus to <body>: a keyboard or screen-reader user
  // would start again from the top of the page. Hand it to the More button:
  // it's the usual way in, and it's on screen however the player arrived
  // (#32). An effect rather than a call in the two handlers, because More
  // isn't mounted until the board view is. Only on the way back from manual —
  // on mount the first Tab has to land on Today (#10).
  const prevScreenRef = useRef(screen);
  useEffect(() => {
    if (prevScreenRef.current === "manual" && screen === "board") moreBtnRef.current?.focus();
    prevScreenRef.current = screen;
  }, [screen]);

  // Cancel an in-flight load so a slow request can't complete later and yank
  // the player onto a day they've since navigated away from.
  const abortInFlight = useCallback(() => {
    fetchAbortRef.current?.abort(SUPERSEDED);
  }, []);

  // A board that lands clears the failure notice, and if focus was in it — on
  // the Retry whose load this is, or tabbed there while some other load ran —
  // the focused button unmounts with it and focus drops to <body>. Hand it to
  // More first: it sits just before the notice, so the next Tab reaches the
  // board as it would have from the notice (#32). A Retry whose day has left
  // the switcher clears the notice too, with no board landing, so loadDay calls
  // this itself there. Only when focus is in the notice: landed() calls this on
  // every path a board arrives by, and unguarded it would pull focus off the
  // day segment just pressed, or onto More at launch so the first Tab skipped
  // Today (#10). The notice's Retry focuses itself on press, so a pointer press
  // in Safari, which never focuses a button (on iOS, a VoiceOver double-tap
  // included), still counts. Accepted: an iOS VoiceOver user who swipes away
  // while the load runs is still moved to More when it lands, because a swipe
  // moves the VoiceOver cursor, not DOM focus.
  const moveFocusOffNotice = useCallback(() => {
    if (noticeRef.current?.contains(document.activeElement)) moreBtnRef.current?.focus();
  }, []);

  // Everything that becomes true the moment a board lands on screen, from any
  // path: the launch blank is over, a stale failure message is gone (with
  // focus handed off its notice first), and nothing from the board we just
  // left carries over — no tile picked up, no swap still being reported.
  // `loaded` is the day to report as loaded, if this landing is worth a word.
  const landed = useCallback((loaded = null) => {
    moveFocusOffNotice();
    setLaunching(false);
    setLoadError(null);
    setLoadedKey(loaded);
    setSelected(null);
    setHeldRow(null);
    setSwapNote(null);
  }, [moveFocusOffNotice]);

  // Show a day. A day whose board is saved switches instantly with no network
  // — the outgoing board keeps its play state, so switching back is lossless.
  // A day with no board is fetched in place: the current board stays on screen
  // (only the tapped segment shows it's working) until the words arrive.
  // `requested` is CUSTOM_KEY — and Custom only ever appears once its board
  // exists, i.e. on the instant path — or a date: today's at launch, or the one
  // on a segment or a Retry, which was inside the loadable window when that was
  // drawn but may not be any more. `atLaunch` marks the one load the player
  // didn't ask for, which lands without a word.
  const loadDay = useCallback(
    async (requested, atLaunch = false) => {
      // The one place a continuously-visible tab learns that midnight has
      // passed: the player is touching the switcher or a Retry, so re-labelling
      // now can't interrupt anything.
      const now = todayLocal();
      if (now !== today) setToday(now);

      let key = requested;
      if (key !== CUSTOM_KEY && !windowDates(now).includes(key)) {
        // The day has left the window since. It has to be stopped here: the
        // Worker's window covers every time zone's today, so for some hours it
        // would still serve this one, onto a board the switcher can't show.
        // With a board on screen the re-labelled switcher is the answer, and a
        // failure notice for that day goes, its Retry having nothing left to
        // retry (#38). With none, load today rather than leave nothing.
        if (board) {
          if (loadError?.key === key) {
            moveFocusOffNotice();
            setLoadError(null);
          }
          return;
        }
        key = now;
      }
      if (Object.hasOwn(store.boards, key)) {
        abortInFlight();
        // Re-checked inside the updater because a fetch that landed in the same
        // batch may have adopted the custom board into a dated one, taking this
        // key with it; activate() throws on a missing board.
        setStore((s) => (Object.hasOwn(s.boards, key) ? activate(s, key, todayLocal()) : s));
        landed();
        return;
      }

      abortInFlight();
      const controller = new AbortController();
      fetchAbortRef.current = controller;
      setFetchingKey(key);
      setLoadedKey(null);
      const timeout = setTimeout(() => controller.abort("timeout"), FETCH_TIMEOUT_MS);
      try {
        // Always by date, today included. The Worker can't tell which day the
        // player is on, and a bare /api/puzzle means Eastern's today. It goes
        // stale, too: the browser keeps a response for an hour or more, so just
        // after midnight it would bring back the day before's words.
        const res = await fetch(`/api/puzzle?date=${encodeURIComponent(key)}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error("fetch_failed");
        const data = await res.json();
        // Shape AND element type: placeFetched rejects anything that isn't 16
        // strings (it treats a bad call as a programming error), so a malformed
        // response has to be caught here, as bad_data.
        const words =
          Array.isArray(data?.words) &&
          data.words.length === 16 &&
          data.words.every((w) => typeof w === "string")
            ? data.words
            : null;
        if (!words) throw new Error("bad_data");
        const date =
          typeof data?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.date)
            ? data.date
            : key;
        // A resolved fetch never rejects, so the catch below can't guard this:
        // if the player tapped another day while this request was in flight,
        // its signal is aborted and the words are dropped rather than yanking
        // them off the board they chose.
        if (controller.signal.aborted) return;
        // The Worker already returns clean, uppercased words; they're passed
        // through verbatim so accented tiles ("EL NIÑO") aren't mangled.
        setStore((s) => placeFetched(s, { date, words }, todayLocal()));
        landed(atLaunch ? null : date);
      } catch (err) {
        // A load the app itself replaced must not flash a self-inflicted error.
        if (controller.signal.reason === SUPERSEDED) return;
        // Every other failure gets a console trace. The try block contains
        // commit logic too, so this catch can see a programming error — without
        // a log it would masquerade as a network failure and Retry would loop
        // undiagnosably.
        console.error(
          "connections: puzzle load failed:",
          controller.signal.aborted ? controller.signal.reason : err,
        );
        // Where this renders depends on whether a board is on screen: a
        // one-line notice under the header, or the empty state's message. Both
        // read from the same state, and retryKey says which day Retry opens.
        setLoadError({ key, wasToday: key === now });
      } finally {
        clearTimeout(timeout);
        // Only the live request clears the shared fetching state. A superseded
        // request (its controller already replaced in the ref by a newer load)
        // must not stop the newer one's spinner.
        if (fetchAbortRef.current === controller) {
          fetchAbortRef.current = null;
          setFetchingKey(null);
        }
      }
    },
    [store.boards, board, today, loadError, abortInFlight, moveFocusOffNotice, landed],
  );

  // Act on the launch decision exactly once. "resume" needs no network at all —
  // the board is already in the store. todayLocal() is read here rather than
  // the `today` state so the fetch and the stamp agree even if this mount
  // straddles midnight.
  useEffect(() => {
    if (launch === "resume" || autoLoadedRef.current) return;
    autoLoadedRef.current = true;
    loadDay(todayLocal(), true);
  }, [launch, loadDay]);

  // The one place two tiles trade positions, shared by tap-to-swap and
  // drag-to-swap so both take the same same-day guard: a swap belongs to the
  // board it was started on, and by the time it commits the player may have
  // switched days (the tap path waits out a 200ms animation first).
  const commitSwap = useCallback((a, b, key) => {
    setStore((s) => {
      if (s.active !== key) return s;
      const next = [...s.boards[key].tiles];
      [next[a], next[b]] = [next[b], next[a]];
      return updateActive(s, { tiles: next });
    });
  }, []);

  // Start a row's settle from where it was let go (see `settle`). Skipped when
  // the board it belongs to is no longer the one on screen, and under reduced
  // motion, for the reasons given at the tile drop in handleTilePointerUp.
  const settleRow = useCallback((rects, from, over, dx, dy, key) => {
    if (key !== activeKey || prefersReducedMotion()) return;
    setSettle({
      rows: true,
      from,
      over,
      seeds: settleTransforms(rects, from, over, dx, dy, ROW_SCALES),
      phase: "seeded",
    });
  }, [activeKey]);

  // The one place two rows trade, shared by tap and drag, with commitSwap's
  // same-day guard. The locks go with the words (see swapRows).
  const commitRowSwap = useCallback((rects, from, over, dx, dy, key) => {
    setStore((s) => (s.active === key ? updateActive(s, swapRows(s.boards[key], from, over)) : s));
    setSwapNote((prev) =>
      nextSwapNote(prev, key, `Swapped ${ROW_COLORS[from].name} row with ${ROW_COLORS[over].name} row.`),
    );
    settleRow(rects, from, over, dx, dy, key);
    setSelected(null);
    setHeldRow(null);
    // The flash belongs to the row that was just locked, and it has left.
    setFlashRow(null);
    setRowMoved(true);
  }, [settleRow]);

  // A tap on a locked row, or on any row while one is held: pick it up, put it
  // down, or trade the two.
  const tapRow = useCallback((row) => {
    // The same two bails as handleTap's, for the lock lines, which call this
    // directly while a row is held.
    if (dragRef.current || swapAnim) return;
    if (heldRow === null) {
      setSelected(null);
      setSwapNote(null);
      setHeldRow(row);
    } else if (heldRow === row) {
      setHeldRow(null);
    } else {
      commitRowSwap(pageRects(rowRefs.current), heldRow, row, 0, 0, activeKey);
    }
  }, [heldRow, swapAnim, activeKey, commitRowSwap]);

  const handleTap = useCallback((index) => {
    // A drag just ended: pointer capture retargets its trailing click to the
    // tile the drag started on, and a drag is not a tap — it has already
    // committed (or deliberately cancelled) its own swap.
    if (suppressClickRef.current) return;
    // A pointer press is still in progress, so this click came from somewhere
    // else: Enter on a focused tile, or a second pointing device. Acting on it
    // would race the drop for the same tiles or rows (#41). An ordinary tap is
    // unaffected: its pointerup clears dragRef before its click arrives.
    if (dragRef.current) return;
    // A swap is in flight for 200ms; a tap during it would queue a second swap
    // against positions that are about to change. Ignore it.
    if (swapAnim) return;
    const row = Math.floor(index / 4);
    if (heldRow !== null || lockedRows[row]) {
      tapRow(row);
    } else if (selected === null) {
      setSelected(index);
      setSwapNote(null);
    } else if (selected === index) {
      setSelected(null);
    } else {
      const selectedRow = Math.floor(selected / 4);
      if (lockedRows[selectedRow]) { setSelected(index); setSwapNote(null); return; }
      setSwapAnim({ a: selected, b: index });
      setTimeout(() => {
        commitSwap(selected, index, activeKey);
        setSwapNote((prev) =>
          nextSwapNote(prev, activeKey, `Swapped ${tiles[selected]} with ${tiles[index]}.`),
        );
        setSwapAnim(null);
        setSelected(null);
      }, 200);
    }
  }, [selected, heldRow, lockedRows, activeKey, swapAnim, commitSwap, tapRow, tiles]);

  // Drag-to-swap. Pointer Events rather than HTML5 drag-and-drop, which never
  // fires for a finger; `setPointerCapture` from the press rather than from
  // the threshold, because in between the pointer can already have left the
  // tile and an uncaptured move over a sibling would never come back here.
  // Capture leaves the tap path alone: a press that never moves still ends in
  // a click on the tile it started on.
  const handleTilePointerDown = useCallback((index, e) => {
    // Primary button only — a right- or middle-click press isn't a drag.
    // (Touch and pen both report button 0.)
    if (e.button !== 0) return;
    // A tap swap is animating for 200ms; a drag started against positions
    // that are about to change would land on the wrong tiles. Same bail as
    // handleTap's.
    if (swapAnim) return;
    // First pointer wins. A second finger (or a resting palm) landing on a
    // tile while one is already down is ignored rather than replacing the
    // press, which would strand the first finger's tile mid-air. A click from
    // the refused contact is refused too while the first press is live, by
    // handleTap's dragRef guard (#41). One arriving after that press ends
    // isn't suppressed by anything here — Chrome and Safari don't synthesize
    // a tap for a contact that lands while another is down, and that is the
    // browser's doing, not ours. A press from the SAME pointer id is taken
    // over instead: one pointer can't go down twice without coming up, so its
    // earlier press can only be an orphan whose release never reached the tile
    // (see cancelPress).
    if (dragRef.current && dragRef.current.pointerId !== e.pointerId) return;
    // On a locked row the press takes hold of the whole row.
    const row = Math.floor(index / 4);
    const rows = lockedRows[row];
    dragRef.current = {
      pointerId: e.pointerId,
      key: activeKey,
      rows,
      from: rows ? row : index,
      startX: e.clientX + window.scrollX,
      startY: e.clientY + window.scrollY,
      rects: null,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }, [swapAnim, lockedRows, activeKey]);

  const handleTilePointerMove = useCallback((e) => {
    const press = dragRef.current;
    if (!press || press.pointerId !== e.pointerId) return;
    const x = e.clientX + window.scrollX;
    const y = e.clientY + window.scrollY;
    if (!press.rects) {
      if (!passedDragThreshold(x - press.startX, y - press.startY)) return;
      // Measure every tile once, on the frame the drag starts. Nothing moves
      // for the rest of it — the carried tile rides on a transform, which
      // doesn't touch layout, and the ResizeObserver that drives the font fit
      // stays quiet for the same reason — so re-reading per move would only
      // buy a forced layout a frame. Page coordinates (see toPageRect) so a
      // scroll partway through can't desync them.
      //
      // The box read is the CELL's (the .reveal around the tile — the same
      // box for a loose tile, which fills it border-box), never the tile's: a
      // tile can be mid-transform when this runs — the :active scale of the
      // press itself, a hover lift, or the settle of a drop 100ms ago still gliding
      // across the board — and a rect read through that would put the tile
      // somewhere it isn't and land a later drop on the wrong index.
      // For a row it's the row's group, which never moves either: only the
      // tiles' wrapper inside it does.
      press.rects = pageRects(
        press.rows ? rowRefs.current : tileRefs.current.map((el) => el?.parentElement),
      );
      // A row drag changes the hint, which would read the last swap out again.
      if (press.rows) setSwapNote(null);
    }
    if (press.rows) {
      const dy = y - press.startY;
      setDrag({
        rows: true,
        from: press.from,
        dx: (x - press.startX) * ROW_DRIFT,
        dy,
        over: dropTargetRow(press.rects, x, dy, press.from, lockedRows),
      });
      return;
    }
    setDrag({
      from: press.from,
      dx: x - press.startX,
      dy: y - press.startY,
      over: dropTargetIndex(press.rects, x, y, press.from, lockedRows),
    });
  }, [lockedRows]);

  const handleTilePointerUp = useCallback((e) => {
    const press = dragRef.current;
    if (!press || press.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDrag(null);
    // Never crossed the threshold, so this was a tap all along: leave it to
    // the click that's about to follow.
    if (!press.rects) return;

    // Swallow that click instead — on a timeout rather than by consuming the
    // next one, which would otherwise eat a later Enter on a tile (a keyboard
    // click fires no pointer events, so there's nothing to tell them apart by
    // at the moment it arrives).
    suppressClickRef.current = true;
    setTimeout(() => { suppressClickRef.current = false; }, 0);

    const x = e.clientX + window.scrollX;
    const y = e.clientY + window.scrollY;
    if (press.rows) {
      const dx = (x - press.startX) * ROW_DRIFT;
      const dy = y - press.startY;
      const row = dropTargetRow(press.rects, x, dy, press.from, lockedRows);
      if (row === null) settleRow(press.rects, press.from, press.from, dx, dy, press.key);
      else commitRowSwap(press.rects, press.from, row, dx, dy, press.key);
      return;
    }
    const over = dropTargetIndex(press.rects, x, y, press.from, lockedRows);
    // Released on nothing that can take it — off the board, back on the tile
    // it came from, on a locked row, or with its own row locked under it
    // while it was in the air. The tile returns to its place; no swap, and a
    // tile picked up earlier by tap stays picked up.
    if (over === null) return;
    commitSwap(press.from, over, press.key);
    setSwapNote((prev) =>
      nextSwapNote(prev, press.key, `Swapped ${tiles[press.from]} with ${tiles[over]}.`),
    );
    // Seed the settle in the SAME handler as the swap, so React batches the
    // two into one commit: the frame that swaps the words is the frame that
    // puts each tile back where its new word already was, and the player sees
    // nothing move. The pointer's travel comes off this event rather than off
    // `drag`, which can be a frame behind the finger.
    //
    // Only when the swap will actually land: commitSwap drops it when the
    // player has changed days under the drag (its updater checks s.active),
    // and a settle for a swap that never happened would slide the wrong words
    // about. Belt-and-braces in practice — a day change remounts the grid and
    // the [activeKey, screen] layout effect has already thrown the press away.
    //
    // And not under reduced motion. index.css turns .tile's transition off
    // there, so a seed would have nothing to ease from: this commit already
    // lands both tiles at rest in their new cells with the right words, which
    // is what that preference asks for, and seeding would only hold the held
    // picture on screen for one frame more.
    if (press.key === activeKey && !prefersReducedMotion()) {
      setSettle({
        from: press.from,
        over,
        seeds: settleTransforms(press.rects, press.from, over, x - press.startX, y - press.startY),
        phase: "seeded",
      });
    }
    // The drag wins over a pending tap. A tile selected by tap and then left
    // alone while a different pair was dragged is a stale pick-up: the board
    // under it has changed, so clear it rather than let the next tap swap
    // against a position the player didn't choose. A row held by tap goes the
    // same way.
    setSelected(null);
    setHeldRow(null);
  }, [lockedRows, commitSwap, commitRowSwap, settleRow, activeKey, tiles]);

  // Run the settle, a phase at a time: unseed on the next frame, hold the
  // glide, then end it.
  //
  // The requestAnimationFrame is what makes the seeds a real starting point
  // rather than a value the browser never saw. React flushes an update made
  // from a frame callback in a later task — after the seeded frame has been
  // through style and paint — so when the seeds come off, the transition's
  // before-change style is the seed and .tile's `transform 0.15s` has
  // somewhere to travel from. (If a browser ever flushed it sooner, the tiles
  // would snap; the fix would be to force the seeded style into being with a
  // getBoundingClientRect() on one of the two tiles before unseeding.)
  //
  // A press landing during the settle simply wins — the settle is cosmetic,
  // the store is already right, and the rects a new drag measures are the
  // cells', which a gliding tile doesn't move (handleTilePointerMove). Nor
  // does the glide take the press any more: the displaced tile is lifted over
  // cells that aren't its own, so index.css drops it out of hit-testing for
  // the two phases it is in transit (.tile-crossing) and the press falls
  // through to the tile resting under the finger. Which is why "landed" is a
  // phase of its own — the lift outlasts the glide by
  // SETTLE_MS - SETTLE_GLIDE_MS (170ms today) while the box-shadows fade,
  // and grabbing the tile that has just come to rest in the vacated cell has
  // to work from the moment it gets there. (#24)
  //
  // Every step is guarded on identity: the cleanup cancels whatever is
  // pending whenever `settle` changes, so an older step can't advance a newer
  // settle — but say so in the updater rather than rely on it.
  useLayoutEffect(() => {
    if (!settle) return undefined;
    if (settle.phase === "seeded") {
      settleTimersRef.current.raf = requestAnimationFrame(() => {
        setSettle((s) => (s === settle ? { ...s, phase: "gliding" } : s));
      });
    } else if (settle.phase === "gliding") {
      settleTimersRef.current.timeout = setTimeout(() => {
        setSettle((s) => (s === settle ? { ...s, phase: "landed" } : s));
      }, SETTLE_GLIDE_MS);
    } else {
      settleTimersRef.current.timeout = setTimeout(() => {
        setSettle((s) => (s === settle ? null : s));
      }, SETTLE_MS - SETTLE_GLIDE_MS);
    }
    return clearSettleTimers;
  }, [settle, clearSettleTimers]);

  // The press ended without a release the tile gets to see. Serves two
  // signals: pointercancel — the system took the pointer away, a pan or an
  // edge swipe the browser claimed for itself — which reaches here through
  // the pointer-id guard below, and window blur, which carries no pointer
  // event and so cancels unconditionally. No click follows either, so
  // there's nothing to swallow. Neither fires when the tile is removed from
  // under a captured pointer; the layout effect on activeKey/screen above
  // covers that.
  const cancelPress = useCallback(() => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDrag(null);
  }, []);

  // A refused second contact can still cancel on the tile it landed on (for
  // example, when the system takes that touch away). It must not end the first
  // pointer's live press.
  const handleTilePointerCancel = useCallback((e) => {
    const press = dragRef.current;
    if (!press || !shouldCancelPointerPress(press.pointerId, e.pointerId)) return;
    cancelPress();
  }, [cancelPress]);

  // Window blur is a REQUIRED cancel signal, not a redundant one. A mouse drag
  // interrupted by Alt-Tab or a system dialog is released in another app, and
  // no pointerup or pointercancel ever reaches the tile — drag libraries cancel
  // on blur for exactly this reason. Left alone, that press would stay live:
  // first-pointer-wins would refuse every later drag, the tile would float
  // where it was left, and with a mouse — whose pointer id never changes — the
  // next plain click's pointerup would match the stale press and replay it as
  // a swap against rects measured before the interruption.
  useEffect(() => {
    window.addEventListener("blur", cancelPress);
    return () => window.removeEventListener("blur", cancelPress);
  }, [cancelPress]);

  // Escape puts down whatever a tap picked up, tile or row.
  useEffect(() => {
    const putDown = (e) => {
      if (e.key !== "Escape" || swapAnim) return;
      setSelected(null);
      setHeldRow(null);
    };
    window.addEventListener("keydown", putDown);
    return () => window.removeEventListener("keydown", putDown);
  }, [swapAnim]);

  const toggleLock = useCallback((rowIdx) => {
    if (!lockedRows[rowIdx]) {
      // A tile picked up in this row is part of the slab now.
      setSelected((sel) => (sel !== null && Math.floor(sel / 4) === rowIdx ? null : sel));
      setFlashRow(rowIdx);
      setTimeout(() => setFlashRow(null), 600);
    }
    setSwapNote(null);
    setStore((s) => {
      const active = s.active && s.boards[s.active];
      if (!active) return s;
      const next = [...active.lockedRows];
      next[rowIdx] = !next[rowIdx];
      return updateActive(s, { lockedRows: next });
    });
  }, [lockedRows]);

  const resetBoard = useCallback(() => {
    setStore(resetActive);
    setSelected(null);
    setHeldRow(null);
    setSwapNote(null);
  }, []);

  const shuffleUnlocked = useCallback(() => {
    // A tap swap commits 200ms after the second tap, by position: shuffled in
    // between, it would trade two other words and its note would name the
    // wrong pair. Refused while the swap animates, the same bail handleTap and
    // handleTilePointerDown make for a press.
    if (swapAnim) return;
    setStore((s) => {
      const active = s.active && s.boards[s.active];
      if (!active) return s;
      const next = [...active.tiles];
      const unlocked = [];
      for (let i = 0; i < 16; i++) {
        if (!active.lockedRows[Math.floor(i / 4)]) unlocked.push(i);
      }
      for (let i = unlocked.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [next[unlocked[i]], next[unlocked[j]]] = [next[unlocked[j]], next[unlocked[i]]];
      }
      return updateActive(s, { tiles: next });
    });
    setSelected(null);
    setHeldRow(null);
    setSwapNote(null);
  }, [swapAnim]);

  const openOverflow = useCallback(() => {
    setOverflowOpen(true);
    overflowRef.current?.showModal();
    // showModal() focuses the first focusable item, which is the System
    // segment of the Appearance row — so Enter straight after opening would
    // change the preference. Land on the first list item instead.
    manualItemRef.current?.focus();
  }, []);

  // Native <dialog> owns dismissal (Escape and backdrop both fire `close`,
  // which resets aria-expanded via onClose). Closing from an item that also
  // navigates away — "Enter words manually" unmounts the dialog in the same
  // flush — would lose that event, so the state is reset here too.
  const closeOverflow = useCallback(() => {
    setOverflowOpen(false);
    setShareStatus(null);
    overflowRef.current?.close();
  }, []);

  // Native share sheet where there is one, clipboard elsewhere. Dismissing the
  // sheet rejects with AbortError and means "never mind", so the menu stays
  // put; any other rejection falls through to the clipboard so the tap still
  // yields a link. Nothing leaves the device except through the target the
  // player picks in the sheet — the privacy note in "how this works" holds.
  const shareSite = useCallback(async () => {
    const payload = sharePayload();
    if (CAN_NATIVE_SHARE) {
      try {
        await navigator.share(payload);
        closeOverflow();
        return;
      } catch (err) {
        if (err?.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(payload.url);
      setShareStatus("copied");
    } catch {
      // Insecure context, denied permission, or no clipboard API at all:
      // show the address so the player can still pass it on by hand.
      setShareStatus("failed");
    }
  }, [closeOverflow]);

  // A click that lands on the dialog element itself (rather than its padded
  // inner box) came from the backdrop — the platform gives ::backdrop no node
  // of its own, so this is the standard way to close on an outside tap.
  const onDialogClick = useCallback((event) => {
    if (event.target === event.currentTarget) event.currentTarget.close();
  }, []);

  // The whole spoken account of a load, from one element that is mounted for
  // the life of the app: a live region has to be in the DOM before its text
  // arrives, or the arrival isn't announced. The visible cues it stands in for
  // are all silent. The segment spinner is aria-hidden, and the notice and the
  // empty state's line arrive already populated. It has to outlive every switch
  // between the empty state, the board and the manual screen, because a load
  // that settles can cause one (#42) or happen behind one. Both screens put it
  // straight under the same root <div>, and its key is how React knows it for
  // the same line whatever else stands there. Their <main>s have different
  // keys, so that nothing else is carried over from one to the other.
  const statusLine = <p key="status" className="sr-only" role="status">{spokenStatus}</p>;

  if (screen === "manual") {
    return (
      <div style={styles.container}>
        {/* The whole screen is the form, so all of it is the landmark. */}
        <main key="manual">
          <div style={styles.header}>
            <h1 id="manual-heading" style={styles.title}>Enter 16 Words</h1>
            <p id="manual-subtitle" style={styles.subtitle}>One per line, or comma-separated</p>
          </div>
          <textarea
            style={styles.textarea}
            rows={10}
            placeholder={"CHEESE\nMAGIC WAND\nSOCKET\nDONKEY\nGREEN CHEESE\nECLIPSE\nTHIMBLE\nEASY ANSWER\nTIDE\nPANACEA\nBOOT\nWEREWOLF\nPLAYING CARD\nIRON\nTOP HAT\nSILVER BULLET"}
            value={manualText}
            onChange={(e) => { setManualText(e.target.value); setManualError(null); }}
            // The heading names the field and the subtitle states its format;
            // the count error joins the description only while it exists.
            aria-labelledby="manual-heading"
            aria-describedby={manualError ? "manual-subtitle manual-error" : "manual-subtitle"}
            aria-invalid={Boolean(manualError)}
            autoFocus
          />
          <div style={styles.btnRow}>
            <button
              className="btn btn-secondary"
              style={styles.btnSecondary}
              onClick={() => { setScreen("board"); setManualError(null); }}
            >
              Back
            </button>
            <button className="btn btn-primary" style={styles.btnPrimary} onClick={() => {
              const parsed = parseTiles(manualText);
              if (parsed) {
                // Typed words replace the single custom board and become the
                // board on screen. todayLocal() at call time: the stamp is what
                // ages this board out of the window later.
                abortInFlight();
                setStore((s) => setCustom(s, parsed, todayLocal()));
                landed();
                setScreen("board");
              } else {
                const count = manualText.split(/[,\n]+/).map(w => w.trim()).filter(Boolean).length;
                setManualError("Found " + count + " words — need exactly 16.");
              }
            }}>Load Puzzle</button>
          </div>
          {manualError && (
            <p id="manual-error" role="alert" style={styles.error}>
              {manualError}
            </p>
          )}
        </main>
        {statusLine}
      </div>
    );
  }

  return (
    <div style={styles.container}>
      <KeepFocus entries={entries} activeKey={activeKey} fallbackRef={moreBtnRef} />

      {/* The board and everything that acts on it. The footer and the
          two sheets sit outside the landmark. */}
      <main key="board">
        {/* The board is the whole app, so its name lives in the document title
            and here for assistive tech rather than taking up a header row. */}
        <h1 className="sr-only">Connections Sorter</h1>

        <div style={styles.boardHeader}>
          {/* Segment styling (including the four-segment dense variant) lives in
              index.css: inline styles can't express a modifier class, and the
              dense padding is what keeps four segments on one row at 320px. */}
          <div
            ref={segsRef}
            className={entries.length > 3 ? "segs segs-dense" : "segs"}
            role="group"
            aria-label="Puzzle day"
          >
            {entries.map((entry) => {
              const isActive = activeKey === entry.key && !launching;
              const isLoading = fetchingKey === entry.key;
              const locks = entry.lockedCount === 1 ? "1 group locked" : `${entry.lockedCount} groups locked`;
              // The weekday segments are labelled with the head of their own date
              // text ("Fri" / "Fri, Aug 14"), so prefixing there would announce
              // "Fri, Fri, Aug 14". Only prefix when the label adds something.
              const spoken = entry.dateText.startsWith(entry.label)
                ? entry.dateText
                : `${entry.label}, ${entry.dateText}`;
              return (
                <button
                  key={entry.key}
                  className="seg"
                  data-place={entry.key}
                  aria-pressed={isActive}
                  aria-label={entry.lockedCount > 0 ? `${spoken}, ${locks}` : spoken}
                  onClick={() => loadDay(entry.key)}
                >
                  {entry.label}
                  {/* The dot marks days you have a board on but aren't looking
                      at — the resume affordance. On the active segment it would
                      only restate the fill. */}
                  {isLoading ? (
                    <span className="seg-spin" aria-hidden="true" />
                  ) : entry.started && !isActive ? (
                    <span className="seg-dot" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>

          <div style={styles.headerActions}>
            <button
              className="btn small-btn"
              onClick={shuffleUnlocked}
              disabled={!board}
            >
              Shuffle
            </button>
            <button
              ref={moreBtnRef}
              className="btn small-btn icon-btn"
              onClick={openOverflow}
              aria-label="More options"
              aria-haspopup="dialog"
              aria-expanded={overflowOpen}
            >
              <MoreIcon />
            </button>
          </div>
        </div>

        {/* A failed switch keeps the current board and says so in one line. With
            no board on screen the same failure renders inside the empty state
            below instead. Not a live region itself: it arrives already
            populated, which is exactly the case a live region doesn't announce
            — statusLine speaks it instead. */}
        {board && loadError && (
          <div ref={noticeRef} className="notice" style={styles.notice}>
            <span>{loadFailure(load, today)}</span>
            {/* aria-disabled rather than disabled while a load runs, so a
                keyboard press keeps its focus here (see
                .ghost-btn[aria-disabled="true"] in index.css, which also
                fades it). aria-disabled doesn't stop a click, so the onClick
                checks fetchingKey itself. It focuses itself first: Safari
                doesn't focus a pressed button, on a Mac or on iOS, and
                without focus in the notice moveFocusOffNotice's guard would
                skip the hand-off to More when the notice goes. */}
            <button
              className="ghost-btn ghost-btn-action"
              onClick={(e) => { e.currentTarget.focus(); if (fetchingKey === null) loadDay(loadError.key); }}
              aria-disabled={fetchingKey !== null}
            >
              Retry
            </button>
            {/* Dismissing unmounts the notice and this button with it, so
                focus goes to More first, as for a Retry that lands (#32) —
                unconditionally here, since the press always comes from this
                button and Safari doesn't focus a clicked one. */}
            <button
              className="ghost-btn ghost-btn-end"
              onClick={() => { moreBtnRef.current?.focus(); setLoadError(null); }}
              aria-label="Dismiss"
            >
              <CloseIcon />
            </button>
          </div>
        )}

        {board ? (
          // Keyed by the active board so switching days replays the staggered
          // entrance instead of swapping words in place. That replaces every
          // control in the grid, so each has a data-place for KeepFocus to
          // find its successor by (#39).
          <div key={activeKey} ref={gridRef} style={styles.grid}>
            {[0, 1, 2, 3].map(rowIdx => {
              const locked = lockedRows[rowIdx];
              const flashing = flashRow === rowIdx;
              const color = ROW_COLORS[rowIdx];

              // A locked row in motion, or about to be. The states are the
              // tiles' own (below), a size up: carried, held by tap, the row
              // a drop would trade with, and the two rows of a settle — of
              // which a cancelled drag has only the arriving one.
              const rowDragging = Boolean(drag?.rows) && drag.from === rowIdx;
              const rowTarget = Boolean(drag?.rows) && drag.over === rowIdx;
              const rowSettle = settle?.rows ? settle : null;
              const rowArriving = rowSettle?.over === rowIdx;
              const rowDisplaced = rowSettle?.from === rowIdx && !rowArriving;
              const rowSettling = rowArriving || rowDisplaced;
              const rowSeeded = rowSettling && rowSettle.phase === "seeded";
              const rowHeld = rowDragging || heldRow === rowIdx || (rowSeeded && rowArriving);
              // On the seed frame the slab still wears the colour its words
              // came from; the background transition takes it to this row's.
              const slabColor = rowSeeded
                ? ROW_COLORS[rowArriving ? rowSettle.from : rowSettle.over]
                : color;
              const rowTransform = rowSeeded
                ? (rowArriving ? rowSettle.seeds.arriving : rowSettle.seeds.displaced)
                : rowDragging
                ? `translate(${drag.dx}px, ${drag.dy}px) scale(${ROW_LIFT_SCALE})`
                : heldRow === rowIdx
                ? `scale(${ROW_LIFT_SCALE})`
                : undefined;

              return (
                // Each row is a lock line — one bar on a tint of the row's
                // pastel, the padlock in a cell at its leading end and the
                // row's colour name past a divider — and four tiles; the group
                // names it so a screen reader knows which row it's in. The
                // whole line is one button, and is drawn as one, so a thumb
                // that lands on the name locks the row as surely as one that
                // finds the padlock. It's styled in index.css (.row-line /
                // .row-lock / .row-name) and takes the row's pastel from the
                // custom properties set here, so ROW_COLORS stays the one
                // place in the code the pastels are written. (--row-glow is
                // the locked slab's, .tile-row-locked.)
                <div
                  key={rowIdx}
                  ref={el => (rowRefs.current[rowIdx] = el)}
                  role="group"
                  aria-label={`${color.name} row`}
                  className={rowTarget ? "row-target" : undefined}
                  style={{ "--row-color": color.bg, "--row-text": color.text, "--row-glow": color.glow }}
                >
                  <button
                    className="btn row-line"
                    data-place={`line-${rowIdx}`}
                    aria-pressed={locked}
                    // While a row is held by tap, this line belongs to a row
                    // to swap with like the tiles under it: thumbs land here
                    // as often as there, and unlocking the row they were
                    // aiming for would be the wrong surprise.
                    aria-label={
                      heldRow === null ? `Lock ${color.name} row`
                        : heldRow === rowIdx ? `Put down ${color.name} row`
                        : `Swap with ${color.name} row`
                    }
                    onClick={() => (heldRow === null ? toggleLock(rowIdx) : tapRow(rowIdx))}
                  >
                    {/* The padlock restates aria-pressed, and the aria-label
                        above says what the button does, so it stays hidden.
                        The name is the label's visible half ("Lock Yellow
                        row" contains "Yellow", as WCAG 2.5.3 wants). */}
                    <span className="row-lock" aria-hidden="true">
                      {locked ? <LockIcon /> : <LockOpenIcon />}
                    </span>
                    <span className="row-name">{color.name}</span>
                  </button>

                  <div
                    className={[
                      "tile-row",
                      locked && "tile-row-locked",
                      // Not on a row in motion: the pop is an animation, and
                      // an animated transform outranks the inline one. Nor on
                      // one unlocked again before its flash ran out.
                      locked && flashing && !rowHeld && !rowSettling && "tile-row-pop",
                      rowHeld && "tile-row-held",
                      rowDragging && "tile-row-dragging",
                      rowSettling && "tile-row-settling",
                      rowSeeded && "tile-row-seeded",
                      rowArriving && "tile-row-arriving",
                      rowDisplaced && rowSettle.phase !== "landed" && "tile-row-crossing",
                    ].filter(Boolean).join(" ")}
                    style={{
                      ...styles.tileRow,
                      transform: rowTransform,
                      ...(rowSeeded && { "--row-color": slabColor.bg, "--row-glow": slabColor.glow }),
                    }}
                  >
                    {[0, 1, 2, 3].map(colIdx => {
                      const idx = rowIdx * 4 + colIdx;
                      const isSelected = selected === idx;
                      const isSwapping = swapAnim && (swapAnim.a === idx || swapAnim.b === idx);
                      const isDragging = !drag?.rows && drag?.from === idx;
                      const isDropTarget = !drag?.rows && drag?.over === idx;
                      // The two tiles of a dropped swap, on their way to their
                      // new cells: the one that took the carried word and the
                      // one that took the target's. `isSeeded` is true only for
                      // the single re-seat frame that starts the glide;
                      // `isCrossing` covers that frame and the glide after it
                      // — the span the displaced tile spends lifted over cells
                      // that aren't its own, where index.css drops it out of
                      // hit-testing so a press meant for one of them reaches
                      // the tile resting underneath.
                      const isArriving = !settle?.rows && settle?.over === idx;
                      const isDisplaced = !settle?.rows && settle?.from === idx;
                      const isSettling = isArriving || isDisplaced;
                      const isSeeded = isSettling && settle.phase === "seeded";
                      const isCrossing = isDisplaced && settle.phase !== "landed";
                      const word = tiles[idx] || "";
                      // Cascade the entrance top-left → bottom-right, capped so the
                      // last tile doesn't lag noticeably behind the first.
                      const revealDelay = Math.min(idx * 22, 330);

                      // A locked row's tiles paint nothing but their words: the
                      // slab behind them (.tile-row-locked) has the pastel and
                      // the glow, so the four read as one piece, and it is what
                      // moves. Locked wins over every state below it. A carried tile reads as picked up, because it
                      // is — the fill a tap gives, on a ring of its own (below).
                      // A drop target keeps its resting fill and takes only a
                      // ring, so it reads as "here", not as a second thing
                      // selected. The settle's seed frame borrows both: for
                      // the one re-seat frame after a drop, each of the two
                      // tiles wears the look the tile whose word it just took
                      // was wearing, so that frame changes nothing on screen.
                      // Colors flow through CSS
                      // vars so the board tracks the light/dark theme
                      // automatically — and forced colours, where index.css
                      // points the --selected-* tokens at system colours.
                      let bg, fg, borderColor, boxShadow;
                      // Which of the looks below index.css's forced-colours
                      // block has to reach: the --selected-* fill, and the
                      // drop target's ring (.tile-selected / .tile-target).
                      let selectedFill = false, targetRing = false;
                      if (locked) {
                        bg = "transparent";
                        fg = color.text;
                        borderColor = "transparent";
                        boxShadow = "none";
                      } else if (isDragging || (isSeeded && isArriving)) {
                        // The seed frame wears the last held frame's looks as
                        // well as its positions: the arriving tile stands in
                        // for the one that was under the finger, so it takes
                        // the carried treatment and lets .tile's color
                        // transitions fade it back to resting over the glide.
                        // Sharing the branch is safe because nothing can come
                        // between it and the drop-target branch on the seed
                        // frame: setSelected(null) is batched with the seed,
                        // so `selected` is already null there.
                        bg = "var(--selected-bg)";
                        fg = "var(--selected-text)";
                        borderColor = "transparent";
                        // Same picked-up fill as a tap selection, but ringed in
                        // the CONTRASTING token rather than in its own color:
                        // the tile it's hovering is ringed in --selected-ring,
                        // and two touching rings of one color read as a single
                        // dark blob. This one cuts the carried tile out of
                        // whatever it's over.
                        boxShadow = "0 0 0 2.5px var(--selected-text), var(--selected-shadow)";
                        selectedFill = true;
                      } else if (isSelected) {
                        bg = "var(--selected-bg)";
                        fg = "var(--selected-text)";
                        borderColor = "transparent";
                        boxShadow = "0 0 0 2.5px var(--selected-ring), var(--selected-shadow)";
                        selectedFill = true;
                      } else if (isDropTarget || (isSeeded && isDisplaced)) {
                        // …and the displaced tile stands in for the drop
                        // target, ring and all.
                        bg = "var(--tile-bg)";
                        fg = "var(--tile-text)";
                        borderColor = "transparent";
                        boxShadow = "0 0 0 3px var(--selected-ring), var(--tile-shadow)";
                        targetRing = true;
                      } else {
                        bg = "var(--tile-bg)";
                        fg = "var(--tile-text)";
                        borderColor = "var(--tile-border)";
                        boxShadow = "var(--tile-shadow)";
                      }
                      // Selected tiles lift (you "pick them up"); a dragged tile
                      // follows the pointer; the partner tile tucks during the
                      // swap. Resting tiles get no inline transform so the CSS
                      // `.tile:hover` lift can apply (an inline transform would
                      // always win over it).
                      //
                      // The two drag scales are a pair, and swapping them round
                      // would cost the drop-target ring: carry the tile at the
                      // finger's centre and it lands exactly over the target, so
                      // the ring only reads if the target's ringed box stays
                      // wider than the tile riding on top of it. 1.06 + a 3px
                      // ring reaches 5.4px past a resting edge — a clear halo
                      // around the 1.04 tile, and still inside the 6px grid gap,
                      // so it never crowds the neighbours.
                      //
                      // A settling tile's seed outranks all of it for one
                      // frame; once it drops, the tile has no inline transform
                      // at all and .tile's 0.15s transition takes it home.
                      const liftTransform = isDragging
                        ? `translate(${drag.dx}px, ${drag.dy}px) scale(${DRAG_LIFT_SCALE})`
                        : isSelected
                        ? "scale(1.05)"
                        : isSwapping
                        ? "scale(0.9)"
                        : isDropTarget
                        ? `scale(${DROP_TARGET_SCALE})`
                        : undefined;
                      const transform = isSeeded
                        ? (isArriving ? settle.seeds.arriving : settle.seeds.displaced)
                        : liftTransform;

                      // The slab paints the gaps between its tiles, so a press
                      // there has to take hold of the row as well. Each tile
                      // of a locked row reaches halfway over the gaps beside
                      // it, in transparent border: that leaves clientWidth
                      // (what fitTileFonts measures) and the word's centre
                      // where they were. Interior edges only, so in forced
                      // colours the tiles don't cover the slab's outline, and
                      // square where two tiles meet, because hit-testing
                      // follows the radius and rounded corners would leave a
                      // notch that belongs to neither. An unlocked tile sets
                      // the same properties, at zero reach, because React
                      // removing a longhand would clash with the shorthands in
                      // styles.tile.
                      const reachLeft = locked && colIdx > 0 ? TILE_GAP / 2 : 0;
                      const reachRight = locked && colIdx < 3 ? TILE_GAP / 2 : 0;
                      const radiusLeft = reachLeft ? 0 : "var(--r-md)";
                      const radiusRight = reachRight ? 0 : "var(--r-md)";

                      return (
                        <div
                          key={idx}
                          className="reveal"
                          style={{ ...styles.tileCell, animationDelay: `${revealDelay}ms` }}
                        >
                          <button
                            className={[
                              "tile",
                              locked && "tile-locked",
                              isDragging && "tile-dragging",
                              isSettling && "tile-settling",
                              isSeeded && "tile-seeded",
                              isCrossing && "tile-crossing",
                              isArriving && "tile-arriving",
                              selectedFill && "tile-selected",
                              targetRing && "tile-target",
                            ].filter(Boolean).join(" ")}
                            ref={el => (tileRefs.current[idx] = el)}
                            data-place={`tile-${idx}`}
                            // Still just the tap state: a drag is a gesture in
                            // flight, not a toggle, and it clears itself on
                            // release, so it must not claim to be pressed.
                            // All four of a held row's tiles say so: each is a
                            // toggle for the same thing.
                            aria-pressed={isSelected || heldRow === rowIdx}
                            aria-describedby={locked ? "locked-tile-note" : undefined}
                            onClick={() => handleTap(idx)}
                            onPointerDown={(e) => handleTilePointerDown(idx, e)}
                            onPointerMove={handleTilePointerMove}
                            onPointerUp={handleTilePointerUp}
                            onPointerCancel={handleTilePointerCancel}
                            style={{
                              ...styles.tile,
                              width: `calc(100% + ${reachLeft + reachRight}px)`,
                              marginLeft: -reachLeft,
                              borderLeftWidth: TILE_BORDER + reachLeft,
                              borderRightWidth: TILE_BORDER + reachRight,
                              borderTopLeftRadius: radiusLeft,
                              borderBottomLeftRadius: radiusLeft,
                              borderTopRightRadius: radiusRight,
                              borderBottomRightRadius: radiusRight,
                              background: bg,
                              color: fg,
                              borderColor,
                              // fontSize is owned by fitTileFonts (measured
                              // against the tile), not React, so it isn't
                              // reset on re-render.
                              transform,
                              boxShadow,
                            }}
                          >
                            {word}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          // No board on screen: the launch fetch is still running, or it failed
          // and this is the only thing the app can offer. Same footprint as the
          // grid so the header doesn't jump when the words arrive.
          <div style={styles.emptyWrap}>
            {/* A retry from here puts the spinner back, so the failure message
                never sits above a button that looks like it did nothing. The
                line shows what statusLine speaks and isn't a live region
                itself, since it goes when a board lands. So a screen reader
                browsing the page meets the message twice, as it does the
                notice's: better that than hiding the words on screen from
                it. */}
            {loadError && !fetchingKey ? (
              <>
                <p style={styles.emptyText}>{status}</p>
                {/* The spinner replaces this button the moment the load
                    starts, taking focus with it to <body>, so hand focus to
                    More first (#32). Unconditionally: the press always comes
                    from here, and Safari doesn't focus a clicked button.
                    The date is read at the press, not taken from `today`: in a
                    tab nobody has left since midnight, that's still
                    yesterday. */}
                <button
                  className="btn small-btn"
                  onClick={() => { moreBtnRef.current?.focus(); loadDay(retryKey(load, todayLocal())); }}
                >
                  Retry
                </button>
                <button
                  className="ghost-btn ghost-btn-link"
                  onClick={() => setScreen("manual")}
                >
                  or enter the words yourself
                </button>
              </>
            ) : (
              <>
                <div className="spinner" aria-hidden="true" />
                <p style={styles.emptyText}>{status}</p>
              </>
            )}
          </div>
        )}

        {/* What a locked row's tiles do when pressed, for a screen reader: the
            words look fused, but nothing in the markup says so. */}
        {board && <span id="locked-tile-note" hidden>Moves the whole row</span>}

        {/* Always rendered, like statusLine: the hint flips to the swap
            instruction the moment a tile is picked up, and that flip is only
            announced if the region was already there. It also speaks a swap,
            ahead of the resting instruction (which a tap swap flips back to,
            a tile drag leaves in place and a row drag swaps for its own until
            it's let go), rather than statusLine: that
            one carries a failed load for as long as the notice shows, so a
            swap there would either have to wait for the failure to clear or
            read the failure out again with it. Atomic so the two sentences
            are read as one. */}
        <p style={styles.boardHint} aria-live="polite" aria-atomic="true">
          {!board ? (
            ""
          ) : drag?.rows ? (
            // First, because a tile or another row can still be held by tap
            // while a row is dragged. The outline says which row; this says
            // that letting go is what does it.
            drag.over === null
              ? "Drag onto the row to swap with"
              : `Let go to swap ${ROW_COLORS[drag.from].name} with ${ROW_COLORS[drag.over].name}`
          ) : selected !== null ? (
            <>
              {/* The arrow points up at the picked-up tile on screen and is
                  decoration only — the sentence reads the same without it, so
                  it stays hidden. */}
              <ArrowUpIcon className="icon-before" />
              Tap another tile to swap
            </>
          ) : heldRow !== null ? (
            "Tap another row to swap"
          ) : (
            <>
              {/* Spoken, not shown: a sighted player watches the two tiles
                  trade places. */}
              {swapNote && swapNote.key === activeKey && (
                <span key={swapNote.id} className="sr-only">{swapNote.text} </span>
              )}
              {!lockedRows.some(Boolean)
                ? "Tap a tile to select, then another to swap"
                : rowMoved
                ? "Tap a tile or a locked row, then another to swap"
                : "Locked rows move as one: drag one onto another"}
            </>
          )}
        </p>
      </main>
      {statusLine}

      <footer style={styles.footer}>
        Connections Sorter is an independent helper, not affiliated with The New
        York Times ·{" "}
        <a
          className="footer-link"
          style={styles.footerLink}
          href={OFFICIAL_GAME_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          Play the official game
          <ExternalIcon className="icon-after" />
        </a>
      </footer>

      {/* Everything that isn't sorting tiles. A native <dialog> so Escape, the
          backdrop, focus trapping and inertness come from the platform rather
          than from hand-rolled key handlers. */}
      <dialog
        ref={overflowRef}
        className="sheet"
        aria-label="More options"
        onClick={onDialogClick}
        onClose={() => { setOverflowOpen(false); setShareStatus(null); }}
      >
        <div className="sheet-body">
          {/* A setting, not an action, so it leads the sheet as a control strip
              rather than sitting among the list rows: the sheet stays open and
              the board behind it flips at once, which is the feedback. Same
              aria-pressed pattern as the day switcher. */}
          <div className="sheet-row">
            <span id="appearance-label">Appearance</span>
            <div className="segs" role="group" aria-labelledby="appearance-label">
              {THEME_OPTIONS.map(({ value, label }) => (
                <button
                  key={value}
                  type="button"
                  className="seg"
                  aria-pressed={themePref === value}
                  onClick={() => chooseTheme(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <button
            ref={manualItemRef}
            className="sheet-item"
            onClick={() => { closeOverflow(); setScreen("manual"); }}
          >
            Enter words manually
          </button>
          <button
            className="sheet-item"
            onClick={() => { closeOverflow(); setHowOpen(true); howRef.current?.showModal(); }}
          >
            How this works
          </button>
          {/* A hint inside its button would otherwise join the button's name
              ("Share this site Send a link to a friend"), and a voice-control
              user would have to say all of it. labelledby names the button by
              its label alone and describedby reads the hint after (#32); this
              and Reset below. */}
          <button
            className="sheet-item"
            onClick={shareSite}
            aria-labelledby="share-label"
            aria-describedby="share-hint"
          >
            <span id="share-label">Share this site</span>
            {/* aria-live so "Link copied" is announced without moving focus. */}
            <span id="share-hint" className="sheet-hint" aria-live="polite">
              {shareStatus === "copied"
                ? "Link copied"
                : shareStatus === "failed"
                  ? `Couldn't copy — the address is ${new URL(SITE_URL).host}`
                  : CAN_NATIVE_SHARE
                    ? "Send a link to a friend"
                    : "Copy a link to send to a friend"}
            </span>
          </button>
          <a
            className="sheet-item"
            href={OFFICIAL_GAME_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={closeOverflow}
          >
            Play the official game
            <ExternalIcon className="icon-after" />
          </a>
          {/* Destructive, so it comes last and in its own group: a visible band
              rather than another hairline, which also keeps a thumb aimed at
              Cancel from landing on it (Reset has no confirm step). */}
          <hr className="sheet-gap" />
          <button
            className="sheet-item sheet-item-danger"
            onClick={() => { closeOverflow(); resetBoard(); }}
            disabled={!board}
            aria-labelledby="reset-label"
            aria-describedby="reset-hint"
          >
            <span id="reset-label">Reset board</span>
            <span id="reset-hint" className="sheet-hint">Unlocks all four rows</span>
          </button>
        </div>
        <button className="sheet-close" onClick={closeOverflow}>Cancel</button>
      </dialog>

      <dialog
        ref={howRef}
        className="sheet"
        aria-labelledby="how-heading"
        onClick={onDialogClick}
        onClose={() => setHowOpen(false)}
      >
        <div className="sheet-body sheet-prose">
          <div style={styles.colorDots} aria-hidden="true">
            {ROW_COLORS.map((c, i) => (
              <span key={i} style={{ ...styles.dot, background: c.bg }} />
            ))}
          </div>
          <h2 id="how-heading" style={styles.howHeading}>How this works</h2>
          <ol style={styles.howList}>
            <li>Today's words load automatically. Switch to yesterday's or the day before from the header.</li>
            <li>Tap two tiles to swap them, or drag one onto another. Group words you think share a category into the same row.</li>
            <li>Tap a row's colour bar to lock in a group you're sure of, then enter your guesses on the official NYT game.</li>
            <li>A locked row moves as one piece. Drag it onto another row and the two sets of words trade colours.</li>
          </ol>
          <p style={styles.howNote}>
            Nothing leaves your device except the request for the day's words.
          </p>
        </div>
        <button className="sheet-close" onClick={() => howRef.current?.close()}>Close</button>
      </dialog>
    </div>
  );
}

const styles = {
  container: {
    // min-height and the safe-area insets live on #root (index.css).
    background: "transparent",
    fontFamily: "var(--font)",
    color: "var(--text)",
    padding: "12px 10px",
    maxWidth: 500,
    margin: "0 auto",
    boxSizing: "border-box",
  },
  // The manual screen's heading block (the board screen has no title row).
  header: {
    textAlign: "center",
    paddingTop: 12,
    paddingBottom: 0,
  },
  colorDots: {
    display: "flex",
    gap: 6,
    marginBottom: 12,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: "50%",
    display: "inline-block",
  },
  title: {
    fontSize: "var(--fs-xl)",
    fontWeight: 800,
    color: "var(--text)",
    margin: 0,
    letterSpacing: "-0.6px",
  },
  subtitle: {
    fontSize: "var(--fs-sm)",
    color: "var(--text-muted)",
    marginTop: 4,
    fontWeight: 500,
  },
  boardHeader: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    // The gap is a floor, not a spacing: space-between pushes the switcher and
    // the buttons apart at any width with room to spare, so this only bites at
    // 320px with four segments, where every pixel goes to the switcher (see
    // the 320px budget under `.segs` in index.css).
    gap: 6,
    marginBottom: 10,
    paddingTop: 2,
  },
  headerActions: {
    display: "flex",
    gap: 6,
    flexShrink: 0,
  },
  // One-line load failure under the header, when a board is still on screen.
  notice: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    // Both spacings are set by the shared focus ring (3px at a 2px offset, so
    // it reaches 5px past the button it's on): 8px of gap keeps Retry's ring
    // clear of the end of the message beside it with 3px of air (at 6 it
    // cleared by a single pixel and read as touching), and 6px of vertical
    // padding keeps it off the bar's own border. Neither is optical — the
    // Retry and dismiss buttons inside are 32px target boxes with no border
    // or fill, so their own height already carries the padding the bar would
    // otherwise need.
    gap: 8,
    padding: "6px 12px",
    marginBottom: 12,
    background: "var(--surface)",
    border: "1px solid var(--border)",
    borderRadius: "var(--r-md)",
    boxShadow: "var(--card-shadow)",
    fontSize: "var(--fs-sm)",
    color: "var(--text-soft)",
  },
  // Its Retry and dismiss buttons, and the empty state's link, are .ghost-btn
  // and its modifiers in index.css.
  grid: {
    display: "flex",
    flexDirection: "column",
    gap: 14,
  },
  // Stands in for the grid, at roughly its height, so the header and footer
  // don't jump when the words land.
  emptyWrap: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    minHeight: "clamp(280px, 52vh, 460px)",
    textAlign: "center",
  },
  emptyText: {
    fontSize: "var(--fs-md)",
    color: "var(--text-muted)",
    margin: 0,
  },
  // A row's lock line is .row-line / .row-lock / .row-name in index.css (it
  // needs a hover, a button reset, and the row's pastel from custom properties
  // the row's group sets; the bar's fill and edge are on the button itself).
  tileRow: {
    display: "grid",
    // minmax(0, 1fr), not 1fr: a 1fr track's min size is its content's
    // min-content, so an unbreakable long word (PENNSYLVANIA) would blow the
    // column wider than its share and push the grid past the viewport. Capping
    // at 0 keeps all four columns equal and lets the word overflow its cell,
    // which is exactly what fitTileFonts measures and shrinks to fit.
    gridTemplateColumns: "repeat(4, minmax(0, 1fr))",
    gap: TILE_GAP,
  },
  tileCell: {
    aspectRatio: "1",
  },
  tile: {
    // width, the side borders and the corners are set again in the tile
    // render, which widens a locked tile over the gaps beside it.
    width: "100%",
    height: "100%",
    border: `${TILE_BORDER}px solid transparent`,
    borderRadius: "var(--r-md)",
    // cursor lives in index.css (.tile): a carried tile or row needs
    // `grabbing`, and an inline value would win over it.
    fontWeight: 700,
    fontFamily: "var(--font)",
    textTransform: "uppercase",
    letterSpacing: "0.3px",
    lineHeight: 1.15,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    textAlign: "center",
    // Horizontal padding keeps words off the box edges (matching the official
    // app). It's part of clientWidth, so fitTileFonts shrinks long words a touch
    // more to respect this margin rather than letting them run to the side.
    // Tuned empirically: more than this tips a two-word tile into wrapping on a
    // narrow (~375px) phone.
    padding: "5px 5px",
    WebkitTapHighlightColor: "transparent",
    // Wrap only at spaces — never split a word. Single words that are too wide
    // are shrunk to fit by fitTileFonts instead of being broken mid-string.
    overflowWrap: "normal",
    wordBreak: "normal",
    hyphens: "none",
    // A word still too wide at the MIN_TILE_FONT floor would otherwise spill out
    // of its rounded box into the neighboring tile; clip it at the edge so an
    // unavoidable overflow degrades cleanly instead of looking like a bug.
    overflow: "hidden",
  },
  boardHint: {
    textAlign: "center",
    fontSize: "var(--fs-sm)",
    color: "var(--text-muted)",
    marginTop: 16,
  },
  footer: {
    textAlign: "center",
    fontSize: "var(--fs-xs)",
    color: "var(--text-muted)",
    lineHeight: 1.5,
    margin: "18px auto 0",
    maxWidth: 340,
  },
  // No textDecoration here: the resting `none` lives in index.css
  // (.footer-link), because an inline one outranks the :hover rule that
  // underlines it (#33).
  footerLink: {
    color: "var(--text-muted)",
    whiteSpace: "nowrap",
  },
  howHeading: {
    // Between --fs-lg and --fs-xl on purpose: a dialog heading, not a page
    // title, and 15 reads as a row.
    fontSize: 17,
    fontWeight: 800,
    color: "var(--text)",
    margin: "0 0 8px",
    letterSpacing: "-0.3px",
  },
  howList: {
    fontSize: "var(--fs-md)",
    color: "var(--text-soft)",
    lineHeight: 1.5,
    margin: 0,
    paddingLeft: 20,
  },
  howNote: {
    fontSize: "var(--fs-sm)",
    color: "var(--text-muted)",
    lineHeight: 1.45,
    margin: "14px 0 0",
  },
  error: {
    color: "var(--error-text)",
    fontSize: "var(--fs-sm)",
    textAlign: "center",
    marginTop: 10,
    padding: "7px 12px",
    background: "var(--error-bg)",
    borderRadius: "var(--r-md)",
  },
  textarea: {
    width: "100%",
    padding: 14,
    fontSize: "var(--fs-md)",
    fontFamily: "var(--font)",
    border: "1px solid var(--input-border)",
    borderRadius: "var(--r-md)",
    background: "var(--input-bg)",
    color: "var(--text)",
    boxSizing: "border-box",
    resize: "vertical",
    marginTop: 16,
  },
  btnRow: {
    display: "flex",
    gap: 10,
    marginTop: 12,
  },
  // The manual screen's two buttons. Their colors — fill, text, edge — live in
  // index.css (.btn-primary / .btn-secondary), not here: an inline `background`
  // or `border` outranks the class's :hover rule (the primary's fill and Back's
  // edge both did), which is how both hovers came to change nothing. Layout
  // stays inline.
  btnPrimary: {
    flex: 1,
    padding: "13px 20px",
    fontSize: "var(--fs-lg)",
    fontWeight: 700,
    borderRadius: "var(--r-md)",
    cursor: "pointer",
    fontFamily: "var(--font)",
  },
  btnSecondary: {
    flex: 1,
    padding: "13px 20px",
    fontSize: "var(--fs-lg)",
    fontWeight: 600,
    borderRadius: "var(--r-md)",
    cursor: "pointer",
    fontFamily: "var(--font)",
  },
};
