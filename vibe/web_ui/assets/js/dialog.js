// @ts-check
/** The dialog slot: one open callback, answered or dismissed ([ADR 0024]). */

const CHOICE_LABELS = Object.freeze({
  approve: "Allow once",
  approve_for_session: "Allow for this session",
  approve_permanently: "Always allow",
  deny: "Deny",
  cancel_turn: "Stop the turn",
});

/**
 * @param {object} input
 * @param {Document} input.document
 * @param {Element} input.host
 * @param {any} input.callback the open `PublicCallbackEntry`, or null
 * @param {Record<string, (...args: any[]) => void>} input.actions
 */
export function renderDialog({ document, host, callback, actions }) {
  if (!callback) {
    host.replaceChildren();
    return;
  }
  const title = document.createElement("h2");
  title.textContent = String(callback.title ?? "Needs an answer");
  const detail = callback.detail ?? {};
  const parts = [title];
  if (detail.kind === "approval") {
    if (typeof detail.reason === "string" && detail.reason !== "") {
      const reason = document.createElement("p");
      reason.textContent = detail.reason;
      parts.push(reason);
    }
    const row = document.createElement("div");
    row.className = "dialog-actions";
    for (const choice of detail.choices ?? []) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = CHOICE_LABELS[choice] ?? String(choice);
      button.addEventListener("click", () => actions.decide(String(choice)));
      row.append(button);
    }
    parts.push(row);
  } else {
    const request = detail.request ?? {};
    const question = request.questions?.[0] ?? {};
    const text = document.createElement("p");
    text.textContent = String(question.question ?? "The session needs an answer.");
    parts.push(text);
    const row = document.createElement("div");
    row.className = "dialog-actions";
    for (const option of question.options ?? []) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = String(option.label ?? "");
      button.addEventListener("click", () =>
        actions.answer(String(question.question ?? ""), String(option.label ?? "")),
      );
      row.append(button);
    }
    if (!question.hideOther) {
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = "Type an answer";
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || input.value.trim() === "") return;
        event.preventDefault();
        actions.answer(String(question.question ?? ""), input.value.trim());
      });
      const submit = document.createElement("button");
      submit.type = "button";
      submit.textContent = "Answer";
      submit.addEventListener("click", () =>
        actions.answer(String(question.question ?? ""), input.value),
      );
      row.append(input, submit);
    }
    parts.push(row);
  }
  host.replaceChildren(...parts);
}
