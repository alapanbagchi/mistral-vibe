// @ts-check
/** A protocol notification, as the action the reducer takes ([ADR 0024]).
 *
 * The mapping is a pure table so `main.js` only has to dispatch what it
 * returns, and an unknown notification is dropped rather than guessed at. */

import { NOTIFICATIONS } from "./protocol.js";

/**
 * @param {string} method
 * @param {any} params
 * @returns {{type: string, [key: string]: any}|null}
 */
export function toAction(method, params) {
  switch (method) {
    case NOTIFICATIONS.sessionSnapshot:
    case NOTIFICATIONS.sessionCompacted:
    case NOTIFICATIONS.sessionContextCleared:
      return params?.state
        ? {
            type: "session/snapshot",
            sessionId: params.sessionId,
            state: params.state,
            eventId: params.eventId,
          }
        : null;
    case NOTIFICATIONS.sessionUpdated:
      return {
        type: "session/updated",
        sessionId: params.sessionId,
        eventId: params.eventId,
        patch: params.patch,
      };
    case NOTIFICATIONS.historyEntryAdded:
      return {
        type: "history/added",
        sessionId: params.sessionId,
        eventId: params.eventId,
        entry: params.entry,
      };
    case NOTIFICATIONS.historyEntryUpdated:
      return {
        type: "history/updated",
        sessionId: params.sessionId,
        eventId: params.eventId,
        entryId: params.entryId,
        patch: params.patch,
      };
    case NOTIFICATIONS.turnStarted:
      return {
        type: "turn/started",
        sessionId: params.sessionId,
        eventId: params.eventId,
        turn: params.turn,
      };
    case NOTIFICATIONS.turnCompleted:
      return {
        type: "turn/completed",
        sessionId: params.sessionId,
        eventId: params.eventId,
        turn: params.turn,
      };
    case NOTIFICATIONS.turnQueueUpdated:
      return {
        type: "queue/updated",
        sessionId: params.sessionId,
        eventId: params.eventId,
        queue: params.queue,
      };
    case NOTIFICATIONS.callbackCall:
      return { type: "callback/opened", callback: params.callback };
    case NOTIFICATIONS.sessionReleased:
      return { type: "session/released", sessionId: params.sessionId };
    default:
      return null;
  }
}
