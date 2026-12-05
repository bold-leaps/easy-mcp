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
            self.assertEqual([call[0] for call in server.calls], [event_id])
            self.assertTrue(outbox.retry_uncertain(event_id))
            self.assertEqual([call[0] for call in server.calls], [event_id, event_id, "instance:session:7:2"])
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
            lock = Path(directory) / "outbox.lock"
            def owner():
                return _OwnerLock(lock, now=time.time, stale_seconds=0.01,
                                  wait_seconds=0.001, timeout_seconds=0.1)
            first, second = owner(), owner()
            first.acquire()
            inode = lock.stat().st_ino
            second.release()
            with self.assertRaises(LockBusy):
                second.acquire()
            first.release()
            self.assertEqual(lock.stat().st_ino, inode)
            script = """
import sys, time
sys.path.insert(0, sys.argv[2])
from outbox import _OwnerLock
from pathlib import Path
lock = _OwnerLock(Path(sys.argv[1]), now=time.time, stale_seconds=0.01,
                  wait_seconds=0.001, timeout_seconds=0.1)
lock.acquire()
print('locked', flush=True)
time.sleep(30)
"""
            child = subprocess.Popen([sys.executable, "-c", script, str(lock),
                                      str(Path(__file__).parent)], stdout=subprocess.PIPE,
                                     text=True)
            try:
                self.assertEqual(child.stdout.readline().strip(), "locked")
                with self.assertRaises(LockBusy):
                    second.acquire()
            finally:
                child.kill()
                child.wait(timeout=5)
                child.stdout.close()
            second.acquire()
            second.release()
            self.assertEqual(lock.stat().st_ino, inode)

    def test_legacy_directory_lock_and_symlink_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            lock = root / "outbox.lock"
            lock.mkdir()
            marker = lock / "owner.json"
            marker.write_text("legacy owner")
            def owner():
                return _OwnerLock(lock, now=time.time, stale_seconds=0.01,
                                  wait_seconds=0.001, timeout_seconds=0.1)
            with self.assertRaises(LockBusy):
                owner().acquire()
            self.assertEqual(marker.read_text(), "legacy owner")
            marker.unlink()
            lock.rmdir()
            target = root / "target"
            target.write_text("untouched")
            lock.symlink_to(target)
            with self.assertRaises(LockBusy):
                owner().acquire()
            self.assertEqual(target.read_text(), "untouched")


    def test_simultaneous_python_subprocesses_preserve_unique_sequences(self):
        received = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                size = int(self.headers["Content-Length"])
                payload = json.loads(self.rfile.read(size))
                received.append(payload)
                receipt = json.dumps({**payload, "event_id": "receipt-" + str(payload["sequence"])}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(receipt)))
                self.end_headers()
                self.wfile.write(receipt)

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


    def test_rejected_credential_does_not_automatically_repair_or_drop_head(self):
        calls = []
        def sender(kind, route, body, token):
            calls.append((kind, route))
            if kind == "post":
                return {"token": "fixture-token", "instance_id": "instance",
                        "session_id": "session", "epoch": 1}
            return SendResult(False, ambiguous=False, error="HTTP 401")

        with tempfile.TemporaryDirectory() as directory:
            env = self.env(directory)
            for key in ("TELEMETRY_TOKEN", "INSTANCE_ID", "EPOCH"):
                env.pop("EASY_MCP_NATIVE_" + key)
            env["EASY_MCP_NATIVE_PAIRING_CODE"] = "fixture-pairing"
            outbox = Outbox(directory, env=env, sender=sender)
            self.assertTrue(outbox.emit("turn_start", Context("session"))["delivery_rejected"])
            self.assertTrue(outbox.emit("turn_end", Context("session"))["delivery_rejected"])
            self.assertEqual(calls, [
                ("post", "/native-telemetry/v1/register"),
                ("event", "/native-telemetry/v1/events"),
            ])
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual([row["status"] for row in state["pending"]], ["rejected", "pending"])
            self.assertEqual(state["registration"]["token"], "fixture-token")

    def test_http_request_and_exact_receipt_contract_matches_native_routes(self):
        requests = []
        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                requests.append((self.path, dict(self.headers), body))
                if self.path.endswith("/register"):
                    receipt = {"token": "fixture-token", "instance_id": "instance",
                               "session_id": body["client_session_id"], "epoch": 3}
                else:
                    receipt = {key: body[key] for key in
                               ("instance_id", "session_id", "epoch", "sequence", "idempotency_key")}
                    receipt["event_id"] = "fixture-receipt"
                raw = json.dumps(receipt).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            def log_message(self, *_args):
                pass

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                env = self.env(directory)
                for key in ("TELEMETRY_TOKEN", "INSTANCE_ID", "EPOCH"):
                    env.pop("EASY_MCP_NATIVE_" + key)
                env["EASY_MCP_NATIVE_PAIRING_CODE"] = "fixture-pairing"
                env["EASY_MCP_NATIVE_PROJECT_ROOT"] = "/tmp/project"
                env["EASY_MCP_NATIVE_TELEMETRY_URL"] = f"http://127.0.0.1:{httpd.server_port}/ignored"
                outbox = Outbox(directory, env=env)
                self.assertTrue(outbox.emit("turn_start", Context("session"))["sent"])
                self.assertEqual([r[0] for r in requests], [
                    "/native-telemetry/v1/register", "/native-telemetry/v1/events"])
                self.assertEqual(requests[0][1]["Content-Type"], "application/json")
                self.assertEqual(requests[1][1]["Authorization"], "Bearer fixture-token")
                event = requests[1][2]
                self.assertTrue({"protocol_version", "instance_id", "session_id", "epoch",
                                 "event_type", "sequence", "idempotency_key", "fields"}.issubset(event))
                self.assertEqual((event["instance_id"], event["session_id"], event["epoch"], event["sequence"]),
                                 ("instance", "session", 3, 1))
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)

    def test_definite_rejection_blocks_later_sequences(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            def sender(_kind, _route, body, _token):
                calls.append(json.loads(body)["sequence"])
                return SendResult(False, ambiguous=False, error="HTTP 400")
            outbox = Outbox(directory, env=self.env(directory), sender=sender)
            self.assertTrue(outbox.emit("turn_start", Context("session"))["delivery_rejected"])
            self.assertTrue(outbox.emit("turn_end", Context("session"))["delivery_rejected"])
            self.assertEqual(calls, [1])
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual([item["status"] for item in state["pending"]], ["rejected", "pending"])
            self.assertFalse(outbox.retry_uncertain(state["pending"][0]["event_id"]))

    def test_crash_before_receipt_leaves_durable_uncertain_head(self):
        class SimulatedCrash(BaseException):
            pass
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            def crash(_kind, _route, body, _token):
                calls.append(json.loads(body)["sequence"])
                state = json.loads(Path(directory, "outbox.json").read_text())
                self.assertEqual(state["pending"][0]["status"], "uncertain")
                raise SimulatedCrash()
            outbox = Outbox(directory, env=self.env(directory), sender=crash)
            with self.assertRaises(SimulatedCrash):
                outbox.emit("turn_start", Context("session"))
            recovered = Outbox(directory, env=self.env(directory), sender=lambda *args: calls.append("unexpected") or SendResult(True))
            self.assertTrue(recovered.emit("turn_end", Context("session"))["receipt_unknown"])
            self.assertEqual(calls, [1])
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual([item["payload"]["sequence"] for item in state["pending"]], [1, 2])

    def test_corrupt_state_does_not_restart_sequence_allocation(self):
        with tempfile.TemporaryDirectory() as directory:
            state_path = Path(directory, "outbox.json")
            state_path.write_text("{broken")
            calls = []
            outbox = Outbox(directory, env=self.env(directory), sender=lambda *args: calls.append(args) or SendResult(True))
            self.assertTrue(outbox.emit("turn_start", Context("session"))["delivery_failed"])
            self.assertEqual(calls, [])
            self.assertEqual(state_path.read_text(), "{broken")

    def test_unconfigured_plugin_data_never_creates_outbox(self):
        env = self.env("unused")
        del env["PLUGIN_DATA"]
        outbox = Outbox(env=env, sender=lambda *_: SendResult(True))
        self.assertIsNone(outbox.file)
        self.assertEqual(outbox.emit("turn_start", Context("session")), {"sent": False, "opted_in": False})

    def test_registration_lost_response_is_durable_and_not_retried(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            env = self.env(directory)
            del env["EASY_MCP_NATIVE_TELEMETRY_TOKEN"]
            del env["EASY_MCP_NATIVE_INSTANCE_ID"]
            del env["EASY_MCP_NATIVE_EPOCH"]
            env["EASY_MCP_NATIVE_PAIRING_CODE"] = "one-use-pairing"

            def lost_registration(kind, route, _body, _token):
                calls.append((kind, route))
                raise OSError("connection closed after server accepted registration")

            outbox = Outbox(directory, env=env, sender=lost_registration)
            self.assertTrue(outbox.emit("turn_start", Context("session"))["delivery_failed"])
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual(state["registration_intent"]["state"], "uncertain")
            recovered = Outbox(directory, env=env, sender=lambda *args: calls.append(args) or {"token": "must-not-use"})
            self.assertTrue(recovered.emit("turn_end", Context("session"))["delivery_failed"])
            self.assertEqual(len(calls), 1)

    def test_malformed_registration_receipt_blocks_pairing_replay(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            env = self.env(directory)
            for key in ("EASY_MCP_NATIVE_TELEMETRY_TOKEN", "EASY_MCP_NATIVE_INSTANCE_ID", "EASY_MCP_NATIVE_EPOCH"):
                del env[key]
            env["EASY_MCP_NATIVE_PAIRING_CODE"] = "one-use-pairing"

            def malformed(kind, route, _body, _token):
                calls.append(route)
                return {"session_id": "session", "epoch": 1}

            outbox = Outbox(directory, env=env, sender=malformed)
            self.assertTrue(outbox.emit("turn_start", Context("session"))["delivery_failed"])
            self.assertEqual(json.loads(Path(directory, "outbox.json").read_text())["registration_intent"]["state"], "uncertain")
            self.assertTrue(outbox.emit("turn_end", Context("session"))["delivery_failed"])
            self.assertEqual(calls, ["/native-telemetry/v1/register"])

    def test_reconnect_lost_response_blocks_event_send_and_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []
            env = self.env(directory)

            def lost_reconnect(kind, route, _body, _token):
                calls.append(route)
                if route.endswith("/events"):
                    return SendResult(True)
                raise OSError("connection closed after server advanced epoch")

            outbox = Outbox(directory, env=env, sender=lost_reconnect)
            self.assertTrue(outbox.emit("turn_start", Context("old"))["sent"])
            self.assertTrue(outbox.emit("turn_end", Context("new"))["delivery_failed"])
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual(state["reconnect_intent"]["state"], "uncertain")
            self.assertTrue(outbox.emit("agent_end", Context("new"))["delivery_failed"])
            self.assertEqual(calls, ["/native-telemetry/v1/events", "/native-telemetry/v1/reconnect"])

    def test_unresolved_reconnect_intent_blocks_reconcile_without_mutation(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []

            def lost_reconnect(kind, route, _body, _token):
                calls.append(route)
                if route.endswith("/events"):
                    return SendResult(False, ambiguous=True, error="receipt lost")
                raise OSError("connection closed after server advanced epoch")

            outbox = Outbox(directory, env=self.env(directory), sender=lost_reconnect)
            outbox.emit("turn_start", Context("old"))
            state_path = Path(directory, "outbox.json")
            event_id = json.loads(state_path.read_text())["pending"][0]["event_id"]
            outbox.emit("turn_end", Context("new"))
            before = state_path.read_bytes()
            calls_before = list(calls)
            self.assertFalse(outbox.retry_uncertain(event_id))
            self.assertFalse(outbox.reconcile(event_id, True))
            self.assertEqual(calls, calls_before)
            self.assertEqual(state_path.read_bytes(), before)

    def test_malformed_intents_fail_closed_without_reconcile_mutation(self):
        with tempfile.TemporaryDirectory() as directory:
            outbox = Outbox(directory, env=self.env(directory), sender=lambda *args: (_ for _ in ()).throw(AssertionError("network send")))
            state_path = Path(directory, "outbox.json")
            state_path.write_text(json.dumps({
                "version": 2,
                "sequence": {"instance:session:7": 1},
                "pending": [{"event_id": "event-1", "status": "uncertain", "body": json.dumps({"instance_id": "instance", "session_id": "session", "epoch": 7})}],
                "registration": {"token": "token", "instance_id": "instance", "session_id": "session", "epoch": 7},
                "reconnect_intent": {"state": "uncertain", "request_id": "missing-session"},
            }))
            before = state_path.read_bytes()
            self.assertFalse(outbox.retry_uncertain("event-1"))
            self.assertFalse(outbox.reconcile("event-1", True))
            self.assertEqual(state_path.read_bytes(), before)

    def test_crash_before_registration_receipt_leaves_pending_intent(self):
        class SimulatedCrash(BaseException):
            pass

        with tempfile.TemporaryDirectory() as directory:
            env = self.env(directory)
            for key in ("EASY_MCP_NATIVE_TELEMETRY_TOKEN", "EASY_MCP_NATIVE_INSTANCE_ID", "EASY_MCP_NATIVE_EPOCH"):
                del env[key]
            env["EASY_MCP_NATIVE_PAIRING_CODE"] = "one-use-pairing"

            def crash(*_args):
                raise SimulatedCrash()

            with self.assertRaises(SimulatedCrash):
                Outbox(directory, env=env, sender=crash).emit("turn_start", Context("session"))
            state = json.loads(Path(directory, "outbox.json").read_text())
            self.assertEqual(state["registration_intent"]["state"], "pending")
            calls = []
            recovered = Outbox(directory, env=env, sender=lambda *args: calls.append(args) or {"token": "must-not-use"})
            self.assertTrue(recovered.emit("turn_end", Context("session"))["delivery_failed"])
            self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
