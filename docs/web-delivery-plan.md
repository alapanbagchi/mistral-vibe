# Web delivery surface: implementation plan

How the browser client is built, in the order each part can be verified, on top
of [0023](adr/0023-web-delivery-surface.md) and
[0024](adr/0024-web-client.md). The host, the WebSocket transport and the
`vibe-web` entry point exist and pass tests; everything below is the client plus
the host work the client pulls in.

## State

M0 to M4 are built: the host serves the client and its assets, exchanges the
token for a cookie, and answers `/ws`, `/assets/*` and `/healthz`; the client
connects, lists sessions, opens one, streams a live turn, sends a prompt and
renders approvals; `--public-url` and `--trusted-host` exist. M5 is partly done:
the flags and the plain-HTTP warning are in, while a `vibe web` subcommand on the
Rust launcher is not, because that also needs its `client-e2e` scenario and
golden.

A session another process holds is read with `session/read` and shown read-only,
instead of refused, and the composer carries the model and reasoning effort the
next message uses.

Verified by execution, not by inspection: `tests/app_server/web` and
`tests/web_ui` pass; `/?selftest=1` runs 15 reducer, patch and connection cases
against the real modules in headless Chrome; and a headless page driven over CDP
connected, created a session, sent a prompt and rendered the user message, the
reasoning and the assistant reply as their own entry kinds.

## Scope

| In | Out |
| --- | --- |
| A hand-written ESM client served by `vibe-web` | A framework, bundler, lockfile or Node in CI |
| One WebSocket connection = one channel of the multiplexed host | A web-only session lifecycle, lease or resume path |
| Sessions this process drives: list, open, stream, prompt, approve, interrupt | Steering a turn another process runs (Level B, 0023) |
| Phone access over a forwarded port, gated by token and `Origin` | TLS termination, accounts, multi-user, unattended exposure |

The client is a delivery surface under
[0002](adr/0002-core-engine-and-delivery-surfaces.md): it renders
`PublicSessionState` and sends intents, and it never holds a decision or a second
copy of session state. Nothing here adds a route for a mutation an existing
method performs.

## Prior art: DeepSeek Harness

`deepseek-ai/deepseek-harness` is a TypeScript monorepo (28,849 files) whose web
app is React over an explicitly React-free client core, served from a built
`dist/` by the same process that hosts the agent. We take its mechanisms, not its
toolchain.

| Mechanism | Where it lives there | What we take |
| --- | --- | --- |
| Token becomes a signed cookie on first load | `packages/host/authentication-token/src/browser-auth.ts:325-349` | `GET /?token=` answers `303` with an `HttpOnly`, `SameSite=Strict` cookie; the socket authenticates by cookie, not a query parameter |
| Per-route auth classes | `packages/host/webserver/src/index.ts:95,786-793` | `anonymous` or `required` declared per route; the index requires the token, assets do not |
| Relative assets and an injected base | `packages/host/frontend-static/src/index.ts:133-152` | `<base href="./">` injected on the way out; no absolute path anywhere, so a prefix-forwarded port works |
| Cache policy per asset class | `frontend-static/src/index.ts:99-122` | `no-cache` plus a weak ETag on assets, `304` on a match |
| Heartbeat kills dead sockets | `packages/api/gateway/src/stream-server.ts:42,141-151` | Server ping plus a client staleness deadline; a phone that slept reconnects instead of hanging |
| Generation guard on every inbound and outbound path | `packages/client/connection/src/client/connection.ts:222`, `stream-client.ts:365,390` | One `generation` integer; a message from a superseded socket is dropped, never applied |
| Repair publishes only after the replacement arrives | `packages/api/gateway/src/client/journal-stream.ts:320-338` | A gap triggers `session/read`; the window is replaced only once it returns, and a failed read keeps the old one |
| Reconnect carries no client cursor | `session-controller/src/client/transport.ts:280-287` | Confirms 0023: a new connection adopts a fresh snapshot and never assumes the old event sequence is a durable log |
| One write set, frame-batched notifications | `packages/client/store/src/client/index.ts:100-165` | The reducer is the only writer; at most one render per animation frame |
| Per-session map, never a current session | `sessions/manager.ts:90,106` | `sessions: Map<sessionId, ...>` from the first commit (already 0024) |
| Bounded retention with a stated eviction order | `recent-views.ts:18-19,114-128` | A cap on retained session models; never evict the attached one; least recently viewed first |
| Slots that throw on undeclared use | `packages/client/ui-slots/src/client/index.ts:1047-1051,1268-1296` | Mounting an undeclared slot, or a second occupant of a `single` slot, throws at startup |
| Incremental transcript rendering | `ui-primitives/src/client/markdown/incremental.ts:9-14` | Freeze every entry but the live one; completed entries never re-render |
| `--public-url` grants no trust | `packages/bundle/web-app/src/startup.ts:64-70`, `public-url.ts:16-38` | The flag only changes what is printed and advertised; `--trusted-host` names accepted forwarded authorities |
| Plain HTTP warns on a non-loopback bind | `web-app/src/index.ts:207-209` | The same warning, for the same reason: the bearer cookie travels in the clear |
| Forwarded headers never decide `Secure` | `browser-auth.ts:315-318` | `Secure` follows the listener's own TLS, never `X-Forwarded-Proto` |

