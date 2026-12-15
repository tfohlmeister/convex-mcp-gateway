# Architecture

The gateway is a Convex component that owns its tool/resource registry,
configuration, audit, session, and subscription tables plus a tiny dispatch
action. The protocol surface
(`/mcp/`), the OAuth discovery route, and the policy decision (the
authorize callback) all live in the **host's** `httpAction` context, not
in the component.

## Why HTTP and authorize live in the host

Convex doesn't propagate `ctx.auth` into component code. The
JWT-validated identity (`ctx.auth.getUserIdentity()`) is only readable
from a host-mounted `httpAction`. Two consequences flow from this:

1. The gateway cannot mount `/mcp/` itself, because anything inside the
   `httpAction` would see `ctx.auth === undefined`. The host owns the
   route and calls `gateway.handleMcpRequest(ctx, request, { authorize })`.
2. The authorize callback runs in the host context (where identity is
   visible) before the component dispatches the tool. The component
   never sees identity directly; the host passes it down as an
   `auditIdentitySubject` string for the audit row.

That split is the entire architecture in one paragraph.

## High-level

![Architecture overview](./diagrams/architecture.svg)

The split:

- **Component**: storage (tools, resources, resource templates, config,
  audit, sessions, subscriptions) and a thin
  dispatch action that runs a tool by name and writes audit rows. It
  has zero opinions about scopes, roles, or which tools are public.
- **Host**: the `/mcp/` HTTP route, the authorize callback (one JS
  function that decides per call), the actual business-logic functions
  registered as tools, and the OAuth discovery route mounted at the
  RFC 9728 canonical path.
- **Client library code** (shipped inside the npm package, runs in the
  host): `handleMcpRequest` is the JSON-RPC envelope, session lifecycle,
  content negotiation, and the bridge between identity + authorize +
  component dispatch. It is part of the gateway from a developer's
  perspective but executes inside the host's `httpAction` so it can
  read `ctx.auth`.

The component cannot reach the host's tables directly; everything goes
through `createFunctionHandle` references the host supplies, either via
the declarative `tools` option of `handleMcpRequest` or the imperative
`gateway.register`. The host never imports component internals; it only
sees `components.mcpGateway.<module>.<function>` plus the `McpGateway`
client class.

## Data model

![Component data model](./diagrams/data-model.svg)

Ten tables, all owned by the component:

- `tools` is a per-tool row keyed by `name`. `functionHandle` is the
  opaque reference returned by `createFunctionHandle(fn)` and dispatched
  with `ctx.runQuery / runMutation / runAction`.
- `config` is a singleton row holding the OAuth metadata plus the
  `toolsFingerprint` of the last declarative `tools` sync (so the host
  can skip rewriting the registry when the list is unchanged).
  Authorization itself is **not** stored here: it lives in the host as a
  regular JS callback passed to `gateway.handleMcpRequest`.
- `sessions` is the MCP Streamable HTTP session table. One row per
  active client, keyed on the cryptographically random session id the
  server issued during `initialize`. The row also stores the
  negotiated protocol version and a `lastSeenAt` timestamp for
  idle-pruning via `gateway.pruneSessions` if the host wants it.
- `audit` grows with `tools/call` traffic plus, for a task, up to three
  lifecycle rows on top of the tool row. Five indexes (`by_toolName`,
  `by_resourceUri`, `by_taskId`, `by_entryType`, `by_outcome`) keep the
  most common queries cheap.
- `mrtrRedemptions` records each MRTR continuation id (`jti`) once, with
  the digest of the responses it was redeemed with, so a sealed
  `requestState` cannot be replayed with different answers. Rows expire
  with the continuation and are dropped by `gateway.pruneMrtrRedemptions`.
- `resources` and `resourceTemplates` store the component-level catalog for
  imperative registrations. Declarative providers remain host-side because
  their read functions are executable handles.
- `subscriptions` records legacy resource subscription intent. The component
  does not provide a durable push connection; hosts own notification delivery.
- `mrtrRedemptions` and `mrtrChains` back the multi-round-trip guarantees
  below: one row per redeemed continuation id, and one row per resolved
  chain. Both are TTL-bounded and drained by the same
  `gateway.pruneMrtrRedemptions` cron.
- `tasks` holds one row per MCP task (`io.modelcontextprotocol/tasks`):
  owner subject, optional mount scope, originating tool, status,
  result/error, MRTR-shaped input requests/responses, timestamps,
  expiration, and the per-task idempotency key. Owner-facing reads and
  updates are bound to the subject and (when set) the mount that created
  the task; expired, foreign, and out-of-scope ids answer exactly like
  unknown ones. Drained by `gateway.pruneTasks`, which deletes expired
  rows whatever their status: the TTL is the execution deadline, not just
  a retention window. See [tasks.md](./tasks.md).

