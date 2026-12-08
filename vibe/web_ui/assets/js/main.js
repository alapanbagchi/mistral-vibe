// @ts-check
/** The loop: the socket and the input become actions, and one state comes out
 * ([ADR 0024]). Only this module knows both a transport and a view. */

import { applySelection, loadModels } from "./config.js";
import { Connection } from "./connection.js";
import { createState } from "./model.js";
import { toAction } from "./notifications.js";
import { METHODS, NOTIFICATIONS } from "./protocol.js";
import { reduce } from "./reducer.js";
import { createSessionOperations } from "./sessions.js";
import { createSlots } from "./slots.js";
import { messageOf, socketUrl, version } from "./support.js";
import { createView } from "./view.js";

const CAPABILITIES = Object.freeze({
  callbackKinds: ["approval", "user_input"],
  sessionStates: true,
  idleSessionRelease: true,
});

const CATALOGUE_LIMIT = 50;

async function main() {
  const query = new URLSearchParams(window.location.search);
  if (query.get("selftest") === "1") {
    const { runSelftest } = await import("./selftest.js");
    await runSelftest(document);
    return;
  }
  const shell = document.getElementById("app");
  if (!(shell instanceof HTMLElement)) throw new Error("the shell has no #app");
  const slots = createSlots(shell);
  let state = createState();
  let frame = 0;
  let reconciling = false;
  let servedGeneration = 0;
  let modelsLoaded = false;

  /** The view keeps this object; its entries are filled once they exist. */
  const actions = {};
  const view = createView({ document, slots, actions });

  const connection = new Connection({
    url: socketUrl(window.document),
    client: { name: "vibe-web", version: version(), title: "Mistral Vibe web" },
    capabilities: CAPABILITIES,
    onNotification,
    onStatus: (status) => {
      dispatch({ type: "connection/changed", connection: status });
      if (status.status !== "ready") return;
      // A new connection is a new channel holding no session: attach again.
      const root = state.rootSessionId;
      const reattaching = root !== null && status.generation !== servedGeneration;
      servedGeneration = status.generation ?? servedGeneration;
      if (reattaching && root !== null) void operations.open(root);
      else void refreshCatalogue();
      if (!modelsLoaded) {
        modelsLoaded = true;
        void loadModels(connection, dispatch);
      }
    },
  });

  const operations = createSessionOperations({
    connection,
    getState: () => state,
    dispatch,
    refreshCatalogue,
  });

  Object.assign(actions, {
    open: (sessionId) => void operations.open(String(sessionId)),
    create: () => void operations.create(),
    draft: (text) => dispatch({ type: "composer/draft", text: String(text) }),
    send: () => void operations.send(state.draft),
    stop: () => void operations.stop(),
    decide: (choice) => void operations.decide(String(choice)),
    answer: (question, answer) =>
      void operations.answer(String(question), String(answer)),
    model: (alias) =>
      void applySelection({
        connection,
        state,
        dispatch,
        patch: { modelAlias: String(alias) },
      }),
    effort: (level) =>
      void applySelection({
        connection,
        state,
        dispatch,
        patch: { effort: String(level) },
      }),
  });

  // First paint is synchronous: the shell shows while the socket opens.
  view.render(state);
  connection.start();

  /** @param {{type: string, [key: string]: any}} action */
  function dispatch(action) {
    const next = reduce(state, action);
    if (next === state) return;
    state = next;
    schedule();
    void reconcile();
  }

  function schedule() {
    if (frame !== 0) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      view.render(state);
    });
  }

  /** Repair every session a watermark gap asked for. */
  async function reconcile() {
    if (reconciling) return;
    const wanted = [...state.sessions].filter(([, model]) => model.resyncNeeded);
    if (wanted.length === 0) return;
    reconciling = true;
    try {
      for (const [sessionId] of wanted) {
        try {
          const response = await connection.call(METHODS.sessionRead, {
            sessionId,
            history: { limit: 200 },
            turns: { limit: 20 },
          });
          dispatch({ type: "session/snapshot", sessionId, response });
        } catch (error) {
          dispatch({ type: "notice", text: messageOf(error) });
        }
      }
    } finally {
      reconciling = false;
    }
  }

  async function refreshCatalogue() {
    try {
      const page = await connection.call(METHODS.sessionList, {
        limit: CATALOGUE_LIMIT,
      });
      dispatch({ type: "catalogue/loaded", sessions: page.items ?? [] });
    } catch (error) {
      dispatch({ type: "notice", text: messageOf(error) });
    }
  }

  /** @param {{method: string, params: any}} message */
  function onNotification({ method, params }) {
    const action = toAction(method, params);
    if (action !== null) {
      dispatch(action);
      return;
    }
    if (method === NOTIFICATIONS.sessionStatesChanged) void refreshCatalogue();
  }
}

void main();
