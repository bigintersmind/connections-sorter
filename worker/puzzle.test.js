// Unit tests for the shared NYT Connections fetch + transform (worker/puzzle.js).
//
// This is the project's highest-value test surface: it's the single chokepoint
// where the day's puzzle is fetched, the answer key/groupings are stripped, and
// only the 16 board-order words are returned. The tests below exist to lock down
// the load-bearing contracts that a refactor would otherwise break SILENTLY (no
// crash, no lint error):
//
//   1. The answer key never reaches the client — output is only { date, words },
//      never categories/titles/positions, nor words in an order that gives the
//      groups away.
//   2. Output is always exactly 16 non-empty, uppercased words in board
//      (position) order — or a clean PuzzleError, never a partial/garbage array.
//   3. The server enforces the date window, so a crafted ?date= can't turn the
//      proxy into an archive scraper — and that window never refuses a day the
//      switcher offers, whatever time zone the player is in.
//   7. schema_mismatch stays a distinct, content-free alerting signal.
//
// Everything here runs as plain Node — these are pure functions plus an async
// function with an injectable fetchImpl, so no jsdom / Workers runtime needed.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addDays as sharedAddDays,
  todayET as sharedTodayET,
  todayLocal,
  windowDates,
} from "../shared/puzzleDates.js";
import {
  PUZZLE_LAUNCH_DATE,
  RECENT_WINDOW_DAYS,
  PuzzleError,
  addDays,
  todayET,
  resolvePuzzleDate,
  fetchPuzzleWords,
} from "./puzzle.js";

// ---- helpers -------------------------------------------------------------

// A minimal stand-in for the Response fetchPuzzleWords consumes: it reads
// res.status, res.ok, and awaits res.json().
function mockResponse({ status = 200, body = {}, jsonThrows = false } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      if (jsonThrows) throw new SyntaxError("Unexpected token < in JSON");
      return body;
    },
  };
}

// A fetchImpl that always resolves with the given mock response.
const respondWith = (opts) => () => Promise.resolve(mockResponse(opts));

// Build an NYT-shaped payload from a flat list of {content, position} cards,
// chunked into categories of four with throwaway group titles. The titles are
// deliberately distinctive so the privacy tests can prove they don't leak.
function payloadFromCards(cards, extra = {}) {
  const categories = [];
  for (let i = 0; i < cards.length; i += 4) {
    categories.push({ title: `SECRET_GROUP_${i / 4}`, cards: cards.slice(i, i + 4) });
  }
  return { categories, ...extra };
}

// A board position for the i-th card in NYT's group-by-group order: 0-15, each
// used once, with every group's words spread over the board.
const scatter = (i) => (i * 5) % 16;

// Catch a rejection and return it, so we can assert on the thrown value's
// properties rather than just its message.
const catchError = (promise) => promise.then(() => undefined, (e) => e);

// Several failure paths log via console.error/warn. Silence them so the test
// output stays clean; individual tests that assert on log content re-spy.
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---- constants -----------------------------------------------------------

describe("window constants", () => {
  // Pinned because the boundary tests below assume these exact values. The
  // numbers themselves (and the date math) are owned and tested by
  // shared/puzzleDates.js — what matters here is that the server gate reads
  // the SAME ones the client's day switcher does.
  it("are the documented launch date and window size", () => {
    expect(PUZZLE_LAUNCH_DATE).toBe("2023-06-12");
    expect(RECENT_WINDOW_DAYS).toBe(2);
  });

  it("re-exports the shared date helpers rather than re-implementing them", () => {
    // worker/index.js, vite.config.js, and these tests import the helpers from
    // here; identity proves there is still exactly one implementation of each.
    expect(addDays).toBe(sharedAddDays);
    expect(todayET).toBe(sharedTodayET);
  });
});

// ---- resolvePuzzleDate (the date-window gate) ----------------------------

