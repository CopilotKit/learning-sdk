"""Read the evidence for a Workflow and follow its model operations."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any, Literal

from ._http import AsyncTransport, Request, SyncTransport, invalid_argument, refusal, segment
from ._ops import MIB, Core, Loader, Op, _invalid, _of, _parse_page
from ._resources import AsyncPageRequest, Page, _Async, _Sync


@dataclass(frozen=True)
class RecordingPart:
    sha256: str
    bytes: int
    content_type: str


@dataclass(frozen=True)
class RecordingFrame(RecordingPart):
    index: int
    event_id: str | None = None
    at_ms: int | None = None


@dataclass(frozen=True)
class RecordingNarration(RecordingPart):
    duration_ms: int
    sample_rate: int


@dataclass(frozen=True)
class RecordingManifest:
    recording_id: str
    frames: list[RecordingFrame]
    workflow_id: str | None = None
    narration: RecordingNarration | None = None
    events: RecordingPart | None = None
    notes: str | None = None


@dataclass(frozen=True)
class RecordingPassage:
    start_ms: int
    end_ms: int
    text: str


@dataclass(frozen=True)
class RecordingTranscript:
    passages: list[RecordingPassage]


@dataclass(frozen=True)
class RecordingState:
    key: str
    title: str
    description: str
    evidence: list[str]


@dataclass(frozen=True)
class RecordingAction:
    id: str
    key: str
    title: str
    intent: str
    to: str
    evidence: list[str]
    outcome: Literal["observed", "failed", "unknown"]
    from_: str
    _wire_names = {"from_": "from"}


@dataclass(frozen=True)
class RecordingGraph:
    states: list[RecordingState]
    actions: list[RecordingAction]
    uncertainties: list[str]


@dataclass(frozen=True)
class WorkflowRecording:
    workflow_id: str
    recording_id: str
    interpretation_id: str
    graph_fragment_id: str
    created_by: str
    can_withdraw: bool
    created_at: str
    manifest: RecordingManifest
    transcript: RecordingTranscript | None
    graph: RecordingGraph


OperationKind = Literal[
    "interpret", "transcribe", "draft", "revise", "graph_build", "withdraw_lesson"
]
OperationState = Literal["queued", "running", "succeeded", "failed"]


@dataclass(frozen=True)
class OperationProgress:
    done: int
    total: int


@dataclass(frozen=True)
class OperationError:
    code: str
    retryable: bool


@dataclass(frozen=True)
class ModelOperation:
    operation_id: str
    kind: OperationKind
    state: OperationState
    step: str
    progress: OperationProgress
    result: dict[str, Any] | None
    error: OperationError | None
    created_at: str
    started_at: str | None
    finished_at: str | None
    version: int


def _workflow(root: str, workflow_id: str) -> str:
    return f"{root}/learning/workflows/{segment(workflow_id, 'workflow_id')}"


def _path(root: str, workflow_id: str, recording_id: str) -> str:
    return f"{_workflow(root, workflow_id)}/recordings/{segment(recording_id, 'recording_id')}"


def _recordings(core: Core, workflow_id: str, limit: int | None) -> Loader[WorkflowRecording]:
    core.require_access_token()
    return core.lister(
        lambda root: _workflow(root, workflow_id) + "/recordings",
        lambda _: {},
        lambda data: _parse_page(data, _of(WorkflowRecording)),
        limit,
        8 * MIB,
    )


def _details(core: Core, workflow_id: str, recording_id: str) -> Op[WorkflowRecording]:
    core.require_access_token()
    return core.get(
        lambda root: _path(root, workflow_id, recording_id), {}, _of(WorkflowRecording), 8 * MIB
    )


def _download(
    core: Core,
    at: WorkflowRecording,
    part: Literal["frames", "narration", "events"],
    index: int | None = None,
) -> Op[bytes]:
    core.require_access_token()
    entry: RecordingPart | None
    types: tuple[str, ...]
    if part == "frames":
        if type(index) is not int or not 0 <= index < 18:
            raise invalid_argument("index must identify a frame in the manifest.")
        entry = next((f for f in at.manifest.frames if f.index == index), None)
        types = ("image/jpeg", "image/png")
        suffix = f"frames/{index}"
    elif part == "narration":
        entry = at.manifest.narration
        types = ("audio/mp4", "audio/flac", "audio/wav")
        suffix = part
    else:
        entry = at.manifest.events
        types = ("application/octet-stream",)
        suffix = part
    if entry is None:
        raise invalid_argument("This part is absent from the recording manifest.")
    if (
        entry.content_type not in types
        or type(entry.bytes) is not int
        or not 1 <= entry.bytes <= (MIB if part == "events" else 32 * MIB)
        or not isinstance(entry.sha256, str)
        or not re.fullmatch("[a-f0-9]{64}", entry.sha256)
        or at.recording_id != at.manifest.recording_id
    ):
        raise invalid_argument("The recording manifest is invalid or exceeds the download limit.")
    root = yield from core.root()
    path = _path(root, at.workflow_id, at.recording_id)
    reply = yield Request(
        "GET",
        f"{path}/evidence/{suffix}",
        expect="bytes",
        media_types=(entry.content_type,),
        response_headers=("etag",),
        limit=entry.bytes,
    )
    if not reply.ok:
        raise refusal(reply)
    data = reply.data
    if (
        not isinstance(data, bytes)
        or len(data) != entry.bytes
        or reply.headers.get("etag") != f'"{entry.sha256}"'
        or hashlib.sha256(data).hexdigest() != entry.sha256
    ):
        raise _invalid()
    return data


def _withdraw(core: Core, workflow_id: str, recording_id: str, idempotency_key: str) -> Op[None]:
    core.require_access_token()
    return core.write(
        "DELETE",
        lambda root: _path(root, workflow_id, recording_id),
        idempotency_key=idempotency_key,
    )


def _operations(
    core: Core, kind: OperationKind | None, state: OperationState | None, limit: int | None
) -> Loader[ModelOperation]:
    core.require_access_token()
    return core.lister(
        lambda root: root + "/learning/model-operations",
        lambda _: {"kind": kind, "state": state},
        lambda data: _parse_page(data, _of(ModelOperation)),
        limit,
    )


def _operation(core: Core, operation_id: str) -> Op[ModelOperation]:
    core.require_access_token()
    return core.get(
        lambda root: root + "/learning/model-operations/" + segment(operation_id, "operation_id"),
        {},
        _of(ModelOperation),
    )


def _retry(
    core: Core, workflow_id: str, expected_version: int, idempotency_key: str
) -> Op[ModelOperation]:
    core.require_access_token()
    return core.write(
        "POST",
        lambda root: _workflow(root, workflow_id) + "/revisions",
        {"retryGeneration": True},
        parse=_of(ModelOperation),
        idempotency_key=idempotency_key,
        expected_version=expected_version,
    )


class Recordings(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._core = core

    def list(
        self, workflow_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> Page[WorkflowRecording]:
        return self._page(_recordings(self._core, workflow_id, limit), cursor)

    def get(self, workflow_id: str, recording_id: str) -> WorkflowRecording:
        return self._call(_details(self._core, workflow_id, recording_id))

    def download_frame(self, recording: WorkflowRecording, index: int) -> bytes:
        return self._call(_download(self._core, recording, "frames", index))

    def download_narration(self, recording: WorkflowRecording) -> bytes:
        return self._call(_download(self._core, recording, "narration"))

    def download_events(self, recording: WorkflowRecording) -> bytes:
        return self._call(_download(self._core, recording, "events"))

    def withdraw(self, workflow_id: str, recording_id: str, *, idempotency_key: str) -> None:
        """Permanently withdraw this lesson. Dependent Skills are rebuilt asynchronously."""
        self._call(_withdraw(self._core, workflow_id, recording_id, idempotency_key))


class Operations(_Sync):
    def __init__(self, transport: SyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._core = core

    def list(
        self,
        *,
        kind: OperationKind | None = None,
        state: OperationState | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> Page[ModelOperation]:
        return self._page(_operations(self._core, kind, state, limit), cursor)

    def get(self, operation_id: str) -> ModelOperation:
        return self._call(_operation(self._core, operation_id))

    def retry_generation(
        self, workflow_id: str, *, expected_version: int, idempotency_key: str
    ) -> ModelOperation:
        return self._call(_retry(self._core, workflow_id, expected_version, idempotency_key))


class AsyncRecordings(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._core = core

    def list(
        self, workflow_id: str, *, cursor: str | None = None, limit: int | None = None
    ) -> AsyncPageRequest[WorkflowRecording]:
        return self._page(_recordings(self._core, workflow_id, limit), cursor)

    async def get(self, workflow_id: str, recording_id: str) -> WorkflowRecording:
        return await self._call(_details(self._core, workflow_id, recording_id))

    async def download_frame(self, recording: WorkflowRecording, index: int) -> bytes:
        return await self._call(_download(self._core, recording, "frames", index))

    async def download_narration(self, recording: WorkflowRecording) -> bytes:
        return await self._call(_download(self._core, recording, "narration"))

    async def download_events(self, recording: WorkflowRecording) -> bytes:
        return await self._call(_download(self._core, recording, "events"))

    async def withdraw(self, workflow_id: str, recording_id: str, *, idempotency_key: str) -> None:
        """Permanently withdraw this lesson. Dependent Skills are rebuilt asynchronously."""
        await self._call(_withdraw(self._core, workflow_id, recording_id, idempotency_key))


class AsyncOperations(_Async):
    def __init__(self, transport: AsyncTransport, core: Core) -> None:
        super().__init__(transport)
        self._core = core

    def list(
        self,
        *,
        kind: OperationKind | None = None,
        state: OperationState | None = None,
        cursor: str | None = None,
        limit: int | None = None,
    ) -> AsyncPageRequest[ModelOperation]:
        return self._page(_operations(self._core, kind, state, limit), cursor)

    async def get(self, operation_id: str) -> ModelOperation:
        return await self._call(_operation(self._core, operation_id))

    async def retry_generation(
        self, workflow_id: str, *, expected_version: int, idempotency_key: str
    ) -> ModelOperation:
        return await self._call(_retry(self._core, workflow_id, expected_version, idempotency_key))
