import * as React from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronsUpDown,
  Download,
  Eye,
  FileText,
  Globe,
  PencilLine,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useAdminLocation, useAdminRouter } from "../../app/router";
import { api, downloadAdminFile } from "../../lib/api";
import { fieldLabel, propertyLabel } from "../../lib/field-label";
import { resolveLocalizedText } from "../../lib/localized-text";
import {
  entriesQueryOptions,
  entryApiPath,
  entryEditorQueryOptions,
  entryLandingChildQueryOptions,
  operationsQueryOptions,
} from "../../lib/queries";
import type {
  AdminUser,
  Collection,
  EntryEditorPayload,
  EntryRow,
  ListEntriesResult,
  RefTitles,
  SiteInfo,
  AdminOperation,
} from "../../lib/types";
import { PUBLISHING_LOCK, PUBLISHING_STATUSES } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button } from "@aotter/mantle-ui/kit";
import { Checkbox } from "@aotter/mantle-ui/kit";
import { Input } from "@aotter/mantle-ui/kit";
import { Popover, PopoverContent, PopoverTrigger } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@aotter/mantle-ui/kit";
import { useConfirm } from "../../ui/confirm-dialog";
import { CollapsibleDescription, EmptyState, ErrorBox, LoadMore, PageHeader } from "../../ui/page";
import { StatusBadge } from "../../ui/status-badge";
import { statusLabel } from "./status";
import { usePreferences, type AdminLanguage } from "../../app/preferences";
import { t, type I18nKey } from "../../app/i18n";
import { formatTimestampMs, idTail } from "./field-render";
import { boundOperationsFor, CollectionOperations, collectionOperationsFor, RowOperationsMenu } from "./row-operations";
import { workbenchParentScope } from "../ops/interaction-schema";
import { renderDataValue, withNativeSchema } from "../../lib/render-data-value";
import { DataCell } from "../../ui/data-cell";
import { RefTitlesProvider } from "../../ui/ref-value";
import { Empty, Slot } from "../../app/slots";
import { optionLabel } from "../../lib/enum-options";
import { listRowTitle, renderTitleText } from "../../lib/entry-title";
import { LocaleBadge, LocaleStatusBadges } from "./locale-badge";
import { ListQueryToolbar } from "../../ui/list-query-toolbar";
import { entryEditPath, entryLandingPath, hasFoldedChildCollections } from "../../lib/collection-nav";
import { IdValue, isIdField } from "../../ui/id-value";
import { invalidateAfterWrite } from "../../lib/after-write";

type SortDirection = "asc" | "desc";

export function CollectionView(props: React.ComponentProps<typeof CollectionList>): React.ReactElement {
  const { search } = useAdminLocation();
  // A different collection or parent is a different editing context. Reset
  // selections and cached rows synchronously, before any new list can render.
  const identity = JSON.stringify([
    props.collectionName,
    props.scope?.field,
    props.scope?.value ?? new URLSearchParams(search).get("parent"),
  ]);
  return <CollectionList key={identity} {...props} />;
}