## MCP Streamable HTTP transport

The gateway implements **Streamable HTTP**, not a WebSocket endpoint. MCP's
standard bindings are stdio (a local subprocess) and Streamable HTTP (a remote
endpoint); custom transports require support at both ends. SSE is an HTTP
response format, not a WebSocket connection or the old standalone HTTP+SSE
transport.

Convex's reactive SDK uses WebSockets for its own query subscription protocol.
That connection does not make a mounted MCP HTTP action speak MCP over WebSocket.
Likewise, resource-subscription options only track subscribers and construct
notifications: a host opting into them must supply its own push-capable
SSE/WebSocket delivery layer. The gateway's GET route returns 405 and its POST
SSE response contains a single message; it does not provide a persistent push
channel. See [Client interoperability](./client-interoperability.md#transport)
for setup implications and protocol references.

The host-mounted `handleMcpRequest` supports two protocol eras on the same
`/mcp/` endpoint. Legacy 2025-03-26, 2025-06-18, and 2025-11-25 requests
retain the session lifecycle below; `initialize` negotiates the newest
supported revision (2025-11-25) when a client requests one the gateway
does not speak. All three legacy revisions are served with the same SSE
framing. The 2025-11-25 delta that would otherwise change that framing is
resumability (a priming event plus `retry` hint), which the
reference server emits only when it has an event store backing GET +
`Last-Event-ID` replay. This gateway has neither an event store nor a GET
channel (GET is a hard 405), so emitting a priming event would advertise
resumability it cannot honor: a client whose connection died mid-frame
would reconnect via GET, get 405, and silently abandon the request
instead of failing cleanly. The spec states the priming event as a
SHOULD, not a MAY, so this is a deliberate deviation rather than an
unused option, and that 405 is what justifies it. Every legacy
revision's SSE frame stays identical (one message event, id 1).

2025-11-25's other additions (tasks, url-mode elicitation, icons, JSON
Schema 2020-12 as the default dialect, and the revision's auth-layer
changes) are not advertised on the legacy path, which is conforming for
optional capabilities. The revision also tightens `Origin` handling,
which this gateway enforces only when the host sets `allowedOrigins`;
that option is off by default. So the paragraph above is a statement
about SSE framing, not a claim that the three revisions are
byte-identical in every respect.

`ping` is served on the legacy path and refused on the stateless one,
mirroring `resources/subscribe`: the method is gone in 2026-07-28, so a
stateless caller gets a 404 and a `-32601` naming the revision that
removed it. On the legacy path it answers an empty result and is gated
on neither identity nor a capability, because no revision makes it
conditional and the reference SDK answers it from its `Protocol`
constructor. A client is entitled to assume a liveness check works on
any connection it already holds.

A 2026-07-28 POST is stateless when both
`MCP-Protocol-Version` and
`params._meta["io.modelcontextprotocol/protocolVersion"]` equal
`2026-07-28`; it must also mirror its JSON-RPC method in `Mcp-Method` and,
for `tools/call`, `resources/read`, and `prompts/get`, its target in
`Mcp-Name`. Modern `_meta` requires `clientCapabilities`; `clientInfo` is
optional, but when present must contain its name and version.

Modern requests do not create, read, touch, delete, or return a session id.
They use `server/discover` for server metadata and capabilities, and the
declarative catalog is synchronized before discovery or dispatch.

The era is decided by what the request declares, `initialize` included.
`2026-07-28` removed `initialize`, so a request carrying modern routing
metadata that calls it is refused with HTTP 404 and `-32601`, exactly as
`ping`, `logging/setLevel`, `resources/subscribe` and
`resources/unsubscribe` already were. A request that declares nothing
modern negotiates a session as it always has, so the legacy wire contract
is unchanged. A client that mixes the two, modern `_meta` without the
matching `MCP-Protocol-Version` header, gets the same `-32020` header
mismatch every other method answers to that shape, rather than a legacy
session it did not ask for.

### Stateless multi-round trips (MRTR)

MRTR serves two call paths. A tool's `beforeCall` hook is described below;
`resources/read` has the same mechanism through the mount-level
`beforeResourceRead` hook, with read-shaped decisions
(`completeRead(contents)` / `declineRead(reason)` instead of
`completeCall(result)`) and a chain keyed on `resources/read:<uri>` so a
continuation cannot cross between the two paths or between URIs. The
sealing, one-time redemption, and single-resolution machinery is shared
code (`verifyMrtrContinuation` and `settleMrtrChain`), deliberately: a
second copy is how a future fix lands on one path and misses the other.
See [resources.md](./resources.md) for the read side.

