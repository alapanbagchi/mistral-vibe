// @ts-check
/** The composer: the draft, the model and effort it carries, and its buttons. */

import { isLive } from "./model.js";

/**
 * @param {object} input
 * @param {Document} input.document
 * @param {ReturnType<typeof import("./slots.js").createSlots>} input.slots
 * @param {Record<string, (...args: any[]) => void>} input.actions
 */
export function createComposer({ document, slots, actions }) {
  const host = slots.get("composer");
  const model = choice(document, "Model", "model", (value) => actions.model(value));
  const effort = choice(document, "Effort", "effort", (value) => actions.effort(value));

  const settings = document.createElement("div");
  settings.className = "composer-settings";
  settings.append(model.wrapper, effort.wrapper);

  const row = document.createElement("div");
  row.className = "composer-row";
  const text = document.createElement("textarea");
  text.name = "prompt";
  text.rows = 1;
  text.placeholder = "Ask Vibe to do something";
  text.autocomplete = "off";
  text.addEventListener("input", () => actions.draft(text.value));
  text.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    actions.send();
  });
  const send = button(document, "Send", "send", () => actions.send());
  const stop = button(document, "Stop", "stop", () => actions.stop());
  stop.hidden = true;
  row.append(text, send, stop);
  host.replaceChildren(settings, row);

  /** @type {string|null} */
  let modelsKey = null;
  /** @type {string|null} */
  let levelsKey = null;

  /** @param {import("./model.js").State} state */
  function render(state) {
    const shown = current(state);
    const readOnly = Boolean(shown?.readOnly);
    const connected = state.connection.status === "ready";

    const nextModels = state.models.map((entry) => entry.alias).join("|");
    if (nextModels !== modelsKey) {
      modelsKey = nextModels;
      fill(document, model.element, state.models.map((entry) => [entry.alias, entry.displayName]));
    }
    const chosen = state.models.find((entry) => entry.alias === state.selection.modelAlias);
    const levels = chosen?.levels ?? [];
    const nextLevels = levels.join("|");
    if (nextLevels !== levelsKey) {
      levelsKey = nextLevels;
      fill(document, effort.element, levels.map((level) => [level, level]));
    }
    if (state.selection.modelAlias !== null) model.element.value = state.selection.modelAlias;
    if (levels.includes(String(state.selection.effort))) {
      effort.element.value = String(state.selection.effort);
    }

    model.element.disabled = !connected || readOnly || state.models.length === 0;
    effort.element.disabled = !connected || readOnly || levels.length === 0;

    if (text.value !== state.draft && document.activeElement !== text) {
      text.value = state.draft;
    }
    text.disabled = !connected || readOnly;
    text.placeholder = readOnly
      ? "Read-only: this session is open in another process"
      : "Ask Vibe to do something";
    send.disabled = !connected || readOnly || text.value.trim() === "";
    send.textContent = isLive(shown) ? "Steer" : "Send";
    stop.hidden = !isLive(shown) || readOnly;
    stop.disabled = !connected;
  }

  /** @param {import("./model.js").State} state */
  function current(state) {
    return state.rootSessionId === null
      ? null
      : state.sessions.get(state.rootSessionId) ?? null;
  }

  return { render };
}

/**
 * A labelled select.
 * @param {Document} document
 * @param {string} caption
 * @param {string} name
 * @param {(value: string) => void} onChoose
 */
function choice(document, caption, name, onChoose) {
  const wrapper = document.createElement("label");
  wrapper.className = "composer-choice";
  const label = document.createElement("span");
  label.textContent = caption;
  const element = document.createElement("select");
  element.name = name;
  element.addEventListener("change", () => onChoose(element.value));
  wrapper.append(label, element);
  return { wrapper, element };
}

/**
 * @param {Document} document
 * @param {HTMLSelectElement} element
 * @param {[string, string][]} entries
 */
function fill(document, element, entries) {
  const options = entries.length === 0 ? [["", "Default"]] : entries;
  element.replaceChildren(
    ...options.map(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    }),
  );
}

/**
 * @param {Document} document
 * @param {string} label
 * @param {string} action
 * @param {() => void} onClick
 * @returns {HTMLButtonElement}
 */
function button(document, label, action, onClick) {
  const element = document.createElement("button");
  element.type = "button";
  element.dataset.action = action;
  element.textContent = label;
  element.addEventListener("click", onClick);
  return element;
}