describe("resolvePuzzleDate", () => {
  // A fixed "now" well after launch so the rolling 3-day window (today + 2
  // prior days) is the active floor. It's the 28th in New York and everywhere
  // west of it; it has been the 29th since 10:00 UTC on Kiritimati (UTC+14).
  const NOW = new Date("2026-05-28T16:00:00Z");

  afterEach(() => vi.unstubAllEnvs());

  it("accepts every day the switcher offers, in every time zone, at every hour", () => {
    // The contract between the two sides: the client works out its days from
    // the player's own clock (todayLocal), and the server, which can't see
    // that clock, must never refuse one. Every zone the runtime lists, plus
    // UTC-12, which that list leaves out, on a winter and a summer day, so both
    // hemispheres' DST is in there.
    const zones = [...Intl.supportedValuesOf("timeZone"), "Etc/GMT+12"];
    const hours = ["2026-01-15", "2026-07-15"].flatMap((day) =>
      Array.from({ length: 24 }, (_, h) => new Date(`${day}T${String(h).padStart(2, "0")}:00:00Z`)),
    );
    // For each hour, the days on offer somewhere, each with a zone offering it.
    const offered = hours.map(() => new Map());
    for (const zone of zones) {
      vi.stubEnv("TZ", zone);
      hours.forEach((now, i) => {
        for (const date of windowDates(todayLocal(now))) offered[i].set(date, zone);
      });
    }
    // At 11:00 UTC it is three different days on Earth, so five are on offer:
    // proof that the zones took effect, all the way out to UTC-12.
    expect(offered[11].size).toBe(5);

    // The Worker's clock runs in UTC. Read in the player's zone instead, a gate
    // that wrongly went by its own local date would agree with every one.
    vi.stubEnv("TZ", "UTC");
    const refused = hours.flatMap((now, i) =>
      [...offered[i]]
        .filter(([date]) => resolvePuzzleDate(date, now).date !== date)
        .map(([date, zone]) => ({ now, date, zone })),
    );
    expect(refused).toEqual([]);
  });

  it("defaults an empty request to today in New York", () => {
    // Only a tab opened before the app followed the player's clock asks this
    // way, and Eastern's day is the one it expects back. Read either side of
    // midnight there (04:00 UTC in May), on the Worker's own UTC clock: for most
    // of the day UTC's date is the same one, and would pass for it.
    vi.stubEnv("TZ", "UTC");
    const before = new Date("2026-05-29T03:59:59Z");
    const after = new Date("2026-05-29T04:00:00Z");
    for (const empty of [null, "", undefined]) {
      expect(resolvePuzzleDate(empty, before)).toEqual({ date: "2026-05-28" });
      expect(resolvePuzzleDate(empty, after)).toEqual({ date: "2026-05-29" });
    }
  });

  it("accepts today and the in-window past", () => {
    expect(resolvePuzzleDate("2026-05-28", NOW)).toEqual({ date: "2026-05-28" });
    expect(resolvePuzzleDate("2026-05-27", NOW)).toEqual({ date: "2026-05-27" });
  });

  it("accepts exactly the oldest in-window day (today - 2)", () => {
    // The third and last segment the switcher offers.
    expect(resolvePuzzleDate("2026-05-26", NOW)).toEqual({ date: "2026-05-26" });
  });

  it("rejects a day past everyone's window as out_of_range", () => {
    // No one's switcher reaches these days, so neither can a hand-crafted URL.
    expect(resolvePuzzleDate("2026-05-25", NOW)).toEqual({ error: "out_of_range" });
    expect(resolvePuzzleDate("2026-05-21", NOW)).toEqual({ error: "out_of_range" });
  });

  it("lets the oldest day go when the last zone moves on", () => {
    // The 28th starts at UTC-12 at 12:00 UTC. Until then it's still the 27th
    // somewhere, and the 25th is that player's third day.
    expect(resolvePuzzleDate("2026-05-25", new Date("2026-05-28T11:59:59Z"))).toEqual({
      date: "2026-05-25",
    });
    expect(resolvePuzzleDate("2026-05-25", new Date("2026-05-28T12:00:00Z"))).toEqual({
      error: "out_of_range",
    });
  });

  it("rejects a day until it has begun somewhere", () => {
    // The 29th starts at UTC+14 at 10:00 UTC on the 28th, which is the first
    // moment NYT's own game shows that puzzle to anyone. Never before it.
    expect(resolvePuzzleDate("2026-05-29", new Date("2026-05-28T09:59:59Z"))).toEqual({
      error: "future",
    });
    expect(resolvePuzzleDate("2026-05-29", new Date("2026-05-28T10:00:00Z"))).toEqual({
      date: "2026-05-29",
    });
    expect(resolvePuzzleDate("2026-05-30", NOW)).toEqual({ error: "future" });
  });

  it("rejects a malformed date as bad_date", () => {
    expect(resolvePuzzleDate("2026-5-1", NOW)).toEqual({ error: "bad_date" });
    expect(resolvePuzzleDate("not-a-date", NOW)).toEqual({ error: "bad_date" });
    expect(resolvePuzzleDate("05-28-2026", NOW)).toEqual({ error: "bad_date" });
  });

  it("rejects a day that doesn't exist, even where it sorts inside the window", () => {
    // These pass the format check, and at these times each one lies between
    // the window's two ends. Let through, it would be asked of NYT every time,
    // since only an answer is ever cached.
    for (const [date, now] of [
      ["2026-02-30", "2026-03-01T12:00:00Z"],
      ["2026-12-32", "2027-01-01T12:00:00Z"],
      ["2026-13-40", "2027-01-01T12:00:00Z"],
    ]) {
      expect(resolvePuzzleDate(date, new Date(now))).toEqual({ error: "bad_date" });
    }
    // A leap day does exist.
    expect(resolvePuzzleDate("2028-02-29", new Date("2028-03-01T12:00:00Z"))).toEqual({
      date: "2028-02-29",
    });
  });

  it("logs a day it refuses, and never text that isn't a day", () => {
    // The player sees the same message as for an outage, so this is the only
    // trace of a device with the wrong date, or of a mistake in the gate. Text
    // that isn't a date stays out of it.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resolvePuzzleDate("2026-05-30", NOW);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("2026-05-30"));

    warn.mockClear();
    resolvePuzzleDate("not-a-date", NOW);
    resolvePuzzleDate("2026-05-28", NOW);
    expect(warn).not.toHaveBeenCalled();
  });

  it("clamps the floor to the launch date when the window reaches before it", () => {
    // The day after launch, the rolling floor (today - 2) would be
    // 2023-06-11 — a day with no puzzle — so PUZZLE_LAUNCH_DATE is the floor.
    const nearLaunch = new Date("2023-06-13T16:00:00Z"); // todayET === 2023-06-13
    expect(resolvePuzzleDate("2023-06-12", nearLaunch)).toEqual({ date: "2023-06-12" });
    expect(resolvePuzzleDate("2023-06-11", nearLaunch)).toEqual({ error: "out_of_range" });
    expect(resolvePuzzleDate("2023-06-08", nearLaunch)).toEqual({ error: "out_of_range" });
  });
});

