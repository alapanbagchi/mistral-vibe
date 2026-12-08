# 0024 Web Client

## Decision

The browser client is a delivery surface
([0002](0002-core-engine-and-delivery-surfaces.md)) speaking the protocol of
[0023](0023-web-delivery-surface.md). It renders `PublicSessionState` and the
typed notifications and owns presentation only. It is hand-written JavaScript
with no framework and no build step.

- **Location.** `vibe/web_ui/`: `assets/index.html`, ES modules under
  `assets/js/`, `assets/styles.css`, and `assets/vendor/` for the one library
  that may be vendored. Beside `app_server` rather than inside it, because
  clients are their own owner (0002), as `cli-rust` is. Maturin ships everything
  under `vibe/`, so the assets need no packaging change.
- **No toolchain.** No `package.json`, bundler, lockfile or Node in CI: the
  repository has none today, and one surface does not introduce them. Modules are
  native ESM and each file stays under the 300-line rule.
- **Layers, one direction only:**

  | Layer | Files | Owns |
  | --- | --- | --- |
  | Wire | `js/protocol.js`, `js/notifications.js` | names from the generator, and a pure table from a notification to an action |
  | Transport | `js/connection.js` | socket, id correlation, handshake, reconnect generation |
  | Client model | `js/model.js`, `js/reducer.js` | per-session state and watermark; no DOM, no socket |
  | View | `js/view.js`, `js/entries/*.js` | the DOM of one state, keyed by entry id |
  | Shell | `js/main.js` | the loop: socket and input become actions |

  A view never sees the transport, a reducer never sees the DOM, and only
  `main.js` knows both.
- **State shape.** `{sessions: Map<sessionId, {state, watermark, entries}>, rootSessionId,
  connection, draft, notice}` from the first commit, never one current session, so
  child sessions (`childSessionEvents`) need no rewrite. `draft` outlives a
  reconnect; nothing else does.
- **Read when it cannot attach.** A session live in another process answers
  `session/resume` with a conflict, so the client reads it with `session/read`
  and shows it read-only: the reason, the entries, a refresh, and the composer
  off. Reading is a passive operation, which is what makes a phone a second
  viewer without making it a second owner.
- **Model and effort.** The two choices ride on `session/start` while nothing is
  open, and on `config/model/write` with `sessionOnly` once a session is
  attached, so a phone never rewrites the user's saved default. Choosing a model
  takes that model's own default effort, because a level belongs to a model.
- **Reconnect replaces, it never splices.** A new connection generation adopts a
  fresh `session/read` snapshot and replaces the retained window, which is also
  how a watermark gap is repaired. The replacement is published only once the
  read returns, so a failed one keeps the window it has. A new generation never
  replays an intent: a request whose response was lost is reported, and the
  draft stays in the composer instead.
- **Rendering.** One pass per state change, at most one per animation frame:
  create elements for new entry ids, refill only changed ids, drop ids that left
  the window. An entry kind is a `<template>` in `index.html` plus a renderer in
  `entries/index.js`, so adding a kind touches one file. The slots are `root`,
  `header`, `notice`, `sidebar`, `transcript`, `composer` and `dialog`; mounting
  an undeclared one throws, so a later panel does not edit `main.js`.
- **Bounds.** At most 8 session models (the attached one is never evicted), 400
  retained entries and 200 rendered ones per session, 20 turns, one 300-line cap
  on every module; older entries come from `session/history/list`. Model text is
  inserted with `textContent`, never `innerHTML`.
- **Styling.** Plain CSS with custom properties, mobile-first, one light and dark
  scheme through `color-scheme`; hover rules under `@media (hover: hover)`;
  dialogs manage focus and respect reduced motion. No CSS framework.
- **Types without a compiler.** `scripts/generate_web_protocol.py` derives
  `protocol.js` from `protocol.py` and `models.py` and checks every name against
  the server's own declarations; a test regenerates it and fails on a diff.
  Modules carry JSDoc and `// @ts-check`. With no Node anywhere, `/?selftest=1`
  runs the reducer, patch and connection cases against the real modules in the
  page, and a browser check reads the result.
- **Token in the browser.** The host exchanges `?token=` for a signed,
  `HttpOnly` cookie and redirects to the same page without it, so the token never
  reaches script or `localStorage`. Close code `1008` renders a refused-token
  state instead of a blank page, and a missing cookie is that same state.
- **A renderer library is adopted, not assumed.** `lit-html`, or `Preact` with
  `htm`, vendored as one ESM file, at the first of: nested keyed trees the entry
  renderers cannot patch cleanly, a third modal interaction machine, or a second
  owner of view code. Plugins contributing UI, or components shared with Vibe
  Desktop, make this a TypeScript application with a build in its own package,
  as the desktop client is.

## Rationale

The cost of a framework is the toolchain, not the library: a second dependency
ecosystem, a build artifact in the wheel, and a vendoring and update policy for
one surface. Nothing the client must do today needs it, because the server
already publishes stable entry ids, typed patches, a watermark and pagination,
which is the input a hand-written keyed renderer wants.

Prior art separates the same layers. DeepSeek Harness
(`deepseek-ai/deepseek-harness`) puts React at the leaf over an explicitly
React-free store, replaces each session window per connection generation, and
serves a built `dist/` from its host; it carries the toolchain because its
plugins contribute UI and share components with its desktop client, which Vibe's
plugins do not do.

## Agent Guidance

- Add a user-visible capability as an entry kind, a slot occupant or an action.
  Never by reading state the server owns, and never by deriving a second copy of
  `PublicSessionState`.
- Give every event one of three outcomes: it advances the watermark by one, is
  ignored as already applied, or resynchronises.
- Declare a bound for every retained list, element cache and queue, and say what
  overflow does.
- Route model-originated text through `textContent`. No `eval`, no remote `src`,
  no inline handler; a test enforces this.
- Regenerate `protocol.js` in the change that moves the protocol, and never widen
  the client's method set beyond what the view uses.

## Flag To User When

- A change adds a build step, a package manager, or a vendored library beyond a
  single ESM file.
- The client needs state the server does not publish, or a decision that depends
  on another client's state.
- A capability, callback kind or method joins the client without a rendered
  affordance that uses it.
- A view holds transport state, or a reducer touches the DOM.
