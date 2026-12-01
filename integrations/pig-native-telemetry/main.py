#!/usr/bin/env python3
"""PiG 0.5.x extension: opt-in, lifecycle-only local telemetry."""

import pig_sdk

from outbox import Outbox

EVENTS = {
    pig_sdk.EVENT_SESSION_START: "session_start",
    pig_sdk.EVENT_SESSION_INFO_CHANGED: "session_info_changed",
    pig_sdk.EVENT_SESSION_SHUTDOWN: "session_shutdown",
    pig_sdk.EVENT_TURN_START: "turn_start",
    pig_sdk.EVENT_TURN_END: "turn_end",
    pig_sdk.EVENT_AGENT_END: "agent_end",
    pig_sdk.EVENT_AGENT_SETTLED: "agent_settled",
}


def main():
    ext = pig_sdk.Extension("easy-mcp-native-telemetry")
    outbox = Outbox()

    def handler(event_name, _event, ctx):
        readiness = None
        if event_name in {"turn_end", "agent_end", "agent_settled"}:
            try: readiness = "ready" if ctx.is_idle() else "not_ready"
            except Exception: readiness = "unknown"
        outbox.emit(event_name, ctx, readiness)

    for event_name in EVENTS:
        ext.on_event(event_name, lambda event, ctx, name=EVENTS[event_name]: handler(name, event, ctx))
    ext.run()


if __name__ == "__main__": main()
