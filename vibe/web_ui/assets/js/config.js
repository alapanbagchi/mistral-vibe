// @ts-check
/** The model catalogue and the model and effort the next message uses.
 *
 * A choice made with no session open rides on `session/start`, so it never
 * rewrites the user's saved default. A choice made while a session is attached
 * goes to `config/model/write` with `sessionOnly`, for the same reason. */

import { METHODS } from "./protocol.js";

/**
 * Ask the host which models it has, and what each one can think at.
 * @param {import("./connection.js").Connection} connection
 * @param {(action: any) => void} dispatch
 */
export async function loadModels(connection, dispatch) {
  try {
    const response = await connection.call(METHODS.configRead, {});
    const config = response?.config ?? {};
    const models = Array.isArray(config.models) ? config.models : [];
    const active = config.activeModel ?? null;
    dispatch({
      type: "models/loaded",
      models: models.map((model) => ({
        alias: String(model.alias ?? model.name ?? ""),
        displayName: String(model.displayName ?? model.alias ?? model.name ?? ""),
        levels: Array.isArray(model.thinkingLevels) ? model.thinkingLevels : [],
        defaultLevel: typeof model.thinking === "string" ? model.thinking : null,
        missingApiKey: model.missingApiKey ?? null,
      })),
      selection: {
        modelAlias: active?.alias ?? null,
        effort: active?.thinking ?? null,
      },
    });
  } catch (error) {
    dispatch({
      type: "notice",
      text: `Could not read the model list: ${messageOf(error)}`,
    });
  }
}

/**
 * Take a model or effort choice, here and, if a session is attached, on it.
 * @param {object} input
 * @param {import("./connection.js").Connection} input.connection
 * @param {import("./model.js").State} input.state
 * @param {(action: any) => void} input.dispatch
 * @param {{modelAlias?: string|null, effort?: string|null}} input.patch
 */
export async function applySelection({ connection, state, dispatch, patch }) {
  const previous = state.selection;
  const selection = { ...previous, ...patch };
  if (patch.modelAlias !== undefined) {
    // A level belongs to a model: carrying the old one over is refused by the
    // host, so pick the new model's own level unless the current one still fits.
    const chosen = state.models.find((model) => model.alias === selection.modelAlias);
    const levels = chosen?.levels ?? [];
    if (!levels.includes(String(selection.effort))) {
      selection.effort = chosen?.defaultLevel ?? levels[0] ?? null;
    }
  }
  dispatch({ type: "selection/changed", patch: selection });
  const sessionId = state.rootSessionId;
  const model = sessionId === null ? undefined : state.sessions.get(sessionId);
  if (!sessionId || !model?.attached) return;
  try {
    await connection.call(METHODS.modelWrite, {
      sessionId,
      modelAlias: selection.modelAlias,
      reasoningEffort: selection.effort,
      sessionOnly: true,
    });
  } catch (error) {
    // Nothing changed on the session, so the controls go back to what it has.
    dispatch({ type: "selection/changed", patch: previous });
    dispatch({
      type: "notice",
      text: `The session kept its model: ${messageOf(error)}`,
    });
  }
}

/** @param {unknown} error */
function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}
