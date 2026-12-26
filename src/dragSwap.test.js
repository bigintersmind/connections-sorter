// Unit tests for dragSwap.js — the rules behind drag-to-swap (src/dragSwap.js).
//
// The pointer plumbing is a browser thing and is verified by hand; what can
// drift silently is the arithmetic underneath it — a threshold that turns taps
// into drags, a hit test that lets a locked row take a drop, a coordinate
// space that desyncs after a scroll, a settle span that no longer matches the
// transition it is timing. Runs as plain Node, like share.test.js.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DRAG_LIFT_SCALE,
  DRAG_THRESHOLD_PX,
  DROP_TARGET_SCALE,
  dropTargetIndex,
  dropTargetRow,
  isTileInPlay,
  passedDragThreshold,
  ROW_LIFT_SCALE,
  ROW_SCALES,
  ROW_SIDE_SLOP_PX,
  SETTLE_GLIDE_MS,
  SETTLE_MS,
  settleTransforms,
  shouldCancelPointerPress,
  swapRows,
  tileIndexAt,
  toPageRect,
} from "./dragSwap.js";

const css = readFileSync(new URL("./index.css", import.meta.url), "utf8");
const app = readFileSync(new URL("./App.jsx", import.meta.url), "utf8");

// Every style rule in index.css, in order, comments gone. A rule is a brace
// pair with none inside it, so those in an @media block are read like the rest.
const cssRules = [
  ...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g),
].map(([, selector, body]) => ({ selector: selector.trim().replace(/\s+/g, " "), body }));

// Every value the rules matching `selector` give `prop`, with where each sits
// in the stylesheet. A property's longhands count: `transition-duration`
// overrides `transition` as surely as a second `transition` does.
const declared = (selector, prop) =>
  cssRules.flatMap((rule, at) =>
    selector.test(rule.selector)
      ? [...rule.body.matchAll(new RegExp(`(?<![-\\w])${prop}(?:-[a-z-]+)?\\s*:\\s*([^;]+)`, "g"))].map(
          ([, value]) => ({ selector: rule.selector, value: value.trim(), at }),
        )
      : [],
  );
// `.tile` itself or any `.tile-*`, anywhere in the selector.
const ANY_TILE = /\.tile(?!\w)/;

const NO_LOCKS = [false, false, false, false];

// A 4x4 board of 100x100 tiles with no gap, its top-left corner at (0, 0), in
// whatever space the caller is working in. Tile i covers
// [col*100, col*100+100] x [row*100, row*100+100].
function board({ offsetX = 0, offsetY = 0 } = {}) {
  return Array.from({ length: 16 }, (_, i) => {
    const left = offsetX + (i % 4) * 100;
    const top = offsetY + Math.floor(i / 4) * 100;
    return { left, right: left + 100, top, bottom: top + 100 };
  });
}

describe("passedDragThreshold", () => {
  it("keeps a still press, and a jitter under the threshold, a tap", () => {
    expect(passedDragThreshold(0, 0)).toBe(false);
    expect(passedDragThreshold(4, 4)).toBe(false);
    expect(passedDragThreshold(-6, 0)).toBe(false);
  });

  it("becomes a drag once the pointer clears the threshold on any axis", () => {
    expect(passedDragThreshold(DRAG_THRESHOLD_PX, 0)).toBe(true);
    expect(passedDragThreshold(0, -DRAG_THRESHOLD_PX)).toBe(true);
    expect(passedDragThreshold(20, 30)).toBe(true);
  });

  it("measures a circle, not a box: diagonal travel counts on both axes", () => {
    // 5,5 is 7.07px away — over the 7px threshold, though neither axis is.
    expect(passedDragThreshold(5, 5)).toBe(true);
    expect(passedDragThreshold(5, 0)).toBe(false);
  });

  it("takes an explicit threshold", () => {
    expect(passedDragThreshold(9, 0, 12)).toBe(false);
    expect(passedDragThreshold(12, 0, 12)).toBe(true);
  });
});

describe("shouldCancelPointerPress", () => {
  it("accepts only the live pointer's own cancel", () => {
    expect(shouldCancelPointerPress(17, 17)).toBe(true);
    expect(shouldCancelPointerPress(17, 23)).toBe(false);
  });
});

