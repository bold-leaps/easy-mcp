# Browser completion observer feed

This branch implements the first narrow Plan 05 server milestone: a
read-only, legacy structured-task completion feed for a reviewed Chrome or
Firefox extension. It is separate from the hard-disabled native agent and
observer interfaces.

The capability is off unless `EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED=1` is
explicitly supplied and a pinned `EASY_MCP_BROWSER_SERVER_ID` is configured.
Human provisioning and revocation use the local admin routes:

- `POST /api/browser-observer/provision` with an optional scope object;
- `POST /api/browser-observer/revoke` with `subscription_id`.

Provisioning returns the observer token once. It is never written to event
records, URLs, logs, prompts, or page/content-script messages. A subscription
is pinned to the server ID, canonical project root and derived workspace ID,
with optional task and agent allowlists. The observer credential is read-only;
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
results receive a new bounded revision event; duplicate polling does not.

The durable event store retains a bounded history. A cursor older than the
retained scoped history returns `replay_gap=true`; the client must show that
loss explicitly rather than inventing notifications. Server restart preserves
credentials and events under the private Easy MCP storage root. Revocation and
scope mismatch fail closed. No live extension is installed or configured by
this implementation; draft preparation and ChatGPT UI integration remain the
separate browser workstream.
