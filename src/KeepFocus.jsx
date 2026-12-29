import { Component } from "react";
import { segmentAfter } from "./savedPuzzle.js";

// Passes focus on when an update removes the control that had it. Left alone it
// falls to <body>, and a keyboard or screen-reader user starts again from the
// top of the page. A board that lands replaces the whole grid (#39). A day
// leaves the switcher when the date changes, and Custom does when a fetched day
// turns out to hold its words (#48).
//
// A control that can go names its place in data-place: "tile-5", "line-2", or
// its key for a day segment. Focus goes to whatever has that place now. A
// segment's key has gone from the switcher with it, so segmentAfter says which
// one takes over. Anything without a place hands focus to More, as the buttons
// that remove themselves do (#32).
//
// A class because only getSnapshotBeforeUpdate runs just before React changes
// the DOM. App's own effect cleanups run after the grid has gone, and a place
// noted when a load starts could be used long after the player had left it.
// This note lasts for one update, so it can't move focus at a later one. There
// is none on mount, when the first Tab has to land on Today (#10).
//
// Renders nothing. It has to be in the board view, and only there: the
// manual-entry screen then unmounts it, and App deals with focus on the way
// back.
export class KeepFocus extends Component {
  getSnapshotBeforeUpdate() {
    return document.activeElement;
  }

  componentDidUpdate({ entries: before }, _prevState, had) {
    if (!had || had.isConnected) return;
    const { entries, activeKey, fallbackRef } = this.props;
    const place = segmentAfter(had.dataset.place, before, entries, activeKey) ?? had.dataset.place;
    const next = place && document.querySelector(`[data-place="${place}"]`);
    // Focus is all that moves: the page stays where the player scrolled it.
    (next || fallbackRef.current)?.focus({ preventScroll: true });
  }

  render() {
    return null;
  }
}