describe("toPageRect", () => {
  it("shifts a viewport rect by the scroll offset", () => {
    expect(toPageRect({ left: 10, right: 60, top: 20, bottom: 70 }, 5, 200)).toEqual({
      left: 15,
      right: 65,
      top: 220,
      bottom: 270,
    });
  });

  it("is the identity at the top of the page", () => {
    const rect = { left: 10, right: 60, top: 20, bottom: 70 };
    expect(toPageRect(rect, 0, 0)).toEqual(rect);
  });

  it("keeps a rect and a pointer in step across a scroll", () => {
    // The tile sits 300px down the page. Measured before a 250px scroll and
    // hit-tested after it, the same page point still lands inside it.
    const before = toPageRect({ left: 0, right: 100, top: 300, bottom: 400 }, 0, 0);
    const pointerAfterScroll = 60 + 250; // clientY 60 once the page scrolled 250
    expect(tileIndexAt([before], 50, pointerAfterScroll)).toBe(0);
  });
});

describe("isTileInPlay", () => {
  it("accepts every tile when nothing is locked", () => {
    for (let i = 0; i < 16; i++) expect(isTileInPlay(i, NO_LOCKS)).toBe(true);
  });

  it("rules out every tile of a locked row, and only that row", () => {
    const locks = [false, true, false, false];
    expect(isTileInPlay(3, locks)).toBe(true);
    for (let i = 4; i < 8; i++) expect(isTileInPlay(i, locks)).toBe(false);
    expect(isTileInPlay(8, locks)).toBe(true);
  });

  it("rejects anything that isn't a board index", () => {
    expect(isTileInPlay(-1, NO_LOCKS)).toBe(false);
    expect(isTileInPlay(16, NO_LOCKS)).toBe(false);
    expect(isTileInPlay(1.5, NO_LOCKS)).toBe(false);
    expect(isTileInPlay(null, NO_LOCKS)).toBe(false);
  });
});

describe("tileIndexAt", () => {
  const rects = board();

  it("finds the tile under the point", () => {
    expect(tileIndexAt(rects, 50, 50)).toBe(0);
    expect(tileIndexAt(rects, 350, 50)).toBe(3);
    expect(tileIndexAt(rects, 50, 350)).toBe(12);
    expect(tileIndexAt(rects, 250, 150)).toBe(6);
  });

  it("returns null off the board", () => {
    expect(tileIndexAt(rects, -1, 50)).toBeNull();
    expect(tileIndexAt(rects, 50, 401)).toBeNull();
    expect(tileIndexAt(rects, 500, 500)).toBeNull();
  });

  it("counts the edges as inside, so a drop on a border still lands", () => {
    expect(tileIndexAt(rects, 0, 0)).toBe(0);
    expect(tileIndexAt([rects[5]], 200, 200)).toBe(0);
  });

  it("skips tiles that haven't mounted", () => {
    const withHole = [...rects];
    withHole[0] = null;
    expect(tileIndexAt(withHole, 50, 50)).toBeNull();
    expect(tileIndexAt(withHole, 150, 50)).toBe(1);
  });

  it("works in an offset space, so a scrolled or inset board hits the same", () => {
    const offset = board({ offsetX: 40, offsetY: 900 });
    expect(tileIndexAt(offset, 90, 950)).toBe(0);
    expect(tileIndexAt(offset, 50, 50)).toBeNull();
  });
});

describe("dropTargetIndex", () => {
  const rects = board();

  it("lands on the tile under the release point", () => {
    expect(dropTargetIndex(rects, 250, 150, 0, NO_LOCKS)).toBe(6);
  });

  it("cancels when the release is off the board", () => {
    expect(dropTargetIndex(rects, 800, 150, 0, NO_LOCKS)).toBeNull();
  });

  it("cancels when the tile is dropped back on itself", () => {
    expect(dropTargetIndex(rects, 50, 50, 0, NO_LOCKS)).toBeNull();
  });

  it("cancels over a locked row: locked tiles are not drop targets", () => {
    const locks = [false, false, true, false];
    expect(dropTargetIndex(rects, 50, 250, 0, locks)).toBeNull();
    // The unlocked row below it still takes the drop.
    expect(dropTargetIndex(rects, 50, 350, 0, locks)).toBe(12);
  });

  it("swaps across rows and within one alike", () => {
    expect(dropTargetIndex(rects, 150, 50, 0, NO_LOCKS)).toBe(1);
    expect(dropTargetIndex(rects, 150, 350, 0, NO_LOCKS)).toBe(13);
  });

  it("cancels when the source's own row was locked under it mid-drag", () => {
    // Tile 0 was picked up unlocked; its row got locked while it was in the
    // air. The release over an unlocked tile must not move it.
    const locks = [true, false, false, false];
    expect(dropTargetIndex(rects, 250, 150, 0, locks)).toBeNull();
    // The same release from a source that is still in play lands as before.
    expect(dropTargetIndex(rects, 250, 150, 4, locks)).toBe(6);
  });

  it("re-checks both ends: a source and a target in different locked rows", () => {
    const locks = [true, false, true, false];
    expect(dropTargetIndex(rects, 50, 250, 0, locks)).toBeNull();
    expect(dropTargetIndex(rects, 50, 350, 0, locks)).toBeNull();
    expect(dropTargetIndex(rects, 50, 350, 4, locks)).toBe(12);
  });
});

