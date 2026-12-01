"""Process-safe, bounded native-telemetry outbox for the PiG extension.

The outbox deliberately treats an unsuccessful network operation as ambiguous:
the server may have accepted the event before the client lost its receipt.  An
ambiguous event is therefore never retried by ordinary emission.  Supervisory
code can explicitly reconcile it or retry the same idempotency key.
"""

from __future__ import annotations

import errno
import json
import os
import socket
import tempfile
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import ParseResult
from urllib.request import Request, urlopen


MAX_BYTES = 4096
MAX_PENDING = 32
MAX_STATE_BYTES = 256 * 1024
LOCK_STALE_SECONDS = 5.0
LOCK_WAIT_SECONDS = 0.025
LOCK_TIMEOUT_SECONDS = 2.0
MAX_STALE_RECOVERIES = 3


class LockBusy(RuntimeError):
    """The outbox is owned by a live process or could not be recovered."""


@dataclass(frozen=True)
class SendResult:
    accepted: bool
    ambiguous: bool = False
    error: str = ""


class _OwnerLock:
    def __init__(self, path: Path, *, now, stale_seconds, wait_seconds, timeout_seconds):
        self.path = path
        self.now = now
        self.stale_seconds = stale_seconds
        self.wait_seconds = wait_seconds
        self.timeout_seconds = timeout_seconds
        self.token = uuid.uuid4().hex
        self.owner_path = path / "owner.json"

    @staticmethod
    def _alive(pid: int) -> bool:
        if pid <= 0:
            return False
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except OSError:
            return False
        return True

    def _is_stale(self) -> bool:
        try:
            owner = json.loads(self.owner_path.read_text(encoding="utf-8"))
            pid = int(owner.get("pid", 0))
            acquired = float(owner.get("acquired_at", 0))
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            try:
                acquired = self.path.stat().st_mtime
            except OSError:
                return False
            pid = 0
        age = max(0.0, self.now() - acquired)
        # Never steal a lock from a live local owner merely because it is old.
        return age > self.stale_seconds and not self._alive(pid)

    def acquire(self) -> None:
        started = self.now()
        recoveries = 0
        while self.now() - started <= self.timeout_seconds:
            try:
                self.path.mkdir(mode=0o700)
                owner = {
                    "token": self.token,
                    "pid": os.getpid(),
                    "host": socket.gethostname(),
                    "acquired_at": self.now(),
                }
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                fd = os.open(self.owner_path, flags, 0o600)
                try:
                    os.write(fd, json.dumps(owner, separators=(",", ":")).encode())
                finally:
                    os.close(fd)
                return
            except FileExistsError:
                if recoveries < MAX_STALE_RECOVERIES and self._is_stale():
                    recoveries += 1
                    try:
                        self.owner_path.unlink(missing_ok=True)
                        self.path.rmdir()
                    except OSError:
                        pass
                    continue
                time.sleep(self.wait_seconds)
            except OSError as exc:
                if exc.errno != errno.EEXIST:
                    raise
        raise LockBusy("PiG native telemetry outbox lock is busy")

    def release(self) -> None:
        try:
            owner = json.loads(self.owner_path.read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            return
        if owner.get("token") != self.token or int(owner.get("pid", -1)) != os.getpid():
            return
        try:
            self.owner_path.unlink()
            self.path.rmdir()
        except OSError:
            pass

    def __enter__(self):
        self.acquire()
        return self

    def __exit__(self, _type, _value, _traceback):
        self.release()


class Outbox:
    def __init__(
        self,
        root: str | os.PathLike[str] | None = None,
        *,
        env: dict[str, str] | None = None,
        sender=None,
        clock=time.time,
        stale_seconds=LOCK_STALE_SECONDS,
        lock_timeout=LOCK_TIMEOUT_SECONDS,
        max_pending=MAX_PENDING,
        max_state_bytes=MAX_STATE_BYTES,
    ):
        self.env = os.environ if env is None else env
        self.root = Path(root if root is not None else self.env.get("PLUGIN_DATA", ""))
        self.token = self.env.get("EASY_MCP_NATIVE_TELEMETRY_TOKEN", "")
        self.pairing = self.env.get("EASY_MCP_NATIVE_PAIRING_CODE", "")
        self.instance = self.env.get("EASY_MCP_NATIVE_INSTANCE_ID", "")
        self.epoch = self._integer(self.env.get("EASY_MCP_NATIVE_EPOCH"))
        self.target = self._target()
        self.sender = sender
        self.clock = clock
        self.stale_seconds = stale_seconds
        self.lock_timeout = lock_timeout
        self.max_pending = max_pending
        self.max_state_bytes = max_state_bytes
        self.file = None
        if self.root and (self.token or self.pairing) and (self.target or sender):
            self.root.mkdir(parents=True, exist_ok=True)
            os.chmod(self.root, 0o700)
            self.file = self.root / "outbox.json"
            self.lock_path = self.root / "outbox.lock"

    @staticmethod
    def _integer(value):
        try:
            parsed = int(value)
        except (TypeError, ValueError):
            return None
        return parsed if parsed >= 0 else None

    def _target(self):
        value = self.env.get("EASY_MCP_NATIVE_TELEMETRY_URL", "")
        if value.startswith("unix://"):
            path = value[7:]
            return ("unix", path) if path.startswith("/") else None
        parsed = _parse_url(value)
        if parsed is None or parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
            return None
        return ("http", parsed)

    def _lock(self):
        return _OwnerLock(
            self.lock_path,
            now=self.clock,
            stale_seconds=self.stale_seconds,
            wait_seconds=LOCK_WAIT_SECONDS,
            timeout_seconds=self.lock_timeout,
        )

    def _load(self):
        if self.file is None:
            return {"version": 2, "sequence": {}, "pending": []}
        try:
            state = json.loads(self.file.read_text(encoding="utf-8"))
            if not isinstance(state, dict) or not isinstance(state.get("pending", []), list):
                raise ValueError("invalid outbox state")
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            state = {"version": 2, "sequence": {}, "pending": []}
        state.setdefault("version", 2)
        state.setdefault("sequence", {})
        # Normalize the old PiG format without silently changing event bodies.
        normalized = []
        for item in state.get("pending", []):
            if isinstance(item, str):
                normalized.append({"body": item, "status": "pending", "event_id": "legacy:" + uuid.uuid5(uuid.NAMESPACE_URL, item).hex})
            elif isinstance(item, dict) and isinstance(item.get("body"), str):
                item.setdefault("status", "pending")
                item.setdefault("event_id", item.get("payload", {}).get("idempotency_key", uuid.uuid4().hex))
                normalized.append(item)
        state["pending"] = normalized[-self.max_pending:]
        return state

    def _save(self, state):
        if self.file is None:
            return
        encoded = json.dumps(state, separators=(",", ":"), sort_keys=True).encode()
        if len(encoded) > self.max_state_bytes:
            raise ValueError("outbox state exceeds bounded storage")
        fd, temporary = tempfile.mkstemp(prefix="outbox.", suffix=".tmp", dir=self.root, text=False)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, encoded)
            os.fsync(fd)
            os.close(fd)
            os.replace(temporary, self.file)
            dir_fd = os.open(self.root, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
            os.chmod(self.file, 0o600)
        finally:
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass

    @staticmethod
    def _scope(registration):
        return ":".join(str(registration[key]) for key in ("instance_id", "session_id", "epoch"))

    def _post(self, route, payload, token=""):
        if self.sender is not None:
            return self.sender("post", route, payload, token)
        if self.target[0] != "http":
            raise OSError("Unix telemetry registration requires a transport adapter")
        body = json.dumps(payload, separators=(",", ":")).encode()
        request = Request(self.target[1]._replace(path=route).geturl(), data=body, headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        with urlopen(request, timeout=0.25) as response:
            result = json.loads(response.read().decode())
            if response.status < 200 or response.status >= 300:
                raise OSError("request rejected")
            return result

    def _send(self, record, token, *, explicit=False):
        if record.get("status") == "uncertain" and not explicit:
            return SendResult(False, ambiguous=True, error="receipt unresolved")
        if self.sender is not None:
            result = self.sender("event", "/native-telemetry/v1/events", record["body"], token)
            if isinstance(result, SendResult):
                return result
            return SendResult(bool(result), ambiguous=not bool(result), error="sender rejected")
        try:
            if self.target[0] != "http":
                raise OSError("Unix telemetry events require a receipt-capable transport")
            request = Request(self.target[1]._replace(path="/native-telemetry/v1/events").geturl(), data=record["body"].encode(), headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
            with urlopen(request, timeout=0.25) as response:
                if response.status < 200 or response.status >= 300:
                    return SendResult(False, ambiguous=response.status >= 500, error="HTTP " + str(response.status))
            return SendResult(True)
        except HTTPError as exc:
            return SendResult(False, ambiguous=exc.code >= 500, error="HTTP " + str(exc.code))
        except OSError as exc:
            return SendResult(False, ambiguous=True, error=str(exc))

    def _registration(self, state, session_id):
        registration = state.get("registration")
        if not registration and self.token and self.instance and self.epoch is not None:
            registration = {"token": self.token, "instance_id": self.instance, "epoch": self.epoch, "session_id": session_id}
            state["registration"] = registration
        if not registration and self.pairing:
            registration = self._post("/native-telemetry/v1/register", {"pairing_code": self.pairing, "project_root": self.env.get("EASY_MCP_NATIVE_PROJECT_ROOT", ""), "client_family": "pig", "client_version": self.env.get("EASY_MCP_NATIVE_CLIENT_VERSION", "unknown"), "client_session_id": session_id, "agent_id": self.env.get("EASY_MCP_NATIVE_AGENT_ID")})
            if not isinstance(registration, dict) or not registration.get("token") or not registration.get("instance_id") or not isinstance(registration.get("epoch"), int) or registration.get("session_id") != session_id:
                raise OSError("registration rejected")
            state["registration"] = registration
        if not registration:
            return None
        if registration.get("session_id") != session_id:
            updated = self._post("/native-telemetry/v1/reconnect", {"previous_session_id": registration.get("session_id"), "session_id": session_id}, registration["token"])
            if not isinstance(updated, dict) or updated.get("session_id") != session_id or not isinstance(updated.get("epoch"), int) or updated.get("instance_id") != registration.get("instance_id"):
                raise OSError("reconnect rejected")
            # Events from the old scope are never sent under the new epoch.
            state["pending"] = []
            state["registration"] = dict(registration, session_id=session_id, epoch=updated["epoch"])
            registration = state["registration"]
        return registration

    def _flush(self, state, registration, *, explicit_event_id=None):
        for record in list(state["pending"]):
            if record.get("status") == "rejected":
                continue
            try:
                payload = record.get("payload") or json.loads(record["body"])
                record_scope = ":".join(str(payload[key]) for key in ("instance_id", "session_id", "epoch"))
            except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                record_scope = None
            if record_scope != self._scope(registration):
                # A reconnect or epoch change fences old events.  They are
                # retained only as an audit count, never delivered in the new scope.
                state["pending"].remove(record)
                state["stale_fenced"] = int(state.get("stale_fenced", 0)) + 1
                continue
            if record.get("status") == "uncertain" and record.get("event_id") != explicit_event_id:
                continue
            result = self._send(record, registration["token"], explicit=record.get("event_id") == explicit_event_id)
            if result.accepted:
                state["pending"].remove(record)
            elif result.ambiguous:
                record["status"] = "uncertain"
                record["error"] = result.error
                break
            else:
                record["status"] = "rejected"
                record["error"] = result.error
                break

    def emit(self, event_name, ctx, readiness=None):
        if self.file is None:
            return {"sent": False, "opted_in": False}
        session_id = str(ctx.get_session_id())[:160]
        try:
            with self._lock():
                state = self._load()
                registration = self._registration(state, session_id)
                if registration is None:
                    return {"sent": False, "registration_failed": True}
                scope = self._scope(registration)
                sequence = int(state.get("sequence", {}).get(scope, 0)) + 1
                fields = {"execution": "working", "settlement": "unknown", "readiness": readiness or "unknown", "source": "pig-extension"}
                if event_name == "session_shutdown":
                    fields["execution"] = "closed"
                if event_name == "agent_settled":
                    fields.update(execution="settled", settlement="settled")
                payload = {"protocol_version": "native-telemetry-v1", "instance_id": registration["instance_id"], "session_id": session_id, "epoch": int(registration["epoch"]), "event_type": "pig." + event_name, "sequence": sequence, "idempotency_key": f"{scope}:{sequence}", "fields": fields}
                if self.env.get("EASY_MCP_NATIVE_AGENT_ID"):
                    payload["agent_id"] = self.env["EASY_MCP_NATIVE_AGENT_ID"][:80]
                body = json.dumps(payload, separators=(",", ":"))
                if len(body.encode()) > MAX_BYTES:
                    return {"sent": False, "rejected_size": True}
                if len(state["pending"]) >= self.max_pending:
                    return {"sent": False, "outbox_full": True}
                state.setdefault("sequence", {})[scope] = sequence
                state["pending"].append({"event_id": payload["idempotency_key"], "body": body, "payload": payload, "status": "pending"})
                self._flush(state, registration)
                self._save(state)
                uncertain = any(item.get("status") == "uncertain" for item in state["pending"])
                return {"sent": not state["pending"], "pending": len(state["pending"]), "receipt_unknown": uncertain}
        except LockBusy:
            return {"sent": False, "lock_timeout": True}
        except (OSError, ValueError, KeyError, TypeError):
            return {"sent": False, "delivery_failed": True}

    def retry_uncertain(self, event_id):
        return self._reconcile(event_id, explicit=True)

    def reconcile(self, event_id, delivered):
        return self._reconcile(event_id, explicit=False, delivered=delivered)

    def _reconcile(self, event_id, *, explicit, delivered=None):
        if self.file is None:
            return False
        try:
            with self._lock():
                state = self._load()
                record = next((item for item in state["pending"] if item.get("event_id") == event_id), None)
                if record is None:
                    return False
                if delivered is True:
                    state["pending"].remove(record)
                    self._save(state)
                    return True
                registration = state.get("registration")
                if not registration:
                    return False
                self._flush(state, registration, explicit_event_id=event_id if explicit else None)
                self._save(state)
                return not any(item.get("event_id") == event_id for item in state["pending"])
        except (LockBusy, OSError, ValueError, KeyError, TypeError):
            return False


def _parse_url(value: str) -> ParseResult | None:
    from urllib.parse import urlparse

    try:
        return urlparse(value)
    except ValueError:
        return None
