# PiG native telemetry adapter

PiG `0.5.1+1.3.0.1402973a` exposes a verified extension SDK. Its local SDK source defines session, turn, agent, and tool lifecycle events; its context exposes `get_session_id()` and `is_idle()`. The adapter in `main.py` uses only those bounded lifecycle APIs.

It emits startup/session/turn/agent lifecycle telemetry and uses the host `is_idle()` result as a distinct readiness signal. `agent_end` is a run-end candidate only; it is not treated as settled or ready. No prompt, reasoning, credentials, tool arguments, or tool output are emitted. Delivery is opt-in and limited to explicitly configured loopback HTTP or Unix socket endpoints with a local bearer credential. Configuration and outbox files are owner-only.

The persistent outbox is process-safe: registration, reconnect, sequence allocation, queue flushing, and state replacement share an owner-verified lock with bounded dead-owner recovery. State replacement is atomic and sequences are scoped by instance, session, and epoch. A lost receipt leaves the event in an explicit `uncertain` state; ordinary lifecycle emission never resends it. Supervisory reconciliation may confirm delivery or explicitly retry the same idempotency key, allowing a deduplicating server to recover without duplicate telemetry. Events from an old session or epoch are fenced before transport, and the queue is bounded by both event count and serialized state size.

Registration and reconnect are also state-changing requests. A scoped intent is
persisted before either request and is cleared only after a fully validated
response. A lost or malformed response leaves the intent unresolved and blocks
ordinary retries and event sends. Recovery requires an explicit fresh human
pairing, or an authenticated reconciliation mechanism supplied by the server;
this adapter does not invent or silently retry either operation. A one-use
pairing cannot recover a lost registration response by replaying the same code.

Offline fresh-pairing procedure: stop every PiG extension writer; preserve the
old `PLUGIN_DATA` directory and its unresolved `outbox.json` for review; obtain
a new pairing code through the approved human/server workflow; configure the
new pairing with a new empty `PLUGIN_DATA` directory; and start the extension
there. Do not copy unresolved events into the new directory. The old stable
`outbox.lock` is a regular file protected by POSIX `flock`; never delete or
replace it while a writer may be active. Legacy directory locks fail closed and
must be migrated only after all old writers are stopped, without the adapter
deleting an active lock. There is currently no authenticated reconciliation API
implemented by this adapter or assumed from the server.

Disposable verification used the installed commands `pig extension init <temporary-dir>/ext --lang python --isolated --json` and `pig install <temporary-dir>/ext --validate-only --json`. Both succeeded without a model request, credentials, installation, or persistent configuration change. This package does not call `pig install`, modify `~/.pig`, pair, or send until a human configures the endpoint.

Run the Python outbox suite explicitly: `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest -v integrations/pig-native-telemetry/test_outbox.py`. Node test discovery does not include these Python controls.