The host-side `beforeCall` hook of a declarative tool is the MRTR state
machine. It runs after authorization but before component dispatch, on
the first call AND on every verified continuation, and returns one of
three decisions: `inputRequired()` (ask the client for input, again if
a previous answer was incomplete, up to a hard ceiling on chain DEPTH,
which is not a ceiling on hook invocations: re-sending an earlier
continuation of a chain that has not resolved yet re-runs the hook and
mints another live sibling each time, all of which the chain claim
closes as soon as one of them resolves),
`completeCall()` (finish the call without dispatching, e.g. a declined
confirmation), or `null`/`undefined` (continue to the Convex function).
Because the hook runs in the HOST, its first argument is the host's own
Convex context: `ctx.runQuery` / `runMutation` / `runAction` and
`ctx.auth` are all available and typed (`McpHostCallbackCtx`, shared
with the `authorize` callback). That is what lets a confirmation name
what it is about ("delete all 12 notes?") rather than asking in the
abstract. It also means a hook can write, so keep in mind that a client
may re-send an unresolved continuation and re-run it: anything with a
side effect belongs behind the chain's idempotency key, not in the hook.

When a hook returns `inputRequired()`, the gateway derives the required MCP
capabilities and compares them with the current stateless request. Elicitation
is matched by mode, with bare `elicitation: {}` meaning form support; sampling
and roots use the same shared matcher. If any requirement is missing and the
result has `onUnsupported`, that ordinary terminal result is validated and
returned before dispatch. Without it, modern requests keep the existing
`-32021` response and session-era requests keep `-32601`.

The underlying function therefore stays MCP-unaware: it never parses
input-response envelopes, and the only gateway-injected argument is the
chain's stable idempotency key (`mrtrArgs`), which is audited like any
other argument and which tools persist around their side effect for
durable replay protection.

Each round the gateway signs a short-lived `requestState` over the tool
name, a digest of the public arguments (computed before the hook runs,
so hook-side mutation cannot poison it), the authenticated caller
subject, the chain's idempotency key, the round number, and a fresh
continuation id. On retry it verifies all of these, then **redeems the
continuation id once** in the component's `mrtrRedemptions` table:
re-sending byte-identical responses is an idempotent replay, while the
same continuation replayed with different responses is rejected. Hosts
prune expired redemption rows and chain claims with
`gateway.pruneMrtrRedemptions` from a cron.

That covers one continuation. It cannot make a *decision* final on its
own, because `jti` is fresh per round: every `inputRequired()` seals an
independent continuation with no redemption row of its own, so any path
that makes the hook ask again would otherwise fork a branch that is
still answerable after a sibling already resolved the call.

**A chain therefore resolves exactly once**, tracked separately in the
component's `mrtrChains` table, keyed by the chain's idempotency key
(stable across every round, unlike `jti`). The gateway claims the chain
immediately *before* it dispatches, finishes the call via
`completeCall()`, or (for a task-augmented call) creates the task row,
so the claim is the decision rather than a record of one, and the claim is
what every later continuation of that chain runs into. Task creation
counts as a `"dispatched"` resolution because it returns a handle
*instead of* dispatching and the executor then runs the tool unguarded;
see [tasks.md](./tasks.md).

The chain row records both **how** it was resolved and **which
continuation** resolved it, and the rule follows from that: only the
resolving continuation may reproduce its own outcome, and nothing may
change it.

- **Asking again** on a resolved chain is refused. The decision is over,
  so the forked branch is never handed out in the first place.
- **Re-sending the resolving continuation with the same answer**
  repeats its outcome. A client whose response was lost dispatches again
  under the same idempotency key (which is what keeps the tool from
  double-applying) instead of getting an error. Note what "repeats"
  means for a completion: the hook runs again and its output is
  returned, so a hook that reads state outside the chain may word the
  answer differently. Nothing is replayed from storage, which makes
  decision-class stability a **requirement on the hook** rather than a
  guarantee of the mechanism: a hook that answers `completeCall` on the
  repeat where it dispatched the first time is refused, and its client
  sees an error instead of the retry it expected. Keep hooks
  deterministic in decision class over the same `state` and
  `inputResponses`.
- **Every other continuation** is refused, including one re-sent
  byte-identically, and so is the resolving continuation re-sent with a
  *different* answer. A sibling's hook output is not the settled result:
  a hook that reads state outside the chain will answer a stale round
  differently, and passing that off as the resolution would report an
  outcome that never happened.

That last point is why the row stores the resolving `jti` rather than
just a flag. "Was this continuation re-sent?" is a question a sibling
also answers yes to; "is this the continuation that settled the chain?"
is not.

