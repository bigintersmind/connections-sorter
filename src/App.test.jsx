// @vitest-environment jsdom
//
// Tests for the load flow in App.jsx: which day opens, how its words are
// fetched, and what happens when a load fails or two of them race. What this
// file locks down:
//
//   1. The launch: one request, for the player's own date, and none at all when
//      the board they were on today is still there.
//   2. Switching days: a saved day is instant and lossless, and an unsaved one
//      leaves the current board in play until its words arrive.
//   3. Failure: every kind ends in a message and a Retry that works, and never
//      costs the player a board.
//   4. Races: a load that has been replaced, by another day or by typed words,
//      goes quietly. No error, no late words, and the newer one's spinner left
//      alone.
//   5. What is said: one line tells a screen reader how each load the player
//      started turned out, once no dialog is in the way, and a failure names
//      the day its Retry will open, on either side of midnight.
//   6. Focus: it never falls off a control that a load or a new date removes.
//
// Everything goes through the page, as a player would: press a button, read the
// screen, look at what was requested. The app's own modules are all real. Only
// the browser is stood in for, where jsdom has no counterpart or a test has to
// be in charge: fetch and the clock.
//
// The one file that needs a DOM, so it asks for jsdom itself, in the comment on
// its first line. Every other suite runs in plain Node.

import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App.jsx";

// ---- fixtures ------------------------------------------------------------

// A Wednesday, so the switcher reads Today, Yesterday, Mon.
const TODAY = "2026-10-14";
const YESTERDAY = "2026-10-13";
const MONDAY = "2026-10-12";
const TOMORROW = "2026-10-15";

// Sixteen words that say which day they belong to: "10-14 A" to "10-14 P".
const wordsFor = (date) => [..."ABCDEFGHIJKLMNOP"].map((letter) => `${date.slice(5)} ${letter}`);
const puzzleFor = (date) => ({ date, words: wordsFor(date) });

// How long a load may take before the app gives up on it.
const TIME_LIMIT_MS = 9000;

// ---- browser stand-ins ---------------------------------------------------

// What jsdom leaves out. It has no layout, so there is no resize to report and
// every word measures 0 wide; and its <dialog> has the `open` attribute but not
// the methods.
class StillResizeObserver {
  observe() {}
  disconnect() {}
}
HTMLCanvasElement.prototype.getContext = () => ({ measureText: () => ({ width: 0 }) });
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
HTMLDialogElement.prototype.close = function () {
  if (!this.open) return;
  this.open = false;
  // A browser sends this later as well, and by then the dialog may have left
  // the page.
  setImmediate(() => this.dispatchEvent(new Event("close")));
};

// Every request the app has made since it was opened, oldest first. Each waits
// until its test answers it.
let requests;

function fakeFetch(url, { signal }) {
  let resolve, reject;
  const response = new Promise((...both) => ([resolve, reject] = both));
  const { searchParams } = new URL(url, location.href);
  const date = searchParams.get("date");
  // As the real one does: an abort rejects with the signal's own reason.
  const rejectOnAbort = () => reject(signal.reason);
  signal.addEventListener("abort", rejectOnAbort);

  requests.push({
    url,
    date,
    signal,
    // Answers with the day's puzzle, unless told otherwise. A string goes out
    // as it is, anything else as JSON.
    answer: (body = puzzleFor(date), status = 200) =>
      run(() => {
        const text = typeof body === "string" ? body : JSON.stringify(body);
        resolve(new Response(text, { status }));
      }),
    // What fetch does when there's no network.
    drop: () => run(() => reject(new TypeError("Failed to fetch"))),
    // Lets this request answer after it has been aborted. That is the race the
    // app has to guard against: the words were already in when the abort came.
    outrunAbort: () => signal.removeEventListener("abort", rejectOnAbort),
  });
  return response;
}

const datesAsked = () => requests.map((request) => request.date);

// ---- driving the page ----------------------------------------------------