describe("settleTransforms", () => {
  const rects = board();

  it("seeds the arriving tile where the finger left the carried one", () => {
    // Tile 1 dragged onto tile 10: 100px right and 200px down between the two
    // cells, and the pointer travelled (120, 330) from the press.
    const { arriving } = settleTransforms(rects, 1, 10, 120, 330);
    expect(arriving).toBe(`translate(20px, 130px) scale(${DRAG_LIFT_SCALE})`);
  });

  it("seeds the displaced tile on the drop target, with no pointer travel", () => {
    const { displaced } = settleTransforms(rects, 1, 10, 120, 330);
    expect(displaced).toBe(`translate(100px, 200px) scale(${DROP_TARGET_SCALE})`);
  });

  it("handles a drag up and to the left: both seeds go negative", () => {
    const { arriving, displaced } = settleTransforms(rects, 10, 1, -120, -330);
    expect(arriving).toBe(`translate(-20px, -130px) scale(${DRAG_LIFT_SCALE})`);
    expect(displaced).toBe(`translate(-100px, -200px) scale(${DROP_TARGET_SCALE})`);
  });

  it("keeps a same-row swap on one axis", () => {
    const { arriving, displaced } = settleTransforms(rects, 4, 6, 205, 3);
    expect(arriving).toBe(`translate(5px, 3px) scale(${DRAG_LIFT_SCALE})`);
    expect(displaced).toBe(`translate(200px, 0px) scale(${DROP_TARGET_SCALE})`);
  });

  it("keeps a same-column swap on the other", () => {
    const { arriving, displaced } = settleTransforms(rects, 1, 13, -4, 298);
    expect(arriving).toBe(`translate(-4px, -2px) scale(${DRAG_LIFT_SCALE})`);
    expect(displaced).toBe(`translate(0px, 300px) scale(${DROP_TARGET_SCALE})`);
  });

  it("reads deltas, so where the board sits on the page doesn't matter", () => {
    const offset = board({ offsetX: 320, offsetY: 96 });
    expect(settleTransforms(offset, 1, 10, 120, 330)).toEqual(
      settleTransforms(rects, 1, 10, 120, 330),
    );
  });

  it("puts the arriving tile exactly where the carried one was held", () => {
    // The relation the seed exists to satisfy, stated against real-looking
    // rects rather than round ones: the target cell plus the arriving seed's
    // translate is the source cell plus the pointer's travel — the position
    // App.jsx's liftTransform had the carried tile at. Expressed in two files
    // against two origins, so it's the thing that drifts if either is edited.
    const rects = board({ offsetX: 320.5, offsetY: 96.25 });
    const [from, over, dx, dy] = [1, 10, 121.5, 331.1];
    const source = rects[from];
    const target = rects[over];
    const translate = (s) => s.match(/translate\(([-\d.]+)px, ([-\d.]+)px\)/).slice(1).map(Number);
    const { arriving, displaced } = settleTransforms(rects, from, over, dx, dy);
    const [ax, ay] = translate(arriving);
    expect(target.left + ax).toBeCloseTo(source.left + dx, 6);
    expect(target.top + ay).toBeCloseTo(source.top + dy, 6);
    // …and the displaced tile exactly on the drop target's cell.
    const [px, py] = translate(displaced);
    expect(source.left + px).toBeCloseTo(target.left, 6);
    expect(source.top + py).toBeCloseTo(target.top, 6);
  });

  it("carries the scales the live drag uses, not literals of its own", () => {
    const { arriving, displaced } = settleTransforms(rects, 0, 5, 0, 0);
    expect(arriving.endsWith(` scale(${DRAG_LIFT_SCALE})`)).toBe(true);
    expect(displaced.endsWith(` scale(${DROP_TARGET_SCALE})`)).toBe(true);
    expect(DRAG_LIFT_SCALE).toBeLessThan(DROP_TARGET_SCALE);
  });
});

