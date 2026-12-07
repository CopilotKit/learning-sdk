import type { Page, PageOptions, PageRequest } from "@learning-sdk/core";
import { LearningError } from "@learning-sdk/core";
import {
  createHttp,
  type Http,
  invalidResponse,
  pageRequest,
  record,
  refusal,
  serverEndpoint,
} from "@learning-sdk/core/internal";

/** The managed Intelligence API. */
export const MANAGED_API_URL = "https://api.intelligence.copilotkit.ai";
/** The managed Intelligence realtime gateway. Browsers connect to `${wsUrl}/client`. */
export const MANAGED_WS_URL = "wss://realtime.intelligence.copilotkit.ai";

interface CommonOptions {
  /** Intelligence API base URL. Defaults to managed Intelligence. Override it with `wsUrl`. */
  apiUrl?: string;
  /**
   * Intelligence realtime base URL, without `/client`. Defaults to managed Intelligence. It is a
   * different host from `apiUrl`, so override both together.
   */
  wsUrl?: string;
  /** Milliseconds before a request is abandoned. Defaults to 15000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export type LearningSdkOptions = CommonOptions &
  (
    | {
        /** A Project key. It names one Project, so the IDs below are looked up when omitted. */
        apiKey: string;
        accessToken?: never;
        organizationId?: string;
        projectId?: string;
      }
    | {
        /** An Intelligence account token, or a function that returns the current one. */
        accessToken: string | (() => string | Promise<string>);
        apiKey?: never;
        /** Required with an access token, which is not bound to one Project. */
        organizationId: string;
        projectId: string;
      }
  );

export interface ProjectScope {
  organizationId: string;
  projectId: string;
}

export interface Context {
  http: Http;
  /** The Project key, when the SDK was configured with one. */
  apiKey: string | undefined;
  /** The browser socket endpoint, `${wsUrl}/client`. */
  socketUrl: string;
  /** `/api/v2/organizations/{org}/projects/{project}`, after the scope is known. */
  root(): Promise<string>;
  get<T>(
    path: (root: string) => string,
    query: Record<string, string | number | undefined>,
    signal: AbortSignal | undefined,
    parse: (data: unknown) => T,
    limit?: number,
  ): Promise<T>;
  list<T, P extends Page<T> = Page<T>>(
    path: (root: string) => string,
    options: PageOptions,
    query: (first: P | undefined) => Record<string, string | number | undefined>,
    parse: (data: unknown) => P,
    limit?: number,
  ): PageRequest<P>;
}

const scopeId = (value: unknown): string | undefined => {
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && /^[\x21-\x7e]{1,128}$/u.test(text) ? text : undefined;
};

/** Validates the options once and returns what every resource group shares. */
export function createContext(options: LearningSdkOptions): Context {
  if (options === null || typeof options !== "object")
    throw new LearningError("INVALID_CONFIG", { detail: "Options are required." });
  const hasKey = options.apiKey !== undefined;
  const hasToken = options.accessToken !== undefined;
  if (hasKey === hasToken)
    throw new LearningError("INVALID_CONFIG", {
      detail: "Pass exactly one of apiKey and accessToken.",
    });
  if ((options.apiUrl === undefined) !== (options.wsUrl === undefined))
    console.warn(
      "[learning-sdk] Only one of apiUrl and wsUrl is set. They are separate deployments, so the other still points at managed Intelligence.",
    );
  const ws = serverEndpoint(options.wsUrl ?? MANAGED_WS_URL, "wss:");
  if (!ws) throw new LearningError("INVALID_CONFIG", { detail: "wsUrl is not a safe URL." });
  const http = createHttp({
    apiUrl: options.apiUrl ?? MANAGED_API_URL,
    token: hasKey ? (options.apiKey as string) : (options.accessToken as string),
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });

  const organizationId = options.organizationId;
  const projectId = options.projectId;
  if ((organizationId === undefined) !== (projectId === undefined))
    throw new LearningError("INVALID_CONFIG", {
      detail: "Pass both organizationId and projectId, or neither.",
    });
  if (hasToken && organizationId === undefined)
    throw new LearningError("INVALID_CONFIG", {
      detail: "An access token needs organizationId and projectId.",
    });
  if (organizationId !== undefined && (!scopeId(organizationId) || !scopeId(projectId)))
    throw new LearningError("INVALID_CONFIG", {
      detail: "organizationId or projectId is invalid.",
    });

  const pathFor = (scope: ProjectScope) =>
    `/api/v2/organizations/${encodeURIComponent(scope.organizationId)}/projects/${encodeURIComponent(scope.projectId)}`;
  let scope: Promise<string> | undefined =
    organizationId === undefined
      ? undefined
      : Promise.resolve(pathFor({ organizationId, projectId: projectId as string }));

  /** A Project key names its Project. Look it up once; a failure is retried on the next call. */
  async function lookUp(): Promise<string> {
    const reply = await http.send({ method: "GET", path: "/api/v2/runtime/project" });
    if (!reply.ok) throw refusal(reply);
    const data = reply.data;
    const org = record(data) ? scopeId(data.organizationId) : undefined;
    const project = record(data) ? scopeId(data.projectId) : undefined;
    if (!org || !project) throw invalidResponse();
    return pathFor({ organizationId: org, projectId: project });
  }

  const root = () => {
    scope ??= lookUp().catch((error: unknown) => {
      scope = undefined;
      throw error;
    });
    return scope;
  };

  const get: Context["get"] = async (path, query, signal, parse, limit = 1024 * 1024) => {
    const reply = await http.send({
      method: "GET",
      path: path(await root()),
      query,
      signal,
      limit,
    });
    if (!reply.ok) throw refusal(reply);
    return parse(reply.data);
  };

  return {
    http,
    apiKey: hasKey ? (options.apiKey as string) : undefined,
    socketUrl: `${ws}/client`,
    root,
    get,
    list: (path, options, query, parse, limit) =>
      pageRequest(
        async (cursor, first) =>
          get(
            path,
            { ...query(first), cursor, limit: options.limit },
            options.signal,
            parse,
            limit,
          ),
        options.cursor,
      ),
  };
}