// Do something and render it, then let everything it set off finish and render
// too. A load is a chain of promises, so the page is only worth reading once
// they have all run, which setImmediate (never faked here) waits for.
//
// Use this rather than findBy*, waitFor or user-event: each of those waits on a
// setTimeout, which is faked, so they would hang.
const run = async (action) => {
  await act(async () => void action());
  await act(() => new Promise((resolve) => setImmediate(resolve)));
};

const press = (element) => run(() => fireEvent.click(element));
const wait = (ms) => run(() => vi.advanceTimersByTime(ms));

// Puts the player's clock at noon on `date`. Built from its parts, so it is
// that date on this machine whatever zone the suite runs in.
function setClock(date) {
  const [year, month, day] = date.split("-").map(Number);
  vi.setSystemTime(new Date(year, month - 1, day, 12));
}

// Opens the app as main.jsx does. A second call is a reload: the page starts
// again, and only what was saved is still there.
async function openApp() {
  cleanup();
  requests = [];
  await run(() =>
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    ),
  );
}

// Opens the app on a first visit and lets today's words arrive.
async function openOnToday() {
  await openApp();
  await requests[0].answer();
}

// ---- reading the page ----------------------------------------------------

const ROWS = ["Yellow", "Green", "Blue", "Purple"];

const queryRow = (name) => screen.queryByRole("group", { name: `${name} row` });
const lockLine = (name) => screen.getByRole("button", { name: `Lock ${name} row` });
const isPressed = (button) => button.getAttribute("aria-pressed") === "true";
const lockedRows = () => ROWS.filter((name) => isPressed(lockLine(name)));

// A segment of the day switcher, by what is printed on it.
const day = (label) =>
  within(screen.getByRole("group", { name: "Puzzle day" })).getByText(label);
// The one the board on screen belongs to.
const openDay = () =>
  within(screen.getByRole("group", { name: "Puzzle day" })).queryByRole("button", { pressed: true })
    ?.textContent;
// By class: the spinner has no text and is hidden from screen readers, so there
// is nothing else to find it by.
const isLoading = (label) => day(label).querySelector(".seg-spin") !== null;

// The sixteen tiles in order. A row's first button is its lock line and the
// other four are its tiles.
const tiles = () =>
  ROWS.flatMap((name) => within(queryRow(name)).getAllByRole("button").slice(1));
// The words on them, or null when there is no board.
const board = () => (queryRow("Yellow") ? tiles().map((tile) => tile.textContent) : null);

const more = () => screen.getByRole("button", { name: "More options" });

// A failed load shows a message and a Retry: in place of the board when there
// is none, and in a notice above it when there is. The message may be on the
// page twice, once to see and once for a screen reader.
const queryRetry = () => screen.queryByRole("button", { name: "Retry" });
const saysItFailed = (whose) =>
  screen.queryAllByText(new RegExp(`Couldn't load ${whose} puzzle`)).length > 0;
// The line a screen reader hears about loads. It speaks when its text changes,
// and only if it was already there, so a test takes hold of it once, first, and
// goes on reading that same element.
const statusLine = () => screen.getByRole("status");

// ---- playing -------------------------------------------------------------

const lock = (name) => press(lockLine(name));

// Tap one tile, then the other. The swap lands after a 200ms animation.
async function swap(wordA, wordB) {
  await press(screen.getByRole("button", { name: wordA }));
  await press(screen.getByRole("button", { name: wordB }));
  await wait(200);
}

// Let the date change, then come back to the tab, which is when the app looks.
async function returnOn(date) {
  setClock(date);
  await run(() => fireEvent.focus(window));
}

async function openManualEntry() {
  await press(more());
  await press(screen.getByRole("button", { name: "Enter words manually" }));
}

// Type words into the manual-entry screen, which must be open, and load them.
async function loadTyped(words) {
  await run(() =>
    fireEvent.change(screen.getByRole("textbox"), { target: { value: words.join("\n") } }),
  );
  await press(screen.getByRole("button", { name: "Load Puzzle" }));
}

// ---- set-up --------------------------------------------------------------

