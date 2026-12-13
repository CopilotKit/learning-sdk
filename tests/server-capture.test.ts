import { createCaptureTokenSigner, decodeCaptureToken } from "@learning-sdk/core/internal";
import { createLearningSdk } from "learning-sdk";
import { expect, it } from "vitest";
import { type Call, fakeIntelligence } from "./support/fake-intelligence";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function intelligence(onJoin: (call: Call) => Response | undefined = () => undefined) {
  return fakeIntelligence({
    "POST /api/trajectories/join": (call) =>
      onJoin(call) ??
      Response.json({
        trajectoryId: (call.body as { trajectoryId: string }).trajectoryId,
        joinToken: `join-${(call.body as { trajectoryId: string }).trajectoryId}`,
      }),
  });
}

it("mints a token with a server-generated Trajectory and the gateway endpoint inside", async () => {
  const { fetch, calls } = intelligence();
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const before = Date.now();
  const minted = await learning.capture.createToken({
    userId: "user_7",
    userName: "Ada",
  });
  expect(minted.trajectoryId).toMatch(uuid);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.body).toEqual({
    trajectoryId: minted.trajectoryId,
    endUserId: "user_7",
    appUserName: "Ada",
  });
  const payload = decodeCaptureToken(minted.token);
  expect(payload).toMatchObject({
    membershipDigest: "T1PNoYwrqgwDVLtfmj7L5e0Sq02OEbqHPC8RFhICuUU",
    joinToken: `join-${minted.trajectoryId}`,
    socketUrl: "wss://realtime.intelligence.copilotkit.ai/client",
    trajectoryId: minted.trajectoryId,
  });
  expect(minted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30_000);
});

it("binds a setup test on the server and rotates when the test changes", async () => {
  const { fetch, calls } = intelligence();
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const setupTestId = crypto.randomUUID();
  const otherTestId = crypto.randomUUID();
  const userId = "test-user";
  const ordinary = await learning.capture.createToken({ userId });
  const test = await learning.capture.createToken({ userId, setupTestId, resume: ordinary.token });
  const continued = await learning.capture.createToken({ userId, setupTestId, resume: test.token });
  const other = await learning.capture.createToken({
    userId,
    setupTestId: otherTestId,
    resume: test.token,
  });
  const after = await learning.capture.createToken({ userId, resume: test.token });
  expect(test.trajectoryId).not.toBe(ordinary.trajectoryId);
  expect(continued.trajectoryId).toBe(test.trajectoryId);
  expect(other.trajectoryId).not.toBe(test.trajectoryId);
  expect(after.trajectoryId).not.toBe(test.trajectoryId);
  expect(calls.map((call) => (call.body as { setupTestId?: string }).setupTestId)).toEqual([
    undefined,
    setupTestId,
    setupTestId,
    otherTestId,
    undefined,
  ]);
  expect(JSON.stringify(decodeCaptureToken(test.token))).not.toContain(setupTestId);
  await expect(learning.capture.createToken({ userId, setupTestId: "typo" })).rejects.toMatchObject(
    { code: "INVALID_ARGUMENT" },
  );
  expect(calls).toHaveLength(5);
});

