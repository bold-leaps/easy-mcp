#!/usr/bin/env python3
"""PiG 0.5.x extension: opt-in, lifecycle-only local telemetry."""

import json
import os
import socket
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen

import pig_sdk

MAX_BYTES = 4096
MAX_PENDING = 32
EVENTS = {
    pig_sdk.EVENT_SESSION_START: "session_start",
    pig_sdk.EVENT_SESSION_INFO_CHANGED: "session_info_changed",
    pig_sdk.EVENT_SESSION_SHUTDOWN: "session_shutdown",
    pig_sdk.EVENT_TURN_START: "turn_start",
    pig_sdk.EVENT_TURN_END: "turn_end",
    pig_sdk.EVENT_AGENT_END: "agent_end",
    pig_sdk.EVENT_AGENT_SETTLED: "agent_settled",
}


def _target():
    value = os.environ.get("EASY_MCP_NATIVE_TELEMETRY_URL", "")
    if value.startswith("unix://"):
        path = value[7:]
        return ("unix", path) if path.startswith("/") else None
    parsed = urlparse(value)
    if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        return None
    return ("http", parsed)


class Outbox:
    def __init__(self):
        self.root = Path(os.environ.get("PLUGIN_DATA", ""))
        self.token = os.environ.get("EASY_MCP_NATIVE_TELEMETRY_TOKEN", "")
        self.pairing = os.environ.get("EASY_MCP_NATIVE_PAIRING_CODE", "")
        self.instance = os.environ.get("EASY_MCP_NATIVE_INSTANCE_ID", "")
        self.epoch = os.environ.get("EASY_MCP_NATIVE_EPOCH", "")
        self.target = _target()
        if self.root and (self.token or self.pairing) and self.target:
            self.root.mkdir(parents=True, exist_ok=True)
            os.chmod(self.root, 0o700)
            self.file = self.root / "outbox.json"
        else:
            self.file = None

    def emit(self, event_name, ctx, readiness=None):
        if self.file is None:
            return
        session_id = str(ctx.get_session_id())[:160]
        try:
            state = json.loads(self.file.read_text())
        except Exception:
            state = {"sequence": {}, "pending": []}
        registration = state.get("registration")
        if not registration and self.token and self.instance and self.epoch:
            registration = {"token": self.token, "instance_id": self.instance, "epoch": int(self.epoch), "session_id": session_id}
        if not registration and self.pairing:
            try:
                registration = self._post("/native-telemetry/v1/register", {"pairing_code": self.pairing, "project_root": os.environ.get("EASY_MCP_NATIVE_PROJECT_ROOT", ""), "client_family": "pig", "client_version": os.environ.get("EASY_MCP_NATIVE_CLIENT_VERSION", "unknown"), "client_session_id": session_id, "agent_id": os.environ.get("EASY_MCP_NATIVE_AGENT_ID")})
                state["registration"] = registration
            except Exception:
                return
        if not registration:
            return
        if registration.get("session_id") != session_id:
            try:
                updated = self._post("/native-telemetry/v1/reconnect", {"previous_session_id": registration["session_id"], "session_id": session_id}, registration["token"])
                if not updated.get("session_id") or not isinstance(updated.get("epoch"), int):
                    return
                state["pending"] = []
                state["sequence"] = {session_id: 0}
                registration.update(updated); state["registration"] = registration
            except Exception:
                return
        sequence = int(state.get("sequence", {}).get(session_id, 0)) + 1
        state.setdefault("sequence", {})[session_id] = sequence
        fields = {"execution": "working", "settlement": "unknown", "readiness": readiness or "unknown", "source": "pig-extension"}
        if event_name == "session_shutdown": fields["execution"] = "closed"
        if event_name == "agent_settled": fields.update(execution="settled", settlement="settled")
        payload = {"protocol_version": "native-telemetry-v1", "instance_id": registration["instance_id"], "session_id": session_id, "epoch": int(registration["epoch"]), "event_type": "pig." + event_name, "sequence": sequence, "idempotency_key": f"{session_id}:{sequence}:{event_name}", "fields": fields}
        if os.environ.get("EASY_MCP_NATIVE_AGENT_ID"):
            payload["agent_id"] = os.environ["EASY_MCP_NATIVE_AGENT_ID"][:80]
        body = json.dumps(payload, separators=(",", ":"))
        if len(body.encode()) > MAX_BYTES: return
        state.setdefault("pending", []).append(body)
        state["pending"] = state["pending"][-MAX_PENDING:]
        self._send(state, registration["token"])

    def _post(self, route, payload, token=""):
        body = json.dumps(payload, separators=(",", ":")).encode()
        if self.target[0] == "unix":
            raise OSError("registration over unix socket is not supported by this adapter")
        request = Request(self.target[1]._replace(path=route).geturl(), data=body, headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        with urlopen(request, timeout=0.25) as response:
            result = json.loads(response.read().decode())
            if response.status < 200 or response.status >= 300: raise OSError("request rejected")
            return result

    def _send(self, state, token):
        while state["pending"]:
            body = state["pending"][0].encode()
            try:
                if self.target[0] == "unix":
                    raise OSError("Unix telemetry transport requires a receipt-capable adapter")
                else:
                    request = Request(self.target[1]._replace(path="/native-telemetry/v1/events").geturl(), data=body, headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
                    with urlopen(request, timeout=0.25) as response:
                        if response.status < 200 or response.status >= 300: raise OSError("receipt rejected")
                state["pending"].pop(0)
            except Exception:
                break
        temp = self.file.with_suffix(".tmp"); temp.write_text(json.dumps(state, separators=(",", ":"))); os.chmod(temp, 0o600); temp.replace(self.file); os.chmod(self.file, 0o600)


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