beforeEach(() => {
  // React then reports any update a test didn't wait for, and the check in
  // afterEach fails on it.
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
  });
  setClock(TODAY);
  localStorage.clear();
  vi.stubGlobal("fetch", fakeFetch);
  vi.stubGlobal("ResizeObserver", StillResizeObserver);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  // The app logs each failed load. Anything else is React or jsdom complaining.
  const complaints = console.error.mock.calls.filter(
    ([message]) => !String(message).startsWith("connections: puzzle load failed"),
  );
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  expect(complaints).toEqual([]);
});

// ---- the tests -----------------------------------------------------------

describe("a first visit", () => {
  it("asks once for today's puzzle and shows its words exactly as sent", async () => {
    // Upper-casing would change the ß and the small i, and composing the accents
    // would change the É, which is sent here as two characters.
    const words = ["EL NIÑO", "CAFE\u0301", "STRAßE", "iPOD", ...wordsFor(TODAY).slice(4)];
    await openApp();
    expect(requests.map((request) => request.url)).toEqual([`/api/puzzle?date=${TODAY}`]);
    expect(board()).toBeNull();

    await requests[0].answer({ date: TODAY, words });
    expect(board()).toEqual(words);
    expect(requests).toHaveLength(1);
  });

  it("goes by the date on the player's device, not Eastern's or UTC's", async () => {
    // Half past midnight on the 15th on Kiritimati, and still the 14th both in
    // New York and by UTC.
    vi.stubEnv("TZ", "Pacific/Kiritimati");
    vi.setSystemTime(new Date("2026-10-14T10:30:00Z"));
    await openApp();
    expect(datesAsked()).toEqual([TOMORROW]);
  });
});

describe("coming back", () => {
  it("resumes the board they were on, on the same day, and asks for nothing", async () => {
    // Yesterday's, because opening Today instead would look the same as
    // resuming it.
    await openOnToday();
    await press(day("Yesterday"));
    await requests[1].answer();
    await swap("10-13 A", "10-13 P");
    await lock("Green");
    const left = board();

    await openApp();
    expect(openDay()).toBe("Yesterday");
    expect(board()).toEqual(left);
    expect(lockedRows()).toEqual(["Green"]);
    expect(requests).toEqual([]);
  });

  it("opens Today on a later day, with the old board kept under its own", async () => {
    await openOnToday();
    await swap("10-14 A", "10-14 P");
    await lock("Green");
    const left = board();

    setClock(TOMORROW);
    await openApp();
    expect(datesAsked()).toEqual([TOMORROW]);
    // Not the old board: under a Today that is still loading, it would look
    // like the wrong puzzle.
    expect(board()).toBeNull();
    await requests[0].answer();
    expect(board()).toEqual(wordsFor(TOMORROW));
    expect(openDay()).toBe("Today");

    await press(day("Yesterday"));
    expect(board()).toEqual(left);
    expect(lockedRows()).toEqual(["Green"]);
    expect(requests).toHaveLength(1);
  });
});

describe("switching days", () => {
  it("shows a saved day at once, and finds each board as it was left", async () => {
    await openOnToday();
    await swap("10-14 A", "10-14 P");
    await lock("Green");
    const todays = board();
    await press(day("Yesterday"));
    await requests[1].answer();
    await swap("10-13 B", "10-13 C");
    await lock("Purple");
    const yesterdays = board();

    await press(day("Today"));
    expect(openDay()).toBe("Today");
    expect(board()).toEqual(todays);
    expect(lockedRows()).toEqual(["Green"]);

    await press(day("Yesterday"));
    expect(openDay()).toBe("Yesterday");
    expect(board()).toEqual(yesterdays);
    expect(lockedRows()).toEqual(["Purple"]);
    expect(requests).toHaveLength(2);
  });

  it("keeps the current board in play until an unsaved day's words arrive", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    expect(datesAsked()).toEqual([TODAY, YESTERDAY]);
    expect(isLoading("Yesterday")).toBe(true);
    expect(openDay()).toBe("Today");
    expect(board()).toEqual(wordsFor(TODAY));

    await swap("10-14 A", "10-14 P");
    await lock("Green");
    const played = board();
    expect(played[0]).toBe("10-14 P");
    expect(played[15]).toBe("10-14 A");
    expect(lockedRows()).toEqual(["Green"]);

    await requests[1].answer();
    expect(isLoading("Yesterday")).toBe(false);
    expect(openDay()).toBe("Yesterday");
    expect(board()).toEqual(wordsFor(YESTERDAY));

    // What was played while the words were on their way is still there.
    await press(day("Today"));
    expect(board()).toEqual(played);
    expect(lockedRows()).toEqual(["Green"]);
  });
});

