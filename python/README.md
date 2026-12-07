# learning-sdk

The Learning SDK for Python servers. Mint capture tokens for the browser, submit evidence, and read what CopilotKit Learning finds: Workflows, Insights, Skills, the Project Graph and Trajectories. It has a sync client, `LearningSdk`, and an async one, `AsyncLearningSdk`, with the same groups and methods.

It needs Python 3.10 or later, and depends only on `httpx`.

```sh
pip install learning-sdk
```

Every failure is one `LearningError` with a typed `code`. Its message never holds a response body, a key or a token. See [Error codes](../docs/ERROR-CODES.md).

## Create the client

With managed Intelligence, a Project API key is all it needs. The client looks up its organization and Project once.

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
| `http_client` | a new one | Your own `httpx.Client` (or `httpx.AsyncClient`), for proxies or tests. The SDK never follows redirects. |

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

Tokens minted in Python resume in Node and back, when both use the same Project API key.

## Read what Learning found

A list call returns its first `Page`. `page.items` and `page.next_cursor` are that page. Iterating the page yields every item on it and on every later page.

```python
page = learning.workflows.list(limit=20)
print(page.items, page.next_cursor)

for insight in learning.insights.list(workflow_id="checkout"):
    print(insight.finding)

metrics = learning.workflows.get_metrics("checkout", start="2026-01-01", bucket="day")
atif = learning.trajectories.get_atif(trajectory_id)
```

With `AsyncLearningSdk`, await a list for one page, or `async for` over it for every item:

```python
async with AsyncLearningSdk(api_key=key) as learning:
    page = await learning.workflows.list()
    async for workflow in learning.workflows.list():
        print(workflow.name)
```

| Group | Methods |
| --- | --- |
| `capture` | `create_token` |
| `evidence` | `submit`, `list_revisions`, `get_revision`, `list_ranges`, `list_events`, `get_event` |
| `sources` | `list`, `get`, `set_access` |
| `users` | `erase` |
| `workflows` | `list`, `get`, `list_occurrences`, `list_citations`, `get_metrics` |
| `insights` | `list` |
| `skills` | `get`, `get_checkpoint` |
| `graph` | `list` |
| `trajectories` | `list`, `get`, `list_events`, `get_atif` |

Responses are frozen dataclasses with snake_case fields. `user_id` is always the ID of a user of your app.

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