// ---- fetchPuzzleWords: happy path + the privacy contract -----------------

describe("fetchPuzzleWords — transform", () => {
  it("returns exactly the 16 words in board (position) order", async () => {
    // Board order is WORD0..WORD15; hand the cards over reversed to prove the
    // sort, not the input order, decides the output.
    const board = Array.from({ length: 16 }, (_, i) => `WORD${i}`);
    const cards = board.map((content, position) => ({ content, position })).reverse();
    const result = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards) }),
    });
    expect(result.words).toEqual(board);
  });

  it("gives the same board whatever order the groups arrive in", async () => {
    const cards = Array.from({ length: 16 }, (_, i) => ({
      content: `WORD${scatter(i)}`,
      position: scatter(i),
    }));
    const { categories } = payloadFromCards(cards);
    const board = Array.from({ length: 16 }, (_, i) => `WORD${i}`);
    for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1]]) {
      const result = await fetchPuzzleWords("2026-05-28", {
        fetchImpl: respondWith({ body: { categories: order.map((i) => categories[i]) } }),
      });
      expect(result.words).toEqual(board);
    }
  });

  it("doesn't mind where the positions start counting", async () => {
    // Only their order is used. Numbered from 1 they would still give the right
    // board, and refusing them would take the app down for nothing.
    const cards = Array.from({ length: 16 }, (_, i) => ({
      content: `WORD${scatter(i)}`,
      position: scatter(i) + 1,
    }));
    const result = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards) }),
    });
    expect(result.words).toEqual(Array.from({ length: 16 }, (_, i) => `WORD${i}`));
  });

  it("uppercases and trims, preserving accented characters", async () => {
    // The client passes these through verbatim (no client-side normalizer), so this
    // transform is the only thing cleaning them — accents must survive.
    const cards = [
      { content: "  el niño  ", position: 0 },
      { content: "café", position: 1 },
      ...Array.from({ length: 14 }, (_, i) => ({ content: `w${i}`, position: i + 2 })),
    ];
    const result = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards) }),
    });
    expect(result.words[0]).toBe("EL NIÑO");
    expect(result.words[1]).toBe("CAFÉ");
  });

  it("returns ONLY { date, words } — never the answer key or groupings", async () => {
    // Contract #1: the whole reason the server hop exists. Category titles,
    // positions, and groupings must not survive into the response.
    const cards = Array.from({ length: 16 }, (_, i) => ({ content: `WORD${i}`, position: i }));
    const result = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards, { print_date: "2026-05-28" }) }),
    });
    expect(Object.keys(result).sort()).toEqual(["date", "words"]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/SECRET_GROUP/); // category titles
    expect(serialized).not.toMatch(/position/);
    expect(serialized).not.toMatch(/categories/);
  });

  it("echoes upstream print_date when present", async () => {
    const cards = Array.from({ length: 16 }, (_, i) => ({ content: `WORD${i}`, position: i }));
    const result = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards, { print_date: "2026-05-27" }) }),
    });
    expect(result.date).toBe("2026-05-27");
  });

  it("falls back to the requested date when print_date is missing or non-string", async () => {
    const cards = Array.from({ length: 16 }, (_, i) => ({ content: `WORD${i}`, position: i }));
    const missing = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards) }),
    });
    expect(missing.date).toBe("2026-05-28");
    const nonString = await fetchPuzzleWords("2026-05-28", {
      fetchImpl: respondWith({ body: payloadFromCards(cards, { print_date: 20260528 }) }),
    });
    expect(nonString.date).toBe("2026-05-28");
  });
});