Not taken, and why:

- **The plugin kernel, plugin-supplied UI, and components shared with the desktop
  app.** Vibe's plugins ship skills, tools, hooks and agents, not views, so the
  framework trigger in 0024 stays the trigger.
- **Vite, pnpm, TypeScript 6, a built `dist/`.** Vibe has no Node anywhere; the
  assets are the source and ship as package data under `vibe/`.
- **The unary HTTP bridge and the `open`/`item`/`end` stream mux.** Vibe's
  multiplexer already frames one channel's messages, so a second envelope would
  be a second transport for the same job.
- **One owner peer shared by every tab, with a callback fanned out to all of
  them.** Vibe attaches one channel to one session and 0023 pins this client to
  Level A. A second tab reports the truth instead of approximating fan-out (see
  *Second device*).

## Where the code goes

| Path | Owns | Milestone |
| --- | --- | --- |
| `vibe/app_server/web/host.py` | routes, auth classes, cookie exchange | M0 |
| `vibe/app_server/web/_assets.py` | asset resolution, ETag, `<base>` injection | M0 |
| `vibe/app_server/web/entrypoint.py` | `--public-url`, `--trusted-host`, warn and print | M5 |
| `scripts/generate_web_protocol.py` | `protocol.js` from `protocol.py` and `models.py` | M0 |
| `vibe/web_ui/__init__.py` | `ASSETS`, the package's one public name | M0 |
| `vibe/web_ui/assets/index.html` | shell, `<template>` per entry kind, slot regions | M0 |
| `vibe/web_ui/assets/styles.css` | mobile-first CSS, light and dark | M0 |
| `vibe/web_ui/assets/js/protocol.js` | method and notification names, request builders. Generated | M0 |
| `vibe/web_ui/assets/js/connection.js` | socket, id correlation, handshake, generation, backoff | M1 |
| `vibe/web_ui/assets/js/model.js` | `sessions: Map`, connection state, watermark | M1 |
| `vibe/web_ui/assets/js/reducer.js` | one pure reducer over the protocol's events | M1 |
| `vibe/web_ui/assets/js/jsonPatch.js` | the applier `session/updated` needs | M2 |
| `vibe/web_ui/assets/js/slots.js` | declared regions, throw on undeclared use | M1 |
| `vibe/web_ui/assets/js/view.js` | the DOM of one state | M1 |
| `vibe/web_ui/assets/js/entries/*.js` | one renderer per history entry kind | M2 |
| `vibe/web_ui/assets/js/main.js` | the loop: socket and input become actions | M1 |
| `vibe/web_ui/assets/js/selftest.js` | reducer and connection cases, run in the page | M1 |
| `tests/app_server/web/` | host, transport, assets, cookie, drift | M0 |
| `tests/web_ui/` | asset rules and the selftest gate | M0 |

Every module stays under 300 lines and carries `// @ts-check` with JSDoc types,
so a TypeScript checker later needs no rewrite.

## Milestones

