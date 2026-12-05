> Historical branch evidence, not current operating instructions. Source: `72f9567`. Later main integration supersedes this snapshot.

# Exact-byte recovery and supervisor continuation evidence

This is a separate Liv-review candidate based on main `70cefa7`; it does not alter the frozen `5cbf1d3` candidate.

| Requirement | Disposable production evidence | Result |
| --- | --- | --- |
| Exact approved index bytes | A child process is killed after `index_installed`; `git status` changes index bytes while preserving the same tree; read-only reconciliation returns `unknown`, not `committed`. | Complete |
| Prepared crash with approved bytes intact | Child killed after durable `prepared`; ref and ordinary index remain exact; reconciliation returns `not_applied` without mutation. | Complete |
| Prepared crash with external worktree writer | Child killed after `prepared`; approved file bytes are changed externally; reconciliation returns `unknown`. | Complete |
| Ref crash and external Git writer | Child killed after ref CAS; a separate disposable writer advances the branch; reconciliation remains `unknown` and does not replay or overwrite. | Complete |
| Supervisor replacement | A fresh production `createSupervisorServerAdapter` reconstructs the persisted ledger and submitted assignment; no duplicate send occurs. | Complete |
| Bad result and independent continuation | A malformed task result is withheld by the real task-registry adapter; an independent eligible item is dispatched once. | Complete |
| Working/background target exclusion | Replacement cycle observes the selected target as working/background before delivery and sends nothing. | Complete |
| Stale fence and exact receipt | Existing receiver-fence/lease production regression lanes continue to reject stale reservations and ambiguous replay. | Complete |

Validation:

```text
NODE_PATH=/root/repos/ai/easy-mcp/node_modules node --test --test-concurrency=1
```

Result: 371 passed, 0 failed.

Live activation, service restart, installation, push, credentials, permissions, and deployment remain outside this candidate.
