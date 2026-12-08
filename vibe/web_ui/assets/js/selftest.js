// @ts-check
/** The reducer and the connection helpers, asserted in the page.
 *
 * No JavaScript test runner exists here, because the repository has no Node
 * toolchain (ADR 0024): `/?selftest=1` runs these against the real modules. */

import { closeOutcome, nextDelay } from "./connection.js";
import { PatchError, applyPatch } from "./jsonPatch.js";
import { LIMITS, createState } from "./model.js";
import { reduce } from "./reducer.js";

/** @param {number} eventId @param {any[]} [history] */
function snapshot(eventId, history = []) {
  return { eventId, history, turns: [], session: { id: "s1", title: "Original" } };
}

/** @param {number} eventId */
function opened(eventId) {
  return reduce(createState(), {
    type: "session/snapshot",
    sessionId: "s1",
    state: snapshot(eventId),
  });
}

/** @returns {import("./model.js").SessionModel|undefined} */
function model(state) {
  return state.sessions.get("s1");
}

/**
 * @param {string} name
 * @param {() => void} body
 * @param {(name: string, ok: boolean, detail?: string) => void} record
 */
function check(name, body, record) {
  try {
    body();
    record(name, true);
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
  }
}

/** @param {unknown} actual @param {unknown} expected @param {string} what */
function equal(actual, expected, what) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`${what}: expected ${right}, got ${left}`);
}

/** @param {boolean} condition @param {string} what */
function assert(condition, what) {
  if (!condition) throw new Error(what);
}

