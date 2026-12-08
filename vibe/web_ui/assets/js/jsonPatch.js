// @ts-check
/** The JSON Patch the server sends in `session/updated` and `history/entryUpdated`.
 *
 * The server's op set is `add`, `append`, `replace`, `remove` and `test`
 * (`vibe/app_server/models.py`, `JsonPatchOperation`), which is RFC 6902 plus
 * `append`. A path the document does not have, or a `test` that fails, throws:
 * the reducer turns that into a resync instead of keeping a wrong value. */

export class PatchError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "PatchError";
  }
}

/**
 * Apply `operations` to a copy of `target`.
 * @template T
 * @param {T} target
 * @param {any[]} operations
 * @returns {T}
 */
export function applyPatch(target, operations) {
  const next = structuredClone(target);
  for (const operation of operations) applyOperation(next, operation);
  return next;
}

/**
 * @param {any} document
 * @param {{op: string, path: string, value?: any}} operation
 */
function applyOperation(document, operation) {
  const tokens = parsePath(operation.path);
  const last = tokens[tokens.length - 1];
  const parent = tokens.length === 1 ? null : resolve(document, tokens.slice(0, -1));
  switch (operation.op) {
    case "add":
      assign(parent, document, tokens, operation.value, "add");
      return;
    case "append":
      appendTo(document, tokens, operation.value);
      return;
    case "replace":
      assign(parent, document, tokens, operation.value, "replace");
      return;
    case "remove":
      removeAt(parent, document, tokens, last);
      return;
    case "test": {
      const actual = resolve(document, tokens);
      if (JSON.stringify(actual) !== JSON.stringify(operation.value)) {
        throw new PatchError(`test failed at ${operation.path}`);
      }
      return;
    }
    default:
      throw new PatchError(`unknown operation ${operation.op}`);
  }
}

/**
 * @param {string} path
 * @returns {string[]}
 */
function parsePath(path) {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new PatchError(`invalid path ${String(path)}`);
  }
  return path
    .slice(1)
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/**
 * @param {any} document
 * @param {string[]} tokens
 * @returns {any}
 */
function resolve(document, tokens) {
  let current = document;
  for (const token of tokens) {
    if (current === null || typeof current !== "object") {
      throw new PatchError(`no value at ${tokens.join("/")}`);
    }
    if (!(token in current)) throw new PatchError(`missing ${token}`);
    current = current[token];
  }
  return current;
}

/**
 * @param {any} parent
 * @param {any} document
 * @param {string[]} tokens
 * @param {any} value
 * @param {"add"|"replace"} op
 */
function assign(parent, document, tokens, value, op) {
  const last = tokens[tokens.length - 1];
  const container = parent ?? document;
  if (Array.isArray(container)) {
    const index = Number(last);
    if (!Number.isInteger(index) || index < 0 || index > container.length) {
      throw new PatchError(`bad index ${last}`);
    }
    if (op === "replace") container[index] = value;
    else container.splice(index, 0, value);
    return;
  }
  if (container === null || typeof container !== "object") {
    throw new PatchError(`cannot ${op} ${tokens.join("/")}`);
  }
  if (op === "replace" && !(last in container)) {
    throw new PatchError(`missing ${last}`);
  }
  container[last] = value;
}

/**
 * @param {any} document
 * @param {string[]} tokens
 * @param {any} value
 */
function appendTo(document, tokens, value) {
  const container = resolve(document, tokens);
  if (Array.isArray(container)) container.push(value);
  else if (typeof container === "string") {
    throw new PatchError("append on a string is not used by this server");
  } else if (container !== null && typeof container === "object") {
    Object.assign(container, value);
  } else {
    throw new PatchError(`cannot append to ${tokens.join("/")}`);
  }
}

/**
 * @param {any} parent
 * @param {any} document
 * @param {string[]} tokens
 * @param {string} last
 */
function removeAt(parent, document, tokens, last) {
  const container = parent ?? document;
  if (Array.isArray(container)) {
    const index = Number(last);
    if (!Number.isInteger(index) || index < 0 || index >= container.length) {
      throw new PatchError(`bad index ${last}`);
    }
    container.splice(index, 1);
    return;
  }
  if (container === null || typeof container !== "object" || !(last in container)) {
    throw new PatchError(`cannot remove ${tokens.join("/")}`);
  }
  delete container[last];
}