// The four row blocks as App.jsx measures them on a 390px phone: 370 wide, 124
// tall (a 30px lock line, 6px, an 88px tile: four of them and three 6px gaps
// make the 370), 14 apart.
function rowBlocks({ offsetX = 10, offsetY = 60 } = {}) {
  return Array.from({ length: 4 }, (_, r) => {
    const top = offsetY + r * 138;
    return { left: offsetX, right: offsetX + 370, top, bottom: top + 124 };
  });
}

describe("dropTargetRow", () => {
  const rects = rowBlocks();
  const ALL = [true, true, true, true];
  const at = (dy, from = 0, locks = ALL, x = 200) => dropTargetRow(rects, x, dy, from, locks);

  it("names the row the carried one is over", () => {
    expect(at(138)).toBe(1);
    expect(at(276)).toBe(2);
    expect(at(414)).toBe(3);
    expect(at(-276, 3)).toBe(1);
  });

  it("stays null until the row is nearer another place than its own", () => {
    expect(at(0)).toBeNull();
    expect(at(68)).toBeNull();
    expect(at(70)).toBe(1);
  });

  it("has no dead band: from the first target to the last there is always one", () => {
    for (let dy = 70; dy <= 414; dy++) expect(at(dy), `at ${dy}`).not.toBeNull();
  });

  it("cancels past either end of the board", () => {
    expect(at(414 + 60)).toBe(3);
    expect(at(414 + 90)).toBeNull();
    expect(at(-138 - 90, 1)).toBeNull();
  });

  it("cancels once the pointer is well off to one side, not on a drift", () => {
    expect(at(138, 0, ALL, 380 + ROW_SIDE_SLOP_PX)).toBe(1);
    expect(at(138, 0, ALL, 381 + ROW_SIDE_SLOP_PX)).toBeNull();
    expect(at(138, 0, ALL, 10 - ROW_SIDE_SLOP_PX)).toBe(1);
    expect(at(138, 0, ALL, 9 - ROW_SIDE_SLOP_PX)).toBeNull();
    // Not in terms of the constant, so a slop of 0 can't pass: the screen's own
    // edge is 10px outside the board, and a thumb there still lands.
    expect(at(138, 0, ALL, 0)).toBe(1);
  });

  it("lands on a loose row as well as a locked one", () => {
    expect(at(138, 0, [true, false, false, true])).toBe(1);
  });

  it("cancels when the carried row was unlocked under the drag", () => {
    expect(at(138, 0, [false, true, true, true])).toBeNull();
  });

  it("does nothing without the source's rect, and skips any other that's missing", () => {
    const without = (hole) => rects.map((rect, row) => (row === hole ? null : rect));
    expect(dropTargetRow(without(0), 200, 138, 0, ALL)).toBeNull();
    expect(dropTargetRow(without(1), 200, 276, 0, ALL)).toBe(2);
  });

  it("doesn't care where the board sits on the page", () => {
    const moved = rowBlocks({ offsetX: 400, offsetY: 900 });
    expect(dropTargetRow(moved, 500, 276, 0, ALL)).toBe(2);
  });
});

describe("swapRows", () => {
  const tiles = Array.from({ length: 16 }, (_, i) => `W${i}`);

  it("trades the words column for column and leaves the other rows alone", () => {
    const next = swapRows({ tiles, lockedRows: [true, true, true, true] }, 0, 3);
    expect(next.tiles).toEqual(
      [12, 13, 14, 15, 4, 5, 6, 7, 8, 9, 10, 11, 0, 1, 2, 3].map((i) => `W${i}`),
    );
    expect(next.lockedRows).toEqual([true, true, true, true]);
  });

  it("sends the lock with its words when the other row is loose", () => {
    expect(swapRows({ tiles, lockedRows: [true, false, false, true] }, 0, 1).lockedRows).toEqual([
      false, true, false, true,
    ]);
  });

  it("is its own undo, and doesn't touch what it was given", () => {
    // Frozen, so an in-place write throws. It runs in a state updater, which
    // StrictMode calls twice on the same board: a swap done in place would
    // undo itself there, and here on the second call.
    const before = Object.freeze({
      tiles: Object.freeze([...tiles]),
      lockedRows: Object.freeze([true, false, false, false]),
    });
    const once = swapRows(before, 0, 2);
    expect(swapRows(once, 0, 2)).toEqual(before);
  });
});