/** @param {Document} document */
export async function runSelftest(document) {
  const results = { passed: 0, failed: 0, cases: /** @type {string[]} */ ([]) };
  /** @param {string} name @param {boolean} ok @param {string} [detail] */
  const record = (name, ok, detail = "") => {
    if (ok) results.passed += 1;
    else results.failed += 1;
    results.cases.push(`${ok ? "ok" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
  };

  check(
    "snapshot adopts its watermark",
    () => {
      equal(model(opened(5))?.watermark, 5, "watermark");
    },
    record,
  );

  check(
    "an event at the watermark is ignored",
    () => {
      const state = opened(5);
      const next = reduce(state, {
        type: "history/added",
        sessionId: "s1",
        eventId: 5,
        entry: { id: "e1", type: "notice", updatedAt: 1 },
      });
      assert(next === state, "the state must not change");
    },
    record,
  );

  check("the next event is applied",
    () => {
      const next = reduce(opened(5), {
        type: "history/added",
        sessionId: "s1",
        eventId: 6,
        entry: { id: "e1", type: "notice", updatedAt: 1 },
      });
      equal(model(next)?.watermark, 6, "watermark");
      equal(model(next)?.entries.length, 1, "entries");
    },
    record,
  );

  check(
    "a gap asks for a resync and applies nothing",
    () => {
      const next = reduce(opened(5), {
        type: "history/added",
        sessionId: "s1",
        eventId: 9,
        entry: { id: "e1", type: "notice", updatedAt: 1 },
      });
      equal(model(next)?.resyncNeeded, true, "resyncNeeded");
      equal(model(next)?.entries.length, 0, "entries");
      equal(model(next)?.watermark, 5, "watermark");
    },
    record,
  );

  check(
    "a patch of an entry that is not here asks for a resync",
    () => {
      const next = reduce(opened(5), {
        type: "history/updated",
        sessionId: "s1",
        eventId: 6,
        entryId: "gone",
        patch: [{ op: "replace", path: "/text", value: "x" }],
      });
      equal(model(next)?.resyncNeeded, true, "resyncNeeded");
    },
    record,
  );

  check(
    "session/updated patches the published session",
    () => {
      const next = reduce(opened(5), {
        type: "session/updated",
        sessionId: "s1",
        eventId: 6,
        patch: [{ op: "replace", path: "/title", value: "Renamed" }],
      });
      equal(next.sessions.get("s1")?.state.session.title, "Renamed", "title");
    },
    record,
  );

  check(
    "a failed test op asks for a resync instead of throwing",
    () => {
      const next = reduce(opened(5), {
        type: "session/updated",
        sessionId: "s1",
        eventId: 6,
        patch: [{ op: "test", path: "/title", value: "other" }],
      });
      equal(model(next)?.resyncNeeded, true, "resyncNeeded");
    },
    record,
  );

  check(
    "json patch add, append, remove and test",
    () => {
      const patched = applyPatch(
        { items: [1], nested: { a: 1 } },
        [
          { op: "append", path: "/items", value: 2 },
          { op: "add", path: "/nested/b", value: 2 },
          { op: "remove", path: "/nested/a" },
          { op: "test", path: "/items/0", value: 1 },
        ],
      );
      equal(patched, { items: [1, 2], nested: { b: 2 } }, "patched");
    },
    record,
  );

  check(
    "a failing patch carries a PatchError",
    () => {
      let thrown = null;
      try {
        applyPatch({ a: 1 }, [{ op: "replace", path: "/b", value: 2 }]);
      } catch (error) {
        thrown = error;
      }
      assert(thrown instanceof PatchError, "expected PatchError");
    },
    record,
  );

  check(
    "a snapshot replaces the window, even backwards",
    () => {
      const before = reduce(opened(50), {
        type: "history/added",
        sessionId: "s1",
        eventId: 51,
        entry: { id: "old", type: "notice", updatedAt: 1 },
      });
      const after = reduce(before, {
        type: "session/snapshot",
        sessionId: "s1",
        state: snapshot(3, [{ id: "fresh", type: "notice", updatedAt: 2 }]),
      });
      equal(model(after)?.entries.map((entry) => entry.id), ["fresh"], "entries");
      equal(model(after)?.watermark, 3, "watermark");
    },
    record,
  );

  check(
    "the draft survives a replacement snapshot",
    () => {
      const drafted = reduce(opened(5), { type: "composer/draft", text: "half typed" });
      const after = reduce(drafted, {
        type: "session/snapshot",
        sessionId: "s1",
        state: snapshot(9),
      });
      equal(after.draft, "half typed", "draft");
    },
    record,
  );

  check(
    "release forgets the session and the dialog it owned",
    () => {
      const withCallback = reduce(opened(5), {
        type: "callback/opened",
        callback: { callbackId: "c1", sessionId: "s1" },
      });
      const after = reduce(withCallback, { type: "session/released", sessionId: "s1" });
      equal(after.sessions.size, 0, "sessions");
      equal(after.callback, null, "callback");
      equal(after.rootSessionId, null, "root");
    },
    record,
  );

  check(
    "retention never evicts the attached session",
    () => {
      let state = opened(1);
      state = reduce(state, { type: "session/attached", sessionId: "s1" });
      for (let index = 0; index < LIMITS.retainedSessions + 4; index += 1) {
        state = reduce(state, { type: "session/touched", sessionId: `extra-${index}` });
      }
      assert(state.sessions.has("s1"), "the attached session must stay");
      assert(
        state.sessions.size <= LIMITS.retainedSessions + 1,
        `kept ${state.sessions.size} sessions`,
      );
    },
    record,
  );

  check(
    "backoff grows and stays inside its band",
    () => {
      const low = nextDelay(0, () => 0);
      const high = nextDelay(0, () => 1);
      assert(low >= 250 && high <= 500, `first wait ${low}..${high}`);
      assert(nextDelay(20, () => 1) <= 10_000, "the cap must hold");
    },
    record,
  );

  check(
    "a refused close never retries, anything else does",
    () => {
      equal(closeOutcome(1008), "refused", "1008");
      equal(closeOutcome(1006), "reconnecting", "1006");
    },
    record,
  );

  report(document, results);
  return results;
}

/**
 * @param {Document} document
 * @param {{passed: number, failed: number, cases: string[]}} results
 */
function report(document, results) {
  const summary = `${results.passed} passed, ${results.failed} failed`;
  document.title = `selftest: ${summary}`;
  const pre = document.createElement("pre");
  pre.id = "selftest";
  pre.textContent = [`selftest: ${summary}`, "", ...results.cases].join("\n");
  document.body.replaceChildren(pre);
  /** @type {any} */ (window).__vibeSelftest = results;
  console.log(pre.textContent);
}
