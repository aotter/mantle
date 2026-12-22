import { infiniteQueryOptions } from "@tanstack/react-query";
import { api } from "./api";
import { navigationTools, type AdminToolCatalog } from "./admin-tools";
import { foldedChildScopeValue, isFoldedFieldChild } from "./collection-nav";
import type { SignInMethod } from "../app/slot-props";
import type {
  EntryDocument,
  DeveloperConsoleSnapshot,
  EntryEditorPayload,
  ListEntriesResult,
  SiteInfo,
  AdminOperation,
  ViewManifestInfo,
} from "./types";
import { AUTH_BASE } from "./auth";

export const COLLECTION_PAGE_SIZE = 50;

export interface EntriesQueryArgs {
  collectionName: string;
  status?: string;
  searchTerm: string;
  filterField?: string;
  filterValue?: string;
  scopeField?: string;
  scopeValue?: string;
  sortField: string;
  sortDirection: "asc" | "desc";
}

export function entriesQueryArgsFromSearch(collectionName: string, search: string | URLSearchParams): EntriesQueryArgs {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  return {
    collectionName,
    status: params.get("status") ?? undefined,
    searchTerm: params.get("search")?.trim() ?? "",
    filterField: params.get("filter_field") ?? undefined,
    filterValue: params.get("filter_value") ?? undefined,
    sortField: params.get("sort") || "updatedAt",
    sortDirection: params.get("direction") === "asc" ? "asc" : "desc",
  };
}

export function entriesQuerySearchParams(args: EntriesQueryArgs, cursor?: string): URLSearchParams {
  const qs = new URLSearchParams({
    collection: args.collectionName,
    limit: String(COLLECTION_PAGE_SIZE),
    sort: args.sortField,
    direction: args.sortDirection,
  });
  if (args.status) qs.set("status", args.status);
  if (args.searchTerm) qs.set("search", args.searchTerm);
  if (args.filterField && args.filterValue) {
    qs.set("filter_field", args.filterField);
    qs.set("filter_value", args.filterValue);
  }
  if (args.scopeField && args.scopeValue) {
    qs.set("scope_field", args.scopeField);
    qs.set("scope_value", args.scopeValue);
  }
  if (cursor) qs.set("cursor", cursor);
  return qs;
}

/**
 * A cursor-paged list as one infinite query: the cursor is the page param, not state, so an invalidation
 * (`invalidateAfterWrite`) refetches every page loaded, and a page in flight never lands in another list.
 */