describe("a row's settle", () => {
  it("seeds both rows from the row blocks, at the row scales", () => {
    const { arriving, displaced } = settleTransforms(rowBlocks(), 0, 2, 3, 250, ROW_SCALES);
    expect(arriving).toBe(`translate(3px, -26px) scale(${ROW_LIFT_SCALE})`);
    // At its own size: the target never swelled, so it mustn't jump.
    expect(displaced).toBe("translate(0px, 276px) scale(1)");
  });

  it("seeds a cancelled row where it was let go, so it glides home", () => {
    expect(settleTransforms(rowBlocks(), 1, 1, 4, -50, ROW_SCALES).arriving).toBe(
      `translate(4px, -50px) scale(${ROW_LIFT_SCALE})`,
    );
  });

  it("keeps the row in hand smaller than its target, whose outline shows round it", () => {
    expect(ROW_LIFT_SCALE).toBeLessThan(ROW_SCALES.target);
  });

  // Left off, the parameter's default seeds a row at the tiles' 1.04, and it
  // jumps to a size it was never held at.
  it("is seeded by App.jsx at the row scales too", () => {
    expect(app.match(/const settleRow = [\s\S]*?settleTransforms\(([^)]*)\)/)?.[1]).toMatch(/, ROW_SCALES$/);
  });
});

// The glide is a setTimeout of its own value in App.jsx and the total bounds
// the one after it (SETTLE_MS - SETTLE_GLIDE_MS), but what both are timing is
// .tile's transition — which lives in index.css, a file this module can't
// import and nothing else keeps it honest against. The glide has to be
// exactly the transform's duration, because that is when the displaced tile
// stops crossing cells and becomes pressable again (.tile-crossing), and the
// settle as a whole has to outlast every transition on the tile so the lift
// is never taken away mid-paint. Same shape as theme.test.js's check that
// index.html and index.css agree with theme.js.
// A row's settle (.tile-row) runs on the same two numbers, so it is held to
// the same checks.
describe.each([
  [
    "tile",
    "tile-crossing",
    ['const isCrossing = isDisplaced && settle.phase !== "landed";', 'isCrossing && "tile-crossing",'],
  ],
  ["tile-row", "tile-row-crossing", ['rowDisplaced && rowSettle.phase !== "landed" && "tile-row-crossing",']],
])("the settle's timings agree with .%s's transition in index.css", (name, crossing, applied) => {
  // The `.tile { … }` rule — `.tile-dragging` and the rest don't match, since
  // only whitespace may sit between the selector and the brace — then its
  // transition value, which wraps across lines, so take it to the semicolon.
  const rule = css.match(new RegExp(`^\\.${name}[ \\t]*\\{([^}]*)\\}`, "m"))?.[1] ?? "";
  // The LAST transition declaration in the rule — a later one overrides an
  // earlier one, and the cascade is what the settle is actually timed against.
  const transition = [...rule.matchAll(/transition:\s*([^;]+);/g)].at(-1)?.[1] ?? "";
  const ms = (value, unit) => Number(value) * (unit === "ms" ? 1 : 1000);
  // A duration opens the value or follows a comma or a space — `transition:`
  // has already eaten the leading whitespace, so a list item that puts its
  // duration first (`0.15s transform ease`, legal shorthand) still counts.
  const durations = [...transition.matchAll(/(?:^|[\s,])([\d.]+)(m?s)\b/g)].map(([, v, u]) =>
    ms(v, u),
  );

  it("finds the declaration to compare", () => {
    expect(rule, `.${name}'s rule is not in index.css`).not.toBe("");
    expect(transition, `.${name} has no transition to time the settle against`).not.toBe("");
    expect(durations.length, `no durations parsed out of .${name}'s transition`).toBeGreaterThan(0);
  });

  it("glides for exactly the transform's duration", () => {
    const transform = transition.match(/(?:^|,)\s*transform\s+([\d.]+)(m?s)\b/);
    expect(transform, `no transform duration in .${name}'s transition`).not.toBeNull();
    expect(ms(transform[1], transform[2])).toBe(SETTLE_GLIDE_MS);
  });

  it("holds the lift at least as long as the longest transition on it", () => {
    // Math.max of nothing is -Infinity, which would pass this on a broken
    // parse — say so here rather than leave a green test beside a red guard.
    expect(durations.length, `no durations parsed out of .${name}'s transition`).toBeGreaterThan(0);
    expect(Math.max(...durations)).toBeLessThanOrEqual(SETTLE_MS);
  });

  it("leaves a landed phase for the box-shadows to finish in", () => {
    expect(SETTLE_GLIDE_MS).toBeLessThan(SETTLE_MS);
  });

  // The class is the fix for #24, not the number: rename it in either file and
  // the press stops falling through with every duration above still agreeing.
  // App.jsx spells it as a hand-copied string, so check both ends, and there
  // the condition with it: only what was displaced, and only until it lands.
  it("takes what is crossing out of hit-testing", () => {
    expect(css, `.${crossing} no longer drops pointer-events`).toMatch(
      new RegExp(`\\.${crossing}\\s*\\{[^}]*pointer-events:\\s*none`),
    );
    for (const expression of applied) {
      expect(app, `App.jsx no longer applies .${crossing} until the glide lands`).toContain(expression);
    }
  });
});