Each of the three terminal decisions re-reads the chain **after**
`beforeCall` returns, because the hook is an await point another branch
can resolve the chain across, and a continuation sealed from stale state
would outlive that branch's claim. A superseded continuation is refused
before the hook runs at all, so host code is not executed for a decision
that is over.

Two branches racing before either resolves is possible and intended:
whoever claims first wins, and the loser is refused.

The claim is written with the TTL **ceiling**, not with the expiry of
the continuation that resolved the chain. Siblings forked earlier expire
later, so a claim scoped to the resolving continuation would be pruned
while one of them is still valid and could resolve the chain a second
time; `claimChain` raises an existing row's window and never shortens
it. Claims drain through `gateway.pruneMrtrRedemptions` alongside the
redemption rows, so hosts wire one cron, not two.

Two catalog rules fail the sync loudly rather than at call time, and
both are all-or-nothing for the endpoint, so they are worth knowing
before an upgrade:

1. A **mutation or action carrying `beforeCall` must declare
   `mrtrArgs`.** `defineMcp*` has always enforced this; it is now also
   enforced where a catalog enters the gateway, because a hand-built
   `McpToolRegistration` bypassed the constructor entirely and every
   replay of an accepted continuation then dispatched with no key.
2. **One Convex function may not be reached through both a gated and an
   ungated tool.** The confirmation is worth only as much as the least
   guarded route to the same function: an ungated alias left in the
   catalog hands the model a name that runs the destructive path with no
   confirmation, no chain and no idempotency key. Checked across a
   declarative catalog on the resolved function handles, and again in
   the component for every writer (`replaceTools` and `registerTool`),
   so it holds for an older client or a host writing to the registry
   directly. Queries are exempt from both rules.

Both rules are folded into the catalog fingerprint, so a deployment that
already synced a catalog they reject re-syncs once after the upgrade and
fails then, rather than at whatever later moment an unrelated edit
happens to churn the fingerprint.

Re-registering an existing name may not remove its gate, whatever else
the registration changes: the handler would keep running the hook from
the declarative catalog while dispatching without the idempotency key,
so a replay would double-apply. `registerTool` refuses it, matching on
the row's name rather than its function, so switching the handle or the
kind cannot launder the gate away.

The catalog rules are registration-time defense in depth. The binding
check is at call time, where both facts are visible for the first time:
the hook comes from the serving handler's declarative catalog, the
reserved key from the registry row, and the component can never see the
former. A tool with a hook whose row carries no `mrtrArgs` fails closed
there for mutations and actions, which covers any route that
reintroduces that state after registration, including an
`unregisterTool` followed by an ungated `registerTool`. The kind is
taken from the declarative catalog rather than the registry row, so a
row rewritten as a query cannot buy the exemption.

Note that `registerTool` and `unregisterTool` leave the declarative
fingerprint untouched, so an imperative write against a name the
declarative catalog also owns persists until something else churns the
fingerprint. That is deliberate (clearing it would delete legitimate
imperative rows on the next sync), and the call-time check above is what
makes it safe rather than merely stale.

One nuance worth naming: rule 1 is checked when the catalog syncs, which
on the legacy path happens at `initialize`, so a deploy that introduces
a non-conforming tool while a legacy session is open does not produce
the loud sync failure until that session re-initializes. Dispatch is not
exposed in the meantime: the call-time check refuses it. Modern requests
sync before dispatch and have no window at all.

Because a redeemed replay re-runs the hook and dispatches again,
`defineMcpMutation` and `defineMcpAction` configs that pass `beforeCall`
must also declare `mrtrArgs`: the chain's idempotency key is how the
tool recognizes the repeat. Queries have no durable side effect and may
omit it. The check runs in `defineMcp*`, so it does not cover a
hand-built `McpToolRegistration` passed straight to `handleMcpRequest`;
those hosts own the guarantee themselves.

Fail-closed rules: a registry row registered as MRTR-gated (it had a
hook, or reserves `mrtrArgs`) is refused with `-32603` when served by a
handler that has no matching `beforeCall`, so imperative registrations
and stale declarative catalogs can never dispatch without the promised
confirmation. The hook runs on every transport, so required input is
never silently bypassed: a legacy 2025-era request that reaches a hook
demanding input uses `onUnsupported` when supplied; otherwise it is rejected
with `-32601` (and a stateless request without the `mrtr` option fails closed
with `-32603`). Tools with a hook reject
anonymous callers through the same audited denial path as
`identityArg` tools (real 401 + `WWW-Authenticate`). The gateway checks
the current request's `clientCapabilities` before returning input
requests (per elicitation mode, accumulated across all requests of the
round). A missing capability selects `onUnsupported` when supplied;
otherwise it reports `-32021` carrying only the missing capabilities. A
misconfigured signing secret surfaces as `-32603`, never as a client
error. State-only continuations remain valid without `inputResponses`:
carrying no answer decides nothing, so such a retry is not redeemed and
does not burn the continuation for the answer that follows.

