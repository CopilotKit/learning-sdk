import { expect, it, vi } from "vitest";
import { createTrajectoryGrantIssuer } from "../src/capture/server";

const id = "92f19764-39bd-490a-81b9-93ef810a7012";
const config = {
  apiKey: "test-project-credential",
  appApiUrl: "https://app.example",
  gatewayUrl: "wss://realtime.example/client",
};
const source = { trajectoryId: id, endUserId: "verified-user", appUserName: "Casey" };

it("uses the server's Project credential, identity, and configured gateway for a one-use grant", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      trajectoryId: id,
      joinToken: "single-use",
      realtime: { clientUrl: "wss://other.example" },
    }),
  );
  const issue = createTrajectoryGrantIssuer({ ...config, fetch: fetcher });
  expect(await issue(source)).toEqual({
    joinToken: "single-use",
    realtime: { clientUrl: config.gatewayUrl, topic: `trajectory:${id}` },
  });
  const first = fetcher.mock.calls[0];
  if (!first) throw new Error("Expected a grant request.");
  const [url, init] = first;
  expect(String(url)).toBe("https://app.example/api/trajectories/join");
  expect(init?.redirect).toBe("error");
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-project-credential");
  expect(JSON.parse(String(init?.body))).toEqual(source);
});

it("sends only the issueTrajectoryGrant fields, with the end user as endUserId", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ trajectoryId: id, joinToken: "single-use" }));
  const issue = createTrajectoryGrantIssuer({ ...config, fetch: fetcher });
  const request = { ...source, learningContainerIds: ["checkout"], isAdmin: true };
  await issue(request as typeof source);
  const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
  expect(body).toEqual({ ...source, learningContainerIds: ["checkout"] });
  expect(body).not.toHaveProperty("appUserId");
});

it.each([
  [409, "TRAJECTORY_CLOSED", "TRAJECTORY_CLOSED"],
  [409, "TRAJECTORY_APP_USER_CONFLICT", "TRAJECTORY_APP_USER_CONFLICT"],
  [409, "SOME_OTHER_CONFLICT", "CONNECTION_FAILED"],
  [503, "TRAJECTORIES_ENTITLEMENT_UNAVAILABLE", "ENTITLEMENT_UNAVAILABLE"],
  [503, "MARKETPLACE_LICENSE_REQUIRED", "MARKETPLACE_LICENSE_REQUIRED"],
  [403, "TRAJECTORIES_NOT_ENABLED", "TRAJECTORIES_NOT_ENABLED"],
  // The contract documents the license denial as 503. A 403 with that code is not a documented reply.
  [403, "MARKETPLACE_LICENSE_REQUIRED", "CONNECTION_FAILED"],
])(
  "preserves scoped denial without exposing upstream body (%i, %s)",
  async (status, upstreamCode, code) => {
    const issue = createTrajectoryGrantIssuer({
      ...config,
      fetch: async () =>
        Response.json(
          { error: { code: upstreamCode, message: config.apiKey } },
          { status: Number(status) },
        ),
    });
    const err = await issue(source).catch((e) => e);
    expect(err).toMatchObject({ status, code });
    expect(String(err)).not.toContain(config.apiKey);
  },
);

it("refuses a grant belonging to another trajectory and never forwards the token", async () => {
  const issue = createTrajectoryGrantIssuer({
    ...config,
    fetch: async () =>
      Response.json({ trajectoryId: crypto.randomUUID(), joinToken: "other-token" }),
  });
  await expect(issue(source)).rejects.toMatchObject({ status: 502, code: "INVALID_GRANT" });
});

it("refuses an absent identity before contacting Intelligence", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const issue = createTrajectoryGrantIssuer({ ...config, fetch: fetcher });
  await expect(issue({ ...source, endUserId: "  " })).rejects.toMatchObject({ status: 400 });
  expect(fetcher).not.toHaveBeenCalled();
});

it("returns a safe configuration error for a malformed endpoint", () => {
  expect(() =>
    createTrajectoryGrantIssuer({ ...config, appApiUrl: "bad private configuration" }),
  ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
});

it("asks a token provider for the credential on every request, so a session can refresh", async () => {
  const tokens = ["first-token", "second-token"];
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ trajectoryId: id, joinToken: "single-use" }));
  const issue = createTrajectoryGrantIssuer({
    ...config,
    apiKey: async () => tokens.shift() ?? "",
    fetch: fetcher,
  });
  await issue(source);
  await issue(source);
  expect(
    fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
  ).toEqual(["Bearer first-token", "Bearer second-token"]);
  await expect(issue(source)).rejects.toMatchObject({ code: "CREDENTIAL_UNAVAILABLE" });
});

it("abandons a request after the configured timeout and reports a retryable failure", async () => {
  const issue = createTrajectoryGrantIssuer({
    ...config,
    timeoutMs: 20,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
  });
  await expect(issue(source)).rejects.toMatchObject({
    status: 503,
    code: "CONNECTION_FAILED",
    retryable: true,
  });
});

it("refuses an oversized grant body as an invalid grant", async () => {
  const issue = createTrajectoryGrantIssuer({
    ...config,
    fetch: async () => Response.json({ trajectoryId: id, joinToken: "x".repeat(9000) }),
  });
  await expect(issue(source)).rejects.toMatchObject({ status: 502, code: "INVALID_GRANT" });
});
