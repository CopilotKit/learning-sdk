# Glossary (internal)

Intelligence has two kinds of "user". The SDK keeps them apart, and so should every doc, type and review comment in this repo.

## End user

A user of the customer's product: the person whose activity the browser captures.

- Also called *app user* or *subject*.
- On the wire it is `endUserId` (evidence batches, erasure at `…/learning/evidence/subjects/{endUserId}`, Trajectory reads, the join body), `appUserId` (the CopilotKit runtime's join call) and `createdById` (a thread's owner).
- **The public `userId` always means the end user.** Developers only ever see `userId`. The SDK renames at the boundary:
  - requests: `userId` (TS) or `user_id` (Python) is sent as `endUserId`;
  - responses: `endUserId` and `endUserName` come back as `userId` and `userName` (`user_id`, `user_name`).
- The capture token carries only an HMAC digest of it (`user`), so a token minted for one end user cannot resume another's Trajectory.

## User

A person signed in to Intelligence (Clerk): a member of the customer's organization, or a reviewer.

- Also called *account* or *member*.
- It is the identity behind an access token, and appears in responses as `reviewerId` (Skill checkpoints).
- **It is never called `userId` in the public API.** Where it appears, it gets a specific name such as `reviewerId`.

## Other terms

| Term | Meaning |
| --- | --- |
| Trajectory | One captured stretch of an end user's activity. The server SDK mints its ID; the browser never chooses one. |
| Capture token | `v1.<payload>.<signature>`: the gateway join token, socket URL, Trajectory ID and end-user digest, signed with a key derived from the Project API key. Opaque to developers. |
| Join token | Intelligence's one-use, 30-second credential for one gateway connection. Inside the capture token. |
| Project API key | `runtimeApiKey` in the OpenAPI spec. The `apiKey` option. |
| Access token | A token for an Intelligence account: a session, CLI credential or federated token. The `accessToken` option. |
| Learning container | An authorized membership for a live Trajectory, selected by the server with `learningContainerIds`. The Project scopes Workflows and releases. |
| Attempt | One goal evaluated against a Workflow definition. It may span multiple runs. The API identifies it within an assessment by `occurrenceId`. |
| Draft | The editable file set for a Workflow. |
| Release | An immutable selection of Skill checkpoints. A destination follows the latest release or pins one release. |