Audit posture, stated explicitly: rounds that end gateway-side (an
`input_required` response, a declined confirmation completed by the
hook, a `-32021` capability rejection, a hook failure) write no audit
rows, because nothing is dispatched and only the component writes tool
audit entries. The audit log records authorization denials and actual
dispatches, including the injected idempotency key, which links a
dispatched call back to its confirmation chain. That link is only there
when the tool audits its arguments. `metadata.auditArgs: false` stores
`args: null`, and a `redact` list naming the key replaces it with
`"[redacted]"` while keeping the rest of the arguments; either way the
audit row no longer ties the dispatch to its chain. Tools worth
confirming are exactly the ones likely to do one of the two, so decide
it deliberately. Hosts that need
per-round visibility log from inside their hook.

The table below describes the **legacy** session lifecycle. Modern
requests use `POST` only; `GET` and `DELETE` play no part in them.

| Method | Purpose | Notes |
|---|---|---|
| `POST /mcp/` | Send a JSON-RPC message | Legacy: first call must be `initialize`, subsequent calls require `Mcp-Session-Id`. Modern: no session, each request stands alone |
| `GET /mcp/` | Open server-initiated SSE channel | Returns `405 Method Not Allowed`; we don't push notifications yet |
| `DELETE /mcp/` | Terminate session | Drops the session row; subsequent requests with that id get `404` |

Two response shapes for `POST` are both supported. The server picks
based on the client's `Accept` header:

- `Accept: application/json` → JSON envelope (default, simplest)
- `Accept: text/event-stream` → single-frame SSE response with the same
  payload wrapped in an event. Used by clients that prefer streaming
  transport even for short responses; ready for future progress
  notifications without protocol change. Legacy frames carry an event
  id; stateless ones do not, because `2026-07-28` removed `Last-Event-ID`
  resumability. Both set `X-Accel-Buffering: no` so reverse proxies
  don't hold the frame back.

![Streamable HTTP session lifecycle](./diagrams/session-lifecycle.svg)

Sessions are required after `initialize` (HTTP `400` on missing
header). The server may also terminate a session at any time; clients
that get `404` on a previously valid session id MUST start a fresh
`initialize`. The component never garbage-collects sessions on its own;
the host can schedule `gateway.pruneSessions(ctx, idleMs)` from a
cron if needed.

### Registry sync

When the host passes the declarative `tools` option to
`handleMcpRequest`, the registry is reconciled on each legacy
`initialize` and before every stateless request, since a stateless request
has no handshake to hang the sync on. The sync is change-detected: the
gateway fingerprints the list (function names + schemas + protocol
metadata + metadata, no handle creation) and compares it against the
`config.toolsFingerprint` stored at the last sync. On a match it does
nothing, so the steady-state cost is serializing and hashing the list in
memory plus a single cheap lookup; only an actual change triggers the
atomic `replaceTools`.

The stored fingerprint (like `resourcesFingerprint` and
`templatesFingerprint`) is a `sha256:<hex>` digest of the normalized
catalog JSON, not the JSON itself, so the singleton `config` row stays a
few hundred bytes however large the catalog is. Config rows written by
releases up to 2.1.1 hold the raw JSON instead; that value never equals
a digest, so the first request after upgrading re-syncs each declared
catalog once and stores the digest. Each fingerprint write also drops the
raw JSON from the other two fields, so a row close to the 1 MiB limit
only shrinks during that re-sync. No migration step is needed.

A malformed catalog (a duplicate tool name, an `x-mcp-header`
annotation that isn't statically reachable through `properties`, or a
schema whose local `$ref`s cannot be resolved within the bounded
budgets: unknown or non-local references, cycles, adjacent keywords
beside `$ref`, depth/expansion/size overruns, or a reference surviving in
a position the resolver cannot inline) fails the sync loudly and
logs which list is at fault. That is deliberate: a declarative catalog
is all-or-nothing, and silently dropping the offending tool is exactly
the drift this API exists to prevent. It does mean one bad entry takes
the endpoint down until the list is fixed.

Schema `$ref` resolution happens once, at registration: the registry
stores the inlined, self-contained schema (schemas with no
schema-position reference pass through verbatim). Inlining rather than
passing `$ref` through is a security decision as much as a compatibility
one: the runtime `Mcp-Param-*` header walk does not follow references,
so storing the resolved schema guarantees an annotation validated at
registration is the same one enforced per call.

