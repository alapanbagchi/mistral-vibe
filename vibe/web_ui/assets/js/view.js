// @ts-check
/** The DOM of one state ([ADR 0024]).
 *
 * One pass per state change: new entry ids get a node, changed ids are refilled
 * in place, and ids that left the window lose theirs. A view never sees the
 * transport, and nothing here decides anything the reducer could have. */

import { renderDialog } from "./dialog.js";
import { createComposer } from "./composer.js";
import { createEntryNode, fillEntry } from "./entries/index.js";
import { LIMITS, sessionTitle } from "./model.js";

/**
 * @param {object} options
 * @param {Document} options.document
 * @param {ReturnType<typeof import("./slots.js").createSlots>} options.slots
 * @param {Record<string, (...args: any[]) => void>} options.actions
 */
export function createView({ document, slots, actions }) {
  /** @type {Map<string, HTMLElement>} */
  const entryNodes = new Map();
  const composer = createComposer({ document, slots, actions });

  /** @param {import("./model.js").State} state */
  function render(state) {
    slots.show(true);
    renderHeader(state);
    renderNotice(state);
    renderSidebar(state);
    renderTranscript(state);
    composer.render(state);
    renderDialog({ document, host: slots.get("dialog"), callback: state.callback, actions });
  }

  /** @param {import("./model.js").State} state */
  function renderHeader(state) {
    const title = document.createElement("h1");
    title.className = "header-title";
    const model = currentSession(state);
    const listed = state.catalogue.find((row) => row.id === state.rootSessionId);
    title.textContent = state.rootSessionId
      ? model?.state?.session?.title ??
        (typeof listed?.title === "string" && listed.title !== ""
          ? listed.title
          : sessionTitle(model, state.rootSessionId))
      : "Mistral Vibe";
    const status = document.createElement("p");
    status.className = "status";
    status.dataset.status = state.connection.status;
    status.textContent = statusText(state.connection);
    slots.get("header").replaceChildren(title, status);
  }

  /** @param {import("./model.js").State} state */
  function renderNotice(state) {
    const notice = slots.get("notice");
    const model = currentSession(state);
    notice.textContent = model?.conflict ?? state.notice ?? "";
  }

  /** @param {import("./model.js").State} state */
  function renderSidebar(state) {
    const fragment = document.createDocumentFragment();
    for (const session of state.catalogue) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "sidebar-item";
      button.dataset.sessionId = session.id;
      button.dataset.busy = String(session.status?.type === "running");
      button.textContent = session.title ?? `Session ${String(session.id).slice(0, 8)}`;
      button.title = String(session.preview ?? "");
      if (session.id === state.rootSessionId) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => actions.open(session.id));
      fragment.append(button);
    }
    if (state.connection.status === "ready") {
      const fresh = document.createElement("button");
      fresh.type = "button";
      fresh.className = "sidebar-item sidebar-new";
      fresh.dataset.action = "new";
      fresh.textContent = "+ New";
      fresh.addEventListener("click", () => actions.create());
      fragment.prepend(fresh);
    }
    if (fragment.childElementCount === 0) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent =
        state.connection.status === "ready" ? "No sessions yet." : "Connecting…";
      fragment.append(empty);
    }
    slots.get("sidebar").replaceChildren(fragment);
  }

  /** @param {import("./model.js").State} state */
  function renderTranscript(state) {
    const host = slots.get("transcript");
    const model = currentSession(state);
    if (!model) {
      for (const node of entryNodes.values()) node.remove();
      entryNodes.clear();
      host.replaceChildren(message(state.connection.status === "ready"
        ? "Pick a session above, or type a message to start one."
        : "Waiting for the host."));
      return;
    }
    let banner = host.querySelector('[data-role="readonly"]');
    if (model.readOnly) {
      if (!(banner instanceof HTMLElement)) {
        banner = document.createElement("p");
        banner.className = "transcript-note readonly";
        banner.dataset.role = "readonly";
      }
      const refresh = document.createElement("button");
      refresh.type = "button";
      refresh.textContent = "Refresh";
      refresh.addEventListener("click", () => actions.open(String(state.rootSessionId)));
      banner.replaceChildren(
        document.createTextNode(`Read-only: ${model.readOnly} `),
        refresh,
      );
    } else if (banner !== null) {
      banner.remove();
      banner = null;
    }
    if (model.conflict) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Try again";
      retry.addEventListener("click", () =>
        actions.open(String(state.rootSessionId)),
      );
      for (const node of entryNodes.values()) node.remove();
      entryNodes.clear();
      const block = document.createElement("div");
      block.className = "entry entry-notice";
      block.dataset.level = "error";
      block.append(message(model.conflict), retry);
      host.replaceChildren(block);
      return;
    }
    const wanted = model.entries.slice(-LIMITS.renderedEntries);
    const wantedIds = new Set(wanted.map((entry) => entry.id));
    for (const [id, node] of entryNodes) {
      if (!wantedIds.has(id)) {
        node.remove();
        entryNodes.delete(id);
      }
    }
    for (const placeholder of [...host.querySelectorAll(":scope > .muted")]) {
      placeholder.remove();
    }
    if (wanted.length === 0 && entryNodes.size === 0) {
      const note = message(
        model.readOnly
          ? "This session has no messages yet."
          : model.state === null
            ? "Reading this session…"
            : "This session has no messages yet. Type below to start it.",
      );
      if (banner instanceof HTMLElement) host.replaceChildren(banner, note);
      else host.replaceChildren(note);
    } else if (banner instanceof HTMLElement) {
      host.prepend(banner);
    }
    const atBottom =
      host.scrollTop + host.clientHeight >= host.scrollHeight - 48;
    for (const entry of wanted) {
      let node = entryNodes.get(entry.id);
      if (!node) {
        node = createEntryNode(document, entry);
        fillEntry(node, entry);
        node.dataset.updatedAt = String(entry.updatedAt ?? "");
        entryNodes.set(entry.id, node);
        host.append(node);
      } else if (node.dataset.updatedAt !== String(entry.updatedAt ?? "")) {
        fillEntry(node, entry);
        node.dataset.updatedAt = String(entry.updatedAt ?? "");
      }
    }
    if (atBottom) host.scrollTop = host.scrollHeight;
  }

  /**
   * @param {import("./model.js").State} state
   * @param {ReturnType<typeof buildComposer>} parts
   */
  function renderComposer(state, parts) {
    const live = isLive(currentSession(state));
    if (parts.input.value !== state.draft && document.activeElement !== parts.input) {
      parts.input.value = state.draft;
    }
    const connected = state.connection.status === "ready";
    parts.input.disabled = !connected;
    parts.send.disabled = !connected || parts.input.value.trim() === "";
    parts.send.textContent = live ? "Steer" : "Send";
    parts.stop.hidden = !live;
    parts.stop.disabled = !connected;
  }

    /** @param {import("./model.js").State} state */
  function currentSession(state) {
    return state.rootSessionId === null
      ? null
      : state.sessions.get(state.rootSessionId) ?? null;
  }

  return { render };
}

/**
 * A quiet line inside the transcript.
 * @param {string} text
 * @returns {HTMLElement}
 */
function message(text) {
  const paragraph = document.createElement("p");
  paragraph.className = "muted transcript-note";
  paragraph.textContent = text;
  return paragraph;
}

/**
 * @param {import("./model.js").Connection} connection
 * @returns {string}
 */
function statusText(connection) {
  switch (connection.status) {
    case "ready":
      return "Connected";
    case "connecting":
      return "Connecting…";
    case "reconnecting":
      return connection.attempt > 0
        ? `Reconnecting (${connection.attempt})…`
        : "Reconnecting…";
    case "refused":
      return "This host refused the token";
    case "closed":
      return "Disconnected";
    default:
      return connection.status;
  }
}
