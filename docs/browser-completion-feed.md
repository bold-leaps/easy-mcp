# Browser completion observer feed

This branch implements the first narrow Plan 05 server milestone: a
read-only, legacy structured-task completion feed for a reviewed Chrome or
Firefox extension. It is separate from the hard-disabled native agent and
observer interfaces.

The capability is off unless `EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED=1` is
explicitly supplied and a pinned `EASY_MCP_BROWSER_SERVER_ID` is configured.
Human provisioning and revocation use the local admin routes:

- `POST /api/browser-observer/provision` with an explicit scope object;
- `POST /api/browser-observer/revoke` with `subscription_id`.

The local dashboard exposes the same workflow without shell commands: it shows
whether the feed is explicitly enabled, lists fresh server-verified enabled
agent targets and retained exact task IDs, and lets the human select a scope.
The one-time observer token is displayed only in that local dashboard response;
the options/status endpoints return server, workspace, subscription, and
revocation metadata but never the token. No live provisioning or remote admin
workflow is enabled.

Provisioning returns the observer token once. It is never written to event
records, URLs, logs, prompts, or page/content-script messages. A subscription
is pinned to a nonempty server ID, canonical project root and derived workspace
ID. It requires either an explicit bounded task-ID allowlist or an explicit
bounded `agent_bindings` allowlist containing the server-owned `agent_id`,
`session_id`, and `pane_identity` returned for a verified target. A binding
matches only future tasks whose submitted task record contains that exact
target identity; it does not authorize an agent ID alone, a pane lookup, or a
recycled pane. Human provisioning validates each binding against the current
server-owned target before issuing a token. The observer credential is read-only;
it cannot enable agents, submit tasks, access supervisor tools, or use the
native event feed.

## Versioned wire contract

`GET /browser/completions?after_cursor=<n>&limit=<n>` uses an
`Authorization: Bearer <observer-token>` header and returns:

```json
{
  "protocol_version": 1,
  "server_id": "pinned-installation-id",
  "workspace_id": "workspace-…",
  "subscription_id": "subscription-…",
  "events": [{
    "protocol_version": 1,
    "event_id": "completion-…",
    "cursor": 1,
    "task_id": "…",
    "agent_id": "tab:…/pane:…",
    "outcome": "completed",
    "event_kind": "completion",
    "server_observed_at": "…",
    "verification_status": "unverified",
    "revision": "…"
  }],
  "next_cursor": 1,
  "replay_gap": false,
  "first_cursor": 1,
  "server_time": "…",
  "catalog_revision": "browser-completion-feed-v1"
}
```

Events are created only from validated terminal result files already accepted
by `agent-tasks`; pane capture, idle state, atime, prompts and summaries never
create an event. Supervisor verification is reported separately as
`verification_status`, and is never inferred from the task outcome. Invalid,
missing, legacy-orphan or nonterminal results are withheld. Corrected accepted
results receive one `event_kind=correction` revision event. A verification-only
change receives `event_kind=verification_update` with the same completion
revision; it does not create another “done” completion. Observed timestamps,
heartbeat/terminal availability and other non-result changes do not create an
event. A durable per-task emission authority survives event eviction and
restart, so repeated polling cannot recreate an older completion.

The durable event store retains a bounded history with a global numeric cursor
high-water and retention boundary. A cursor older than that boundary returns
`replay_gap=true` even when the subscription has no matching retained event.
When a page is full and matching events remain, `next_cursor` is the last
delivered matching cursor; otherwise, including an empty matching page, it is
the global high-water. Cursor and limit values are validated integers before
the task registry is reconciled, and task IDs are strict UUIDv4 values. A
server-ID/workspace mismatch is rejected. The client must show a gap explicitly
rather than inventing notifications. Server restart preserves
credentials and events under the private Easy MCP storage root. Revocation and
scope mismatch fail closed. No live extension is installed or configured by
this implementation; draft preparation and ChatGPT UI integration remain the
separate browser workstream.

The event envelope identity is the tuple `server_id`, `workspace_id`,
`subscription_id`, and numeric `cursor`; each event additionally carries a
stable `event_id`, strict UUID `task_id`, `event_kind`, and `revision`.
Credential and emission registries fail closed at capacity; active credentials
and retained task authority are never silently evicted. If credential capacity
is exhausted, revoke an existing subscription before provisioning another; a
revoked credential cannot be reused, so reprovisioning returns a new token and
subscription. Changing the server identity against an existing feed store is
also rejected rather than reusing its emission authority.

Retention is global across workspaces and server identities, so one busy feed
can exhaust the bounded authority/event store for all feeds. Agent-binding
monitoring remains limited to the exact server-owned session and pane identity
verified at human provisioning; a missing, replaced, or recycled target does
not authorize a new task. Exact task scopes remain the safest option.
