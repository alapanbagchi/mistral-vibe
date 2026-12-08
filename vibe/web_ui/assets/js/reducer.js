// @ts-check
/** The client's only writer ([ADR 0024]).
 *
 * Every event has exactly one of three outcomes: it advances the watermark by
 * one, it is ignored as already applied, or it asks for a resync. Nothing here
 * touches the DOM or the socket, so `selftest.js` drives it directly. */

import { PatchError, applyPatch } from "./jsonPatch.js";
import { LIMITS, trimEntries, withSession } from "./model.js";

/**
 * @param {import("./model.js").State} state
 * @param {{type: string, [key: string]: any}} action
 * @returns {import("./model.js").State}
 */
export function reduce(state, action) {
  switch (action.type) {
    case "connection/changed":
      return withConnection(state, action.connection);
    case "catalogue/loaded":
      return {
        ...state,
        catalogue: action.sessions,
        clock: state.clock + 1,
      };
    case "session/opened":
    case "session/snapshot":
      return adopt(
        state,
        action.sessionId,
        action.response?.state ?? action.state,
        action.response?.lastEventId ?? action.eventId,
      );
    case "session/touched":
      return withSession(state, action.sessionId, (model) => model);
    case "session/readOnly": {
      const read = adopt(
        state,
        action.sessionId,
        action.response?.state,
        action.response?.lastEventId,
      );
      return withSession(read, action.sessionId, (model) => ({
        ...model,
        attached: false,
        readOnly: action.reason,
        conflict: null,
      }));
    }
    case "models/loaded":
      return {
        ...state,
        models: action.models,
        selection: action.selection ?? state.selection,
        clock: state.clock + 1,
      };
    case "selection/changed":
      return {
        ...state,
        selection: { ...state.selection, ...action.patch },
        clock: state.clock + 1,
      };
    case "session/attached":
      return withSession(state, action.sessionId, (model) => ({
        ...model,
        attached: true,
        conflict: null,
      }));
    case "session/detached":
      return withSession(state, action.sessionId, (model) => ({
        ...model,
        attached: false,
      }));
    case "session/conflict": {
      // Keep it on screen: a session that failed to attach has to say so where
      // the transcript would be, not in a line that scrolls away.
      const next = withSession(state, action.sessionId, (model) => ({
        ...model,
        attached: false,
        conflict: action.message,
      }));
      return { ...next, rootSessionId: action.sessionId, clock: next.clock + 1 };
    }
    case "session/released":
      return forget(state, action.sessionId);
    case "session/updated":
      return applyEvent(state, action.sessionId, action.eventId, (model) =>
        withSessionPatch(model, action.patch),
      );
    case "history/added":
      return applyEvent(state, action.sessionId, action.eventId, (model) =>
        appendEntry(model, action.entry),
      );
    case "history/updated":
      return applyEvent(state, action.sessionId, action.eventId, (model) =>
        updateEntry(model, action.entryId, action.patch),
      );
    case "turn/started":
    case "turn/completed":
      return applyEvent(state, action.sessionId, action.eventId, (model) =>
        upsertTurn(model, action.turn),
      );
    case "queue/updated":
      return applyEvent(state, action.sessionId, action.eventId, (model) => ({
        ...model,
        state: model.state ? { ...model.state, turnQueue: action.queue } : model.state,
      }));
    case "stats/updated":
      return applyEvent(state, action.sessionId, action.eventId, (model) => model);
    case "callback/opened":
      return { ...state, callback: action.callback, clock: state.clock + 1 };
    case "callback/closed":
      return state.callback?.callbackId === action.callbackId
        ? { ...state, callback: null, clock: state.clock + 1 }
        : state;
    case "composer/draft":
      return { ...state, draft: action.text, clock: state.clock + 1 };
    case "notice":
      return { ...state, notice: action.text, clock: state.clock + 1 };
    case "notice/cleared":
      return state.notice === null
        ? state
        : { ...state, notice: null, clock: state.clock + 1 };
    default:
      return state;
  }
}

/**
 * @param {import("./model.js").State} state
 * @param {Partial<import("./model.js").Connection>} patch
 */