export function pagedQueryOptions<Page extends { next_cursor: string | null }>(
  queryKey: readonly unknown[],
  load: (cursor: string | undefined) => Promise<Page>,
) {
  return infiniteQueryOptions({
    queryKey,
    // No AbortSignal: a query that reads it is cancelled when its last observer unmounts, so a page that remounts
    // while loading would fetch twice. A superseded refetch's result is discarded either way.
    queryFn: ({ pageParam }) => load(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: page => page.next_cursor ?? undefined,
  });
}

export function entriesQueryOptions(args: EntriesQueryArgs) {
  return pagedQueryOptions(
    [
      "entries",
      args.collectionName,
      args.status ?? "all",
      args.searchTerm,
      args.filterField ?? "no-filter",
      args.filterValue ?? "no-value",
      args.scopeField ?? "no-scope-field",
      args.scopeValue ?? "no-scope-value",
      args.sortField,
      args.sortDirection,
    ],
    cursor => api.get<ListEntriesResult>(`/entries?${entriesQuerySearchParams(args, cursor)}`),
  );
}

export function entryEditorQueryOptions(collectionName: string, entryId: string | null) {
  return {
    queryKey: ["entry-editor", collectionName, entryId] as const,
    queryFn: async (): Promise<EntryEditorPayload> => {
      if (entryId !== null) return composeEntry(await api.get<EntryDocument>(entryApiPath(collectionName, entryId)));
      const result = await api.get<
        EntryEditorPayload | { collection: EntryDocument["collection"]; entry: null; defaults: Record<string, unknown> }
      >(`/collections/${encodeURIComponent(collectionName)}/singleton`);
      if (result.entry !== null) return result;
      // An unsaved form lives only in this query. Neither the temporary id nor version is sent to the server.
      return {
        collection: result.collection,
        entry: {
          collection: collectionName,
          id: "",
          version: 0,
          updated_at: 0,
          status: result.collection.lifecycle === "publishing" ? "draft" : null,
          locale: null,
          data: result.defaults,
        },
        related: [],
        parentEntryId: null,
        parentEntryTitle: null,
      };
    },
  };
}

/** The native server returns the complete editor projection on reads and writes. */
export async function composeEntry(document: EntryDocument): Promise<EntryEditorPayload> {
  return document as EntryEditorPayload;
}

export function entryApiPath(collection: string, id: string, suffix = ""): string {
  return `/entries/${encodeURIComponent(id)}${suffix}?collection=${encodeURIComponent(collection)}`;
}

export function entryLandingChildQueryOptions(payload: EntryEditorPayload) {
  const child = payload.related.find(
    section =>
      section.relationship.kind === "field" &&
      isFoldedFieldChild(section.collection, payload.collection.name, section.relationship.childField),
  );
  const scopeValue = child ? foldedChildScopeValue(child.relationship) : null;
  if (!child || scopeValue === null) return null;
  return entriesQueryOptions({
    ...entriesQueryArgsFromSearch(child.collection.name, ""),
    scopeField: child.relationship.childField,
    scopeValue,
  });
}

export function withNavigationTools(catalog: AdminToolCatalog): AdminToolCatalog {
  const tools = [...catalog.tools, ...navigationTools];
  if (new Set(tools.map(tool => tool.name)).size !== tools.length)
    throw new Error("Admin navigation tool name collision.");
  return { ...catalog, tools };
}

export function developerConsoleQueryOptions(): {
  queryKey: readonly ["developer-console"];
  queryFn: () => Promise<DeveloperConsoleSnapshot>;
} {
  return {
    queryKey: ["developer-console"] as const,
    queryFn: async () => {
      // Keep only the static TTL declarations from the legacy operations payload.
      const { operations, ...snapshot } = await api.get<
        DeveloperConsoleSnapshot & {
          operations?: { ttlPolicies?: Array<{ schema: string; field: string; expireAfterSeconds: number }> };
        }
      >("/developer-console");
      const schemas = new Map(snapshot.dataModel.schemas.map(schema => [schema.name, schema]));
      for (const { schema, field, expireAfterSeconds } of operations?.ttlPolicies ?? []) {
        const model = schemas.get(schema);
        if (model) model.ttl = { field, expireAfterSeconds };
      }
      const models = snapshot.logic?.triggers ?? [];
      const triggers = new Map(models.map(trigger => [trigger.name, trigger]));
      for (const atom of snapshot.graph.atoms) {
        if (atom.kind === "Trigger") atom.trigger = triggers.get(atom.name);
      }
      return snapshot;
    },
  };
}

export function adminWebMcpQueryOptions(): {
  queryKey: readonly ["admin-webmcp"];
  queryFn: () => Promise<AdminToolCatalog>;
} {
  return {
    queryKey: ["admin-webmcp"] as const,
    queryFn: async () => {
      const catalog = await api.get<AdminToolCatalog>("/webmcp");
      return withNavigationTools(catalog);
    },
  };
}

export function authMethodsQueryOptions(): {
  queryKey: readonly ["auth-methods"];
  queryFn: () => Promise<SignInMethod[]>;
  retry: false;
} {
  return {
    queryKey: ["auth-methods"] as const,
    queryFn: async () => {
      const res = await fetch(`${AUTH_BASE}/methods`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { methods?: SignInMethod[] };
      return data.methods ?? [];
    },
    retry: false,
  };
}

/** Keep every consumer of this query key on the same unwrapped shape. */
export function viewsManifestQueryOptions(): {
  queryKey: readonly ["views-manifest"];
  queryFn: () => Promise<ViewManifestInfo[]>;
} {
  return {
    queryKey: ["views-manifest"] as const,
    queryFn: async () => {
      const res = await api.get<{ views: ViewManifestInfo[] }>("/views-manifest");
      return res.views;
    },
  };
}

/** Shared options keep operation consumers on one cache entry. */
export function operationsQueryOptions(): {
  queryKey: readonly ["operations"];
  queryFn: () => Promise<AdminOperation[]>;
} {
  return {
    queryKey: ["operations"] as const,
    queryFn: async () => {
      const res = await api.get<{ operations: AdminOperation[] }>("/operations");
      return res.operations;
    },
  };
}

/** The deployment's site metadata and capabilities, shared by every page under one key. */
export function siteQueryOptions(): { queryKey: readonly ["site"]; queryFn: () => Promise<SiteInfo> } {
  return { queryKey: ["site"], queryFn: () => api.get<SiteInfo>("/site") };
}
