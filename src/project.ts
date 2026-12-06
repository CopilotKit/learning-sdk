import { type ApiConfig, createApi, refusal } from "./api.js";
import { LearningError } from "./errors.js";

export type ProjectConfig = ApiConfig & {
  /** Required: the REST paths name the organization. */
  organizationId: string;
  /** Required: the REST paths name the Project. A Project key is bound to one Project. */
  projectId: string;
};

type Query = Record<string, string | number | undefined>;

export const invalidRequest = (detail: string) =>
  new LearningError("INVALID_REQUEST", { status: 400, detail });

/** A required non-empty string, for use as one URL path segment. */
export const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || value.length === 0) throw invalidRequest(`${name} is required.`);
  return value;
};

export const segment = (value: unknown, name: string) => encodeURIComponent(text(value, name));

/** The request core for one Project: the validated base path and bounded JSON reads. */
export function createProject(config: ProjectConfig) {
  const api = createApi(config);
  const bad = () => new LearningError("INVALID_CONFIG", { status: 500 });
  if (typeof config.organizationId !== "string" || config.organizationId.length === 0) throw bad();
  if (typeof config.projectId !== "string" || !/^[1-9]\d{0,9}$/u.test(config.projectId))
    throw bad();
  return {
    api,
    root: `/api/v2/organizations/${encodeURIComponent(config.organizationId)}/projects/${encodeURIComponent(config.projectId)}`,
    async read<T>(
      path: string,
      query: Query,
      signal: AbortSignal | undefined,
      parse: (data: unknown) => T,
      limit = 1024 * 1024,
    ): Promise<T> {
      const reply = await api.send({ method: "GET", path, query, signal, limit });
      if (!reply.ok) throw refusal(reply);
      return parse(reply.data);
    },
  };
}