// Each one, given the request in flight, makes it fail that way.
const FAILURES = [
  // A good body, so that only the status can give it away.
  ["the server answers with an error", (request) => request.answer(puzzleFor(request.date), 502)],
  ["there is no network", (request) => request.drop()],
  ["the answer isn't JSON", (request) => request.answer("<!doctype html>")],
  ["the answer has no words", (request) => request.answer({ date: request.date })],
  [
    "a word is missing",
    (request) => request.answer({ date: request.date, words: wordsFor(request.date).slice(1) }),
  ],
  [
    "one of the words isn't a string",
    (request) => request.answer({ date: request.date, words: wordsFor(request.date).with(6, 7) }),
  ],
  ["no answer comes in time", () => wait(TIME_LIMIT_MS)],
];

describe.each(FAILURES)("when %s", (_, fail) => {
  it("offers Retry and manual entry if there is no board, and Retry works", async () => {
    await openApp();
    await fail(requests[0]);
    expect(saysItFailed("today's")).toBe(true);
    expect(board()).toBeNull();
    expect(screen.getByRole("button", { name: /enter the words yourself/ })).toBeTruthy();

    await press(queryRetry());
    expect(datesAsked()).toEqual([TODAY, TODAY]);
    await requests[1].answer();
    expect(board()).toEqual(wordsFor(TODAY));
    expect(queryRetry()).toBeNull();
  });

  it("leaves the board on screen alone if there is one, and Retry works", async () => {
    await openOnToday();
    await swap("10-14 A", "10-14 P");
    await lock("Green");
    const played = board();

    await press(day("Yesterday"));
    await fail(requests[1]);
    expect(saysItFailed("yesterday's")).toBe(true);
    expect(isLoading("Yesterday")).toBe(false);
    expect(openDay()).toBe("Today");
    expect(board()).toEqual(played);
    expect(lockedRows()).toEqual(["Green"]);

    await press(queryRetry());
    expect(datesAsked()).toEqual([TODAY, YESTERDAY, YESTERDAY]);
    await requests[2].answer();
    expect(openDay()).toBe("Yesterday");
    expect(board()).toEqual(wordsFor(YESTERDAY));
    expect(queryRetry()).toBeNull();
  });
});

describe("a slow load", () => {
  it("has until the time limit to answer", async () => {
    await openApp();
    await wait(TIME_LIMIT_MS - 1);
    expect(queryRetry()).toBeNull();
    await requests[0].answer();
    expect(board()).toEqual(wordsFor(TODAY));
  });
});

