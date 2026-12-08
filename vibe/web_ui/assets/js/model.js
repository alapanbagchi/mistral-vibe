// @ts-check
/** The client's state shapes and its bounds ([ADR 0024]).
 *
 * No DOM and no socket here: every function is a pure transform of values, so
 * `selftest.js` can exercise it in the page without a transport. */

/** @typedef {"connecting"|"ready"|"reconnecting"|"refused"|"closed"} ConnectionStatus */

/**
 * @typedef {object} Connection
 * @property {ConnectionStatus} status
 * @property {number} generation
 * @property {string|null} detail
 * @property {number} attempt
 */

/**
 * @typedef {object} SessionModel
 * @property {any|null} state the published `PublicSessionState`, or null
 * @property {number} watermark the snapshot's `event_id`, or the last applied one
 * @property {any[]} entries the retained history window, oldest first
 * @property {boolean} attached
 * @property {string|null} conflict why this session could not attach
 * @property {boolean} resyncNeeded a gap or a failed patch waits for `session/read`
 * @property {number} touchedAt the clock value of the last view of this session
 * @property {any|null} turns the last turns the session published
 * @property {string|null} readOnly why this session can only be read, or null
 */

/**
 * @typedef {object} ModelChoice
 * @property {string} alias
 * @property {string} displayName
 * @property {string[]} levels
 * @property {string|null} defaultLevel
 * @property {any|null} missingApiKey
 */

/**
 * @typedef {object} State
 * @property {Connection} connection
 * @property {Map<string, SessionModel>} sessions
 * @property {any[]} catalogue the `session/list` page
 * @property {string|null} rootSessionId
 * @property {ModelChoice[]} models what the host offers
 * @property {{modelAlias: string|null, effort: string|null}} selection
 * @property {any|null} callback the open callback the dialog shows
 * @property {string} draft the composer's text, kept across a reconnect
 * @property {string|null} notice a transient line above the transcript
 * @property {number} clock a monotonic view counter, so nothing here reads a clock
 */

/** Bounds, and what overflowing one does. */
export const LIMITS = Object.freeze({
  /** Session models kept in memory: beyond it, the least recently viewed idle
   * one is dropped. The attached session is never dropped. */
  retainedSessions: 8,
  /** History entries kept per session: older ones come back from
   * `session/history/list`. */
  retainedEntries: 400,
  /** Entries rendered before the oldest are dropped from the DOM; scrolling to
   * them pages them back in. */
  renderedEntries: 200,
  /** Turns kept per session for status and retry affordances. */
  retainedTurns: 20,
  /** Milliseconds a replayed notice stays. */
  noticeMs: 9000,
});

/** @returns {State} */
export function createState() {
  return {
    connection: { status: "connecting", generation: 0, detail: null, attempt: 0 },
    sessions: new Map(),
    catalogue: [],
    models: [],
    selection: { modelAlias: null, effort: null },
    rootSessionId: null,
    callback: null,
    draft: "",
    notice: null,
    clock: 0,
  };
}

/**
 * A session's model, or an empty one.
 * @param {string} id
 * @returns {SessionModel}
 */
export function createSession(id) {
  return {
    state: null,
    watermark: 0,
    entries: [],
    attached: false,
    conflict: null,
    resyncNeeded: false,
    touchedAt: 0,
    turns: null,
    readOnly: null,
  };
}

/**
 * Keep the newest `LIMITS.retainedEntries` entries.
 * @param {any[]} entries
 * @returns {any[]}
 */
export function trimEntries(entries) {
  return entries.length > LIMITS.retainedEntries
    ? entries.slice(entries.length - LIMITS.retainedEntries)
    : entries;
}

/**
 * Apply `update` to one session, creating it on first use.
 * @param {State} state
 * @param {string} id
 * @param {(model: SessionModel) => SessionModel} update
 * @returns {State}
 */
export function withSession(state, id, update) {
  const current = state.sessions.get(id) ?? createSession(id);
  const next = update({ ...current, touchedAt: state.clock });
  const sessions = new Map(state.sessions);
  sessions.set(id, next);
  return evict({ ...state, sessions, clock: state.clock + 1 });
}

/**
 * Drop the least recently viewed idle session beyond the cap.
 *
 * A running, blocked or awaiting session is never dropped: losing one would
 * lose the only local record of a turn the user is watching.
 * @param {State} state
 * @returns {State}
 */
export function evict(state) {
  if (state.sessions.size <= LIMITS.retainedSessions) return state;
  const candidates = [...state.sessions.entries()]
    .filter(([id, model]) => id !== state.rootSessionId && !model.attached)
    .filter(([, model]) => !isLive(model))
    .sort((a, b) => a[1].touchedAt - b[1].touchedAt);
  if (candidates.length === 0) return state;
  const sessions = new Map(state.sessions);
  for (const [id] of candidates.slice(0, state.sessions.size - LIMITS.retainedSessions)) {
    sessions.delete(id);
  }
  return { ...state, sessions };
}

/**
 * Whether a session is doing something the user is waiting on.
 * @param {SessionModel|null|undefined} model
 * @returns {boolean}
 */
export function isLive(model) {
  const status = model?.state?.session?.status?.type;
  return status === "running" || status === "blocked" || status === "failed";
}

/**
 * The title the catalogue or the session publishes, or its id.
 * @param {SessionModel|undefined} model
 * @param {string} id
 * @returns {string}
 */
export function sessionTitle(model, id) {
  return model?.state?.session?.title ?? `Session ${id.slice(0, 8)}`;
}