// ---- fetchPuzzleWords: failure taxonomy ----------------------------------

describe("fetchPuzzleWords — error mapping", () => {
  async function expectPuzzleError(promise, code, status) {
    const err = await catchError(promise);
    expect(err).toBeInstanceOf(PuzzleError);
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
  }

  it("maps a network/transport failure to upstream_unreachable (502)", async () => {
    await expectPuzzleError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")) }),
      "upstream_unreachable",
      502,
    );
  });

  it("maps a 404 to not_found (404)", async () => {
    await expectPuzzleError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: respondWith({ status: 404 }) }),
      "not_found",
      404,
    );
  });

  it("maps other non-ok statuses to upstream_error (502)", async () => {
    await expectPuzzleError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: respondWith({ status: 500 }) }),
      "upstream_error",
      502,
    );
    await expectPuzzleError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: respondWith({ status: 403 }) }),
      "upstream_error",
      502,
    );
  });

  it("maps a non-JSON body to upstream_error (502)", async () => {
    await expectPuzzleError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: respondWith({ jsonThrows: true }) }),
      "upstream_error",
      502,
    );
  });
});

// ---- fetchPuzzleWords: schema mismatch (clean failure, not garbage) ------

describe("fetchPuzzleWords — schema mismatch", () => {
  async function expectSchemaMismatch(body) {
    const err = await catchError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: respondWith({ body }) }),
    );
    expect(err).toBeInstanceOf(PuzzleError);
    expect(err.code).toBe("schema_mismatch");
    expect(err.status).toBe(502);
  }

  it("rejects when categories are missing entirely", async () => {
    await expectSchemaMismatch({ status: "OK" });
  });

  it("rejects when there aren't exactly 16 cards", async () => {
    const fifteen = Array.from({ length: 15 }, (_, i) => ({ content: `WORD${i}`, position: i }));
    await expectSchemaMismatch(payloadFromCards(fifteen));
    const seventeen = Array.from({ length: 17 }, (_, i) => ({ content: `WORD${i}`, position: i }));
    await expectSchemaMismatch(payloadFromCards(seventeen));
  });

  it("rejects when any word is empty after trimming, rather than serving a hole", async () => {
    const cards = Array.from({ length: 16 }, (_, i) => ({
      content: i === 7 ? "   " : `WORD${i}`,
      position: i,
    }));
    await expectSchemaMismatch(payloadFromCards(cards));
  });

  // Contract #1 again: NYT lists the cards group by group, and `position` is all
  // that says otherwise. Sorted without it they stay in that order, which is the
  // answer, served as a normal 200. One bad card is enough to refuse the lot.
  // The last column is what the log should count: without it the line would
  // describe an ordinary puzzle, 4 categories and 16 cards.
  const onOneCard = (position) => (i) => ({ position: i === 3 ? position : scatter(i) });
  it.each([
    ["missing", () => ({}), 0],
    ["missing from one card", onOneCard(undefined), 15],
    ["renamed", (i) => ({ slot: scatter(i) }), 0],
    ["repeated", onOneCard(scatter(2)), 15],
    ["counted within each group", (i) => ({ position: i % 4 }), 4],
    ["null", onOneCard(null), 15],
    ["a numeric string", onOneCard("15"), 15],
    ["not a whole number", onOneCard(1.5), 15],
  ])("rejects a position that is %s, and logs why without the words", async (_, fields, count) => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cards = Array.from({ length: 16 }, (_, i) => ({ content: `SECRET_WORD_${i}`, ...fields(i) }));
    await expectSchemaMismatch(payloadFromCards(cards));

    expect(errSpy).toHaveBeenCalledOnce();
    const logged = errSpy.mock.calls[0].join(" ");
    expect(logged).toMatch(/schema mismatch/i);
    expect(logged).toContain(`"positions":${count}`);
    expect(logged).not.toMatch(/SECRET/); // the words, and the group titles
  });

  it("logs a content-free fingerprint on schema mismatch (never the words)", async () => {
    // Contract #7: schema_mismatch is the alerting breadcrumb for an NYT schema
    // change, and the diagnostic it logs must never leak puzzle content.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const secret = "TOPSECRETANSWERWORD";
    const cards = Array.from({ length: 15 }, (_, i) => ({
      content: i === 0 ? secret : `WORD${i}`,
      position: i,
    }));
    await catchError(
      fetchPuzzleWords("2026-05-28", { fetchImpl: respondWith({ body: payloadFromCards(cards) }) }),
    );
    const logged = errSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toMatch(/schema mismatch/i);
    expect(logged).not.toContain(secret);
  });
});