describe("a load that has been replaced", () => {
  it("ends without an error, and leaves the newer one's spinner alone", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    await press(day("Mon"));
    expect(requests[1].signal.aborted).toBe(true);
    expect(queryRetry()).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
    expect(isLoading("Yesterday")).toBe(false);
    expect(isLoading("Mon")).toBe(true);
    expect(board()).toEqual(wordsFor(TODAY));

    await requests[2].answer();
    expect(isLoading("Mon")).toBe(false);
    expect(openDay()).toBe("Mon");
    expect(board()).toEqual(wordsFor(MONDAY));
  });

  it("never shows its words, even if they had already arrived", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    requests[1].outrunAbort();
    await press(day("Mon"));

    await requests[1].answer();
    expect(openDay()).toBe("Today");
    expect(board()).toEqual(wordsFor(TODAY));
    expect(isLoading("Mon")).toBe(true);

    await requests[2].answer();
    expect(board()).toEqual(wordsFor(MONDAY));
  });

  it("stays quiet if it goes on to fail", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    requests[1].outrunAbort();
    await press(day("Mon"));

    await requests[1].answer({ error: "upstream_error" }, 502);
    expect(queryRetry()).toBeNull();
    expect(console.error).not.toHaveBeenCalled();
    expect(isLoading("Mon")).toBe(true);
  });

  it("stays replaced when the day pressed was a saved one", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    await requests[1].answer();
    await press(day("Mon"));
    requests[2].outrunAbort();
    await press(day("Today"));

    await requests[2].answer();
    expect(isLoading("Mon")).toBe(false);
    expect(openDay()).toBe("Today");
    expect(board()).toEqual(wordsFor(TODAY));
  });

  it("stays replaced when it was the launch's own", async () => {
    await openApp();
    requests[0].outrunAbort();
    await press(day("Yesterday"));

    await requests[0].answer();
    expect(board()).toBeNull();
    expect(queryRetry()).toBeNull();

    await requests[1].answer();
    expect(openDay()).toBe("Yesterday");
    expect(board()).toEqual(wordsFor(YESTERDAY));
  });
});

describe("typed words", () => {
  const TYPED = [..."ABCDEFGHIJKLMNOP"].map((letter) => `TYPED ${letter}`);

  it("stay on screen when the request they replaced is answered", async () => {
    await openApp();
    requests[0].outrunAbort();
    await openManualEntry();
    await loadTyped(TYPED);
    expect(board()).toEqual(TYPED);

    await requests[0].answer();
    expect(openDay()).toBe("Custom");
    expect(board()).toEqual(TYPED);
    expect(isLoading("Today")).toBe(false);
  });

  it("can stand in for a day that failed to load", async () => {
    await openApp();
    await requests[0].drop();
    await press(screen.getByRole("button", { name: /enter the words yourself/ }));
    await loadTyped(TYPED);
    expect(board()).toEqual(TYPED);
    expect(queryRetry()).toBeNull();
  });
});

describe("Retry", () => {
  it("asks once, however often it's pressed", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    await requests[1].drop();
    await press(queryRetry());
    await press(queryRetry());
    expect(datesAsked()).toEqual([TODAY, YESTERDAY, YESTERDAY]);
  });

  // Midnight passes with the page open, so Monday drops off the switcher while
  // its Retry is still on screen (#38).
  it("only clears its notice if its day has left the switcher", async () => {
    await openOnToday();
    await press(day("Mon"));
    await requests[1].drop();
    setClock(TOMORROW);

    await press(queryRetry());
    expect(queryRetry()).toBeNull();
    expect(datesAsked()).toEqual([TODAY, MONDAY]);
    expect(openDay()).toBe("Yesterday");
    expect(board()).toEqual(wordsFor(TODAY));
  });

  it("loads the current day instead if there is no board either", async () => {
    await openApp();
    await press(day("Mon"));
    await requests[1].drop();
    setClock(TOMORROW);

    await press(queryRetry());
    expect(datesAsked()).toEqual([TODAY, MONDAY, TOMORROW]);
    await requests[2].answer();
    expect(openDay()).toBe("Today");
    expect(board()).toEqual(wordsFor(TOMORROW));
  });
});