Each milestone ends green on `uv run ruff check --fix . && uv run ruff format .`,
`uv run pyright` and `uv run pytest`, and on a browser check through the Chrome
DevTools connector against a scratch `VIBE_HOME`.

### M0 - Serve the shell

1. `TransportKind` (`vibe/app_server/_connection_protocol.py:36`) gains
   `"websocket"`, so `initialize` reports the transport honestly.
2. `_assets.py`: resolve a route path under `ASSETS`, refuse `..`, answer `405`
   for anything but `GET`/`HEAD`, `no-cache` plus a weak ETag, `304` on a match,
   and inject `<base href="./">` into `index.html` once.
3. `host.py`: two auth classes. `/` is `required` (the token bootstrap),
   `/assets/*` is `anonymous`, `/ws` and `/healthz` are `required`. The token
   arrives as `?token=`, `x-vibe-token`, or the cookie, compared with
   `secrets.compare_digest`. `/` with a valid `?token=` answers `303` to `./` and
   sets `vibe_web_session`: HMAC-SHA256 over authority, issue and expiry, with
   `HttpOnly`, `SameSite=Strict`, `Path=/`, and `Secure` only when the listener
   is TLS. The check also refuses `Sec-Fetch-Site: cross-site`.
4. `vibe/web_ui/` with an `index.html` shell (slot regions, one `<template>` per
   entry kind), `styles.css`, and a `main.js` that renders the disconnected
   state.
5. `scripts/generate_web_protocol.py` emits `protocol.js` (`METHODS`,
   `NOTIFICATIONS`, JSDoc typedefs for the types the client touches) by importing
   `vibe.app_server.protocol` and `models.py`, never by parsing their text.
6. Tests: protocol drift (regenerate into a temp file, diff, fail on any
   change), asset rules (no `eval`, no remote `src`, no inline handler, relative
   paths only), `401` and `303` and `304` and path traversal, and a
   `TransportKind` case.

Exit: `uv run vibe-web --port 7878` prints the URL and token; `curl -i
'http://127.0.0.1:7878/'` is `401`, with `?token=` is `303` plus a cookie, and
the page then loads a shell that says it is not connected.

### M1 - Connect and list

`connection.js`: one WebSocket, JSON-RPC ids, `initialize` then `initialized`,
one `generation` integer bumped per socket, and a message applied only when its
generation is current. Backoff 500 ms doubling to 10 s with jitter; a staleness
deadline of 60 s against a 20 s server ping. `model.js` and `reducer.js`:
`{sessions: Map(), connection: {status, generation, tokenState}}`, with
`session/list` results keyed by id. `view.js`: the session list and the
connection banner. `selftest.js`: watermark cases (ignore, accept, gap) and the
connection status machine, run from `?selftest=1` and reported in the page.

Declared capabilities: `callbackKinds: []`, `idleSessionRelease: false`,
`sessionStates: false`. A capability joins with the UI that uses it.

Exit: twenty sessions render from the host; killing the host shows
`reconnecting`, then a relisted catalogue after restart; a wrong token renders
the refused state from close code `1008` instead of a blank page.

### M2 - Open, stream, recover

`session/resume {viewing: true}`, then adopt the snapshot. Reduce
`session/snapshot`, `session/updated` (a JSON Patch, including its `append` op),
`history/entryAdded`, `history/entryUpdated`, `turn/started`,
`turn/completed`, `turn/queueUpdated`, `session/childSessionUpdated`.
`jsonPatch.js` applies `add`, `append`, `replace`, `remove` and `test`, and
throws on an unknown path, which is a resync. Entry renderers for `message`,
`reasoning`, `effect`, `callback`, `checkpoint`, `notice` and `agentResult`, each
keyed by entry id, each falling back to a generic form for a tool no renderer
claims. `session/history/list` pages older entries in on demand.

Gap handling: ids at or below the watermark are ignored, the next id is applied,
a larger id is a gap, and a gap issues `session/read` whose result replaces the
window only once it arrives. A failed read keeps the current window and retries
with backoff; a partial page is never spliced in. Reconnect does the same for the
whole session.

Exit: a stored session renders every entry kind; paging back and forward keeps
order; a forced gap (a dropped frame in DevTools) resyncs without duplicates; a
live turn streams while the entries above it stay unpainted.

