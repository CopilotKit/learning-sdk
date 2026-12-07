import { Cause, Effect, Exit } from "effect";
import { z } from "zod";
import { readBoundedJson } from "../bounded-json.js";
import { SDK_HEADER, sdkHeader } from "../sdk-header.js";
import { serverEndpoint } from "../server-endpoint.js";

const identity = z
  .object({
    trajectoryId: z.uuid(),
    appUserId: z.string().trim().min(1).max(255),
    appUserName: z.string().trim().min(1).max(255).optional(),
    learningContainerIds: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
      )
      .max(100)
      .optional(),
  })
  .strict();
const grant = z.object({ trajectoryId: z.uuid(), joinToken: z.string().trim().min(1).max(4096) });
const problem = z.object({ error: z.object({ code: z.string() }) });

/** Safe to serialize as { code } from the host's authenticated grant route. */
export class TrajectoryGrantError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "TrajectoryGrantError";
  }
}

function upstreamError(status: number, body: unknown) {
  const result = problem.safeParse(body);
  const code = result.success ? result.data.error.code : undefined;
  if (status === 409 && (code === "TRAJECTORY_CLOSED" || code === "TRAJECTORY_APP_USER_CONFLICT"))
    return new TrajectoryGrantError(status, code);
  if (status === 503 && code === "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE")
    return new TrajectoryGrantError(status, "ENTITLEMENT_UNAVAILABLE");
  if (
    status === 403 &&
    (code === "TRAJECTORIES_NOT_ENABLED" || code === "MARKETPLACE_LICENSE_REQUIRED")
  )
    return new TrajectoryGrantError(status, code);
  if (status === 429) return new TrajectoryGrantError(status, "RATE_LIMIT_EXCEEDED");
  return new TrajectoryGrantError(status, "CONNECTION_FAILED");
}

export type TrajectoryGrantRequest = z.input<typeof identity>;

/**
 * Mint a one-use grant for a server-verified user. The host supplies the user and any
 * container assignment from its authenticated session, and reads only the capture ID
 * from the browser. appApiUrl is the Intelligence base URL; gatewayUrl is the public
 * Phoenix socket endpoint (including its /client path).
 */
export function createTrajectoryGrantIssuer(config: {
  appApiUrl: string;
  gatewayUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
}) {
  const base = serverEndpoint(config.appApiUrl, "https:");
  const clientUrl = serverEndpoint(config.gatewayUrl, "wss:");
  if (!base || !clientUrl || !config.apiKey.trim())
    throw new TrajectoryGrantError(500, "INVALID_CAPTURE_CONFIG");
  const url = `${base}/api/trajectories/join`;
  return async (request: TrajectoryGrantRequest, signal?: AbortSignal) => {
    const payload = identity.safeParse(request);
    if (!payload.success) throw new TrajectoryGrantError(400, "VALIDATION_ERROR");
    const deadline = AbortSignal.timeout(15000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const result = await Effect.runPromiseExit(
      Effect.tryPromise({
        try: async () => {
          const response = await (config.fetch ?? fetch)(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${config.apiKey}`,
              "content-type": "application/json",
              accept: "application/json",
              [SDK_HEADER]: sdkHeader(),
            },
            body: JSON.stringify(payload.data),
            redirect: "error",
            cache: "no-store",
            signal: requestSignal,
          });
          const json = await readBoundedJson(response, 8192, requestSignal).catch(() => null);
          if (!response.ok) throw upstreamError(response.status, json);
          const parsed = grant.safeParse(json);
          if (!parsed.success || parsed.data.trajectoryId !== payload.data.trajectoryId)
            throw new TrajectoryGrantError(502, "INVALID_GRANT");
          return {
            joinToken: parsed.data.joinToken,
            realtime: { clientUrl, topic: `trajectory:${payload.data.trajectoryId}` },
          };
        },
        catch: (err) =>
          err instanceof TrajectoryGrantError
            ? err
            : new TrajectoryGrantError(503, "CONNECTION_FAILED"),
      }),
    );
    if (Exit.isFailure(result)) throw Cause.squash(result.cause);
    return result.value;
  };
}
