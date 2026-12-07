import { vi } from "vitest";

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
}

type Route = (call: Call) => Response | Promise<Response>;

/**
 * A fetch stand-in that plays Intelligence. Routes match `METHOD /path` (without the query).
 * The Project lookup answers by default, so a test with only an API key works.
 */
export function fakeIntelligence(routes: Record<string, Route> = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const key = `${call.method} ${url.pathname}`;
    const route =
      routes[key] ??
      (key === "GET /api/v2/runtime/project"
        ? () => Response.json({ organizationId: "org_1", projectId: 42 })
        : undefined);
    if (!route) return Response.json({ code: "NOT_FOUND" }, { status: 404 });
    return route(call);
  });
  return { fetch, calls };
}

export const ROOT = "/api/v2/organizations/org_1/projects/42";