function withConnection(state, patch) {
  const connection = { ...state.connection, ...patch };
  const unchanged = Object.keys(patch).every(
    (key) => state.connection[key] === connection[key],
  );
  return unchanged ? state : { ...state, connection, clock: state.clock + 1 };
}

/**
 * Adopt an authoritative snapshot, which replaces the retained window.
 * @param {import("./model.js").State} state
 * @param {string} sessionId
 * @param {any} published
 * @param {number|undefined} watermark
 */
function adopt(state, sessionId, published, watermark) {
  if (!published) return state;
  const next = withSession(state, sessionId, (model) => ({
    ...model,
    state: published,
    watermark:
      typeof watermark === "number" ? watermark : published.eventId ?? model.watermark,
    entries: trimEntries(published.history ?? model.entries),
    attached: true,
    conflict: null,
    readOnly: null,
    resyncNeeded: false,
    turns: published.turns ?? model.turns,
  }));
  return next.rootSessionId === null
    ? { ...next, rootSessionId: sessionId, clock: next.clock + 1 }
    : next;
}

/**
 * The watermark rule: ignore, apply, or resync.
 * @param {import("./model.js").State} state
 * @param {string} sessionId
 * @param {number} eventId
 * @param {(model: import("./model.js").SessionModel) => import("./model.js").SessionModel} change
 */
function applyEvent(state, sessionId, eventId, change) {
  const model = state.sessions.get(sessionId);
  if (!model || typeof eventId !== "number") return state;
  if (eventId <= model.watermark) return state;
  if (eventId > model.watermark + 1) {
    return withSession(state, sessionId, (current) => ({
      ...current,
      resyncNeeded: true,
    }));
  }
  return withSession(state, sessionId, (current) => ({
    ...change(current),
    watermark: eventId,
  }));
}

/**
 * @param {import("./model.js").SessionModel} model
 * @param {any[]} patch
 */
function withSessionPatch(model, patch) {
  if (!model.state?.session) return model;
  try {
    return {
      ...model,
      state: { ...model.state, session: applyPatch(model.state.session, patch) },
    };
  } catch (error) {
    if (error instanceof PatchError) return { ...model, resyncNeeded: true };
    throw error;
  }
}

/**
 * @param {import("./model.js").SessionModel} model
 * @param {any} entry
 */
function appendEntry(model, entry) {
  if (model.entries.some((existing) => existing.id === entry.id)) return model;
  return { ...model, entries: trimEntries([...model.entries, entry]) };
}

/**
 * @param {import("./model.js").SessionModel} model
 * @param {string} entryId
 * @param {any[]} patch
 */
function updateEntry(model, entryId, patch) {
  const at = model.entries.findIndex((entry) => entry.id === entryId);
  if (at < 0) return { ...model, resyncNeeded: true };
  try {
    const entries = [...model.entries];
    entries[at] = applyPatch(entries[at], patch);
    return { ...model, entries };
  } catch (error) {
    if (error instanceof PatchError) return { ...model, resyncNeeded: true };
    throw error;
  }
}

/**
 * @param {import("./model.js").SessionModel} model
 * @param {any} turn
 */
function upsertTurn(model, turn) {
  const turns = [...(model.turns ?? [])];
  const at = turns.findIndex((existing) => existing.id === turn.id);
  if (at < 0) turns.push(turn);
  else turns[at] = turn;
  return {
    ...model,
    turns: turns.slice(Math.max(0, turns.length - LIMITS.retainedTurns)),
  };
}

/**
 * Drop a session the server released, and the dialog it owned.
 * @param {import("./model.js").State} state
 * @param {string} sessionId
 */
function forget(state, sessionId) {
  if (!state.sessions.has(sessionId)) return state;
  const sessions = new Map(state.sessions);
  sessions.delete(sessionId);
  const orphanedCallback = state.callback?.sessionId === sessionId;
  return {
    ...state,
    sessions,
    rootSessionId: state.rootSessionId === sessionId ? null : state.rootSessionId,
    callback: orphanedCallback ? null : state.callback,
    clock: state.clock + 1,
  };
}
