// @ts-check
/** The socket, its handshake, and the generation that guards both ([ADR 0024]).
 *
 * One invariant shapes every line: a message that belongs to a superseded
 * connection is dropped, never applied. A new generation also never replays an
 * intent: a request whose response was lost is reported to the caller, and the
 * decision to send it again belongs to the person in front of the screen. */

import { METHODS } from "./protocol.js";

const CALL_TIMEOUT_MS = 30_000;
const STALE_SOCKET_MS = 60_000;
const WATCHDOG_INTERVAL_MS = 10_000;

export const CLOSE = Object.freeze({
  normal: 1000,
  refused: 1008,
  unsupported: 1011,
  tryLater: 1013,
});

/**
 * The wait before reconnecting: the base doubles, then jitter shortens it.
 *
 * Jitter never lengthens the wait past the cap, so an attempt count that grows
 * unbounded still cannot exceed it.
 * @param {number} attempt
 * @param {() => number} [random]
 * @returns {number}
 */
export function nextDelay(attempt, random = Math.random) {
  const base = Math.min(500 * 2 ** Math.min(Math.max(attempt, 0), 5), 10_000);
  return Math.round(base * (0.5 + random() * 0.5));
}

/**
 * What a close code means for the client.
 * @param {number} code
 * @returns {"refused"|"reconnecting"}
 */
export function closeOutcome(code) {
  return code === CLOSE.refused ? "refused" : "reconnecting";
}

/**
 * @typedef {object} ConnectionOptions
 * @property {string} url
 * @property {{name: string, version: string, title?: string}} client
 * @property {Record<string, any>} capabilities
 * @property {(message: {method: string, params: any}) => void} onNotification
 * @property {(status: {status: string, detail?: string|null, attempt?: number}) => void} onStatus
 * @property {() => number} [now]
 * @property {(url: string) => WebSocket} [connect]
 */

export class Connection {
  /** @type {ConnectionOptions} */
  #options;
  /** @type {WebSocket|null} */
  #socket = null;
  #generation = 0;
  #attempt = 0;
  #nextId = 0;
  #lastMessageAt = 0;
  #stopped = false;
  /** @type {Map<string, {resolve: (value: any) => void, reject: (error: any) => void, generation: number, timer: number}>} */
  #pending = new Map();
  /** @type {number} */
  #reconnectTimer = 0;
  /** @type {number} */
  #watchdog = 0;

  /** @param {ConnectionOptions} options */
  constructor(options) {
    this.#options = options;
  }

  get generation() {
    return this.#generation;
  }

  start() {
    this.#stopped = false;
    this.#open();
    if (this.#watchdog === 0 && typeof setInterval === "function") {
      this.#watchdog = setInterval(() => this.#checkStaleness(), WATCHDOG_INTERVAL_MS);
    }
  }

  stop() {
    this.#stopped = true;
    if (this.#watchdog !== 0) clearInterval(this.#watchdog);
    this.#watchdog = 0;
    clearTimeout(this.#reconnectTimer);
    this.#socket?.close(CLOSE.normal, "client stopping");
    this.#socket = null;
  }

  /**
   * Send a request. Rejects when the socket is not ready, the call times out,
   * or the connection ends before the answer arrives.
   * @param {string} method
   * @param {any} [params]
   * @returns {Promise<any>}
   */
  call(method, params = {}) {
    const socket = this.#socket;
    if (socket === null || socket.readyState !== 1) {
      return Promise.reject(new ClientError("not connected", "client/not_connected"));
    }
    const generation = this.#generation;
    const id = `${generation}:${++this.#nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new ClientError(`${method} timed out`, "client/timeout"));
      }, CALL_TIMEOUT_MS);
      this.#pending.set(id, { resolve, reject, generation, timer });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  #open() {
    if (this.#stopped) return;
    this.#generation += 1;
    const generation = this.#generation;
    const socket = (this.#options.connect ?? defaultConnect)(this.#options.url);
    this.#socket = socket;
    this.#options.onStatus({
      status: generation === 1 ? "connecting" : "reconnecting",
      detail: null,
      attempt: this.#attempt,
      generation,
    });
    socket.addEventListener("open", () => {
      if (generation !== this.#generation) return;
      this.#lastMessageAt = this.#now();
      void this.#handshake(generation);
    });
    socket.addEventListener("message", (event) => {
      if (generation !== this.#generation) return;
      this.#lastMessageAt = this.#now();
      this.#receive(event.data);
    });
    socket.addEventListener("close", (event) => {
      if (generation !== this.#generation) return;
      this.#failPending("client/disconnected", "the connection ended");
      const outcome = closeOutcome(event.code);
      if (this.#stopped) return;
      if (outcome === "refused") {
        this.#options.onStatus({
          status: "refused",
          detail: String(event.code),
          generation,
        });
        return;
      }
      this.#attempt += 1;
      const delay = nextDelay(this.#attempt);
      this.#options.onStatus({
        status: "reconnecting",
        detail: null,
        attempt: this.#attempt,
        generation,
      });
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = setTimeout(() => this.#open(), delay);
    });
    socket.addEventListener("error", () => {
      if (generation === this.#generation) socket.close();
    });
  }

  /** @param {number} generation */
  async #handshake(generation) {
    try {
      await this.call(METHODS.initialize, {
        clientInfo: {
          name: this.#options.client.name,
          version: this.#options.client.version,
          title: this.#options.client.title ?? null,
          entrypoint: "web",
          terminalEmulator: "unknown",
        },
        capabilities: this.#options.capabilities,
      });
      if (generation !== this.#generation) return;
      this.#notify(METHODS.initialized);
      this.#attempt = 0;
      this.#options.onStatus({
        status: "ready",
        detail: null,
        attempt: 0,
        generation,
      });
    } catch (error) {
      this.#options.onStatus({
        status: "reconnecting",
        detail: error instanceof Error ? error.message : String(error),
      });
      this.#socket?.close();
    }
  }

  /** @param {string} method */
  #notify(method) {
    this.#socket?.send(JSON.stringify({ jsonrpc: "2.0", method, params: {} }));
  }

  /** @param {string} raw */
  #receive(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message.id === "string" && this.#pending.has(message.id)) {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new ClientError(
            String(message.error.message ?? "request failed"),
            String(message.error.code ?? "rpc/error"),
            message.error.data,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method === "string") {
      this.#options.onNotification({ method: message.method, params: message.params });
    }
  }

  /**
   * @param {string} code
   * @param {string} message
   */
  #failPending(code, message) {
    for (const [, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(new ClientError(message, code));
    }
    this.#pending.clear();
  }

  #checkStaleness() {
    if (this.#socket === null || this.#stopped) return;
    if (this.#now() - this.#lastMessageAt > STALE_SOCKET_MS) {
      // The server pings every 20s: silence for a minute means this socket is
      // dead even though the browser has not said so yet.
      this.#socket.close();
    }
  }

  #now() {
    return (this.#options.now ?? Date.now)();
  }
}

/** @param {string} url */
function defaultConnect(url) {
  return new WebSocket(url);
}

export class ClientError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {any} [details]
   */
  constructor(message, code, details = undefined) {
    super(message);
    this.name = "ClientError";
    this.code = code;
    this.details = details;
  }
}
