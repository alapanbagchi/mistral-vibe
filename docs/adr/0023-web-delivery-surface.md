# 0023 Web Delivery Surface

## Decision

The browser is a delivery client under [0002](0002-core-engine-and-delivery-surfaces.md),
speaking the same typed JSON-RPC 2.0 as the Rust terminal UI
([0009](0009-app-server-boundary.md), [0016](0016-rust-cli-delivery-surface.md)).
It renders the values the app server publishes and sends intents; it holds no
execution, no shared decision and no second store. How it renders them is
[0024](0024-web-client.md).

- **Transport.** WebSocket, one JSON-RPC message per frame. `TransportKind`
  (`vibe/app_server/_connection_protocol.py`) gains `"websocket"`. Below the
  protocol the frames keep the multiplexed `{channelId, message}` shape
  (`vibe/app_server/multiplex.py`), so the socket layer is one more
  `JsonRpcTransport` (`vibe/app_server/transport.py`) at the depth of
  `StdioJsonRpcTransport`, reporting `client_lost` as it does: only the transport
  ending loses a client. A ping every 20 seconds with an acknowledgement deadline
  notices a peer that slept, so a phone reconnects instead of holding a socket
  the server still counts as live.
- **Hosting.** `vibe-web` is a third entry point beside `stdio` and `local`. It
  builds `ProcessServices` once ([0019](0019-process-services.md)) and runs the
  existing multiplexed host (`vibe/app_server/_serving.py`, `multiplex=True`).
  One WebSocket connection is one channel: a client that drops its connection
  parks the session and resumes it with `session/resume`, as a closed stdio
  channel's session does. No web-only session lifecycle, lease or resume path is
  added.
- **Modules.** `vibe/app_server/web/` holds the transport adapter, the asset
  reader, the ASGI host and its routes; the client is `vibe/web_ui/`. The web stack (`starlette`,
  `uvicorn`, `websockets`, already pinned for `mcp`) is imported by this entry
  point only, so TUI and ACP startup stay untouched
  ([0001](0001-architecture-principles.md)).
- **Access.** Bind loopback by default. A non-loopback bind refuses to start
  without an explicit token (`--token`, `VIBE_WEB_TOKEN`); a generated one is
  stored `0600` at `$VIBE_HOME/web/token`. `GET /?token=` answers `303` to the
  same page with an `HttpOnly`, `SameSite=Strict` cookie signed over the request's
  authority, so the token reaches neither script nor the address bar; the socket
  authenticates by that cookie, by `x-vibe-token`, or by `?token=`. A foreign
  `Origin` and `Sec-Fetch-Site: cross-site` are refused; a request carrying no
  `Origin` is a scripted client, which the credential alone gates.
- **Route classes.** `/` and `/healthz` need the credential; `/assets/*` never
  does, because a `<script src>` cannot carry a header and the code is not the
  secret, while every value it renders is gated by `/ws`. A non-loopback bind
  over plain HTTP says so once, and `Secure` follows the listener's own TLS,
  never a forwarded header. TLS belongs to the forwarder (`ssh -L`, a tailnet, a
  reverse proxy); Vibe terminates none for this surface.
- **Advertising.** `--public-url` changes what is printed and nothing else: it
  grants no trust and opens no route. A forwarded authority is named with
  `--trusted-host`, allowed as both an `http` and an `https` origin.
- **Capabilities** are pinned per connection to the intents the client renders:
  `callbackKinds: ["approval", "user_input"]`, `idleSessionRelease`,
  `sessionStates`. A capability is added with the UI that uses it.
- **Two levels, one decided.** The web process drives the sessions it opens and
  its own callbacks reach it, so approvals, streaming, queueing and interrupt
  work from another device. Observing or steering a live turn another process
  runs needs approval fan-out and multi-observer attach of one session, which the
  protocol reference does not promise
  (`docs/reference/app-server-protocol.md`); that needs its own record against
  0009, and this surface must not approximate it by reading shared state.

## Rationale

The multiplexed host already provides what a remote client needs: a session that
keeps running with no channel attached, reattached by any channel. The transport
Protocol already isolates framing from dispatch. Reusing both keeps this surface a
client instead of a second engine, and bounds the work to a host, an adapter and
a UI. Deferring the web stack to one entry point costs the other surfaces nothing
at startup.

## Agent Guidance

- Reuse `session/*`, `turn/*` and `callback/*`. A mutation the terminal UI
  performs needs no web route.
- Keep the socket layer below the multiplexer: one channel per connection, ids
  matching `^[1-9][0-9]{0,15}$`, and a declared bound with its overflow behaviour
  for every queue and retained buffer.
- Serve public values. A projection another client also reads belongs in the app
  server, not in this host.
- Import the web stack inside `vibe.app_server.web` and its entry point only.

## Flag To User When

- A change has the browser decide something shared, or adds a second route for a
  mutation an existing method already performs.
- The web host starts owning session, config or approval state.
- A capability, callback kind or tool joins the client without UI that uses it,
  or the bind and token policy is loosened.
- A feature needs one live turn steered from two clients: that is the second
  level above, and needs its own record.
