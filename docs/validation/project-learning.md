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

The [TypeScript capture tests](../../tests/server-capture.test.ts) and [Python capture tests](../../python/tests/test_capture.py) assert the exact Project-key join request, signed token payload and shared signature vector. They exercise resuming as the same app user, rejection of another user's or another key's token, and rotation across setup tests. The [browser reconnect tests](../../tests/browser-capture.test.ts) use signed tokens and a test socket to check same-user retries and ensure queued events never cross a change of user. The [async Python capture test](../../python/tests/test_async.py) checks that it sends the same join request on reconnect. These tests use controlled HTTP replies.

For the Project-key capture update, lint and type checking passed, followed by 214 TypeScript tests, seven package checks and three Chromium framework journeys. The clean-consumer check packed all nine npm packages, built the Python source distribution and wheel, and passed all 62 wheel tests on both Python 3.10 and 3.14. Strict mypy for Python 3.10 passed across 14 source files.

## Local service observations

Three scenarios passed against an isolated Project Learning API with fresh PostgreSQL, Redis and S3-compatible storage. The runs used synthetic evidence, the built TypeScript SDK and an installed Python wheel. The service fixtures ran separately from SDK CI.

1. **Capture credentials and setup.** A signed token resumed for the same user. Another user could not register the saved outcome. A mismatched event did not satisfy the setup test. An exact match returned the stored event. Closing a Project capture produced one conversion job and one readable revision. A blocked source produced neither. Both the TypeScript SDK and the installed Python wheel read their own saved revisions. Erasing the app user hid the evidence.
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
uvx --with httpx mypy --strict --python-version 3.10 python/src/learning_sdk
```

The package script builds all npm tarballs, a Python source distribution and wheel. It installs the tarballs and wheel in clean consumers. The installed-package tests use controlled HTTP replies. These commands do not start the service.