function CollectionList({
  collectionName,
  scope,
  layout = "page",
  pathBase,
  extraParams,
}: {
  collectionName: string;
  scope?: { field: string; value: string };
  layout?: "page" | "panel";
  pathBase?: string;
  extraParams?: Record<string, string>;
}): React.ReactElement {
  const { language } = usePreferences();
  const { navigate } = useAdminRouter();
  const location = useAdminLocation();
  const queryClient = useQueryClient();
  const exportFile = useMutation({
    mutationFn: (path: string) => {
      if (!collection) throw new Error("Collection metadata is unavailable.");
      return downloadAdminFile(path);
    },
    meta: { invalidates: false },
  });
  const params = new URLSearchParams(location.search);
  const status = params.get("status") ?? undefined;
  const searchTerm = params.get("search")?.trim() ?? "";
  const filterField = params.get("filter_field") ?? undefined;
  const filterValue = params.get("filter_value") ?? undefined;
  const parentQuery = params.get("parent") ?? undefined;
  const sortField = params.get("sort") || "updatedAt";
  const sortDirection: SortDirection = params.get("direction") === "asc" ? "asc" : "desc";

  const collectionsQuery = useQuery<Collection[]>({
    queryKey: ["collections"],
    queryFn: async () => {
      const res = await api.get<{ collections: Collection[] }>("/collections");
      return res.collections;
    },
  });
  const collection = collectionsQuery.data?.find(c => c.name === collectionName);
  const appliesParentQuery = collection === undefined || collection.nav?.standalone === true;
  const parentFilter = scope?.value ?? (appliesParentQuery ? parentQuery : undefined);
  const resolvedScopeField = scope?.field ?? (parentFilter ? collection?.nav?.parentField : undefined);
  const resolvedScopeValue = scope?.value ?? parentFilter;
  const site = useQuery<SiteInfo>({
    queryKey: ["site"],
    queryFn: () => api.get<SiteInfo>("/site"),
  });
  const me = useQuery<AdminUser>({
    queryKey: ["me"],
    queryFn: () => api.get<AdminUser>("/me"),
    retry: false,
  });
  const canonical = site.data?.canonicalLocale ?? null;
  const operationsQuery = useQuery<AdminOperation[]>(operationsQueryOptions());
  const boundOperations = React.useMemo(
    () => boundOperationsFor(operationsQuery.data, collectionName),
    [operationsQuery.data, collectionName],
  );
  const collectionOperations = React.useMemo(
    () => collectionOperationsFor(operationsQuery.data, collectionName),
    [operationsQuery.data, collectionName],
  );
  const entries = useInfiniteQuery({
    ...entriesQueryOptions({
      collectionName,
      status,
      searchTerm,
      filterField,
      filterValue,
      scopeField: resolvedScopeField,
      scopeValue: resolvedScopeValue,
      sortField,
      sortDirection,
    }),
    enabled: !parentFilter || Boolean(resolvedScopeField) || Boolean(scope),
  });
  // every page loaded, with the referenced titles of each (a page's titles are only those its rows reference)
  const displayedEntries = entries.data && {
    items: entries.data.pages.flatMap(page => page.items),
    ref_titles: mergeRefTitles(entries.data.pages.map(page => page.ref_titles)),
  };
  const isLoadingEntries = entries.isFetching && !displayedEntries;

  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const clearSelection = React.useCallback(() => setSelected(new Set()), []);

  const heading = collection
    ? (resolveLocalizedText(collection.title, language, canonical) ?? collection.name)
    : collectionName;
  const isOperationalCollection = collection?.lifecycle !== "publishing";
  const isReadOnlyCollection = collection?.schema?.readOnly === true;
  const canManageContent = me.data?.admin === true;
  const canCreateDraft = me.data?.admin === true && !isOperationalCollection && !isReadOnlyCollection;
  const showSelection = canManageContent && !isReadOnlyCollection;
  // the list always ends with its own sortable updated-at column, so a declared `updatedAt` is not shown twice
  const dataColumns = isOperationalCollection ? (collection?.list?.columns ?? []).filter(c => c !== "updatedAt") : [];
  const collectionFilter = isOperationalCollection ? (collection?.filter ?? null) : null;
  // an older descriptor without the field keeps the generic wording
  const searchesIdOnly = collection?.searchableFields?.length === 0;
  const listPath = pathBase ?? `/admin/c/${encodeURIComponent(collectionName)}`;
  const listState = {
    status,
    searchTerm,
    filterField,
    filterValue,
    sortField,
    sortDirection,
    parent: scope ? undefined : parentFilter,
    extraParams,
  };
  const listHref = (state: Parameters<typeof collectionHref>[1] = {}) =>
    collectionHref(listPath, { ...listState, ...state });
  const listQueryFilter = collectionFilter
    ? {
        name: collectionFilter.field,
        label: propertyLabel(
          collectionFilter.field,
          collection?.schema?.properties?.[collectionFilter.field],
          language,
          canonical,
        ),
        value: filterField === collectionFilter.field ? filterValue : "",
        allHref: listHref({ searchTerm, sortField, sortDirection, filterField: undefined, filterValue: undefined }),
        options: collectionFilter.values.map(value => ({
          value,
          label: optionLabel(collection?.schema?.properties?.[collectionFilter.field], value, language, canonical),
          href: listHref({
            searchTerm,
            filterField: collectionFilter.field,
            filterValue: value,
            sortField,
            sortDirection,
          }),
        })),
      }
    : collection && !isOperationalCollection
      ? {
          name: "status",
          label: t(language, "collection.table.status"),
          value: status,
          allHref: listHref({ searchTerm, sortField, sortDirection, status: undefined }),
          options: PUBLISHING_STATUSES.map(value => ({
            value,
            label: statusLabel(language, value),
            href: listHref({
              status: value,
              searchTerm,
              sortField,
              sortDirection,
            }),
          })),
        }
      : null;
  const titleField = isOperationalCollection ? (collection?.list?.primaryField ?? null) : null;
  const titleColumnLabel = titleField
    ? propertyLabel(titleField, collection?.schema?.properties?.[titleField], language, canonical)
    : t(language, "collection.table.title");
  // One refresh per write: a mutation here is refreshed by Admin's global MutationCache, and an operation
  // dialog by InteractionDialog, so their callbacks only clear the selection. The bulk bar calls the API
  // directly, outside any mutation, and so refreshes itself.
  const refreshEntries = React.useCallback(() => {
    clearSelection();
    void invalidateAfterWrite(queryClient);
  }, [queryClient, clearSelection]);

  const titleMutation = useMutation({
    mutationFn: ({ id, title, version }: { id: string; title: string; version: number | string }) =>
      api.patch<EntryEditorPayload>(entryApiPath(collectionName, id), {
        data: { title },
        expectedVersion: version,
      }),
    onSuccess: clearSelection,
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete<{ removed: boolean }>(entryApiPath(collectionName, id)),
    onSuccess: clearSelection,
  });
  // POST an empty draft and land in the schema-driven editor — no
  // modal, no pre-fill; the manifest form takes over from there.
  const createMutation = useMutation({
    mutationFn: () =>
      api.post<EntryEditorPayload>("/entries", {
        collection: collectionName,
        data: resolvedScopeField && resolvedScopeValue ? { [resolvedScopeField]: resolvedScopeValue } : {},
      }),
    onSuccess: payload => {
      const path = hasFoldedChildCollections(collectionsQuery.data ?? [], collectionName)
        ? entryEditPath(collectionName, payload.entry.id)
        : entryLandingPath(collectionName, payload.entry.id);
      navigate(path);
    },
  });

  const headerActions = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          const exportParams = new URLSearchParams({ collection: collectionName });
          if (status) exportParams.set("status", status);
          if (searchTerm) exportParams.set("search", searchTerm);
          if (filterField && filterValue) {
            exportParams.set("filter_field", filterField);
            exportParams.set("filter_value", filterValue);
          }
          if (resolvedScopeField && resolvedScopeValue) {
            exportParams.set("scope_field", resolvedScopeField);
            exportParams.set("scope_value", resolvedScopeValue);
          }
          exportParams.set("sort", sortField);
          exportParams.set("direction", sortDirection);
          exportFile.mutate(`/admin/api/entries/export?${exportParams.toString()}`);
        }}
        disabled={exportFile.isPending}
      >
        <Download className="size-4" aria-hidden />
        {t(language, "collection.export")}
      </Button>
      {collection && canCreateDraft ? (
        <Button type="button" onClick={() => createMutation.mutate()} disabled={createMutation.isPending}>
          <Plus className="size-4" aria-hidden />
          {createMutation.isPending ? t(language, "crud.saving") : t(language, "collection.create")}
        </Button>
      ) : null}
      <CollectionOperations
        operations={collectionOperations}
        scope={workbenchParentScope(collection, scope)}
        language={language}
        canonical={canonical}
        onSuccess={clearSelection}
      />
      <Slot
        name={`list.actions:${collectionName}`}
        Default={Empty}
        props={{ collection: collectionName, selection: [] }}
      />
    </div>
  );
  const header =
    layout === "page" ? (
      <PageHeader
        eyebrow={
          <>
            <a href="/admin" className="hover:underline">
              {t(language, "collection.breadcrumb")}
            </a>
            <span className="mx-2 text-foreground/30">/</span>
            <span className="text-foreground/70">{heading}</span>
          </>
        }
        title={heading}
        description={renderCollectionDescription(collection, language, canonical)}
      />
    ) : null;

  return (
    <div className="min-w-0">
      {header}
      {createMutation.isError ? <ErrorBox error={createMutation.error} /> : null}
      {exportFile.isError ? <ErrorBox error={exportFile.error} /> : null}

      {collection ? (
        <ListQueryToolbar
          key={location.search}
          language={language}
          searchValue={searchTerm}
          searchPlaceholder={searchesIdOnly ? t(language, "collection.searchIdPlaceholder") : undefined}
          filters={listQueryFilter ? [listQueryFilter] : []}
          leading={
            collection.nav?.standalone && !scope ? (
              <ParentScopeFilter
                collection={collection}
                selectedId={parentFilter}
                language={language}
                canonical={canonical}
                onSelect={id => navigate(listHref({ parent: id }))}
              />
            ) : undefined
          }
          actions={headerActions}
          onSubmit={({ search, filters }) => {
            const nextFilter = collectionFilter ? filters[collectionFilter.field] : undefined;
            navigate(
              listHref({
                status: isOperationalCollection ? status : filters.status || undefined,
                searchTerm: search,
                filterField: nextFilter ? collectionFilter?.field : undefined,
                filterValue: nextFilter || undefined,
                sortField,
                sortDirection,
              }),
            );
          }}
        />
      ) : null}

      {isLoadingEntries && <EntriesSkeleton />}
      {entries.isError && !displayedEntries && <ErrorBox error={entries.error} />}
      {displayedEntries && displayedEntries.items.length === 0 && (
        <EmptyState
          icon={FileText}
          title={t(language, "collection.empty.title")}
          description={
            searchTerm
              ? t(language, searchesIdOnly ? "collection.empty.searchIdOnly" : "collection.empty.search", {
                  search: searchTerm,
                })
              : filterValue
                ? t(language, "collection.empty.withStatus", {
                    collection: heading,
                    status: fieldLabel(filterValue),
                  })
                : status
                  ? t(language, "collection.empty.withStatus", { collection: heading, status })
                  : t(language, "collection.empty.all", { collection: heading })
          }
        />
      )}
      {displayedEntries && displayedEntries.items.length > 0 && (
        <RefTitlesProvider value={displayedEntries.ref_titles}>
          {selected.size > 0 && canManageContent && !isReadOnlyCollection ? (
            <BulkActionBar
              language={language}
              collection={collection}
              selectedIds={[...selected]}
              onDone={refreshEntries}
              onClear={clearSelection}
            />
          ) : null}
          <Table>
            <TableHeader>
              <TableRow>
                {showSelection ? (
                  <TableHead className="w-10">
                    <Checkbox
                      aria-label={t(language, "collection.table.selectAll")}
                      checked={
                        displayedEntries.items.every(row => selected.has(row.id))
                          ? true
                          : displayedEntries.items.some(row => selected.has(row.id))
                            ? "indeterminate"
                            : false
                      }
                      onCheckedChange={checked => {
                        setSelected(prev => {
                          const next = new Set(prev);
                          for (const row of displayedEntries.items) {
                            if (typeof row.version !== "number" || !Number.isSafeInteger(row.version)) continue;
                            if (checked === true) next.add(row.id);
                            else next.delete(row.id);
                          }
                          return next;
                        });
                      }}
                    />
                  </TableHead>
                ) : null}
                {!isOperationalCollection || titleField ? (
                  titleField && collection?.sortableFields?.includes(titleField) ? (
                    <SortableTableHead
                      label={titleColumnLabel}
                      field={titleField}
                      activeField={sortField}
                      direction={sortDirection}
                      href={sortHref(listPath, listState, titleField, sortField, sortDirection)}
                    />
                  ) : (
                    <TableHead>{titleColumnLabel}</TableHead>
                  )
                ) : null}
                {isOperationalCollection ? (
                  dataColumns.map(name =>
                    collection?.sortableFields?.includes(name) ? (
                      <SortableTableHead
                        key={name}
                        label={propertyLabel(name, collection?.schema?.properties?.[name], language, canonical)}
                        field={name}
                        activeField={sortField}
                        direction={sortDirection}
                        href={sortHref(listPath, listState, name, sortField, sortDirection)}
                      />
                    ) : (
                      <TableHead key={name}>
                        {propertyLabel(name, collection?.schema?.properties?.[name], language, canonical)}
                      </TableHead>
                    ),
                  )
                ) : (
                  <>
                    <SortableTableHead
                      className="hidden md:table-cell"
                      label={t(language, "collection.table.status")}
                      field="status"
                      activeField={sortField}
                      direction={sortDirection}
                      href={sortHref(listPath, listState, "status", sortField, sortDirection)}
                    />
                    {collection && (collection.localized || collection.hasTranslations) ? (
                      <TableHead>
                        <span className="inline-flex items-center gap-1.5">
                          <Globe className="size-3.5" aria-hidden />
                          {t(language, "collection.table.locale")}
                        </span>
                      </TableHead>
                    ) : null}
                    <TableHead className="hidden md:table-cell">{t(language, "collection.table.version")}</TableHead>
                  </>
                )}
                <SortableTableHead
                  className="hidden md:table-cell"
                  label={t(language, "collection.table.id")}
                  field="id"
                  activeField={sortField}
                  direction={sortDirection}
                  href={sortHref(listPath, listState, "id", sortField, sortDirection)}
                />
                <SortableTableHead
                  className="hidden md:table-cell"
                  label={t(language, "collection.table.updated")}
                  field="updatedAt"
                  activeField={sortField}
                  direction={sortDirection}
                  href={sortHref(listPath, listState, "updatedAt", sortField, sortDirection)}
                />
                <TableHead className="sticky end-0 bg-[var(--app-base)] shadow-[-1px_0_0_0_var(--border)] rtl:shadow-[1px_0_0_0_var(--border)]">
                  {t(language, "collection.table.actions")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {displayedEntries.items.map(row => (
                <EntryRowDisplay
                  key={row.id}
                  row={row}
                  language={language}
                  canonical={canonical}
                  collection={collection}
                  siteLocales={site.data?.locales ?? []}
                  dataColumns={isOperationalCollection ? dataColumns : null}
                  primaryField={isOperationalCollection ? titleField : null}
                  boundOperations={boundOperations}
                  onOperationSuccess={clearSelection}
                  selected={selected.has(row.id)}
                  onToggleSelect={checked => {
                    setSelected(prev => {
                      const next = new Set(prev);
                      if (checked) next.add(row.id);
                      else next.delete(row.id);
                      return next;
                    });
                  }}
                  onRename={title => titleMutation.mutateAsync({ id: row.id, title, version: row.version })}
                  onDelete={() => deleteMutation.mutateAsync(row.id)}
                  busy={
                    (titleMutation.isPending && titleMutation.variables?.id === row.id) ||
                    (deleteMutation.isPending && deleteMutation.variables === row.id)
                  }
                  canEdit={!isReadOnlyCollection && canManageContent}
                  canDelete={canManageContent && !isReadOnlyCollection}
                />
              ))}
            </TableBody>
          </Table>
          <LoadMore query={entries} count={displayedEntries.items.length} language={language} />
        </RefTitlesProvider>
      )}
    </div>
  );
}

