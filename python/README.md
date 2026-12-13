# learning-sdk

The Learning SDK for Python servers. Mint browser capture tokens, submit evidence, review attempts and Evals, and publish Skills for runtime agents. It has a sync client, `LearningSdk`, and an async one, `AsyncLearningSdk`, with the same groups and methods.

It needs Python 3.10 or later, and depends only on `httpx`.

```sh
pip install learning-sdk
```

Every failure is one `LearningError` with a typed `code`. Its message never holds a response body, a key or a token. See [Error codes](https://github.com/CopilotKit/learning-sdk/blob/main/docs/ERROR-CODES.md).

## Create the client

Use a Project key for capture, evidence, Project reads and runtime downloads. The client looks up its organization and Project once. Use an account token with the appropriate permissions for editing, review and publication.

```python
import os
from learning_sdk import LearningSdk

learning = LearningSdk(api_key=os.environ["LEARNING_API_KEY"])
```

| Argument | Default | Meaning |
| --- | --- | --- |
| `api_key` | | A Project API key. |
| `access_token` | | Instead of `api_key`: a token for an Intelligence account, or a function that returns one (async functions work with `AsyncLearningSdk`). Needs `organization_id` and `project_id`. Cannot mint capture tokens. |
| `organization_id`, `project_id` | looked up | The Project. Optional with `api_key`. |
| `api_url` | `https://api.intelligence.copilotkit.ai` | Self-hosted Intelligence. |
| `ws_url` | `wss://realtime.intelligence.copilotkit.ai` | Self-hosted realtime gateway. Set it with `api_url`. |
| `timeout` | `15.0` | Seconds per request. |
| `http_client` | a new one | Your own `httpx.Client` (or `httpx.AsyncClient`), for proxies or tests. The SDK uses its own bearer token, disables client-level authentication for these requests and never follows redirects. |

Use either client as a context manager, or call `close()` (`await aclose()` for async).

## Mint a capture token

The browser package, `learning-sdk/browser` on npm, calls a token route on your server. Take the user from your verified session, never from the request. Pass the browser's previous token as `resume`, so that a reconnect continues the same Trajectory.

```python
# Flask, with Flask-Login
@app.post("/api/learning-token")
@login_required
def learning_token():
    minted = learning.capture.create_token(
        user_id=current_user.id,
        resume=request.get_data(as_text=True) or None,
    )
    return minted.token, 200, {"cache-control": "no-store"}
```

The Project key determines where Intelligence records the Trajectory. Once your organization enables Learning, Intelligence can use Trajectories that close in that Project during the active period. Withdrawing source access or erasing the app user’s data blocks that evidence. A resume works across Node and Python when the Project key, app user and setup test match.

For a Desktop setup test, pass `setup_test_id` from server configuration only for the intended test session. After saving the action, register its result on the server.

```python
outcome = learning.capture.create_setup_outcome(
    user_id=current_user.id,
    capture_token=current_capture_token,
    event_name="reservation.saved",
    fields={"status": saved_reservation.status},
)
return {"eventName": outcome.event_name, "value": outcome.value}
```

The browser logs the returned event name and value. An authorized account can call `trajectories.get_setup_event(setup_test_id, event_name="reservation.saved")`. It returns `None` until the matching event is stored. Remove the setup ID after the test.

## Read what Learning found

A list call returns its first `Page`. `page.items` and `page.next_cursor` are that page. Iterating the page yields every item on it and on every later page.

```python
page = learning.workflows.list(limit=20)
print(page.items, page.next_cursor)

for insight in learning.insights.list(workflow_id="checkout"):
    print(insight.finding)

metrics = learning.workflows.get_metrics(
    "checkout", start="2026-01-01", end="2026-02-01", bucket="day"
)
for attempt in learning.workflows.list_attempts("checkout"):
    print(attempt.definition_version, attempt.completion)
atif = learning.trajectories.get_atif(trajectory_id)
```

With `AsyncLearningSdk`, await a list for one page, or `async for` over it for every item:

```python
from learning_sdk import AsyncLearningSdk

async with AsyncLearningSdk(api_key=key) as learning:
    page = await learning.workflows.list()
    async for workflow in learning.workflows.list():
        print(workflow.name)
```

## Publish and download

Use an account token to preview a change. Your app supplies the review step and a durable decision ID. Retry an interrupted write with the original key, inputs and preconditions. On a conflict, read and review the latest version.

```python
from learning_sdk import PublishSkill

with LearningSdk(
    access_token=get_current_access_token,
    organization_id=organization_id,
    project_id=project_id,
) as review:
    draft = review.skills.get_draft("checkout")
    if not draft.files_digest:
        raise ValueError("Wait for a completed draft.")
    change: PublishSkill = {
        "kind": "publish-skill",
        "workflow_id": draft.workflow_id,
        "expected_version": draft.version,
        "files_digest": draft.files_digest,
    }
    preview = review.releases.preview(change)
    if approve(draft.files, preview):
        review.releases.publish(
            change,
            expected_registry_revision=preview.expected_registry_revision,
            reviewed_manifest_digest=preview.manifest_digest,
            idempotency_key=decision_id,
        )
```

To edit a draft, pass the unmodified snapshot and only the files to add or update to `review.skills.save(draft, edits, idempotency_key=edit_id)`. Omitted paths stay unchanged. Get a new draft and preview before publishing.

Use a Project key and the configured runtime destination ID to retrieve the released files. A working draft can be newer than a pinned release.

```python
bundle = learning.runtime.download_skill_bundle(destination_id=destination_id)
if bundle.bytes is not None:
    install_reviewed_bundle(bundle.bytes)
```

Your runtime handles installation. For a conditional download supply `if_none_match=bundle.etag` on the same destination. Reuse previous bytes only on `"not-modified"`. Stop serving them if access fails.

## Methods

See the [server contract](https://github.com/CopilotKit/learning-sdk/blob/main/docs/SERVER-CONTRACT.md) for credential requirements, paging and write preconditions.

| Group | Methods |
| --- | --- |
| `capture` | `create_token`, `create_setup_outcome` |
| `evidence` | `submit`, `list_revisions`, `get_revision`, `list_ranges`, `list_events`, `get_event` |
| `sources` | `list`, `get`, `set_access` |
| `users` | `erase` |
| `workflows` | `list`, `get`, `get_acceptance`, `get_graph`, `list_attempts`, `list_citations`, `get_metrics`, `create`, `save`, `set_acceptance`, `merge`, `withdraw` |
| `attempts` | `get_correction`, `correct` |
| `recordings` | `list`, `get`, `download_frame`, `download_narration`, `download_events`, `withdraw` |
| `operations` | `list`, `get`, `retry_generation` |
| `inbox` | `list`, `get`, `get_counts`, `get_read_state`, `set_read_state` |
| `evals` | `list_suites`, `list_cases`, `list_coverage`, `list_attempts`, `get_insights`, `import_revision`, `set_dismissal` |
| `insights` | `list` |
| `skills` | `get_draft`, `list_drafts`, `get_checkpoint`, `save`, `list_changes`, `get_change`, `recover` |
| `settings` | `get`, `update` |
| `releases` | `list`, `head`, `get`, `preview`, `publish`, `rollback`, `download_plugin` |
| `destinations` | `get`, `get_config`, `list_history`, `follow`, `pin`, `revoke`, `download_bundle` |
| `runtime` | `download_skill_bundle` |
| `graph` | `list` |
| `trajectories` | `list`, `get`, `list_events`, `get_atif`, `get_setup_event` |

Resource records are frozen dataclasses with snake_case fields. When importing an Eval, keep the original JSON field names inside the content document, including `criterionId` and `reviewedAt`. `user_id` is always the ID of a user of your app.

## Submit evidence and erase a user

```python
receipt = learning.evidence.submit(
    source_id="support-agent",
    batch_id=str(uuid.uuid4()),  # keep it to retry with the same content
    trajectory_id=trajectory_id,
    user_id=user.id,
    format="claude-code",
    content=redacted_jsonl,
)

learning.users.erase(user.id)
```

## Errors

```python
from learning_sdk import LearningError

try:
    learning.trajectories.get_atif(trajectory_id)
except LearningError as error:
    if error.code == "TRAJECTORY_NOT_SEALED":
        ...  # retryable: try again shortly
```

`KeyboardInterrupt` and `asyncio.CancelledError` pass through unchanged.
