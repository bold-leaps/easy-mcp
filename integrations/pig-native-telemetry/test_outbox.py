#!/usr/bin/env python3
"""Deterministic, offline tests for the PiG native telemetry outbox."""

import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from outbox import LockBusy, Outbox, SendResult, _OwnerLock


class Context:
    def __init__(self, session):
        self.session = session

    def get_session_id(self):
        return self.session


class SyntheticServer:
    def __init__(self):
        self.calls = []
        self.accepted = set()
        self.fail_once = True

    def __call__(self, kind, route, body, _token):
        if kind == "post":
            if route.endswith("/reconnect"):
                return {"instance_id": "instance", "session_id": "new", "epoch": 8}
            raise AssertionError("unexpected registration")
        payload = json.loads(body)
        key = payload["idempotency_key"]
        self.calls.append((key, payload["session_id"], payload["epoch"]))
        self.accepted.add(key)
        if self.fail_once:
            self.fail_once = False
            return SendResult(False, ambiguous=True, error="receipt lost after server acceptance")
        return SendResult(True)


class TestOutbox(unittest.TestCase):
    def env(self, root):
        return {
            "PLUGIN_DATA": str(root),
            "EASY_MCP_NATIVE_TELEMETRY_URL": "http://127.0.0.1/unused",
            "EASY_MCP_NATIVE_TELEMETRY_TOKEN": "token",
            "EASY_MCP_NATIVE_INSTANCE_ID": "instance",
            "EASY_MCP_NATIVE_EPOCH": "7",
            "EASY_MCP_NATIVE_AGENT_ID": "pig",
        }

    def test_ambiguous_receipt_is_not_resent_implicitly_and_can_be_reconciled(self):
        with tempfile.TemporaryDirectory() as directory:
            server = SyntheticServer()
            outbox = Outbox(directory, env=self.env(directory), sender=server)
            first = outbox.emit("turn_start", Context("session"))
            self.assertTrue(first["receipt_unknown"])
            state = json.loads(Path(directory, "outbox.json").read_text())
            event_id = state["pending"][0]["event_id"]
            outbox.emit("turn_end", Context("session"))
            self.assertEqual([call[0] for call in server.calls], [event_id, "instance:session:7:2"])
            self.assertTrue(outbox.retry_uncertain(event_id))
            self.assertEqual([call[0] for call in server.calls].count(event_id), 2)
            self.assertEqual(json.loads(Path(directory, "outbox.json").read_text())["pending"], [])

    def test_reconnect_fences_old_epoch_and_restarts_sequence_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            server = SyntheticServer()
            outbox = Outbox(directory, env=self.env(directory), sender=server)
            first = outbox.emit("turn_start", Context("old"))
            self.assertTrue(first["receipt_unknown"])
            outbox.emit("turn_end", Context("new"))
            self.assertEqual(server.calls[-1], ("instance:new:8:1", "new", 8))
            self.assertNotIn(("instance:old:7:1", "old", 7), server.calls[1:])
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual(state["registration"]["epoch"], 8)
            self.assertEqual(state["sequence"]["instance:new:8"], 1)

    def test_lock_is_owner_only_and_dead_owner_is_recoverable(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = _OwnerLock(root / "outbox.lock", now=time.time, stale_seconds=0.01, wait_seconds=0.001, timeout_seconds=0.02)
            first.acquire()
            second = _OwnerLock(root / "outbox.lock", now=time.time, stale_seconds=0.01, wait_seconds=0.001, timeout_seconds=0.02)
            second.release()
            self.assertTrue((root / "outbox.lock").exists())
            with self.assertRaises(LockBusy):
                second.acquire()
            first.release()
            lock = root / "outbox.lock"
            lock.mkdir()
            (lock / "owner.json").write_text(json.dumps({"token": "dead", "pid": 99999999, "acquired_at": time.time() - 10}))
            recovered = _OwnerLock(lock, now=time.time, stale_seconds=0.01, wait_seconds=0.001, timeout_seconds=0.1)
            recovered.acquire()
            recovered.release()
            self.assertFalse(lock.exists())

    def test_simultaneous_python_subprocesses_preserve_unique_sequences(self):
        received = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers["Content-Length"])
                received.append(json.loads(self.rfile.read(size)))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *_args):
                pass

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                script = """
import sys
sys.path.insert(0, sys.argv[2])
from outbox import Outbox
class C:
    def get_session_id(self): return 'shared'
outbox = Outbox(sys.argv[1], env={
    'PLUGIN_DATA': sys.argv[1],
    'EASY_MCP_NATIVE_TELEMETRY_URL': sys.argv[3],
    'EASY_MCP_NATIVE_TELEMETRY_TOKEN': 'token',
    'EASY_MCP_NATIVE_INSTANCE_ID': 'instance',
    'EASY_MCP_NATIVE_EPOCH': '7',
})
for _ in range(8):
    result = outbox.emit('turn_start', C())
    if result.get('lock_timeout'): raise SystemExit('lock timeout')
"""
                processes = []
                for _ in range(4):
                    processes.append(subprocess.Popen([sys.executable, "-c", script, directory, str(Path(__file__).parent), f"http://127.0.0.1:{httpd.server_port}"]))
                for process in processes:
                    self.assertEqual(process.wait(timeout=10), 0)
                self.assertEqual(len(received), 32)
                sequences = sorted(item["sequence"] for item in received)
                self.assertEqual(sequences, list(range(1, 33)))
                self.assertEqual(len({item["idempotency_key"] for item in received}), 32)
                state = json.loads(Path(directory, "outbox.json").read_text())
                self.assertEqual(state["sequence"]["instance:shared:7"], 32)
                self.assertEqual(state["pending"], [])
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

    def test_stale_epoch_record_is_fenced_before_transport(self):
        with tempfile.TemporaryDirectory() as directory:
            server = SyntheticServer()
            outbox = Outbox(directory, env=self.env(directory), sender=server)
            outbox.emit("turn_start", Context("session"))
            state_path = Path(directory, "outbox.json")
            state = json.loads(state_path.read_text())
            state["pending"] = [{"event_id": "old", "status": "pending", "body": json.dumps({"instance_id": "instance", "session_id": "session", "epoch": 6}), "payload": {"instance_id": "instance", "session_id": "session", "epoch": 6}}]
            state_path.write_text(json.dumps(state))
            outbox.emit("turn_end", Context("session"))
            self.assertTrue(all(call[2] == 7 for call in server.calls))
            self.assertEqual(json.loads(state_path.read_text())["stale_fenced"], 1)

    def test_bounded_state_rejects_without_dropping_existing_pending(self):
        with tempfile.TemporaryDirectory() as directory:
            server = lambda *_args: SendResult(False, ambiguous=True, error="offline")
            outbox = Outbox(directory, env=self.env(directory), sender=server, max_pending=1)
            self.assertTrue(outbox.emit("turn_start", Context("session"))["receipt_unknown"])
            result = outbox.emit("turn_end", Context("session"))
            self.assertTrue(result["outbox_full"])
            self.assertEqual(len(json.loads(Path(directory, "outbox.json").read_text())["pending"]), 1)


if __name__ == "__main__":
    unittest.main()