function BulkActionBar({
  language,
  collection,
  selectedIds,
  onDone,
  onClear,
}: {
  language: AdminLanguage;
  collection: Collection | undefined;
  selectedIds: string[];
  onDone: () => void;
  onClear: () => void;
}): React.ReactElement {
  const [pending, setPending] = React.useState(false);
  const [failures, setFailures] = React.useState<unknown[]>([]);
  const canPublish = collection?.lifecycle === "publishing";
  const confirm = useConfirm();

  async function runBulk(call: (id: string) => Promise<unknown>): Promise<void> {
    setPending(true);
    setFailures([]);
    const errors: unknown[] = [];
    for (const id of selectedIds) {
      try {
        await call(id);
      } catch (err) {
        errors.push(err);
      }
    }
    setPending(false);
    setFailures(errors);
    onDone();
  }

  async function bulkDelete(): Promise<void> {
    const ok = await confirm({
      description: t(language, "collection.bulk.deleteConfirm", { count: String(selectedIds.length) }),
    });
    if (!ok) return;
    void runBulk(id => api.delete(entryApiPath(collection?.name ?? "", id)));
  }

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2">
      <span className="text-sm font-medium">
        {t(language, "collection.bulk.selectedCount", { count: String(selectedIds.length) })}
      </span>
      <div className="ml-auto flex items-center gap-2">
        <Slot
          name={`list.actions:${collection?.name ?? ""}`}
          Default={Empty}
          props={{ collection: collection?.name ?? "", selection: selectedIds }}
        />
        {canPublish ? (
          <>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => void runBulk(id => api.post(entryApiPath(collection!.name, id, "/publish"), {}))}
            >
              {t(language, "collection.bulk.publish")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => void runBulk(id => api.post(entryApiPath(collection!.name, id, "/unpublish"), {}))}
            >
              {t(language, "collection.bulk.unpublish")}
            </Button>
          </>
        ) : null}
        <Button type="button" variant="destructive" size="sm" disabled={pending} onClick={() => void bulkDelete()}>
          {t(language, "collection.bulk.delete")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          <X className="size-3.5" aria-hidden />
        </Button>
      </div>
      {failures.length > 0 ? (
        <div className="w-full space-y-1">
          {failures.map((err, index) => (
            <ErrorBox key={index} error={err} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function renderCollectionDescription(
  collection: Collection | undefined,
  language: AdminLanguage,
  canonical: string | null,
): React.ReactNode {
  const resolvedTitle = collection
    ? (resolveLocalizedText(collection.title, language, canonical) ?? collection.name)
    : "";
  const raw = resolveLocalizedText(collection?.description, language, canonical)?.trim();
  const summaryKey = collectionSummaryKey(collection);
  if (!raw) return t(language, summaryKey, { name: resolvedTitle });

  return (
    <CollapsibleDescription
      description={raw}
      summaryLabel={t(language, "collection.schemaDetails")}
      collapsedIntro={t(language, summaryKey, {
        name: resolvedTitle,
      })}
    />
  );
}

/** Pick the collection summary from its lifecycle and translation support. */
export function collectionSummaryKey(collection: Collection | undefined): I18nKey {
  const hasLifecycle = collection?.lifecycle === "publishing";
  const hasTranslations = collection ? collection.localized || collection.hasTranslations : false;
  if (hasLifecycle && hasTranslations) return "collection.schemaSummary.lifecycleAndI18n";
  if (hasLifecycle) return "collection.schemaSummary.lifecycleOnly";
  if (hasTranslations) return "collection.schemaSummary.i18nOnly";
  return "collection.schemaSummary.plain";
}

function collectionHref(
  path: string,
  state: {
    status?: string;
    searchTerm?: string;
    filterField?: string;
    filterValue?: string;
    sortField?: string;
    sortDirection?: SortDirection;
    parent?: string;
    extraParams?: Record<string, string>;
  } = {},
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(state.extraParams ?? {})) {
    if (value) params.set(key, value);
  }
  if (state.status) params.set("status", state.status);
  if (state.searchTerm) params.set("search", state.searchTerm);
  if (state.filterField && state.filterValue) {
    params.set("filter_field", state.filterField);
    params.set("filter_value", state.filterValue);
  }
  if (state.parent) params.set("parent", state.parent);
  if (state.sortField && state.sortField !== "updatedAt") params.set("sort", state.sortField);
  if (state.sortDirection && state.sortDirection !== "desc") {
    params.set("direction", state.sortDirection);
  }
  const suffix = params.toString();
  return `${path}${suffix ? `?${suffix}` : ""}`;
}

function sortHref(
  path: string,
  state: Parameters<typeof collectionHref>[1],
  field: string,
  activeField: string,
  direction: SortDirection,
): string {
  return collectionHref(path, {
    ...state,
    sortField: field,
    sortDirection:
      activeField === field ? (direction === "asc" ? "desc" : "asc") : field === "updatedAt" ? "desc" : "asc",
  });
}

function SortableTableHead({
  className,
  label,
  field,
  activeField,
  direction,
  href,
}: {
  className?: string;
  label: React.ReactNode;
  field: string;
  activeField: string;
  direction: SortDirection;
  href: string;
}): React.ReactElement {
  const Icon = activeField !== field ? ArrowUpDown : direction === "asc" ? ArrowUp : ArrowDown;
  return (
    <TableHead className={className}>
      <a href={href} className="inline-flex items-center gap-1.5 font-medium hover:text-foreground">
        {label}
        <Icon className={cn("size-3.5", activeField === field ? "opacity-100" : "opacity-35")} aria-hidden />
      </a>
    </TableHead>
  );
}

/** The referenced titles of every page loaded, field by field. */
export function mergeRefTitles(pages: ReadonlyArray<RefTitles | undefined>): RefTitles {
  const all: Record<string, RefTitles[string]> = {};
  for (const titles of pages)
    for (const [field, byValue] of Object.entries(titles ?? {})) all[field] = { ...all[field], ...byValue };
  return all;
}

function ParentScopeFilter({
  collection,
  selectedId,
  language,
  canonical,
  onSelect,
}: {
  collection: Collection;
  selectedId: string | undefined;
  language: AdminLanguage;
  canonical: string | null;
  onSelect: (id: string | undefined) => void;
}): React.ReactElement {
  const parentName = collection.nav?.parentCollection;
  const parentField = collection.nav?.parentField ?? "parent";
  const [term, setTerm] = React.useState("");
  const [open, setOpen] = React.useState(false);
  const collectionsQuery = useQuery<Collection[]>({
    queryKey: ["collections"],
    queryFn: async () => {
      const res = await api.get<{ collections: Collection[] }>("/collections");
      return res.collections;
    },
  });
  const parentCollection = collectionsQuery.data?.find(item => item.name === parentName);
  const parentLabel = parentCollection
    ? (resolveLocalizedText(parentCollection.title, language, canonical) ?? parentCollection.name)
    : (parentName ?? parentField);
  const selected = useQuery<EntryEditorPayload>({
    queryKey: ["entry-editor", selectedId],
    queryFn: () => api.get<EntryEditorPayload>(entryApiPath(parentName!, selectedId!)),
    enabled: Boolean(selectedId),
  });
  const options = useQuery<ListEntriesResult>({
    queryKey: ["parent-scope-options", parentName, term],
    queryFn: () => {
      const qs = new URLSearchParams({
        collection: parentName!,
        limit: "20",
        sort: "updatedAt",
        direction: "desc",
      });
      if (term.trim()) qs.set("search", term.trim());
      return api.get<ListEntriesResult>(`/entries?${qs.toString()}`);
    },
    enabled: Boolean(parentName) && open,
  });
  const selectedTitle = selected.data
    ? renderTitleText(
        (parentCollection?.list?.primaryField
          ? selected.data.entry.data[parentCollection.list.primaryField]
          : undefined) ??
          selected.data.entry.data.title ??
          selected.data.entry.data.name ??
          selected.data.entry.id,
        language,
      )
    : undefined;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" className="h-9 w-64 justify-between font-normal">
          <span className="truncate">
            {selectedTitle
              ? `${parentLabel}: ${selectedTitle}`
              : t(language, "collection.parentFilter", { name: parentLabel })}
          </span>
          <ChevronsUpDown className="size-4 text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-2 p-2">
        <Input
          autoFocus
          aria-label={t(language, "collection.parentFilterPlaceholder", { name: parentLabel })}
          value={term}
          placeholder={t(language, "collection.parentFilterPlaceholder", { name: parentLabel })}
          onChange={event => setTerm(event.target.value)}
        />
        {selectedId ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="justify-start"
            onClick={() => {
              onSelect(undefined);
              setOpen(false);
            }}
          >
            <X aria-hidden />
            {t(language, "collection.parentFilterClear")}
          </Button>
        ) : null}
        {options.data ? (
          <ul className="max-h-56 overflow-y-auto text-sm">
            {options.data.items.length === 0 ? (
              <li className="px-3 py-2 text-muted-foreground">{t(language, "collection.empty.title")}</li>
            ) : (
              options.data.items.map(row => {
                const label = listRowTitle(row, parentCollection, language);
                return (
                  <li key={row.id}>
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 rounded-md px-3 py-2 text-left hover:bg-accent"
                      onClick={() => {
                        onSelect(row.id);
                        setTerm("");
                        setOpen(false);
                      }}
                    >
                      <span className="truncate">{label || row.id}</span>
                      <span className="font-mono text-xs text-muted-foreground">{idTail(row.id)}</span>
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function EntriesSkeleton(): React.ReactElement {
  return (
    <div className="overflow-hidden rounded-lg border">
      {[0, 1, 2, 3, 4].map(i => (
        <div key={i} className="flex items-center gap-4 border-b p-3 last:border-b-0">
          <Skeleton className="h-3 w-16" />
          <Skeleton className="h-3 flex-1" />
          <Skeleton className="h-6 w-20 rounded-full" />
        </div>
      ))}
    </div>
  );
}

function EntryRowDisplay({
  row,
  language,
  canonical,
  collection,
  siteLocales,
  dataColumns,
  primaryField,
  boundOperations,
  onOperationSuccess,
  selected,
  onToggleSelect,
  onRename,
  onDelete,
  busy,
  canEdit: allowEdit,
  canDelete: allowDelete,
}: {
  row: EntryRow;
  language: AdminLanguage;
  canonical: string | null;
  collection: Collection | undefined;
  siteLocales: readonly string[];
  /** Non-null (possibly empty) for `lifecycle: "operational"` collections —
   *  swaps the status/locale/version cells for these data columns. */
  dataColumns: string[] | null;
  primaryField: string | null;
  /** Operations bound to this collection's rows. */
  boundOperations: AdminOperation[];
  onOperationSuccess: () => void;
  selected: boolean;
  onToggleSelect: (checked: boolean) => void;
  onRename: (title: string) => Promise<unknown>;
  onDelete: () => Promise<unknown>;
  busy: boolean;
  canEdit: boolean;
  canDelete: boolean;
}): React.ReactElement {
  const supportedVersion = typeof row.version === "number" && Number.isSafeInteger(row.version);
  // a Schema lock holding for this row refuses its rename or delete (#1822); the button says why
  const deleteLock = row.locks?.delete || undefined;
  const canEdit = allowEdit && supportedVersion && !row.locks?.update;
  const canDelete = allowDelete && supportedVersion;
  const isOperational = dataColumns !== null;
  const itemName = renderTitleText(
    isOperational ? (primaryField ? row.data_preview?.[primaryField] : row.id) : row.title,
    language,
  );
  const primarySchema = collection?.schema?.properties?.[primaryField ?? ""];
  const primaryValue = row.data_preview?.[primaryField ?? ""];
  const [editing, setEditing] = React.useState(false);
  const [draftTitle, setDraftTitle] = React.useState(itemName);
  const [error, setError] = React.useState<string | null>(null);
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const prefetchEntry = React.useCallback(() => {
    void queryClient
      .fetchQuery(entryEditorQueryOptions(row.collection, row.id))
      .then(payload => {
        const childQuery = entryLandingChildQueryOptions(payload);
        if (childQuery) return queryClient.prefetchInfiniteQuery(childQuery);
      })
      .catch(() => undefined);
  }, [queryClient, row.collection, row.id]);
  const prefetchTimer = React.useRef<number | undefined>(undefined);
  const cancelPrefetch = React.useCallback(() => {
    if (prefetchTimer.current === undefined) return;
    window.clearTimeout(prefetchTimer.current);
    prefetchTimer.current = undefined;
  }, []);
  const schedulePrefetch = React.useCallback(() => {
    cancelPrefetch();
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = undefined;
      prefetchEntry();
    }, 75);
  }, [cancelPrefetch, prefetchEntry]);
  React.useEffect(() => cancelPrefetch, [cancelPrefetch]);

  React.useEffect(() => {
    if (!editing) setDraftTitle(itemName);
  }, [editing, itemName]);

  async function saveTitle(): Promise<void> {
    const next = draftTitle.trim();
    if (!next || next === itemName) {
      setEditing(false);
      setDraftTitle(itemName);
      return;
    }
    setError(null);
    try {
      await onRename(next);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function remove(): Promise<void> {
    if (!(await confirm({ description: t(language, "crud.deleteConfirm", { name: itemName }) }))) {
      return;
    }
    setError(null);
    try {
      await onDelete();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <TableRow
      className="group/row"
      data-state={selected ? "selected" : undefined}
      onPointerEnter={schedulePrefetch}
      onPointerLeave={cancelPrefetch}
      onPointerDown={prefetchEntry}
      onFocusCapture={prefetchEntry}
      onTouchStart={prefetchEntry}
    >
      {allowDelete ? (
        <TableCell>
          <Checkbox
            aria-label={t(language, "collection.table.selectRow", { name: itemName })}
            disabled={!supportedVersion}
            checked={selected}
            onCheckedChange={checked => onToggleSelect(checked === true)}
          />
        </TableCell>
      ) : null}
      {!isOperational || primaryField ? (
        <TableCell className="max-w-[28rem]">
          <div className="min-w-44 md:min-w-64">
            {isOperational ? (
              isIdField(primaryField ?? "", primarySchema) && typeof primaryValue === "string" ? (
                <IdValue value={primaryValue} language={language} href={entryLandingPath(row.collection, row.id)} />
              ) : (
                <a
                  href={entryLandingPath(row.collection, row.id)}
                  className="block truncate font-medium hover:underline"
                  title={itemName}
                >
                  {renderDataValue(primarySchema, primaryValue, language, canonical)}
                </a>
              )
            ) : editing ? (
              <div className="flex items-center gap-1">
                <Input
                  className="h-8 min-w-0 flex-1"
                  value={draftTitle}
                  autoFocus
                  disabled={busy}
                  onChange={event => setDraftTitle(event.target.value)}
                  onBlur={() => void saveTitle()}
                  onKeyDown={event => {
                    if (event.key === "Enter") void saveTitle();
                    if (event.key === "Escape") {
                      setDraftTitle(itemName);
                      setEditing(false);
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  title={t(language, "crud.saveTitle")}
                  disabled={busy}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => void saveTitle()}
                >
                  <Check className="size-3.5" aria-hidden />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  title={t(language, "crud.cancelTitle")}
                  disabled={busy}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => {
                    setDraftTitle(itemName);
                    setEditing(false);
                  }}
                >
                  <X className="size-3.5" aria-hidden />
                </Button>
              </div>
            ) : canEdit ? (
              <button
                type="button"
                className="group inline-flex max-w-full items-center gap-2 text-left"
                onClick={() => setEditing(true)}
                title={itemName}
              >
                <span className="truncate">{renderTitle(row.title, language)}</span>
                <PencilLine
                  className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-60"
                  aria-hidden
                />
              </button>
            ) : (
              <a
                href={entryLandingPath(row.collection, row.id)}
                className="block truncate font-medium hover:underline"
                title={itemName}
              >
                {renderTitle(row.title, language)}
              </a>
            )}
            {error ? <p className="mt-1 text-xs text-destructive">{error}</p> : null}
          </div>
        </TableCell>
      ) : null}
      {dataColumns ? (
        dataColumns.map(name => {
          const schema = withNativeSchema(name, collection?.schema?.properties?.[name]);
          const value = row.data_preview?.[name];
          return (
            <TableCell key={name} className="text-muted-foreground">
              <DataCell
                names={[`cell:${collection?.name ?? ""}.${name}`]}
                field={name}
                value={value}
                row={row.data_preview ?? {}}
                property={schema}
              />
            </TableCell>
          );
        })
      ) : (
        <>
          <TableCell className="hidden md:table-cell">
            <StatusBadge status={row.status} />
          </TableCell>
          {collection && (collection.localized || collection.hasTranslations) ? (
            <TableCell>
              {collection.hasTranslations ? (
                <LocaleStatusBadges locales={siteLocales} available={row.translation_locales} language={language} />
              ) : (
                <LocaleBadge locale={row.locale} />
              )}
            </TableCell>
          ) : null}
          <TableCell className="hidden font-mono text-xs text-muted-foreground md:table-cell">v{row.version}</TableCell>
        </>
      )}
      <TableCell className="hidden font-mono text-xs text-muted-foreground md:table-cell">
        <IdValue value={String(row.id)} language={language} />
      </TableCell>
      <TableCell className="hidden text-muted-foreground md:table-cell">
        {formatTimestampMs(row.updated_at) ?? "-"}
      </TableCell>
      <TableCell className="sticky end-0 bg-[var(--app-base)] shadow-[-1px_0_0_0_var(--border)] rtl:shadow-[1px_0_0_0_var(--border)] group-hover/row:bg-[color-mix(in_srgb,var(--muted)_50%,var(--app-base))] group-has-aria-expanded/row:bg-[color-mix(in_srgb,var(--muted)_50%,var(--app-base))] group-data-[state=selected]/row:bg-muted">
        <div className="flex items-center gap-1">
          {canEdit ? (
            <Button asChild variant="ghost" size="icon-sm">
              <a
                title={t(language, "crud.editTooltip", { name: itemName })}
                aria-label={t(language, "crud.editTooltip", { name: itemName })}
                href={entryEditPath(row.collection, row.id)}
              >
                <PencilLine className="size-3.5" aria-hidden />
              </a>
            </Button>
          ) : (
            <Button asChild variant="ghost" size="icon-sm">
              <a
                title={t(language, "crud.viewTooltip", { name: itemName })}
                aria-label={t(language, "crud.viewTooltip", { name: itemName })}
                href={entryLandingPath(row.collection, row.id)}
              >
                <Eye className="size-3.5" aria-hidden />
              </a>
            </Button>
          )}
          {canDelete ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title={
                deleteLock
                  ? deleteLock.lock === PUBLISHING_LOCK
                    ? t(language, "crud.unpublishToDelete")
                    : t(language, "entryEdit.locked", { message: deleteLock.message })
                  : t(language, "crud.deleteTooltip", { name: itemName })
              }
              disabled={busy || !!deleteLock}
              onClick={() => void remove()}
            >
              <Trash2 className="size-3.5" aria-hidden />
            </Button>
          ) : null}
          <RowOperationsMenu
            row={row}
            collection={collection}
            operations={boundOperations}
            itemName={itemName}
            language={language}
            canonical={canonical}
            onSuccess={onOperationSuccess}
          />
        </div>
        <span className="sr-only">
          {collection ? (resolveLocalizedText(collection.title, language, canonical) ?? collection.name) : ""}
        </span>
      </TableCell>
    </TableRow>
  );
}

function renderTitle(title: unknown, language: AdminLanguage): React.ReactNode {
  if (title == null || title === "") {
    return <span className="text-muted-foreground">{t(language, "collection.untitled")}</span>;
  }
  if (typeof title === "string") return title;
  return <span className="font-mono text-xs">{JSON.stringify(title)}</span>;
}
