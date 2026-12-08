// @ts-check
/** One renderer per history entry kind ([ADR 0024]).
 *
 * A kind is a `<template>` in `index.html` plus the filler below. Model text
 * reaches the DOM through `textContent` only, and a kind with no filler keeps
 * the generic shape instead of failing: the server may add one before this
 * client knows it. */

/**
 * @typedef {object} EntryRenderer
 * @property {(node: HTMLElement, entry: any) => void} fill
 */

/** @type {Record<string, EntryRenderer>} */
export const RENDERERS = {
  message: { fill: fillMessage },
  reasoning: { fill: fillReasoning },
  effect: { fill: fillEffect },
  callback: { fill: fillCallback },
  checkpoint: { fill: fillCheckpoint },
  notice: { fill: fillNotice },
  agent_result: { fill: fillAgentResult },
};

/**
 * The node for one entry, cloned from its kind's template.
 * @param {Document} document
 * @param {any} entry
 * @returns {HTMLElement}
 */
export function createEntryNode(document, entry) {
  const template = document.getElementById(`entry-${entry.type}`);
  // A clone, never the template's own child: taking that one empties the
  // template, and the second entry of the kind falls back to the generic shape.
  const article = template instanceof HTMLTemplateElement
    ? template.content.firstElementChild?.cloneNode(true)
    : null;
  if (article instanceof HTMLElement) {
    article.dataset.entryId = entry.id;
    return article;
  }
  const fallback = document.createElement("article");
  fallback.className = "entry entry-notice";
  fallback.dataset.entryId = entry.id;
  const text = document.createElement("div");
  text.className = "entry-text";
  text.dataset.field = "text";
  fallback.append(text);
  return fallback;
}

/**
 * Fill the fields of an entry's node, in place.
 * @param {HTMLElement} node
 * @param {any} entry
 */
export function fillEntry(node, entry) {
  node.dataset.entryId = entry.id;
  node.dataset.level = entry.level ?? "";
  node.dataset.role = entry.role ?? "";
  const renderer = RENDERERS[entry.type];
  if (renderer) renderer.fill(node, entry);
  else field(node, "text").textContent = textOf(entry.content);
}

/**
 * @param {HTMLElement} node
 * @param {string} name
 * @returns {HTMLElement}
 */
function field(node, name) {
  const found = node.querySelector(`[data-field="${name}"]`);
  if (found instanceof HTMLElement) return found;
  const created = document.createElement("div");
  created.dataset.field = name;
  node.append(created);
  return created;
}

/**
 * The text of an entry's content blocks.
 * @param {any} content
 * @returns {string}
 */
export function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block?.type === "text") return String(block.text ?? "");
      if (block?.type === "image") return "[image]";
      if (block?.type === "resource") return `[${String(block.name ?? "resource")}]`;
      return "";
    })
    .filter((part) => part !== "")
    .join("\n");
}

/** @param {HTMLElement} node @param {any} entry */
function fillMessage(node, entry) {
  field(node, "role").textContent = entry.role === "user" ? "You" : entry.role;
  field(node, "text").textContent =
    textOf(entry.content) || textOf(entry.userDisplayContent);
}

/** @param {HTMLElement} node @param {any} entry */
function fillReasoning(node, entry) {
  field(node, "text").textContent = String(entry.text ?? "");
}

/** @param {HTMLElement} node @param {any} entry */
function fillEffect(node, entry) {
  field(node, "title").textContent = String(entry.title ?? entry.type);
  field(node, "output").textContent = effectOutput(entry);
}

/**
 * Whatever the effect published that a person reads, joined.
 * @param {any} entry
 * @returns {string}
 */
function effectOutput(entry) {
  const parts = [];
  const detail = entry.detail ?? {};
  for (const key of ["command", "path", "query", "pattern", "url", "title"]) {
    const value = detail[key];
    if (typeof value === "string" && value !== "" && value !== entry.title) {
      parts.push(value);
    }
  }
  const state = entry.state ?? {};
  for (const key of ["output", "text", "stdout", "result", "summary"]) {
    const value = state[key];
    if (typeof value === "string" && value !== "") parts.push(value);
  }
  if (typeof state.status === "string") parts.push(state.status);
  return parts.join("\n");
}

/** @param {HTMLElement} node @param {any} entry */
function fillCallback(node, entry) {
  const state = entry.state ?? {};
  field(node, "title").textContent = String(entry.title ?? "Needs an answer");
  field(node, "state").textContent = String(state.status ?? "");
}

/** @param {HTMLElement} node @param {any} entry */
function fillCheckpoint(node, entry) {
  field(node, "text").textContent = String(entry.message ?? entry.kind ?? "");
}

/** @param {HTMLElement} node @param {any} entry */
function fillNotice(node, entry) {
  field(node, "text").textContent = String(entry.message ?? "");
}

/** @param {HTMLElement} node @param {any} entry */
function fillAgentResult(node, entry) {
  field(node, "title").textContent = `Agent ${String(entry.agentPath ?? "")}`.trim();
  field(node, "text").textContent = String(
    entry.output ?? entry.message ?? entry.outcome ?? "",
  );
}