describe("what is said about a load", () => {
  it("is every step of a failed launch and its Retry", async () => {
    await openApp();
    const line = statusLine();
    expect(line.textContent).toBe("Loading today's puzzle…");
    await requests[0].drop();
    expect(line.textContent).toBe("Couldn't load today's puzzle.");
    await press(queryRetry());
    expect(line.textContent).toBe("Loading today's puzzle…");
    await requests[1].answer();
    expect(line.textContent).toBe("Loaded today's puzzle.");
  });

  it("is that a fetched day has loaded, and nothing for the launch or a saved day", async () => {
    await openOnToday();
    const line = statusLine();
    expect(line.textContent).toBe("");
    await press(day("Yesterday"));
    await requests[1].answer();
    expect(line.textContent).toBe("Loaded yesterday's puzzle.");
    await press(day("Today"));
    expect(line.textContent).toBe("");
  });

  it("is only the latest: dismissing a failure doesn't bring back an old success", async () => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await requests[1].answer();
    await press(day("Mon"));
    await requests[2].drop();
    expect(line.textContent).toBe("Couldn't load Monday's puzzle.");
    await press(screen.getByRole("button", { name: "Dismiss" }));
    expect(line.textContent).toBe("");
  });

  // The line is worded from the date, so left alone it would change to "Loaded
  // Tuesday's puzzle." and be read out again.
  it("isn't repeated when the date moves on", async () => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await requests[1].answer();
    await returnOn(TOMORROW);
    expect(line.textContent).toBe("");
  });

  it("is said behind the manual-entry screen too, and not again on the way back", async () => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await openManualEntry();
    await wait(1000);
    await requests[1].answer();
    expect(line.textContent).toBe("Loaded yesterday's puzzle.");
    await press(screen.getByRole("button", { name: "Back" }));
    expect(statusLine()).toBe(line);
  });

  // An open dialog hides everything behind it from a screen reader, this line
  // included, so a change made there is never read out (#55). Nor need one be
  // that comes too soon after the dialog closes. Chrome passes changes on in
  // batches, up to 350ms apart, and if the line comes back and changes in the
  // same one, it counts as a new line rather than a change.
  const TOO_SOON_MS = 350;

  it.each([
    ["lands", (request) => request.answer(), "Loaded yesterday's puzzle."],
    ["fails", (request) => request.drop(), "Couldn't load yesterday's puzzle."],
  ])("waits for the menu to close if a load %s behind it", async (_, settle, outcome) => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await press(more());
    await settle(requests[1]);
    expect(line.textContent).toBe("Loading yesterday's puzzle…");
    await press(screen.getByRole("button", { name: "Cancel" }));
    await wait(TOO_SOON_MS);
    expect(line.textContent).toBe("Loading yesterday's puzzle…");
    await wait(1000);
    expect(line.textContent).toBe(outcome);
  });

  it("waits for \"How this works\" to close too, which the menu opens as it goes", async () => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await press(more());
    await press(screen.getByRole("button", { name: "How this works" }));
    await requests[1].answer();
    await wait(1000);
    expect(line.textContent).toBe("Loading yesterday's puzzle…");
    await press(screen.getByRole("button", { name: "Close" }));
    await wait(TOO_SOON_MS);
    expect(line.textContent).toBe("Loading yesterday's puzzle…");
    await wait(1000);
    expect(line.textContent).toBe("Loaded yesterday's puzzle.");
  });

  it("goes on waiting if the menu is opened again straight away", async () => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await press(more());
    await requests[1].answer();
    await press(screen.getByRole("button", { name: "Cancel" }));
    await press(more());
    await wait(1000);
    expect(line.textContent).toBe("Loading yesterday's puzzle…");
    await press(screen.getByRole("button", { name: "Cancel" }));
    await wait(1000);
    expect(line.textContent).toBe("Loaded yesterday's puzzle.");
  });

  it("stays as it was when the menu closes on nothing new", async () => {
    await openOnToday();
    const line = statusLine();
    await press(day("Yesterday"));
    await requests[1].answer();
    await press(more());
    await press(screen.getByRole("button", { name: "Cancel" }));
    await wait(1000);
    expect(line.textContent).toBe("Loaded yesterday's puzzle.");
  });

  // Only what is spoken has to wait. The page can be seen behind the menu.
  it("doesn't hold up the message on screen", async () => {
    await openApp();
    await press(more());
    await requests[0].drop();
    expect(saysItFailed("today's")).toBe(true);
    expect(statusLine().textContent).toBe("Loading today's puzzle…");
  });
});

