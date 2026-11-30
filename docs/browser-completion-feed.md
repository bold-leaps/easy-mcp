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

Provisioning returns the observer token once. It is never written to event
records, URLs, logs, prompts, or page/content-script messages. A subscription
is pinned to a nonempty server ID, canonical project root and derived workspace
ID, and requires an explicit bounded task-ID allowlist (optional bounded agent
IDs further narrow it). This milestone observes only exact approved task IDs;
it does not monitor a pane or same-named replacement. The observer credential is read-only;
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

The durable event store retains a bounded history with a global cursor
high-water and retention boundary. A cursor older than that boundary returns
`replay_gap=true` even when the subscription has no matching retained event;
`next_cursor` advances to the high-water so empty scopes do not loop. Cursor
values must be nonnegative integers, and a server-ID/workspace mismatch is
rejected. The client must show a gap explicitly rather than inventing
notifications. Server restart preserves
credentials and events under the private Easy MCP storage root. Revocation and
scope mismatch fail closed. No live extension is installed or configured by
this implementation; draft preparation and ChatGPT UI integration remain the
separate browser workstream.
