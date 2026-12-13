import type { PageOptions } from "@learning-sdk/core";
import { account, type Context, write } from "./context.js";
import type { Insight, WriteOptions } from "./types.js";
import { items, object, segment } from "./validate.js";

export interface InboxFilter {
  workflowId?: string;
  unassigned?: boolean;
}

export interface InboxInsight
  extends Pick<Insight, "insightId" | "kind" | "workflowId" | "title" | "workflowIds"> {
  lineageId: string;
  contentVersion: string;
  firstPublishedAt: string;
  workflowName: string | null;
  excerpt: string;
  citationCount: number;
  read: boolean;
}

export interface InsightReadState {
  lineageId: string;
  contentVersion: string;
  read: boolean;
  readAt: string | null;
  etag: string;
}

export interface InboxInsightDetail extends InboxInsight, Insight, InsightReadState {
  statement: string | null;
  impact: string | null;
}

export interface InsightInboxCounts {
  projectUnread: number | null;
  filteredUnread: number | null;
  filteredTotal: number | null;
}

export function insightsResource(context: Context) {
  return {
    /** Current findings. An unassigned Insight has workflowId: null. */
    list: (options: PageOptions & { workflowId?: string } = {}) =>
      context.list<Insight>(
        (root) => `${root}/learning/insights`,
        options,
        () => ({ workflowId: options.workflowId }),
        items(object<Insight>("insightId", "finding", "workflowId")),
        8 * 1024 * 1024,
      ),
  };
}

export function inboxResource(context: Context) {
  const path = (root: string) => `${root}/learning/insight-inbox`;
  const entry =
    (id: string, suffix = "") =>
    (root: string) =>
      `${path(root)}/${segment(id, "lineageId")}${suffix}`;
  const filter = (options: InboxFilter) => ({
    workflowId: options.workflowId,
    unassigned: options.unassigned ? "true" : undefined,
  });
  const state = object<InsightReadState>("lineageId", "contentVersion", "read", "readAt", "etag");
  return {
    list: (options: PageOptions & InboxFilter & { unreadOnly?: boolean } = {}) =>
      account(context).list<InboxInsight>(
        path,
        options,
        () => ({ ...filter(options), unreadOnly: options.unreadOnly ? "true" : undefined }),
        items(object<InboxInsight>("lineageId", "contentVersion", "insightId", "excerpt", "read")),
      ),
    async getCounts(options: InboxFilter & { signal?: AbortSignal } = {}) {
      return account(context).get(
        (root) => `${path(root)}/counts`,
        filter(options),
        options.signal,
        object<InsightInboxCounts>("projectUnread", "filteredUnread", "filteredTotal"),
      );
    },
    async get(lineageId: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(
        entry(lineageId),
        {},
        options.signal,
        object<InboxInsightDetail>("lineageId", "finding", "contentVersion", "read", "etag"),
      );
    },
    async getReadState(lineageId: string, options: { signal?: AbortSignal } = {}) {
      return account(context).get(entry(lineageId, "/read-state"), {}, options.signal, state);
    },
    /** Use the exact etag from get or getReadState to avoid marking unseen content read. */
    setReadState: (lineageId: string, read: boolean, options: WriteOptions & { ifMatch: string }) =>
      write(context, "PUT", entry(lineageId, "/read-state"), { read }, options, state),
  };
}
