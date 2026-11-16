# Chat execution

The checkbox **Run tools on server**, beside the composer, selects where map preparation and analysis run. It is off initially; a successful choice is remembered in this browser. The model still runs through the existing inference proxy. A missing/old host produces an explicit error; Chat never silently falls back to local downloads.

- **Unchecked:** the browser worker owns the workspace and queries all selected maps, including cross-source analysis/routing.
- **Checked:** the selected map host owns the workspace, search, boundary/object reads, routing and native analysis. Follow-ups reuse its result references. With several displayed maps, **Server map** makes the single server execution scope explicit. This does not federate computation across hosters.
- Drawing, UI charts, offline acquisition and sandboxed custom JavaScript remain on the client. Drawing fetches result geometry; custom JavaScript fetches the explicitly referenced result snapshots. Raw geometry is still excluded from model tool text. The source archive is not downloaded to prepare a browser workspace.

Preparation has not disappeared: Chat performs it automatically on the selected side whenever an operation needs a workspace, and reuses it for subsequent questions. Changing side/map keeps conversation text and drawings but clears interactive chart/recipe controls. Old references belong to their original execution scope; the model context explicitly prevents reusing them on another side/map.

## Transport and isolation

The main client passes its resolved `RemoteOperations` endpoint into the lazy Chat bundle. This preserves the map's transport policy and avoids class/WeakMap identity mismatches across separately bundled entrypoints.

```text
Chat checkbox → browser-owned agent → chat_tools operation
                                     ↓ selected HTTP or FIPS RPC transport
                               pinned map snapshot
                                     ↓
                            isolated ChatDataRuntime
                       server workspace → query → analysis
                                     ↓
                     summary / result reference / drawing geometry
                                     ↓
                              browser renderer
```

`chat_tools` is a server-only operation (`1.0.0`, implementation `atlas-chat-1`). Requests pin the map snapshot and both contract identities; replies are checked against all of them. FIPS uses the existing published-root RPC route. No new transport fallback or public administration endpoint is added.

The browser remembers the previous session identifier in sessionStorage, scoped to endpoint and snapshot, so a page reload releases its previous server workspace before starting a fresh conversation. New chat also rotates it. Each session has an unguessable identifier and its own runtime/results. OperationHost retains its serialized queue and revocation checks. Inner calls validate their shared tool schemas and the underlying host tool switches. Arbitrary JavaScript is **not** accepted by the server endpoint. Sessions are released on New chat, panel disposal, engine eviction or expiry.

The host retains bounded-workspace policy: two workspaces per session, bounds up to 0.25° across, up to 64 MiB read/memory allowances per preparation, and workspace expiry after 30 minutes. Chat adds at most two sessions per engine, 256 calls per session, 64 derived geometry results / 16 MiB serialized derived geometry, four sampled fields, and 10,000 grid cells/field samples per operation. Requests retain the API's 16 KiB body limit and FIPS response limits. Cooperative operations receive a 60-second deadline; synchronous geometry/native work cannot be forcibly interrupted mid-call. Server restarts/engine eviction invalidate references and return an actionable error.

These limits deliberately match a bounded host service, rather than the unrestricted interactive browser policy. Large/global analyses may need future host workload configuration; they are not silently narrowed by Chat.

## Verification

`bun test tests/chat-server.test.ts tests/chat*.test.ts tests/operations.test.ts`

Tests cover preparation/query/statistics/drawing through HTTP and the FIPS RPC adapter, reuse without new source reads, browser-worker bypass, per-session isolation, disabled tools, invalid snapshots/replies, unsupported hosts, offline mode, cancellation, and server grid limits. The FIPS test exercises the existing RPC routing adapter in-process; it is not a new live mesh performance test.

The loopback browser fixture verifies that the checkbox actually connects and changes the displayed execution side. Production activation must wait for active map preparations; do not restart a running world build just to activate the checkbox.

Live HTTP acceptance on 16 November 2026 used the published Lower Rhine West
archive: a bounded Rotterdam workspace returned 3,266 buildings and the same
count on a follow-up query. Workspace preparation took about 0.9 seconds **after
the archive was opened**; this excludes cold archive verification and is not a
whole-connection latency claim. The browser connected with the checkbox, restored
its choice after reload, and kept the message box reachable in a 1280×720 window.
A composition containing two maps also exposed the Server map selector, which
switched execution scope successfully. No model inference was invoked during
this acceptance check.
