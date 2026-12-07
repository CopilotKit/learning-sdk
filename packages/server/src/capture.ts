import { LearningError } from "@learning-sdk/core";
import {
  type CaptureTokenPayload,
  createCaptureTokenSigner,
  record,
  refusal,
} from "@learning-sdk/core/internal";
import type { Context } from "./context.js";
import type { CaptureToken, CaptureTokenRequest } from "./types.js";
import { invalidArgument } from "./validate.js";

/** Intelligence keeps an unused join token for 30 seconds. */
const JOIN_TOKEN_TTL_MS = 30_000;
/** A token older than this never resumes: a new Trajectory starts. */
const MAX_RESUME_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

      const now = Date.now();
      const previous =
        typeof request.resume === "string"
          ? await signer.verify(request.resume, request.userId)
          : undefined;
      const resumable = previous !== undefined && now - previous.issuedAt < MAX_RESUME_AGE_MS;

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