### M3 - Act

The composer sends `turn/start` when idle and `turn/steer` while a turn is
active, and `turn/interrupt` against the expected turn id, with `stale_turn`,
`conflict` and `not_found` each rendered as its own sentence rather than one
generic error. The queue panel covers
`session/turn/queue/read|remove|resume|edit/*|steer`, and honours the protocol's
rule that state updates may precede the response. Approvals render
`callback/call` into the `dialog` slot and answer through `callback/result`, with
`callbackKinds: ["approval", "user_input"]` declared once both render.
`session/released` closes the channel and returns to the catalogue.

One rule from the prior art: **a new generation never replays an intent.** A
`turn/start` whose response was lost is not sent again; the composer keeps the
draft and says the outcome is unknown.

Exit, over a forwarded port from a phone: prompt, watch it stream, answer an
approval, interrupt, queue two prompts, then edit and remove one.

### M4 - Phone polish

`idleSessionRelease: true` and `sessionStates: true` in the capabilities,
`session/view {viewing}` on switch, unread and busy badges from
`session/states/changed`, and `session/markAsSeen` on open. CSS: `dvh` units,
safe-area insets, a composer that stays above the keyboard, no hover-only
affordance, `prefers-reduced-motion`, one light and dark scheme through
`color-scheme`. Retention: at most 8 session models in the browser, the attached
one never evicted, the least recently viewed idle one evicted first.

### M5 - Harden and document

`--public-url` (advertisement only: an absolute `http(s)` URL with no query or
fragment) and `--trusted-host authority` (accepted forwarded authorities, beside
loopback and the bind address). A non-loopback plain-HTTP bind warns once, not
per request. `vibe web` wires the launcher to `vibe-web` with the same flags. Then
the ADR amendments, a docs page, and the built-in `vibe-cli:cli` skill updated in
the change that adds the flag.

## Invariants, and what enforces each

| Invariant | Enforced by |
| --- | --- |
| The client sends intents and renders published state only | review against 0002; no state derived from a sibling client |
| One connection is one channel, with no web-only lifecycle | `tests/app_server/web/test_web_transport.py` |
| A message from a superseded generation is never applied | `selftest.js` generation cases |
| Ignore, accept, or resync: nothing else | `selftest.js` watermark cases |
| A replacement window is published only after it is read | `selftest.js` failed-read case |
| Model text reaches the DOM through `textContent` | `tests/web_ui/` static rules |
| No `eval`, no remote `src`, no inline handler | the same rules |
| `protocol.js` matches `protocol.py` | drift test, regenerated in the same change |
| Every retained list and queue states its bound and its overflow | review; the constants at the top of `model.js` |
| A view never holds transport state, a reducer never touches the DOM | the imports in `selftest.js`, and review |

## Verification routine

```bash
uv run ruff check --fix . && uv run ruff format .
uv run pyright
uv run pytest tests/app_server/web tests/web_ui
VIBE_HOME=/tmp/vibe-web-scratch uv run vibe-web --port 7878
```

Then, against that host, `/?token=...` and `/?selftest=1` in a browser through the
DevTools connector. The transport test already drives a real socket through
`initialize` and `session/list`; the browser steps are the manual half of each
milestone and are recorded as such rather than claimed.

## Open items this plan does not settle

- **Second device.** Two tabs, or a phone and a terminal, cannot both attach one
  live session: the protocol answers the second `session/resume` with `conflict`
  and `harnessCode: "session_busy"`. The client shows the snapshot it last read
  plus a banner naming the conflict, and offers a refresh, not a takeover. Real
  fan-out is Level B and needs its own record against 0009.
- **Token lifetime.** No rotation: the token lives as long as the process, and
  rotating it means deleting `$VIBE_HOME/web/token` and restarting.
- **ADR 0024 says `localStorage` and `?token=`.** The cookie exchange amends that
  bullet, since the token then never reaches script.
- **`--public-url` trusts nothing.** A forwarded host must be named with
  `--trusted-host`; a typo there is a refused connection, not an open one.
- **No JavaScript test runner exists without Node.** The selftest page is the
  mechanism, so a CI job runs it only where a browser is present and skips
  otherwise.
