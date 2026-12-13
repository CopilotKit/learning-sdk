# Project Learning SDK verification

Checked on 2026-12-13. Both server SDKs cover the 20 operations added by the Project Learning API. The [Python method list](../../python/README.md#methods) applies to the sync and async clients.

## Contract coverage

| Area | Operations | TypeScript methods | Regression suites |
| --- | ---: | --- | --- |
| Workflow graph | 1 | `workflows.getGraph` | [TypeScript](../../tests/server-project.test.ts), [Python](../../python/tests/test_project.py) |
| Recording review | 6 | `recordings.list`, `get`, `withdraw`, `downloadFrame`, `downloadNarration`, `downloadEvents` | [TypeScript](../../tests/server-recordings.test.ts), [Python](../../python/tests/test_recordings.py) |
| Draft queries, history and recovery | 4 | `skills.listDrafts`, `listChanges`, `getChange`, `recover` | [TypeScript](../../tests/server-project.test.ts), [Python](../../python/tests/test_project.py) |
| Eval criterion drill-down | 1 | `evals.listAttempts` | [TypeScript](../../tests/server-project.test.ts), [Python](../../python/tests/test_project.py) |
| Releases | 6 | `releases.list`, `get`, `head`, `preview`, `publish` or `rollback` on the same endpoint, `downloadPlugin` | [TypeScript](../../tests/server-delivery.test.ts), [Python](../../python/tests/test_delivery.py) |
| Automation | 2 | `settings.get`, `update` | [TypeScript](../../tests/server-delivery.test.ts), [Python](../../python/tests/test_delivery.py) |

These counts describe API coverage. The tests exercise behavior within each group.

## Local service observations

Three scenarios passed against the Project Learning service at revision `2173e2b2` with fresh PostgreSQL, Redis and S3-compatible storage. The runs used synthetic evidence, the built TypeScript SDK and an installed Python wheel. The service fixtures ran separately from SDK CI.

1. **Capture.** A signed token resumed for the same user. Another user could not register the saved outcome. A mismatched event did not satisfy the setup test. An exact match returned the stored event. A live Trajectory without a Learning membership produced zero sealed Learning revisions, including with an explicit source grant. An active membership with an allowed source produced one. A denied source produced zero.
2. **Learn and deliver.** An identical AG-UI batch replay returned the original receipt. A changed body under the same ID conflicted. Both clients read two events across pages and found one completed Workflow attempt, also visible through its Eval criterion. Replaying a correction kept one attempt. A reviewed publication and pin served version 1 while a later edit, Undo and Restore produced drafts 2, 3 and 4. Both clients read the pinned ZIP and got 304 on a matching conditional download. Another Project received 404.
3. **Inspect a Recording.** Both clients listed operations and Recordings and verified the downloaded frame against the original bytes. After withdrawal the Recording disappeared and the previous frame returned 404. A Project key could not read the Recording.

A separate request-size check reached the handler with exactly 100 KiB of JSON. The default parser rejected 110 KiB before the handler. The SDK checks the serialized byte count before sending.

The tests used service routes and storage with a simulated account and entitlement decision, deterministic model results and the gateway's event persistence routines. They did not exercise a hosted deployment, live identity provider, remote inference or a real gateway socket. The framework tests separately use a test socket.

## Repeat the repository checks

Run from the repository root after `pnpm install --frozen-lockfile` with Node, pnpm, uv and Chromium installed.

```sh
pnpm lint && pnpm typecheck && pnpm test && pnpm test:package
pnpm test:frameworks
LEARNING_TEST_PYTHON=3.10 bash scripts/check-packages.sh
LEARNING_TEST_PYTHON=3.14 bash scripts/check-packages.sh
```

The package script builds all npm tarballs, a Python source distribution and wheel. It installs the tarballs and wheel in clean consumers. The installed-package tests use controlled HTTP replies. These commands do not start the service.