// What App.jsx and index.css have to agree on beyond those timings. All of it
// is cascade: a class renamed at one end, or a rule moved past another, breaks
// a drag on screen and nothing else.
describe("index.css holds up its end of the drag", () => {
  // The timings above are read off the two base rules, so those have to be the
  // only ones that set any. Turning the transition off is always allowed.
  it("times a tile and a row in one rule each", () => {
    const timed = declared(ANY_TILE, "transition").filter(({ value }) => value !== "none");
    expect(timed.map(({ selector }) => selector)).toEqual([".tile", ".tile-row"]);
  });

  it("styles every tile and row class App.jsx applies", () => {
    // The three shapes a className takes there: a string, a list, a ternary.
    const classNames = [...app.matchAll(/className=(?:"[^"]*"|\{\[[\s\S]*?\]\.filter|\{[^{}]*\})/g)]
      .flatMap(([value]) => [...value.matchAll(/"([^"]*)"/g)].flatMap(([, names]) => names.split(" ")))
      .filter((name) => /^(?:tile$|tile-|row-)/.test(name));
    // One from each shape, so a scrape that stops matching can't pass empty.
    expect(classNames).toEqual(expect.arrayContaining(["row-line", "tile", "tile-row", "row-target"]));
    const unstyled = classNames.filter(
      (name) => !cssRules.some(({ selector }) => new RegExp(`\\.${name}(?![-\\w])`).test(selector)),
    );
    expect(unstyled).toEqual([]);
  });

  // The dropped row wears .tile-row-settling as well, and .tile-row-held on
  // its seed frame, all at one specificity, so source order decides.
  it("keeps the dropped row over everything it crosses", () => {
    const lift = (name) => {
      const found = declared(new RegExp(`^\\.${name}$`), "z-index");
      expect(found, `.${name} should set one z-index`).toHaveLength(1);
      return { at: found[0].at, z: Number(found[0].value) };
    };
    const arriving = lift("tile-row-arriving");
    for (const name of ["tile-row-held", "tile-row-dragging", "tile-row-settling"]) {
      expect(arriving.at, `.tile-row-arriving comes before .${name}`).toBeGreaterThan(lift(name).at);
      expect(arriving.z, `.tile-row-arriving is not above .${name}`).toBeGreaterThan(lift(name).z);
    }
  });

  // An animation that leaves the list and comes back starts over, so without
  // it the slab would fade in again as the flash came off.
  it("keeps the row's entrance in the lock flash's animation list", () => {
    const [[entrance], [pop]] = ["tile-row", "tile-row-pop"].map((name) =>
      declared(new RegExp(`^\\.${name}$`), "animation").map(({ value }) => value),
    );
    expect(entrance).toMatch(/^slabIn /);
    expect(pop.startsWith(`${entrance}, `), `.tile-row-pop's animation is ${pop}`).toBe(true);
  });

  // A pan can't be taken back once it starts, so every tile declines it, a
  // locked row's included: it is what the row is dragged by.
  it("declines panning on every tile", () => {
    expect(declared(ANY_TILE, "touch-action").map(({ selector, value }) => [selector, value])).toEqual([
      [".tile", "none"],
    ]);
  });
});