Two properties keep that honest. Resolution is reachability-driven:
definition containers are consumed on demand and dropped from the
output, so an unused definition (a recursive type or remote `$ref` in a
generated bundle) can neither fail the catalog nor consume budget. And a
position-independent post-walk scan rejects any reference that survives
anywhere in the result, because the definitions it pointed at are gone;
that check deliberately shares no keyword tables with the walker, since
a check derived from the walker's own notion of "schema position" could
never catch a position the walker overlooked. Because the fingerprint is
computed over authored schemas, the resolver's version is folded into it,
so changing resolution semantics re-syncs existing registries instead of
leaving them advertising stale resolutions.

Hosts that prefer to register imperatively omit `tools` and call
`gateway.register` from a mutation instead; the same validation runs
there, failing the mutation with the tool named.

### Two schemas per tool

What the gateway walks and what the client is shown are not the same
document, because the two have opposite requirements.

The gateway needs the **resolved** schema: references inlined so the
`Mcp-Param-*` walk sees what registration validated. It also has to be
storable, and Convex reserves field names beginning with `$`, so the
stored copy drops `$`-prefixed keywords entirely. Without that, a tool
declaring its dialect with `$schema` fails the write from inside Convex
and takes every request to that mount down, `initialize` included.

The client needs the **authored** schema: SEP-1613 asks that `$schema`,
`$defs` and `$ref` survive to the wire, and a `$defs` entry referenced
from three places carries a name that three inlined copies do not. So
registration also stores the authored document JSON-encoded, where a `$`
is just a character, and `tools/list` serves that.

```
authored schema ─┬─ JSON string ──────────► tools/list (the client's view)
                 │
                 └─ resolve $ref ─► strip $ ─► object or JSON string ─► decode ─► Mcp-Param-* walk
```

Convex limits stored documents to 16 container levels (other values,
including function arguments, to 64). Reference expansion can exceed that
even when the authored schema is shallow. Resolved schemas with more than
12 levels are therefore stored as JSON strings, which leaves room for the
row object around them. Encoding happens before the mutation call, so a
schema past 64 levels (the storage budget allows 128) is safe in its
arguments too. The host decodes the string after the registry query,
before header enforcement, advertising a resolved fallback, or returning
rows from `gateway.listTools()`. The existing UTF-8 byte and traversal
budgets still apply, and existing object rows remain readable without a
backfill.

An encoded row that does not decode can only come from a write past the
client API, and it is only read where the row has no usable authored
copy, or for the header walk. A stateless `tools/call` then answers a
JSON-RPC internal error before authorization, whether or not the tool is
listed. Without an authored copy, `tools/list` omits that one tool and a
call that already dispatched ships no `structuredContent`. Querying the
component directly still shows the storage representation.

Versions before this encoding read the string as a schema without
properties. After a downgrade, a declarative catalog re-syncs under the
older resolver version: schemas shallow enough to store as objects are
rewritten, deeper ones fail the sync loudly. Tools registered
imperatively keep their encoded rows and lose `Mcp-Param-*` enforcement
until they are registered again.

Rows written before the authored field exists advertise the resolved
copy, exactly as they did before; bumping the resolver version re-syncs
declarative catalogs on the next request. A field name that is
unstorable for any other reason (non-ASCII, a control character) is a
property name rather than a keyword, so dropping it would change what
the schema means: those fail registration with the tool and the field
named.

### MCP Tasks (poll-first)

Tasks (`io.modelcontextprotocol/tasks`) exist only on the stateless path
and are doubly opt-in: the tool declares a `taskSupport` level and the
host configures the `tasks` handler option; without both, nothing is
advertised and every task method answers as an unknown method. A
task-augmented `tools/call` runs the full authorize pipeline, then
creates a durable task row and returns a handle instead of dispatching;
the client polls `tasks/get`, answers input rounds with
`tasks/update`, and cancels with `tasks/cancel`. A legacy
request carrying a task request is rejected loudly, never silently run
inline, and anonymous callers get the real `401` + `WWW-Authenticate`
challenge because a task they could not poll must never be created.

Every owner-facing task read or update is bound to the subject that
created the task; unknown, foreign, and expired ids are answered
identically, so a task's existence never leaks across callers. The
row's `args`, caller snapshot, and idempotency key exist for execution
and are never returned on the wire, nor written to any
`entryType: "task"` row: those carry lifecycle metadata only. A
component-executed run dispatches through `dispatch.runTool`, so it also
writes the ordinary `entryType: "tool"` row, which does record the
arguments (verbatim, since a `taskSupport` tool may not set
`metadata.auditArgs`). Every state-changing lifecycle transition writes a
task row; idempotent no-ops deliberately write none.

