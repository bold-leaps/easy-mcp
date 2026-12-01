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
import stat
import tempfile
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import ParseResult
from urllib.request import Request, urlopen

try:
    import fcntl
except ImportError:
    fcntl = None


MAX_BYTES = 4096
MAX_PENDING = 32
MAX_STATE_BYTES = 256 * 1024
LOCK_STALE_SECONDS = 5.0
LOCK_WAIT_SECONDS = 0.025
LOCK_TIMEOUT_SECONDS = 2.0


class LockBusy(RuntimeError):
    """The outbox is owned by a live process or could not be recovered."""


@dataclass(frozen=True)
class SendResult:
    accepted: bool
    ambiguous: bool = False
    error: str = ""


class _OwnerLock:
    """Stable inode lock; never unlink a lock file to reclaim ownership.

    POSIX kernel releases flock on process exit, including SIGKILL. A legacy
    directory lock deliberately fails closed until an offline migration.
    """

    def __init__(self, path: Path, *, now, stale_seconds, wait_seconds, timeout_seconds):
        self.path = path
        self.wait_seconds = wait_seconds
        self.timeout_seconds = timeout_seconds
        self.fd = None

    def acquire(self) -> None:
        if self.fd is not None:
            raise LockBusy("lock already held")
        if fcntl is None or not hasattr(os, "O_NOFOLLOW"):
            raise LockBusy("safe POSIX file locking unavailable")
        flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW
        flags |= getattr(os, "O_CLOEXEC", 0)
        try:
            fd = os.open(self.path, flags, 0o600)
        except OSError as exc:
            raise LockBusy("cannot open stable outbox lock") from exc
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_nlink != 1 or info.st_mode & 0o077):
                raise LockBusy("unsafe outbox lock ownership or permissions")
            deadline = time.monotonic() + self.timeout_seconds
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    current = self.path.lstat()
                    if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
                        raise LockBusy("outbox lock inode changed")
                    self.fd = fd
                    return
                except BlockingIOError:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise LockBusy("PiG native telemetry outbox lock is busy")
                    time.sleep(min(self.wait_seconds, remaining))
        finally:
            if self.fd is None:
                os.close(fd)

    def release(self) -> None:
        if self.fd is not None:
            fd, self.fd = self.fd, None
            os.close(fd)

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
        data_root = root if root is not None else self.env.get("PLUGIN_DATA")
        self.root = Path(data_root) if data_root else None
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
            with self.file.open("rb") as stream:
                encoded = stream.read(self.max_state_bytes + 1)
        except FileNotFoundError:
            return {"version": 2, "sequence": {}, "pending": []}
        if len(encoded) > self.max_state_bytes:
            raise ValueError("outbox state exceeds bounded storage")
        state = json.loads(encoded)
        if not isinstance(state, dict) or not isinstance(state.get("pending", []), list) or not isinstance(state.get("sequence", {}), dict):
            raise ValueError("invalid outbox state")
        state.setdefault("version", 2)
        state.setdefault("sequence", {})
        # Normalize the old PiG format without silently changing event bodies.
        normalized = []
        for item in state.get("pending", []):
            if isinstance(item, str):
                normalized.append({"body": item, "status": "uncertain", "event_id": "legacy:" + uuid.uuid5(uuid.NAMESPACE_URL, item).hex})
            elif isinstance(item, dict) and isinstance(item.get("body"), str):
                item.setdefault("status", "pending")
                item.setdefault("event_id", item.get("payload", {}).get("idempotency_key", uuid.uuid4().hex))
                normalized.append(item)
            else:
                raise ValueError("invalid pending event")
        if len(normalized) > self.max_pending:
            raise ValueError("pending events exceed configured capacity; reconcile before reducing it")
        state["pending"] = normalized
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
            with os.fdopen(fd, "wb") as stream:
                fd = None
                stream.write(encoded)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.file)
            dir_fd = os.open(self.root, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
            os.chmod(self.file, 0o600)
        finally:
            if fd is not None:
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

    @staticmethod
    def _intent_error(error):
        return str(error)[:256] or "registration/reconnect receipt unresolved"

    @staticmethod
    def _valid_intent(name, intent):
        if not isinstance(intent, dict) or intent.get("state") not in {"pending", "uncertain"}:
            return False
        if not isinstance(intent.get("request_id"), str) or not intent["request_id"]:
            return False
        if name == "registration_intent":
            return isinstance(intent.get("session_id"), str) and bool(intent["session_id"]) and isinstance(intent.get("project_root"), str)
        if name == "reconnect_intent":
            return (isinstance(intent.get("previous_instance_id"), str) and bool(intent["previous_instance_id"]) and
                    isinstance(intent.get("previous_session_id"), str) and bool(intent["previous_session_id"]) and
                    isinstance(intent.get("previous_epoch"), int) and intent["previous_epoch"] >= 0 and
                    isinstance(intent.get("session_id"), str) and bool(intent["session_id"]))
        return False

    def _intent_problem(self, state, name):
        intent = state.get(name)
        if intent is None:
            return None
        if not self._valid_intent(name, intent):
            return "malformed"
        return "unresolved"

    def _mark_intent_uncertain(self, state, name, error):
        intent = state.get(name) or {"request_id": uuid.uuid4().hex}
        intent["state"] = "uncertain"
        intent["error"] = self._intent_error(error)
        state[name] = intent
        self._save(state)

    def _registration_intent(self, state, session_id):
        if self._intent_problem(state, "registration_intent"):
            raise OSError("registration receipt is unresolved; explicit fresh pairing or reconciliation required")
        intent = {
            "request_id": uuid.uuid4().hex,
            "state": "pending",
            "session_id": session_id,
            "project_root": self.env.get("EASY_MCP_NATIVE_PROJECT_ROOT", ""),
        }
        state["registration_intent"] = intent
        self._save(state)
        return intent

    def _reconnect_intent(self, state, registration, session_id):
        if self._intent_problem(state, "reconnect_intent"):
            raise OSError("reconnect receipt is unresolved; explicit reconciliation required")
        intent = {
            "request_id": uuid.uuid4().hex,
            "state": "pending",
            "previous_instance_id": registration.get("instance_id"),
            "previous_session_id": registration.get("session_id"),
            "previous_epoch": registration.get("epoch"),
            "session_id": session_id,
        }
        state["reconnect_intent"] = intent
        self._save(state)
        return intent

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
                # A 2xx status alone is not a receipt for this exact event.
                raw = response.read(32 * 1024 + 1)
                if len(raw) > 32 * 1024:
                    return SendResult(False, ambiguous=True, error="oversized receipt")
                try:
                    receipt = json.loads(raw)
                    event = json.loads(record["body"])
                    keys = ("instance_id", "session_id", "epoch", "sequence", "idempotency_key")
                    if not isinstance(receipt, dict) or not receipt.get("event_id") or any(receipt.get(key) != event.get(key) for key in keys):
                        return SendResult(False, ambiguous=True, error="receipt identity mismatch")
                except (ValueError, TypeError):
                    return SendResult(False, ambiguous=True, error="invalid receipt")
            return SendResult(True)
        except HTTPError as exc:
            return SendResult(False, ambiguous=exc.code >= 500, error="HTTP " + str(exc.code))
        except OSError as exc:
            return SendResult(False, ambiguous=True, error=str(exc))

    def _registration(self, state, session_id):
        if self._intent_problem(state, "registration_intent"):
            raise OSError("registration receipt is unresolved; explicit fresh pairing or reconciliation required")
        if self._intent_problem(state, "reconnect_intent"):
            raise OSError("reconnect receipt is unresolved; explicit reconciliation required")
        registration = state.get("registration")
        if not registration and self.token and self.instance and self.epoch is not None:
            registration = {"token": self.token, "instance_id": self.instance, "epoch": self.epoch, "session_id": session_id}
            state["registration"] = registration
        if not registration and self.pairing:
            self._registration_intent(state, session_id)
            try:
                registration = self._post("/native-telemetry/v1/register", {"pairing_code": self.pairing, "project_root": self.env.get("EASY_MCP_NATIVE_PROJECT_ROOT", ""), "client_family": "pig", "client_version": self.env.get("EASY_MCP_NATIVE_CLIENT_VERSION", "unknown"), "client_session_id": session_id, "agent_id": self.env.get("EASY_MCP_NATIVE_AGENT_ID")})
                if not isinstance(registration, dict) or not registration.get("token") or not registration.get("instance_id") or not isinstance(registration.get("epoch"), int) or registration.get("session_id") != session_id:
                    raise OSError("registration receipt is malformed")
            except Exception as error:
                self._mark_intent_uncertain(state, "registration_intent", error)
                raise OSError("registration receipt is unresolved") from error
            state["registration"] = registration
            state.pop("registration_intent", None)
            self._save(state)
        if not registration:
            return None
        if registration.get("session_id") != session_id:
            self._reconnect_intent(state, registration, session_id)
            try:
                updated = self._post("/native-telemetry/v1/reconnect", {"previous_session_id": registration.get("session_id"), "session_id": session_id}, registration["token"])
                if not isinstance(updated, dict) or updated.get("session_id") != session_id or not isinstance(updated.get("epoch"), int) or updated.get("instance_id") != registration.get("instance_id"):
                    raise OSError("reconnect receipt is malformed")
                if updated["epoch"] <= registration["epoch"]:
                    raise OSError("reconnect receipt did not advance epoch")
            except Exception as error:
                self._mark_intent_uncertain(state, "reconnect_intent", error)
                raise OSError("reconnect receipt is unresolved") from error
            # A confirmed epoch transition fences old events. Keep only a
            # count; never reassign their sequence or identity to the new epoch.
            state["stale_fenced"] = int(state.get("stale_fenced", 0)) + len(state["pending"])
            state["pending"] = []
            state["sequence"] = {}
            state["registration"] = dict(registration, session_id=session_id, epoch=updated["epoch"])
            state.pop("reconnect_intent", None)
            registration = state["registration"]
            self._save(state)
        return registration

    def _flush(self, state, registration, *, explicit_event_id=None):
        for record in list(state["pending"]):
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
                self._save(state)
                continue
            if record.get("status") == "rejected":
                break
            if record.get("status") == "uncertain" and record.get("event_id") != explicit_event_id:
                break
            # Persist intent BEFORE the external side effect. A crash or
            # lost response leaves the exact event uncertain, not reusable.
            record["status"] = "uncertain"
            record.pop("error", None)
            self._save(state)
            result = self._send(record, registration["token"], explicit=True)
            if result.accepted:
                state["pending"].remove(record)
                self._save(state)
            else:
                record["status"] = "uncertain" if result.ambiguous else "rejected"
                record["error"] = str(result.error)[:256]
                self._save(state)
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
                self._save(state)
                self._flush(state, registration)
                uncertain = any(item.get("status") == "uncertain" for item in state["pending"])
                rejected = any(item.get("status") == "rejected" for item in state["pending"])
                return {"sent": not state["pending"], "pending": len(state["pending"]), "receipt_unknown": uncertain, "delivery_rejected": rejected}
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
                if self._intent_problem(state, "registration_intent") or self._intent_problem(state, "reconnect_intent"):
                    return False
                # Reconcile only the uncertain head of the current epoch.
                # Never skip a rejected or unresolved sequence.
                record = state["pending"][0] if state["pending"] else None
                registration = state.get("registration")
                if not record or record.get("event_id") != event_id or record.get("status") != "uncertain" or not registration:
                    return False
                payload = json.loads(record["body"])
                if self._scope(payload) != self._scope(registration):
                    return False
                if delivered is True:
                    state["pending"].remove(record)
                    self._save(state)
                    return True
                if not explicit:
                    return False
                self._flush(state, registration, explicit_event_id=event_id)
                return not any(item.get("event_id") == event_id for item in state["pending"])
        except (LockBusy, OSError, ValueError, KeyError, TypeError):
            return False


def _parse_url(value: str) -> ParseResult | None:
    from urllib.parse import urlparse

    try:
        return urlparse(value)
    except ValueError:
        return None
