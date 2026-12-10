import { LearningError } from "@learning-sdk/core";
import {
  type CaptureTokenPayload,
  createCaptureTokenSigner,
  record,
  refusal,
  toBase64Url,
} from "@learning-sdk/core/internal";
import type { Context } from "./context.js";
import type {
  CaptureSetupOutcome,
  CaptureSetupOutcomeRequest,
  CaptureToken,
  CaptureTokenRequest,
} from "./types.js";
import { invalidArgument } from "./validate.js";

/** Intelligence keeps an unused join token for 30 seconds. */
const JOIN_TOKEN_TTL_MS = 30_000;
/** A token older than this never resumes: a new Trajectory starts. */
const MAX_RESUME_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const setupTestIdSchema = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export function captureResource(context: Context) {
  const signer =
    context.apiKey === undefined ? undefined : createCaptureTokenSigner(context.apiKey);

  /** POST /api/trajectories/join: create or confirm the Trajectory and mint a join token. */
  async function join(trajectoryId: string, request: CaptureTokenRequest) {
    const reply = await context.http.send({
      method: "POST",
      path: "/api/trajectories/join",
      body: JSON.stringify({
        trajectoryId,
        endUserId: request.userId,
        ...(request.setupTestId === undefined ? {} : { setupTestId: request.setupTestId }),
        ...(request.userName === undefined ? {} : { appUserName: request.userName }),
        ...(request.learningSpaceIds === undefined
          ? {}
          : { learningContainerIds: request.learningSpaceIds }),
      }),
      signal: request.signal,
    });
    if (!reply.ok) throw refusal(reply);
    const body = reply.data;
    if (
      !record(body) ||
      body.trajectoryId !== trajectoryId ||
      typeof body.joinToken !== "string" ||
      !/^[\x21-\x7e]{1,4096}$/u.test(body.joinToken)
    )
      throw new LearningError("INVALID_RESPONSE", { detail: "The join reply is invalid." });
    return body.joinToken;
  }

  return {
    /**
     * Register the exact outcome after your app records the action. Call this in the
     * authenticated server handler using its saved result, then give the returned
     * eventName and value to capture.log() in the browser.
     */
    async createSetupOutcome(request: CaptureSetupOutcomeRequest): Promise<CaptureSetupOutcome> {
      if (!signer)
        throw new LearningError("FORBIDDEN", { detail: "Setup outcomes need a Project key." });
      if (
        !record(request) ||
        typeof request.userId !== "string" ||
        !request.userId.trim() ||
        typeof request.eventName !== "string" ||
        request.eventName.length > 200 ||
        !/^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+$/u.test(request.eventName) ||
        !record(request.fields) ||
        Object.keys(request.fields).length > 20 ||
        Object.hasOwn(request.fields, "seq") ||
        Object.hasOwn(request.fields, "learningSetupProofId") ||
        Object.entries(request.fields).some(
          ([key, value]) =>
            !key.length ||
            key.length > 64 ||
            (typeof value === "string"
              ? value.length > 120
              : value !== null && typeof value !== "boolean" && !Number.isFinite(value)),
        )
      )
        throw invalidArgument("Use the test event name and up to 20 safe scalar outcome fields.");
      const payload = await signer.verify(request.captureToken, request.userId);
      if (!payload?.setupTestDigest)
        throw new LearningError("FORBIDDEN", {
          detail: "Use the signed capture token for this test user.",
        });
      const fields = { ...request.fields };
      const reply = await context.http.send({
        method: "POST",
        path: "/api/trajectories/setup-events",
        body: JSON.stringify({
          trajectoryId: payload.trajectoryId,
          endUserId: request.userId,
          eventName: request.eventName,
          fields,
        }),
        signal: request.signal,
      });
      if (!reply.ok) throw refusal(reply);
      if (
        !record(reply.data) ||
        typeof reply.data.proofId !== "string" ||
        !setupTestIdSchema.test(reply.data.proofId)
      )
        throw new LearningError("INVALID_RESPONSE", {
          detail: "The setup outcome reply is invalid.",
        });
      return {
        eventName: request.eventName,
        value: { ...fields, learningSetupProofId: reply.data.proofId },
      };
    },
    /**
     * Mint a capture token for one of your app's users. Call it from server code with the user
     * from your verified session, and hand the token to `createCapture` in the browser. The
     * browser never chooses the user or the Trajectory.
     *
     * Pass the browser's previous token as `resume` to continue its Trajectory after a dropped
     * connection. When that Trajectory has closed, a new one starts.
     */
    async createToken(request: CaptureTokenRequest): Promise<CaptureToken> {
      if (!signer)
        throw new LearningError("FORBIDDEN", {
          detail: "Capture tokens need a Project key (apiKey), not an access token.",
        });
      if (!record(request) || typeof request.userId !== "string" || !request.userId.trim())
        throw invalidArgument("userId is required.");
      if (
        request.learningSpaceIds !== undefined &&
        (!Array.isArray(request.learningSpaceIds) ||
          request.learningSpaceIds.some((id) => typeof id !== "string" || !id))
      )
        throw invalidArgument("learningSpaceIds must be a list of IDs.");

      const testId = request.setupTestId;
      if (testId !== undefined && (typeof testId !== "string" || !setupTestIdSchema.test(testId)))
        throw invalidArgument("setupTestId must be the UUID from Desktop setup.");
      const setupTestDigest =
        testId === undefined
          ? undefined
          : toBase64Url(
              new Uint8Array(
                await crypto.subtle.digest("SHA-256", new TextEncoder().encode(testId)),
              ),
            );
      const now = Date.now();
      const previous =
        typeof request.resume === "string"
          ? await signer.verify(request.resume, request.userId)
          : undefined;
      const resumable =
        previous !== undefined &&
        previous.setupTestDigest === setupTestDigest &&
        now - previous.issuedAt < MAX_RESUME_AGE_MS;

      let trajectoryId = resumable ? previous.trajectoryId : crypto.randomUUID();
      let joinToken: string;
      try {
        joinToken = await join(trajectoryId, request);
      } catch (error) {
        // The resumed Trajectory closed, or no longer accepts this user: start a new one.
        const stale =
          error instanceof LearningError &&
          (error.code === "TRAJECTORY_CLOSED" ||
            error.code === "NOT_FOUND" ||
            (error.code === "CONFLICT" && error.serverCode === "TRAJECTORY_APP_USER_CONFLICT"));
        if (!resumable || !stale) throw error;
        trajectoryId = crypto.randomUUID();
        joinToken = await join(trajectoryId, request);
      }

      const payload: CaptureTokenPayload = {
        joinToken,
        socketUrl: context.socketUrl,
        trajectoryId,
        ...(setupTestDigest === undefined ? {} : { setupTestDigest }),
        user: await signer.userDigest(request.userId),
        issuedAt: resumable ? previous.issuedAt : now,
        expiresAt: now + JOIN_TOKEN_TTL_MS,
      };
      return {
        token: await signer.sign(payload),
        trajectoryId,
        expiresAt: new Date(payload.expiresAt),
      };
    },
  };
}