Execution is either component-owned (a Convex scheduled action invokes
the tool once through `dispatch.runTool`, so identity injection, error
sanitization, and auditing are the same as a synchronous call; scheduled
functions are durable, so a deploy between creation and execution loses
nothing) or host-owned via
`tasks.execute` (typically a `@convex-dev/workflow` run, finalized with
`gateway.completeTask` / `failTask` / `requireTaskInput`). Two
invariants keep the state machine honest: a cancel always wins a race
against completion, and the `onCancel` / `onInputResponses` host hooks
are at-least-once, an idempotent wire retry re-fires them, so a resume
or cancel notification that failed once stays recoverable from the
client side. See [tasks.md](./tasks.md) for the full contract.

## Request flow: `tools/call`

![tools/call dispatch flow](./diagrams/tools-call-flow.svg)

A few invariants worth pointing out:

- **Audit never alters the dispatch outcome.** Every audit write goes
  through `safeRecordAudit`, which logs and swallows its own failures.
  A successful tool mutation always returns `ok: true`, even if the
  audit row could not be inserted.
- **Audit is written *after* the tool handler returns**, outside the
  handler's try/catch, so a failing audit insert can never invert a
  committed mutation into a `-32000` error response.
- **Unknown-tool calls are not audited.** Anonymous callers can spam
  arbitrary names with arbitrary args; auditing them would let a
  drive-by attacker grow the `audit` table without bound.
- **Authorize throws are isolated.** They become `-32603` JSON-RPC
  errors with an audit entry, not HTTP 500s. The MCP client can recover.
