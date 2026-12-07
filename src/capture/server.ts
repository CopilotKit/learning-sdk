import { type ApiConfig, createApi, refusal } from "../api.js";
import { LearningError } from "../errors.js";
import { serverEndpoint } from "../server-endpoint.js";

export type { Credential } from "../api.js";
export { LearningError, type LearningErrorCode } from "../errors.js";

export interface TrajectoryGrantRequest {
  /** The capture ID the browser sent. The server checks that it is a UUID. */
  trajectoryId: string;
  /** The user ID from your verified session. */
  endUserId: string;
  appUserName?: string;
  learningContainerIds?: string[];
}

export interface TrajectoryGrant {
  joinToken: string;
  realtime: { clientUrl: string; topic: string };
}

// The codes a host route may pass on to the browser. Anything else becomes CONNECTION_FAILED, so
// an arbitrary upstream string never reaches a page.
function upstreamError(status: number, serverCode: string | undefined) {
  const fail = (code: ConstructorParameters<typeof LearningError>[0]) =>
    new LearningError(code, { status, retryable: status >= 500 || status === 429 });
  if (status === 400) return fail("VALIDATION_ERROR");
  if (
    status === 409 &&
    (serverCode === "TRAJECTORY_CLOSED" || serverCode === "TRAJECTORY_APP_USER_CONFLICT")
  )
    return fail(serverCode);
  if (status === 503 && serverCode === "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE")
    return fail("ENTITLEMENT_UNAVAILABLE");
  if (status === 503 && serverCode === "MARKETPLACE_LICENSE_REQUIRED") return fail(serverCode);
  if (status === 403 && serverCode === "TRAJECTORIES_NOT_ENABLED") return fail(serverCode);
  if (status === 429) return fail("RATE_LIMIT_EXCEEDED");
  return fail("CONNECTION_FAILED");
}

/**
 * Mint a one-use grant for a server-verified user. The host supplies the user and any container
 * assignment from its authenticated session, and reads only the capture ID from the browser.
 * appApiUrl is the Intelligence base URL; gatewayUrl is the public Phoenix socket endpoint
 * (including its /client path). The errors carry a `status` and `code` that the host route can
 * return unchanged.
 */
export function createTrajectoryGrantIssuer(config: ApiConfig & { gatewayUrl: string }) {
  const clientUrl = serverEndpoint(config.gatewayUrl, "wss:");
  if (!clientUrl) throw new LearningError("INVALID_CONFIG", { status: 500 });
  const api = createApi(config);
  return async (
    request: TrajectoryGrantRequest,
    signal?: AbortSignal,
  ): Promise<TrajectoryGrant> => {
    const { trajectoryId, endUserId, appUserName, learningContainerIds } = request ?? {};
    if (
      typeof trajectoryId !== "string" ||
      !trajectoryId ||
      typeof endUserId !== "string" ||
      !endUserId.trim()
    )
      throw new LearningError("VALIDATION_ERROR", { status: 400 });
    const reply = await api
      .send({
        method: "POST",
        path: "/api/trajectories/join",
        body: JSON.stringify({ trajectoryId, endUserId, appUserName, learningContainerIds }),
        signal,
      })
      .catch((error: unknown) => {
        // The host returns this status and code to its own browser.
        if (error instanceof LearningError) {
          if (error.code === "ABORTED" || error.code === "CREDENTIAL_UNAVAILABLE") throw error;
          if (error.code === "INVALID_RESPONSE" || error.code === "RESPONSE_TOO_LARGE")
            throw new LearningError("INVALID_GRANT", { status: 502 });
        }
        throw new LearningError("CONNECTION_FAILED", { status: 503, retryable: true });
      });
    if (!reply.ok) throw upstreamError(reply.status, refusal(reply).serverCode);
    const body = reply.data as { trajectoryId?: unknown; joinToken?: unknown } | undefined;
    if (
      typeof body?.joinToken !== "string" ||
      body.joinToken.length === 0 ||
      body.joinToken.length > 4096 ||
      body.trajectoryId !== trajectoryId
    )
      throw new LearningError("INVALID_GRANT", { status: 502 });
    return {
      joinToken: body.joinToken,
      realtime: { clientUrl, topic: `trajectory:${trajectoryId}` },
    };
  };
}

export type TrajectoryGrantIssuer = ReturnType<typeof createTrajectoryGrantIssuer>;