describe("a failure left up over midnight", () => {
  it("names its day as the switcher does now, and Retry opens that day", async () => {
    await openOnToday();
    await press(day("Yesterday"));
    await requests[1].drop();
    await returnOn(TOMORROW);
    expect(saysItFailed("Tuesday's")).toBe(true);
    expect(saysItFailed("yesterday's")).toBe(false);
    await press(queryRetry());
    expect(datesAsked()).toEqual([TODAY, YESTERDAY, YESTERDAY]);
  });

  it.each([
    ["who came back to the tab", returnOn],
    ["who never left it", setClock],
  ])("is still about today's puzzle for a player with no board %s", async (_, midnight) => {
    await openApp();
    await requests[0].drop();
    await midnight(TOMORROW);
    expect(saysItFailed("today's")).toBe(true);
    await press(queryRetry());
    expect(datesAsked()).toEqual([TODAY, TOMORROW]);
  });
});

describe("focus", () => {
  const focused = () => document.activeElement;

  it("isn't moved when the app opens", async () => {
    await openApp();
    expect(focused()).toBe(document.body);
    await requests[0].answer();
    expect(focused()).toBe(document.body);
  });

  it.each([
    ["tile", () => tiles()[5]],
    ["lock line", () => lockLine("Blue")],
  ])("keeps its place when a fetched day replaces the %s it was on", async (_, find) => {
    await openOnToday();
    await press(day("Yesterday"));
    const before = find();
    before.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await requests[1].answer();
    expect(board()).toEqual(wordsFor(YESTERDAY));
    expect(before.isConnected).toBe(false);
    expect(focused()).toBe(find());
    // The page may be scrolled, and the player didn't ask for it to move.
    expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  });

  it.each([
    ["the day pressed", () => day("Yesterday")],
    ["another day", () => day("Today")],
    ["More", more],
  ])("stays on %s when a fetched day lands", async (_, find) => {
    await openOnToday();
    await press(day("Yesterday"));
    const control = find();
    control.focus();
    await requests[1].answer();
    expect(focused()).toBe(control);
  });

  it.each([
    ["who came back to the tab", () => returnOn(TOMORROW)],
    ["who pressed it", () => (setClock(TOMORROW), press(day("Mon")))],
  ])("goes to the day now in its place, for a player %s, when midnight takes the one it was on", async (_, midnight) => {
    await openOnToday();
    day("Mon").focus();
    await midnight();
    expect(focused()).toBe(day("Tue"));
    expect(datesAsked()).toEqual([TODAY]);
  });

  it("stays first in the switcher when the date goes back a day", async () => {
    // A flight east over the date line, Sydney to Los Angeles.
    await openOnToday();
    const wednesday = day("Today");
    wednesday.focus();
    await returnOn(YESTERDAY);
    expect(wednesday.isConnected).toBe(false);
    expect(focused()).toBe(day("Today"));
  });

  it("follows typed words to the day they turn out to belong to", async () => {
    await openApp();
    await requests[0].drop();
    await openManualEntry();
    await loadTyped(wordsFor(YESTERDAY));
    await press(day("Yesterday"));
    day("Custom").focus();
    await requests[1].answer();
    expect(focused()).toBe(day("Yesterday"));
  });

  // Pressed without being focused first, as in Safari, where a click doesn't
  // focus a button. So nothing here has focus to pass on, and each of these has
  // to hand it over for itself (#32).
  it.each([
    ["Retry, once its day lands", async () => {
      await openOnToday();
      await press(day("Yesterday"));
      await requests[1].drop();
      await press(queryRetry());
      await requests[2].answer();
    }],
    ["Dismiss", async () => {
      await openOnToday();
      await press(day("Yesterday"));
      await requests[1].drop();
      await press(screen.getByRole("button", { name: "Dismiss" }));
    }],
    ["Retry with no board", async () => {
      await openApp();
      await requests[0].drop();
      await press(queryRetry());
    }],
    ["Back", async () => {
      await openOnToday();
      await openManualEntry();
      await press(screen.getByRole("button", { name: "Back" }));
    }],
    ["Load Puzzle", async () => {
      await openOnToday();
      await openManualEntry();
      await loadTyped(wordsFor(MONDAY));
    }],
  ])("goes to More from %s, which removes itself", async (_, pressIt) => {
    await pressIt();
    expect(focused()).toBe(more());
  });
});
