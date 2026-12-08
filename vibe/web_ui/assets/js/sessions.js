// @ts-check
/** Session operations: open, read, start, send, stop, answer ([ADR 0024]).
 *
 * Opening is two steps, because a session can be live in another process: the
 * attach refuses, and the read answers. A session that refuses to attach is
 * therefore shown read-only rather than as an error, and anything that would
 * mutate it is refused here rather than sent to a channel that cannot carry it. */

import { METHODS } from "./protocol.js";
import { publishedOf } from "./support.js";

const HISTORY_LIMIT = 200;
const TURNS_LIMIT = 20;

/**
 * @param {object} input
 * @param {import("./connection.js").Connection} input.connection
 * @param {() => import("./model.js").State} input.getState
 * @param {(action: any) => void} input.dispatch
 * @param {() => Promise<void>} input.refreshCatalogue
 */
export function createSessionOperations({ connection, getState, dispatch, refreshCatalogue }) {
  /** A history page a resume did not carry. @param {string} sessionId */
  async function readHistory(sessionId) {
    try {
      const response = await connection.call(METHODS.sessionRead, {
        sessionId,
        history: { limit: HISTORY_LIMIT },
        turns: { limit: TURNS_LIMIT },
      });
      dispatch({ type: "session/opened", sessionId, response });
      return true;
    } catch (error) {
      dispatch({ type: "notice", text: messageOf(error) });
      return false;
    }
  }

  /**
   * Show a session: attach to it, or read what it published when it is taken.
   * @param {string} sessionId
   */
  async function open(sessionId) {
    dispatch({ type: "session/touched", sessionId });
    const previous = getState().rootSessionId;
    if (previous !== null && previous !== sessionId) {
      void connection
        .call(METHODS.sessionView, { sessionId: previous, viewing: false })
        .catch(() => undefined);
    }
    try {
      const response = await connection.call(METHODS.sessionResume, {
        sessionId,
        viewing: true,
        historyLimit: HISTORY_LIMIT,
      });
      dispatch({ type: "session/opened", sessionId, response });
      if ((publishedOf(response)?.history?.length ?? 0) === 0) {
        await readHistory(sessionId);
      }
      void connection
        .call(METHODS.sessionMarkAsSeen, { sessionId })
        .catch(() => undefined);
      return;
    } catch (error) {
      const reason = messageOf(error);
      const read = await readOnly(sessionId, reason);
      if (!read) dispatch({ type: "session/conflict", sessionId, message: reason });
    }
  }

  /**
   * Read a session another client holds, and say why it cannot be steered.
   * @param {string} sessionId
   * @param {string} reason
   */
  async function readOnly(sessionId, reason) {
    try {
      const response = await connection.call(METHODS.sessionRead, {
        sessionId,
        history: { limit: HISTORY_LIMIT },
        turns: { limit: TURNS_LIMIT },
      });
      if (!publishedOf(response)) return false;
      dispatch({ type: "session/readOnly", sessionId, response, reason });
      return true;
    } catch {
      return false;
    }
  }

  /** Start a session here, with the model and effort the person picked. */
  async function create() {
    const { selection } = getState();
    try {
      const response = await connection.call(METHODS.sessionStart, {
        title: null,
        historyLimit: HISTORY_LIMIT,
        model: selection.modelAlias,
        reasoningEffort: selection.effort,
        sessionOnly: true,
      });
      const sessionId = publishedOf(response)?.session?.id;
      if (typeof sessionId !== "string") {
        dispatch({ type: "notice", text: "The host did not open a session." });
        return null;
      }
      dispatch({ type: "session/opened", sessionId, response });
      // Say it is on screen, or an idle session is released from under us.
      void connection
        .call(METHODS.sessionView, { sessionId, viewing: true })
        .catch(() => undefined);
      await refreshCatalogue();
      return sessionId;
    } catch (error) {
      dispatch({ type: "notice", text: messageOf(error) });
      return null;
    }
  }

  /** @param {string} text */
  async function send(text) {
    if (text.trim() === "") return;
    // With nothing open, the first message opens a session: doing nothing there
    // reads as a broken button.
    let sessionId = getState().rootSessionId ?? (await create());
    if (sessionId === null) return;
    const model = getState().sessions.get(sessionId);
    if (model?.readOnly || model?.conflict) {
      await open(sessionId);
      const retried = getState().sessions.get(sessionId);
      if (!retried || retried.readOnly || retried.conflict) {
        dispatch({
          type: "notice",
          text: "This session is open in another process, so it cannot be driven from here.",
        });
        return;
      }
      sessionId = getState().rootSessionId ?? sessionId;
    }
    dispatch({ type: "composer/draft", text: "" });
    const running =
      getState().sessions.get(sessionId)?.state?.session?.status?.type === "running";
    try {
      await connection.call(running ? METHODS.turnSteer : METHODS.turnStart, {
        sessionId,
        message: [{ type: "text", text }],
      });
    } catch (error) {
      dispatch({ type: "composer/draft", text });
      dispatch({ type: "notice", text: messageOf(error) });
    }
  }

  async function stop() {
    const state = getState();
    const sessionId = state.rootSessionId;
    const turns = sessionId === null ? [] : state.sessions.get(sessionId)?.turns ?? [];
    const active = turns[turns.length - 1];
    if (sessionId === null || !active) return;
    try {
      await connection.call(METHODS.turnInterrupt, {
        sessionId,
        expectedTurnId: active.id,
      });
    } catch (error) {
      dispatch({ type: "notice", text: messageOf(error) });
    }
  }

  /** @param {string} choice */
  async function decide(choice) {
    const callback = getState().callback;
    if (!callback) return;
    try {
      await connection.call(METHODS.callbackResult, {
        sessionId: callback.sessionId,
        result: {
          callbackId: callback.callbackId,
          output: { type: "approval", decision: { type: choice } },
        },
      });
      dispatch({ type: "callback/closed", callbackId: callback.callbackId });
    } catch (error) {
      dispatch({ type: "notice", text: messageOf(error) });
    }
  }

  /** @param {string} question @param {string} answer */
  async function answer(question, answer_) {
    const callback = getState().callback;
    if (!callback || answer_.trim() === "") return;
    try {
      await connection.call(METHODS.callbackResult, {
        sessionId: callback.sessionId,
        result: {
          callbackId: callback.callbackId,
          output: {
            type: "user_input",
            result: {
              answers: [{ question, answer: answer_.trim(), isOther: false }],
              cancelled: false,
            },
          },
        },
      });
      dispatch({ type: "callback/closed", callbackId: callback.callbackId });
    } catch (error) {
      dispatch({ type: "notice", text: messageOf(error) });
    }
  }

  return { open, create, send, stop, decide, answer, readHistory };
}

/** @param {unknown} error */
function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}
