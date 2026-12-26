// Drag-to-swap: the rules behind pressing a tile, dragging it across the board
// and dropping it on another one. Pure and framework-free so they're unit
// tested (src/dragSwap.test.js) without a DOM; App.jsx owns the pointer
// plumbing — capture, the transform that follows the finger, the store write —
// and is verified by hand in the browser like the rest of the board.
//
// Drag and tap answer to the same rules: a locked row's tiles never travel on
// their own nor accept a loose tile, and a release that lands nowhere valid is
// simply not a swap. What a locked row does do is move as ONE piece: picked up
// by any of its tiles, it trades places with another whole row (dropTargetRow
// and swapRows, at the bottom).
//
// Coordinates: every function here takes rects and points in ONE space and
// never mixes them. App.jsx works in PAGE coordinates (see toPageRect) so a
// scroll partway through a drag can't desync a measurement taken before it.

// How far the pointer has to travel before a press stops being a tap and
// becomes a drag. Below this the press is still a tap, so tap-to-swap, the
// `:active` scale and hover all behave exactly as they did. Sized to clear a
// finger's natural jitter without making a deliberate drag feel sticky.
export const DRAG_THRESHOLD_PX = 7;

// The two scales a drag puts on screen, shared by the live drag (App.jsx's
// liftTransform) and by the settle seeds below so the two can't drift apart.
// They're a matched pair: the carried tile rides at 1.04 under the finger and
// the tile it's over swells to 1.06, so the target's 3px ring stays visible
// around the tile landing on it. Swap them round and the ring disappears.
export const DRAG_LIFT_SCALE = 1.04;
export const DROP_TARGET_SCALE = 1.06;
const TILE_SCALES = { lift: DRAG_LIFT_SCALE, target: DROP_TARGET_SCALE };

// A picked-up row SHRINKS instead: at full width it would cover the row it's
// over edge to edge, and the outline marking that row (.row-target) has to
// show all the way round it. The target itself holds still, at its own size:
// only the row in hand moves until it's let go.
export const ROW_LIFT_SCALE = 0.94;
export const ROW_SCALES = { lift: ROW_LIFT_SCALE, target: 1 };

// Rows only trade up and down, so a carried row follows the pointer fully in y
// and barely in x: enough to feel held, not enough to wander off the column.
export const ROW_DRIFT = 0.12;

// How far past the board's sides the pointer can stray, in px, before letting
// go means "never mind". A thumb dragging down a phone's edge drifts.
export const ROW_SIDE_SLOP_PX = 40;

// The settle: the glide it opens with, and the total it runs to. It follows
// every committed drop, and for rows also a trade made by tap and a drag let go
// on nothing, which glides home. App.jsx times both numbers against transitions
// that live in index.css, so dragSwap.test.js reads the stylesheet and checks
// they still agree.
//
// The glide is .tile's own `transform 0.15s`: the frame the seeds come off,
// both tiles start moving, and by SETTLE_GLIDE_MS each is at rest in its new
// cell. That is exactly how long the displaced tile spends lifted over cells
// that aren't its own, which is how long a press has to fall through it
// (.tile-crossing) — bound the dead spot to any longer and a quick grab of
// the tile that just landed in the vacated cell would miss.
export const SETTLE_GLIDE_MS = 150;
// The whole settle runs past the longest transition .tile has — the 0.3s
// box-shadow, which fades the carried tile's drop and the target's ring — so
// the lift that keeps both tiles above the board is only ever taken away once
// nothing of the settle is still painting.
export const SETTLE_MS = 320;

// A DOMRect is viewport-relative and goes stale the moment the page scrolls;
// page coordinates don't. Takes the four edges rather than a DOMRect so it can
// be called with a plain object in a test.
export function toPageRect(rect, scrollX, scrollY) {
  return {
    left: rect.left + scrollX,
    right: rect.right + scrollX,
    top: rect.top + scrollY,
    bottom: rect.bottom + scrollY,
  };
}

// Has the pointer moved far enough from the press to mean a drag? Compared
// squared, so no square root and no axis is privileged — the threshold is a
// circle around the press, not a box.
export function passedDragThreshold(dx, dy, threshold = DRAG_THRESHOLD_PX) {
  return dx * dx + dy * dy >= threshold * threshold;
}

// A refused second contact can still emit pointercancel on its tile. Only the
// pointer that owns the live press is allowed to cancel it.
export function shouldCancelPointerPress(activePointerId, cancelledPointerId) {
  return activePointerId === cancelledPointerId;
}

// Is this tile in play on its own — can it be picked up, and can another tile
// be dropped on it? The same test handleTap applies before a tap swap: a
// locked row's tiles are out (they move only as a row).
export function isTileInPlay(index, lockedRows) {
  if (!Number.isInteger(index) || index < 0 || index > 15) return false;
  return !lockedRows[Math.floor(index / 4)];
}

