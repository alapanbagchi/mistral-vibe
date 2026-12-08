// @ts-check
/** The fixed regions of the shell ([ADR 0024]).
 *
 * A region is declared here before anything may mount into it, and mounting an
 * undeclared one throws at startup rather than rendering nothing: a typo in a
 * renderer should fail loudly the first time it runs. */

export const SLOTS = Object.freeze([
  "root",
  "header",
  "notice",
  "sidebar",
  "transcript",
  "composer",
  "dialog",
]);

/**
 * @param {HTMLElement} root the shell element that `root` names
 * @returns {{
 *   names: readonly string[],
 *   get: (name: string) => Element,
 *   mount: (name: string, node: Node) => void,
 *   clear: (name: string) => void,
 *   show: (visible: boolean) => void,
 * }}
 */
export function createSlots(root) {
  /** @type {Map<string, Element>} */
  const elements = new Map();
  for (const name of SLOTS) {
    const element = name === "root" ? root : document.querySelector(`[data-slot="${name}"]`);
    if (element === null) throw new Error(`Declared slot has no element: ${name}`);
    elements.set(name, element);
  }

  /** @param {string} name */
  function get(name) {
    const element = elements.get(name);
    if (element === undefined) throw new Error(`Undeclared slot: ${name}`);
    return element;
  }

  return {
    names: SLOTS,
    get,
    mount(name, node) {
      get(name).replaceChildren(node);
    },
    clear(name) {
      get(name).replaceChildren();
    },
    show(visible) {
      const shell = get("root");
      if (shell instanceof HTMLElement) shell.hidden = !visible;
      const boot = document.getElementById("boot");
      if (boot !== null) boot.hidden = visible;
    },
  };
}