it("registers the saved result for the same signed test user and returns its event", async () => {
  const proofId = crypto.randomUUID();
  const { fetch, calls } = fakeIntelligence({
    "POST /api/trajectories/join": (call) =>
      Response.json({
        trajectoryId: (call.body as { trajectoryId: string }).trajectoryId,
        joinToken: "join",
      }),
    "POST /api/trajectories/setup-events": () => Response.json({ proofId }, { status: 201 }),
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const userId = "support-tester";
  const ordinary = await learning.capture.createToken({ userId });
  const saved = await learning.capture.createToken({ userId, setupTestId: crypto.randomUUID() });
  const outcome = {
    userId,
    captureToken: saved.token,
    eventName: "ticket.assigned",
    fields: { ticketId: "R-3" },
  };
  await expect(
    learning.capture.createSetupOutcome({ ...outcome, userId: "other" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    learning.capture.createSetupOutcome({ ...outcome, captureToken: ordinary.token }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(learning.capture.createSetupOutcome(outcome)).resolves.toEqual({
    eventName: "ticket.assigned",
    value: { ticketId: "R-3", learningSetupProofId: proofId },
  });
  expect(calls).toHaveLength(3);
  expect(calls.at(-1)?.body).toEqual({
    trajectoryId: saved.trajectoryId,
    endUserId: userId,
    eventName: "ticket.assigned",
    fields: { ticketId: "R-3" },
  });
});

it("uses a self-hosted gateway URL", async () => {
  const { fetch } = intelligence();
  const learning = createLearningSdk({
    apiKey: "key",
    apiUrl: "https://api.example",
    wsUrl: "wss://rt.example/",
    fetch,
  });
  const { token } = await learning.capture.createToken({ userId: "u" });
  expect(decodeCaptureToken(token).socketUrl).toBe("wss://rt.example/client");
});

it("resumes the same Trajectory from a token it minted for the same user", async () => {
  const { fetch, calls } = intelligence();
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const first = await learning.capture.createToken({ userId: "user_7" });
  const again = await learning.capture.createToken({ userId: "user_7", resume: first.token });
  expect(again.trajectoryId).toBe(first.trajectoryId);
  expect(calls.map((call) => (call.body as { trajectoryId: string }).trajectoryId)).toEqual([
    first.trajectoryId,
    first.trajectoryId,
  ]);
});

it("starts a new Trajectory for another user's token, a forged token or another key's token", async () => {
  const { fetch } = intelligence();
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const other = createLearningSdk({ apiKey: "other-key", fetch });
  const mine = await learning.capture.createToken({ userId: "user_7" });
  const [head, , signature] = mine.token.split(".");
  const forgedPayload = Buffer.from(
    JSON.stringify({ ...decodeCaptureToken(mine.token), trajectoryId: "chosen-by-browser" }),
  ).toString("base64url");
  const candidates = [
    { userId: "user_8", resume: mine.token },
    { userId: "user_7", resume: `${head}.${forgedPayload}.${signature}` },
    { userId: "user_7", resume: (await other.capture.createToken({ userId: "user_7" })).token },
    { userId: "user_7", resume: "garbage" },
    { userId: "user_7", resume: "" },
  ];
  for (const request of candidates) {
    const next = await learning.capture.createToken(request);
    expect(next.trajectoryId).not.toBe(mine.trajectoryId);
    expect(next.trajectoryId).toMatch(uuid);
  }
});

it("rotates to a new Trajectory when the resumed one has closed", async () => {
  let closed: string | undefined;
  const { fetch, calls } = intelligence((call) =>
    (call.body as { trajectoryId: string }).trajectoryId === closed
      ? Response.json({ code: "TRAJECTORY_CLOSED" }, { status: 409 })
      : undefined,
  );
  const learning = createLearningSdk({ apiKey: "key", fetch });
  const first = await learning.capture.createToken({ userId: "u" });
  closed = first.trajectoryId;
  const next = await learning.capture.createToken({ userId: "u", resume: first.token });
  expect(next.trajectoryId).not.toBe(first.trajectoryId);
  expect(calls).toHaveLength(3);
});

it("refuses an access token, a missing user and a bad join reply", async () => {
  const { fetch } = intelligence();
  const withToken = createLearningSdk({
    accessToken: "t",
    organizationId: "o",
    projectId: "1",
    fetch,
  });
  await expect(withToken.capture.createToken({ userId: "u" })).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const learning = createLearningSdk({ apiKey: "key", fetch });
  await expect(learning.capture.createToken({ userId: " " })).rejects.toMatchObject({
    code: "INVALID_ARGUMENT",
  });
  const broken = intelligence(() => Response.json({ trajectoryId: "other", joinToken: "x" }));
  await expect(
    createLearningSdk({ apiKey: "key", fetch: broken.fetch }).capture.createToken({ userId: "u" }),
  ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  const refused = intelligence(() =>
    Response.json({ code: "TRAJECTORIES_NOT_ENABLED" }, { status: 403 }),
  );
  await expect(
    createLearningSdk({ apiKey: "key", fetch: refused.fetch }).capture.createToken({ userId: "u" }),
  ).rejects.toMatchObject({ code: "NOT_ENTITLED", serverCode: "TRAJECTORIES_NOT_ENABLED" });
});

// The Python package signs the same bytes: python/tests/test_capture.py checks this token too.
const VECTOR =
  "v1.eyJqb2luVG9rZW4iOiJqb2luLTEiLCJzb2NrZXRVcmwiOiJ3c3M6Ly9yZWFsdGltZS5pbnRlbGxpZ2VuY2UuY29waWxvdGtpdC5haS9jbGllbnQiLCJ0cmFqZWN0b3J5SWQiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCJzZXR1cFRlc3REaWdlc3QiOiI5aUlxRVFidV9rOXJKVEFxblpZOC1yb1V2dF92ck1MREVaWi1RY1ljXy1RIiwibWVtYmVyc2hpcERpZ2VzdCI6IkZTSzI3SFBiUFV6WnJDTlphMmU1SG1uY2JOS0RRUTV2MnlPVGhJdGNfbzQiLCJ1c2VyIjoiYnE3SXFkVWVaQ0pDQlN1UWVFczdvQSIsImlzc3VlZEF0IjoxNzAwMDAwMDAwMDAwLCJleHBpcmVzQXQiOjE3MDAwMDAwMzAwMDB9.UM3Px3RqnZGEu2rIL6hskndVAiZGqvBjH8Oguo7i4yI";

it("signs capture tokens byte for byte like the Python package", async () => {
  const signer = createCaptureTokenSigner("cpk_test_key");
  const token = await signer.sign({
    joinToken: "join-1",
    socketUrl: "wss://realtime.intelligence.copilotkit.ai/client",
    trajectoryId: "11111111-1111-4111-8111-111111111111",
    setupTestDigest: "9iIqEQbu_k9rJTAqnZY8-roUvt_vrMLDEZZ-QcYc_-Q",
    membershipDigest: "FSK27HPbPUzZrCNZa2e5HmncbNKDQQ5v2yOThItc_o4",
    user: await signer.userDigest("user-1"),
    issuedAt: 1700000000000,
    expiresAt: 1700000030000,
  });
  expect(token).toBe(VECTOR);
  expect(await signer.verify(VECTOR, "user-1")).toBeDefined();
  expect(await signer.verify(VECTOR, "user-2")).toBeUndefined();
});

it("continues only within the same set of authorized Learning memberships", async () => {
  const { fetch, calls } = intelligence();
  const { capture } = createLearningSdk({ apiKey: "key", fetch });
  const userId = "tester";
  const first = await capture.createToken({
    userId,
    learningContainerIds: ["reviews", "other", "reviews"],
  });
  expect(calls[0]?.body).toMatchObject({ learningContainerIds: ["other", "reviews"] });
  const same = await capture.createToken({
    userId,
    learningContainerIds: ["other", "reviews"],
    resume: first.token,
  });
  const changed = await capture.createToken({
    userId,
    learningContainerIds: ["reviews"],
    resume: same.token,
  });
  const plain = await capture.createToken({ userId, resume: changed.token });
  expect(same.trajectoryId).toBe(first.trajectoryId);
  expect(changed.trajectoryId).not.toBe(first.trajectoryId);
  expect(plain.trajectoryId).not.toBe(changed.trajectoryId);
  expect(calls.at(-1)?.body).not.toHaveProperty("learningContainerIds");
  expect(decodeCaptureToken(first.token)).not.toHaveProperty("learningContainerIds");
  for (const ids of [["bad id"], ["a".repeat(65)], Array(101).fill("valid")]) {
    await expect(capture.createToken({ userId, learningContainerIds: ids })).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  }
  expect(calls).toHaveLength(4);
});