// The tile whose box contains the point, or null when the point is off the
// board. `rects` is indexed by tile index and may have holes: it's read off
// the live tile elements, and one that hasn't mounted is null. Tile boxes
// don't overlap, so the first hit is the only hit.
export function tileIndexAt(rects, x, y) {
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (!rect) continue;
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return i;
  }
  return null;
}

// Where a drag that started on `from` would land if it were released at
// (x, y) — or null, which is every way a release does nothing: off the board,
// back on the tile it came from, on a locked row's tile, or from a tile whose
// OWN row was locked under it while it was in the air. Both ends are checked
// at the moment of release, not just the destination: the lock button stays
// reachable while a tile is held (keyboard Space, a second finger). A tile
// picked up by TAP isn't left exposed that way: toggleLock puts it down when
// it locks the row it's in.
export function dropTargetIndex(rects, x, y, from, lockedRows) {
  if (!isTileInPlay(from, lockedRows)) return null;
  const over = tileIndexAt(rects, x, y);
  if (over === null || over === from) return null;
  return isTileInPlay(over, lockedRows) ? over : null;
}

// The two tiles a committed drop leaves in flight, expressed as the transforms
// they need on the FIRST frame after the swap so that frame is a pure re-seat:
// nothing moves, the carried word is still under the finger. Tile identity is
// positional (key={idx}), so the swap hands the element at `over` the word the
// player was carrying and the element at `from` the word that was sitting on
// the target — each has to start where its new word visually was on the last
// held frame, and only then be let go so .tile's transform transition (0.15s,
// index.css) carries it to rest. That's the FLIP: seed, unseed, transition.
//
// `rects` is the same page-coordinate measurement the drag took on its first
// move, so this costs no layout; dx/dy are how far the pointer travelled from
// the press, read off the release event rather than the last rendered frame.
//
// Rows settle the same way, from row rects and at their own pair of scales
// (ROW_SCALES).
export function settleTransforms(rects, from, over, dx, dy, scales = TILE_SCALES) {
  const source = rects[from];
  const target = rects[over];
  return {
    // The element at `over` now carries the dragged word: put it back exactly
    // where the carried tile was — its own cell, offset by the gap between the
    // two cells and by the pointer's travel — at the carried scale.
    arriving:
      `translate(${source.left - target.left + dx}px, ${source.top - target.top + dy}px)` +
      ` scale(${scales.lift})`,
    // The element at `from` now carries the displaced word: put it back on the
    // drop target's cell, at the scale the drop target was holding. No dx/dy —
    // that tile never followed the pointer.
    displaced:
      `translate(${target.left - source.left}px, ${target.top - source.top}px)` +
      ` scale(${scales.target})`,
  };
}

// Which row a carried row would trade with if it were let go now, or null —
// every way a release does nothing: still nearest its own place, past either
// end of the board, the pointer well off to one side, or its own row unlocked
// under it while it was in the air (the same re-check of the source that
// dropTargetIndex makes). The target may be locked or loose: loose tiles trade
// as the four that happen to be there.
//
// `rects` are the four row blocks, lock line and tiles together. Judged by how
// far the ROW has travelled (dy), not by where the pointer is, so it doesn't
// matter which part of the row was grabbed. Nearest wins, so there is no dead
// band between two rows for the outline to flicker in; past the ends, a row
// counts until it is a little over half off.
export function dropTargetRow(rects, x, dy, from, lockedRows) {
  if (!lockedRows[from]) return null;
  const source = rects[from];
  if (!source) return null;
  if (x < source.left - ROW_SIDE_SLOP_PX || x > source.right + ROW_SIDE_SLOP_PX) return null;
  let nearest = null;
  let distance = Infinity;
  rects.forEach((rect, row) => {
    if (!rect) return;
    const d = Math.abs(rect.top - (source.top + dy));
    if (d < distance) [nearest, distance] = [row, d];
  });
  if (nearest === from || distance > (source.bottom - source.top) * 0.6) return null;
  return nearest;
}

// Two whole rows trade places: their words, column for column, and their
// locks — a lock says "these four belong together", so it goes with the words
// rather than staying with the colour. Returns the patch updateActive takes.
export function swapRows({ tiles, lockedRows }, a, b) {
  const row = (i) => (i === a ? b : i === b ? a : i);
  return {
    tiles: tiles.map((_, i) => tiles[row(Math.floor(i / 4)) * 4 + (i % 4)]),
    lockedRows: lockedRows.map((_, i) => lockedRows[row(i)]),
  };
}