- **Identity flows host-side only, by default.** The component receives
  `auditIdentitySubject: string | null` for audit purposes; the full
  identity object stays in the host. The one exception is a tool that
  opts in via `identityArg` (see [Identity propagation](#identity-propagation)):
  for those, the resolved caller `{ subject, claims }` is passed to
  `runTool` so the gateway can inject it into the named argument. It is
  never written to the audit log.

## Request flow: `tools/list`

![tools/list parallel filter](./diagrams/tools-list-flow.svg)

The catalog visible to a caller is exactly the set of tools the
authorize callback would let them call. An unauthenticated client sees
only public tools, and an authenticated user without a particular role
never even sees the role-gated mutations in their tool list.

The callback is invoked once per registered tool (sequentially; a
throwing callback drops only that one tool from the list, not the whole
catalog). For 5 to 20 tools that is a non-issue; if your registry grows
large, move expensive checks into `metadata` (which the callback
receives without needing to re-read the registry).

## Identity propagation

Convex validates the inbound `Authorization: Bearer <jwt>` header
against your `auth.config.ts` before any function runs. Inside the
host's `/mcp/` `httpAction`:

- `handleMcpRequest` resolves the caller once at the boundary and reuses
  the result everywhere. Resolution order: `options.resolveIdentity(token)`
  if configured and a Bearer is present (the userinfo-bridge path), else
  Convex's `ctx.auth.getUserIdentity()` validated against your
  `auth.config.ts`. Either way the shape is
  `{ subject: string; claims?: Record<string, unknown> } | null`.
- The resolved `subject` becomes `auditIdentitySubject` for the audit
  row. The full identity is also handed to the authorize callback as
  `args.identity` (so the callback works in both bridge and pure-JWT
  modes).
- The audit row stores `identity.subject` (or `null` for anonymous).

![Where the caller identity comes from](./diagrams/identity-provenance.svg)

### Injecting the caller into a tool (`identityArg`)

Tool handlers invoked via `dispatch.runTool` run inside the component,
where `ctx.auth` is **not** available, so a dispatched tool cannot read
the caller from the token. The supported channel is `identityArg`:

- Declare an argument with `mcpCallerValidator` (shape
  `{ subject: string; claims?: any }`) and name it in the tool's
  `identityArg`.
- At registration, the gateway removes that argument from the advertised
  `inputSchema`, so clients never see it.
- At request time, any client-supplied value for that argument is
  stripped (no spoofing), and the gateway injects the identity it
  resolved at the boundary right before dispatch.
- A tool that declares `identityArg` structurally needs a caller. If
  none was resolved, the call is denied as `-32001 Unauthorized` (both
  in the host handler and again inside `runTool`, so a direct component
  call can't inject `null` and trip the function's arg validator). The
  tool never runs unscoped.
- The injected argument is stripped before the audit write, so the
  caller and its claims never reach the audit log; the subject is still
  recorded in the audit row's dedicated `identitySubject` column.

```ts
// convex/invoices.ts
export const whoami = query({
  args: { caller: mcpCallerValidator },
  handler: async (_ctx, { caller }) => ({ subject: caller.subject }),
});

// convex/mcp.ts
defineMcpQuery({
  name: "invoices_whoami",
  fn: api.invoices.whoami,
  args: { caller: mcpCallerValidator },
  identityArg: "caller", // gateway fills `caller`; clients can't send it
}),
```

Whatever JWT issuer you already use (Clerk, Auth0, Pocket-ID, custom)
keeps working without glue code.

## Why some component functions are `mutation` not `internalMutation`

If you read the source you will notice that `registry.*` and
`dispatch.*` are declared as `mutation` / `query` / `action` rather than
the `internal*` variants. This is intentional and specific to Convex
components. `audit.recordEntry` is the counter-example and stays
`internalMutation`: nothing outside the component calls it, so it does
not need to be reachable from the host.

Generated component API references (`api`, `internal` exported from
`_generated/api.ts`) are both backed by `anyApi` at runtime, which
strips the public/internal marker. The rule that matters is which side
calls the function. A function the HOST must reach through
`components.mcpGateway.*` has to be public, because the component
boundary exposes only public functions. That covers most of `registry.*`,
`dispatch.*`, `sessions.*`, `mrtr.*` and `tasks.*`, plus the three
`audit` functions the host calls directly (`listEntries`,
`pruneOlderThan` and `recordResourceEntry`). A
function only the component calls, like `audit.recordEntry`, stays
`internalMutation` and is invoked through `internal.*` from inside the
component, which resolves fine. Declaring something public that the host
never calls widens the boundary for nothing.

The distinction is per FUNCTION, not per module: `audit` holds both
kinds. Judge each one by whether anything in `src/client/` calls it.

## Failure modes summary

| Failure | What the gateway does |
|---|---|
| Tool not registered | `-32602 Unknown tool` (no audit row) |
| Authorize returns `allowed: false` | `-32001 Unauthorized` if reason starts `Unauth*`, else `-32003 Forbidden`. 401 also gets `WWW-Authenticate`. (audit `denied`) |
| Authorize throws | `-32603 Authorization check failed` on the wire; the full `Authorizer threw: ...` text goes to the audit row only (audit `error`) |
| Authorize returns malformed shape | Treated as `allowed: false` with explanatory reason (audit `denied`) |
| `authorizeResource` returns malformed shape, on `resources/read` | Logged to `console.error` for every caller. For an ANONYMOUS one it also reads as a host fault rather than a denial: `-32603` on the wire, and no audit row, since the anonymous rule drops a non-`allowed` outcome. For an authenticated one the answer is unchanged (`-32003`, audit `denied`): it is the shape a pre-existing authorizer produces for the new `resource_anonymous` mode, so only that mode's answer moves |
| `authorizeResource` denies an ANONYMOUS `resources/read` | `-32001` at HTTP **401** (+ `WWW-Authenticate` when OAuth is configured) if the reason starts `Unauth*`, else `-32003` at HTTP 200. No audit row either way, since the anonymous rule drops a non-`allowed` outcome. Authenticated denials stay at HTTP 200 and are audited as before |
| Tool handler throws | `-32000 Tool execution failed` on the wire, unless it threw a `ConvexError`, which is deliberate: its `data` goes to the client, a string as is and any other value as JSON, without the runtime's `Uncaught ConvexError:` prefix and stack. Full text in the audit row (audit `error`) |
| Audit-write fails | Logged via `console.error`, swallowed. Dispatch outcome unchanged. |
| Session id missing on a non-`initialize` request | HTTP 400 |
| Session id unknown / terminated | HTTP 404 (forces fresh `initialize`) |
| Anonymous POST with `requireAuth: true` | HTTP 401 (+ `WWW-Authenticate` when OAuth is configured) before session handling, so browser clients begin OAuth. Opt-in; see [oauth.md](./oauth.md#all-private-servers-and-browser-clients-requireauth) |
| Declarative `tools` sync fails on `initialize` (e.g. duplicate tool name) | `initialize` fails loudly; cause logged via `console.error` with the `[mcp-gateway]` prefix |

## Going deeper

- [authorization.md](./authorization.md) for the authorize-callback
  contract, modes, and metadata-driven scope/role recipes
- [oauth.md](./oauth.md) for the OAuth 2.1 protected-resource discovery
  flow
- [audit-log.md](./audit-log.md) for the tool / resource / task row
  shapes, audit reading, redaction, and pruning
- [testing.md](./testing.md) for `convex-test` patterns specific to this
  component
