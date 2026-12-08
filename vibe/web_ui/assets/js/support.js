// @ts-check
/** Small pure helpers the loop needs, kept out of it so it stays one screen. */

import { ClientError } from "./connection.js";

/**
 * The published state a response carries, whether it is a read, a resume or a
 * handoff to a replacement session.
 * @param {any} response
 * @returns {any|null}
 */
export function publishedOf(response) {
  return (
    response?.state ??
    response?.handoff?.state ??
    response?.replacement?.state ??
    response?.session ??
    null
  );
}

/**
 * The socket for this page, relative to wherever it is served, so a forwarded
 * prefix needs no configuration.
 * @param {Document} document
 * @returns {string}
 */
export function socketUrl(document) {
  const url = new URL("ws", document.baseURI);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** @returns {string} the version the host injected, or `unknown` */
export function version() {
  const meta = document.querySelector('meta[name="vibe-version"]');
  return meta?.getAttribute("content") ?? "unknown";
}

/**
 * A sentence for the person reading it, never a raw object.
 * @param {unknown} error
 * @returns {string}
 */
export function messageOf(error) {
  if (error instanceof ClientError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}
