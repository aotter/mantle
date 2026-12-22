import { useAdminRouter, useLeaveGuard } from "../../app/router";
import { SchemaFields as SharedSchemaFields, type FieldLabels, type FieldSlot } from "@aotter/mantle-ui/kit";
export { stringFieldWidget } from "@aotter/mantle-ui/kit";
import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ExternalLink,
  FileText,
  Globe,
  Images,
  LockKeyhole,
  Plus,
  RotateCcw,
  Save,
  Send,
  Upload,
} from "lucide-react";
import { usePreferences, type AdminLanguage } from "../../app/preferences";
import { t } from "../../app/i18n";
import { api, ApiError, refusalOf } from "../../lib/api";
import { entryTitle } from "../../lib/entry-title";
import { IdValue } from "../../ui/id-value";
import { isFoldedFieldChild } from "../../lib/collection-nav";
import { enumOptions } from "../../lib/enum-options";
import { propertyLabel } from "../../lib/field-label";
import { resolveLocalizedText } from "../../lib/localized-text";
import { composeEntry, entryApiPath, entryEditorQueryOptions, operationsQueryOptions } from "../../lib/queries";
import { Empty, Slot } from "../../app/slots";
import type { InputProps, InputStatus } from "../../app/slot-props";
import type {
  AdminUser,
  EntryEditorCollection,
  EntryEditorPayload,
  EntryDocument,
  JsonSchema,
  MediaLibraryItem,
  MediaPurposePolicy,
  RelatedEntrySection,
  SiteInfo,
  AdminOperation,
} from "../../lib/types";
import { declaredLock, mantleRefOf } from "../../lib/types";
import { Button, buttonVariants } from "@aotter/mantle-ui/kit";
import { Input } from "@aotter/mantle-ui/kit";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { Tooltip, TooltipContent, TooltipTrigger } from "@aotter/mantle-ui/kit";
import {
  CollapsibleDescription,
  ErrorBox,
  FormActionBar,
  OperationErrorBox,
  PageHeader,
  SectionCard,
} from "../../ui/page";
import { useConfirm } from "../../ui/confirm-dialog";
import { StatusBadge } from "../../ui/status-badge";
import { acceptFor, primaryPublicUrl, purposeForMediaField, uploadMediaAsset } from "../media/media-upload";
import { MediaBrowser } from "../media/media-library-view";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@aotter/mantle-ui/kit";
import { collectionSummaryKey } from "./collection-view";
import { boundOperationsFor, RecordOperations, RowOperationsMenu } from "./row-operations";
import { contentLocales, LocaleBadge, localeName } from "./locale-badge";
import { RefPicker } from "./ref-picker";
import {
  editEntryForm,
  followEntry,
  hasEntryInputErrors,
  isEntryFormDirty,
  loadEntryForm,
  reannounceNewer,
  reportEntryInput,
  settleEntryForm,
  type EntryForm,
} from "./entry-form";

const MarkdownEditor = React.lazy(() =>
  import("../editor/markdown-editor").then(module => ({ default: module.MarkdownEditor })),
);
const HtmlEditor = React.lazy(() => import("../editor/html-editor").then(module => ({ default: module.HtmlEditor })));

/** An operation dialog refreshes every Admin read itself; a second invalidation here would refetch the entry twice. */
const noRefresh = (): void => {};

export function EntryEditView({
  collectionName,
  entryId,
}: {
  collectionName: string;
  entryId: string | null;
}): React.ReactElement {
  const { language } = usePreferences();
  const { navigate } = useAdminRouter();
  const queryClient = useQueryClient();
  const queryOptions = React.useMemo(() => entryEditorQueryOptions(collectionName, entryId), [collectionName, entryId]);
  const query = useQuery<EntryEditorPayload>(queryOptions);
  const site = useQuery<SiteInfo>({
    queryKey: ["site"],
    queryFn: () => api.get<SiteInfo>("/site"),
  });
  const me = useQuery<AdminUser>({
    queryKey: ["me"],
    queryFn: () => api.get<AdminUser>("/me"),
    retry: false,
  });
  const operationsQuery = useQuery<AdminOperation[]>(operationsQueryOptions());
  const boundOperations = React.useMemo(
    () => boundOperationsFor(operationsQuery.data, collectionName),
    [operationsQuery.data, collectionName],
  );
  // the form against the entry it was loaded from: a re-read keeps unsaved edits (#1790)
  const [form, setForm] = React.useState<EntryForm | null>(() => (query.data ? loadEntryForm(query.data.entry) : null));
  const data = form?.data ?? null;
  // unsaved edits: leaving asks first; Save, "Load latest version" or confirming the leave clears it (#1792)
  const confirm = useConfirm();
  useLeaveGuard(form ? isEntryFormDirty(form) : false, () =>
    confirm({ description: t(language, "entryEdit.leaveUnsaved") }),
  );
  const latest = query.data?.entry;
  const setData = React.useCallback(
    (next: Record<string, unknown>) => setForm(current => current && editEntryForm(current, next, latest)),
    [latest],
  );
  const reportInput = React.useCallback((key: string, revision: number, status?: InputStatus) => {
    setForm(current =>
      current && current.inputRevision === revision ? reportEntryInput(current, key, status) : current,
    );
  }, []);
  const [operationalEditUnlocked, setOperationalEditUnlocked] = React.useState(false);
  React.useEffect(() => setOperationalEditUnlocked(false), [collectionName, entryId]);
  React.useEffect(() => {
    const entry = query.data?.entry;
    if (entry) setForm(current => followEntry(current, entry));
  }, [query.data]);
  const [relatedError, setRelatedError] = React.useState<unknown>();
  const syncPayload = React.useCallback(
    async (document: EntryDocument, sent: Record<string, unknown> = document.entry.data) => {
      setRelatedError(undefined);
      setForm(current => settleEntryForm(current, sent, document.entry));
      queryClient.setQueryData(queryOptions.queryKey, { ...document, parentEntryId: null, related: [] });
      try {
        queryClient.setQueryData(queryOptions.queryKey, await composeEntry(document));
      } catch (error) {
        setRelatedError(error);
      }
    },
    [queryClient, queryOptions.queryKey],
  );
  // a CONFLICT re-reads the entry, so the newer version's notice (and its reload action) shows; a Schema check
  // refused the values, so the entry did not change and there is nothing newer to read (#1910)
  const onWriteError = React.useCallback(
    (error: unknown) => {
      const refusal = error instanceof ApiError ? refusalOf(error.body) : undefined;
      if (refusal?.code !== "CONFLICT" || refusal.kind === "check") return;
      setForm(reannounceNewer);
      void queryClient.invalidateQueries({ queryKey: queryOptions.queryKey });
    },
    [queryClient, queryOptions.queryKey],
  );

  const currentId = form?.base.id ?? entryId ?? "";
  const unsaved = entryId === null && !currentId;
  const save = useMutation({
    mutationFn: (nextData: Record<string, unknown>) =>
      unsaved
        ? api.post<EntryDocument>("/entries", { collection: collectionName, data: nextData })
        : api.patch<EntryDocument>(entryApiPath(collectionName, currentId), {
            data: nextData,
            expectedVersion: form?.base.version,
          }),
    onSuccess: (document, sent) => syncPayload(document, sent),
    onError: onWriteError,
  });
  const publish = useMutation({
    mutationFn: () =>
      api.post<EntryDocument>(entryApiPath(collectionName, currentId, "/publish"), {
        expectedVersion: form?.base.version,
      }),
    onSuccess: document => syncPayload(document),
    onError: onWriteError,
  });
  const unpublish = useMutation({
    mutationFn: () =>
      api.post<EntryDocument>(entryApiPath(collectionName, currentId, "/unpublish"), {
        expectedVersion: form?.base.version,
      }),
    onSuccess: document => syncPayload(document),
    onError: onWriteError,
  });
  const createTranslation = useMutation({
    mutationFn: ({ section, locale }: { section: RelatedEntrySection; locale: string }) =>
      api.post<EntryEditorPayload>("/entries", {
        collection: section.collection.name,
        data: {
          [section.relationship.childField]: section.relationship.parentValue,
          locale,
        },
      }),
    onSuccess: next => {
      navigate(`/admin/c/${encodeURIComponent(next.entry.collection)}/${encodeURIComponent(next.entry.id)}`);
    },
  });

  if (query.isLoading) return <EntryEditSkeleton />;
  if (query.isError) return <ErrorBox error={query.error} />;
  if (!query.data || !form || !data) return <ErrorBox error={new Error(t(language, "common.unknownError"))} />;

  const payload = query.data;
  const canonical = site.data?.canonicalLocale ?? null;
  const title = entryTitle(data, t(language, "collection.untitled"), payload.collection, payload.entry.id);
  const collectionTitle =
    resolveLocalizedText(payload.collection.title, language, canonical) ?? payload.collection.name;
  const backCollection = payload.collection.translates?.parent ?? collectionName;
  const backTitle = payload.collection.translates?.parent ?? collectionTitle;
  const collectionDescription = resolveLocalizedText(payload.collection.description, language, canonical);
  const dirty = isEntryFormDirty(form);
  // Operational records (lifecycle: operational) have no content workflow:
  // no publish/unpublish controls, and they save in place regardless
  // of the stored status.
  const isOperational = payload.collection.lifecycle !== "publishing";
  const unsupportedVersion = typeof payload.entry.version !== "number" || !Number.isSafeInteger(payload.entry.version);
  const isReadOnly = payload.collection.schema.readOnly === true || unsupportedVersion;
  const isDraft = payload.entry.status === "draft";
  const isArchived = payload.entry.status === "archived";
  const missingFields = missingRequiredFields(data, payload.collection.schema);
  const missingRequired = missingFields.length > 0;
  const missingRequiredHint = t(language, "entryEdit.missingFields", {
    fields: missingFields
      .map(name => propertyLabel(name, payload.collection.schema.properties?.[name], language, canonical))
      .join(", "),
  });
  const canManageContent = me.data?.admin === true;
  // a declared Schema lock holds for this row (#1822): the server refuses its update, whoever asks, so no toggle unlocks the
  // form; the implicit `publishing` lock (drafts only) keeps the published/archived hint and never binds a transition
  const locks = payload.entry.locks;
  const rowLocked = declaredLock(locks);
  const lockedHint =
    rowLocked && locks?.update ? t(language, "entryEdit.locked", { message: locks.update.message }) : undefined;
  // `publishing.liveEdits`: a published entry edits in place and goes live on save (an archived one stays locked)
  const liveEdits = !isOperational && !isDraft && locks?.update === false;
  const canEdit = canEditEntry({
    admin: me.data?.admin,
    isReadOnly,
    isOperational,
    isDraft,
    operationalEditUnlocked: operationalEditUnlocked || !!payload.collection.singleton,
    rowLocked,
    liveEdits,
  });
  // a live edit must keep the entry publishable: the server refuses one that drops required data
  const liveMissing = liveEdits && missingRequired;
  const canSave =
    canEdit &&
    (dirty || unsaved) &&
    !(unsaved && isOperational && missingRequired) &&
    !liveMissing &&
    !hasEntryInputErrors(form);
  const actionPending = save.isPending || publish.isPending || unpublish.isPending;
  const mediaPurposes = site.data?.media?.purposes ?? [];
  const parentLink = parentAdminLink(payload.collection, data, payload.parentEntryId, payload.parentEntryTitle);
  const translationSections = payload.related.filter(section => section.relationship.kind === "translation");
  const foldedRelated = payload.related.filter(
    section =>
      section.relationship.kind === "field" &&
      isFoldedFieldChild(section.collection, collectionName, section.relationship.childField),
  );
  const hasWorkbench = foldedRelated.length > 0;
  const inlineRelated = payload.related.filter(
    section =>
      section.relationship.kind === "field" &&
      !isFoldedFieldChild(section.collection, collectionName, section.relationship.childField),
  );
  const backHref = hasWorkbench
    ? `/admin/c/${encodeURIComponent(collectionName)}/${encodeURIComponent(currentId)}`
    : `/admin/c/${encodeURIComponent(backCollection)}`;
  const currentLocale = typeof data.locale === "string" ? data.locale : "";
  const localeOptions = contentLocales(payload.collection.schema, site.data?.locales, currentLocale);
  const hiddenFields = editorHiddenFields(payload.collection);

  return (
    <div className="flex min-h-full flex-col gap-6">
      {unsupportedVersion ? <p role="status">{t(language, "entryEdit.unsupportedVersion")}</p> : null}
      {relatedError ? <ErrorBox error={relatedError} /> : null}
      {form.newer && !form.newer.dismissed ? (
        <NewerVersionNotice
          language={language}
          version={String(form.newer.version)}
          onReload={() => setForm(current => loadEntryForm(payload.entry, current))}
          onKeepEditing={() =>
            setForm(current =>
              current?.newer ? { ...current, newer: { ...current.newer, dismissed: true } } : current,
            )
          }
        />
      ) : null}
      <PageHeader
        eyebrow={
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            {(!payload.collection.singleton || hasWorkbench) && (
              <a href={backHref} className="inline-flex items-center gap-2 hover:underline">
                <ArrowLeft className="size-3.5" aria-hidden />
                {t(language, hasWorkbench ? "entryEdit.workspace" : "entryEdit.back", { name: backTitle })}
              </a>
            )}
            {parentLink ? (
              <>
                <span className="text-foreground/30">/</span>
                <a href={parentLink.href} className="hover:underline">
                  {parentLink.label}
                </a>
              </>
            ) : null}
          </span>
        }
        title={payload.collection.singleton ? collectionTitle : title}
        actions={
          <>
            {payload.collection.localized && !payload.collection.translates ? (
              <ContentLanguageControl
                language={language}
                locale={currentLocale}
                locales={localeOptions}
                disabled={!canEdit || payload.entry.locale !== null}
                onChange={locale => setData({ ...data, locale })}
              />
            ) : null}
            {!isOperational && <StatusBadge status={payload.entry.status} />}
            {!unsaved && (
              <>
                <Slot
                  name={`record.actions:${payload.collection.name}`}
                  Default={Empty}
                  props={{ collection: payload.collection.name, entry: payload.entry }}
                />
                <RecordOperations
                  row={payload.entry}
                  collection={payload.collection}
                  operations={boundOperations}
                  language={language}
                  canonical={canonical}
                  // the operation dialog already refreshed this entry with every other Admin read
                  onSuccess={noRefresh}
                />
              </>
            )}
          </>
        }
      />

      {hasWorkbench ? (
        <SectionCard>
          <SectionTitle
            title={t(language, "entryEdit.workspace", { name: collectionTitle })}
            body={t(language, "entryEdit.workspaceHint")}
          />
          <div className="flex flex-wrap gap-2">
            {foldedRelated.map(section => (
              <a
                key={section.collection.name}
                href={`${backHref}?child=${encodeURIComponent(section.collection.name)}`}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                {t(language, "common.open")}{" "}
                {resolveLocalizedText(section.collection.title, language, canonical) ?? section.collection.name}
              </a>
            ))}
          </div>
        </SectionCard>
      ) : null}

      {!isOperational && (isDraft || liveEdits) && missingRequired ? (
        <div role="status" className="text-sm text-muted-foreground">
          <p>{missingRequiredHint}</p>
          {missingFields.some(name => payload.collection.schema.properties?.[name]?.readOnly === true) ? (
            <p>{t(language, "entryEdit.readOnlyRequired")}</p>
          ) : null}
        </div>
      ) : null}

      {translationSections.map(section => (
        <TranslationTabs
          key={`${section.collection.name}:${section.relationship.childField}`}
          section={section}
          currentCollection={payload.collection.name}
          currentEntryId={payload.entry.id}
          sharedHref={parentLink?.href}
          language={language}
          siteLocales={site.data?.locales}
          canCreate={me.data?.admin === true}
          pending={
            createTranslation.isPending &&
            createTranslation.variables?.section.collection.name === section.collection.name
          }
          onCreate={locale => createTranslation.mutate({ section, locale })}
        />
      ))}

      {isReadOnly ? (
        <p className="-mt-4 text-sm text-muted-foreground">{t(language, "entryEdit.readOnlyHint")}</p>
      ) : rowLocked ? (
        <p role="status" className="-mt-4 inline-flex items-center gap-2 text-sm text-muted-foreground">
          <LockKeyhole className="size-4" aria-hidden />
          {lockedHint}
        </p>
      ) : isOperational ? (
        <div className="-mt-4 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <p>{t(language, "entryEdit.operationalHint")}</p>
          {canManageContent && !payload.collection.singleton && !operationalEditUnlocked ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setOperationalEditUnlocked(true)}>
              <LockKeyhole className="size-4" aria-hidden />
              {t(language, "entryEdit.unlockOperational")}
            </Button>
          ) : null}
        </div>
      ) : !isDraft && canManageContent ? (
        <p role={liveEdits ? "status" : undefined} className="-mt-4 text-sm text-muted-foreground">
          {t(
            language,
            liveEdits ? "entryEdit.liveEditHint" : isArchived ? "entryEdit.archivedHint" : "entryEdit.publishedHint",
          )}
        </p>
      ) : null}

      {save.isError ? <OperationErrorBox error={save.error} /> : null}
      {publish.isError ? <OperationErrorBox error={publish.error} /> : null}
      {unpublish.isError ? <OperationErrorBox error={unpublish.error} /> : null}
      {createTranslation.isError ? <OperationErrorBox error={createTranslation.error} /> : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="space-y-5">
          <SectionCard>
            <SectionTitle
              title={t(language, "entryEdit.fields")}
              body={
                collectionDescription ? (
                  <CollapsibleDescription
                    description={collectionDescription}
                    summaryLabel={t(language, "collection.schemaDetails")}
                    collapsedIntro={t(language, collectionSummaryKey(payload.collection), {
                      name: collectionTitle,
                    })}
                  />
                ) : undefined
              }
            />
            <fieldset disabled={!canEdit} className={canEdit ? undefined : "pointer-events-none opacity-70"}>
              <SchemaFields
                key={`${collectionName}:${entryId}:${form.inputRevision}`}
                schema={payload.collection.schema}
                uiSchema={payload.collection.uiSchema}
                value={data}
                path={[]}
                onChange={setData}
                language={language}
                canonical={canonical}
                collectionName={payload.collection.name}
                mediaPurposes={mediaPurposes}
                hiddenRootFields={hiddenFields}
                inputSlots={{
                  schema: payload.collection.name,
                  readOnly: !canEdit,
                  inputs: form.inputs,
                  revision: form.inputRevision,
                  report: reportInput,
                }}
              />
            </fieldset>
          </SectionCard>

          {inlineRelated.length > 0 ? (
            <RelatedSections
              sections={inlineRelated}
              parentSchema={payload.collection.schema}
              language={language}
              canonical={canonical}
              operations={operationsQuery.data}
              onOperationSuccess={noRefresh}
            />
          ) : null}
        </div>

        {!unsaved && (
          <div className="space-y-4">
            <SectionCard>
              <SectionTitle title={t(language, "entryEdit.meta")} body={payload.entry.collection} />
              <dl className="space-y-3 text-sm">
                {!isOperational && (
                  <MetaRow
                    label={t(language, "collection.table.status")}
                    value={<StatusBadge status={payload.entry.status} />}
                  />
                )}
                <MetaRow label={t(language, "collection.table.version")} value={`v${payload.entry.version}`} />
                <MetaRow
                  label={t(language, "collection.table.id")}
                  value={<IdValue value={payload.entry.id} language={language} />}
                />
              </dl>
            </SectionCard>
            <Slot
              name={`record.aside:${payload.collection.name}`}
              Default={Empty}
              props={{ collection: payload.collection.name, entry: payload.entry }}
            />
          </div>
        )}
      </div>

      {canEdit || (canManageContent && !isReadOnly && (!isOperational || rowLocked)) ? (
        <FormActionBar
          status={
            save.isPending
              ? t(language, "crud.saving")
              : publish.isPending
                ? t(language, "entryEdit.publishing")
                : unpublish.isPending
                  ? t(language, isArchived ? "entryEdit.restoring" : "entryEdit.unpublishing")
                  : dirty
                    ? t(language, "common.unsavedChanges")
                    : (isDraft || liveEdits) && !isOperational && missingRequired
                      ? missingRequiredHint
                      : save.isSuccess
                        ? t(language, "common.saved")
                        : undefined
          }
        >
          {canManageContent &&
            !unsaved &&
            !isOperational &&
            (isDraft ? (
              <Button
                type="button"
                variant="secondary"
                onClick={() => publish.mutate()}
                disabled={actionPending || dirty || missingRequired || rowLocked}
                title={
                  rowLocked
                    ? lockedHint
                    : dirty
                      ? t(language, "entryEdit.publishDisabledDirty")
                      : missingRequired
                        ? missingRequiredHint
                        : t(language, "entryEdit.publishTooltip")
                }
              >
                <Send className="size-4" aria-hidden />
                {publish.isPending ? t(language, "entryEdit.publishing") : t(language, "entryEdit.publish")}
              </Button>
            ) : (
              <Button
                type="button"
                variant="secondary"
                onClick={() => unpublish.mutate()}
                disabled={actionPending || rowLocked}
                title={
                  rowLocked
                    ? lockedHint
                    : t(language, isArchived ? "entryEdit.restoreTooltip" : "entryEdit.unpublishTooltip")
                }
              >
                <RotateCcw className="size-4" aria-hidden />
                {unpublish.isPending
                  ? t(language, isArchived ? "entryEdit.restoring" : "entryEdit.unpublishing")
                  : t(language, isArchived ? "entryEdit.restore" : "entryEdit.unpublish")}
              </Button>
            ))}
          {canEdit || rowLocked ? (
            <Button
              type="button"
              onClick={() => save.mutate(data)}
              disabled={actionPending || !canSave}
              title={lockedHint ?? t(language, liveMissing ? "entryEdit.liveMissingRequired" : "entryEdit.saveTooltip")}
            >
              <Save className="size-4" aria-hidden />
              {save.isPending ? t(language, "crud.saving") : t(language, "entryEdit.save")}
            </Button>
          ) : null}
        </FormActionBar>
      ) : null}
    </div>
  );
}

/** A newer version arrived while the form had unsaved edits: the edits stay until the person loads the latest version. */
export function NewerVersionNotice({
  language,
  version,
  onReload,
  onKeepEditing,
}: {
  language: AdminLanguage;
  version: string;
  onReload: () => void;
  onKeepEditing: () => void;
}): React.ReactElement {
  return (
    <div
      data-slot="operation-status"
      data-phase="changedSinceRead"
      role="status"
      className="rounded-md border bg-muted p-3 text-sm"
    >
      <p>{t(language, "entryEdit.changedSinceRead", { version })}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onReload}>
          {t(language, "interaction.reread")}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onKeepEditing}>
          {t(language, "entryEdit.keepEditing")}
        </Button>
      </div>
    </div>
  );
}

function EntryEditSkeleton(): React.ReactElement {
  return (
    <div className="flex min-h-full flex-col gap-6" aria-busy="true">
      <div className="space-y-2" aria-hidden>
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-8 w-56 max-w-full" />
        <Skeleton className="h-4 w-80 max-w-full" />
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]" aria-hidden>
        <SectionCard>
          <div className="mb-6 space-y-2">
            <Skeleton className="h-6 w-28" />
            <Skeleton className="h-4 w-2/3" />
          </div>
          <div className="space-y-5">
            {["w-24", "w-36", "w-20", "w-32", "w-24"].map((width, index) => (
              <div key={index} className="space-y-2">
                <Skeleton className={`h-4 ${width}`} />
                <Skeleton className={index === 2 ? "h-24 w-full" : "h-9 w-full"} />
              </div>
            ))}
          </div>
        </SectionCard>

        <SectionCard className="h-fit">
          <div className="mb-5 space-y-2">
            <Skeleton className="h-6 w-24" />
            <Skeleton className="h-4 w-48 max-w-full" />
          </div>
          <div className="space-y-4">
            {["w-20", "w-28", "w-24"].map((width, index) => (
              <div key={index} className="flex items-center justify-between gap-4">
                <Skeleton className={`h-4 ${width}`} />
                <Skeleton className="h-4 w-16" />
              </div>
            ))}
          </div>
        </SectionCard>
      </div>

      <FormActionBar status={<Skeleton className="h-4 w-28" />}>
        <Skeleton className="h-9 w-24" />
      </FormActionBar>
    </div>
  );
}

function SectionTitle({ title, body }: { title: string; body?: React.ReactNode }): React.ReactElement {
  return (
    <div className="mb-4">
      <h2 className="text-lg font-semibold">{title}</h2>
      {body ? <div className="mt-1 text-sm leading-6 text-muted-foreground">{body}</div> : null}
    </div>
  );
}

function MetaRow({ label, value }: { label: string; value: React.ReactNode }): React.ReactElement {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right font-medium">{value}</dd>
    </div>
  );
}

/** The shared fields (`@aotter/mantle-ui`) with Admin's strings, its media library and its rich text editors. */
export function SchemaFields({
  schema,
  uiSchema = null,
  value,
  path,
  onChange,
  language,
  canonical = null,
  collectionName,
  mediaPurposes,
  hiddenRootFields = [],
  inputSlots,
  refScopes,
}: {
  schema: JsonSchema;
  uiSchema?: Record<string, unknown> | null;
  value: Record<string, unknown>;
  path: string[];
  onChange: (data: Record<string, unknown>) => void;
  language: AdminLanguage;
  canonical: string | null;
  collectionName: string;
  mediaPurposes: readonly MediaPurposePolicy[];
  hiddenRootFields?: readonly string[];
  /** A record form: its top-level fields go through the application's `input:<schema>.<field>` slots. */
  inputSlots?: {
    schema: string;
    readOnly: boolean;
    inputs?: EntryForm["inputs"];
    revision?: number;
    report?: (key: string, revision: number, status?: InputStatus) => void;
  };
  /** An operation form's top-level ref pickers narrowed to one parent's children, by input name. */
  refScopes?: Readonly<Record<string, { field: string; value: string }>>;
}): React.ReactElement {
  const labels: FieldLabels = {
    emptyOption: t(language, "entryEdit.emptyOption"),
    clearOption: t(language, "entryEdit.clearOption"),
    chooseOption: t(language, "entryEdit.chooseOption"),
    clear: t(language, "entryEdit.clear"),
    boolean: t(language, "entryEdit.boolean"),
    dateTimeSelect: t(language, "entryEdit.dateTime.select"),
    dateTimeTime: t(language, "entryEdit.dateTime.time"),
    removeItem: t(language, "entryEdit.removeItem"),
    addItem: t(language, "entryEdit.addItem"),
  };
  const builtIn = (field: FieldSlot): React.ReactNode | undefined => {
    const fieldSchema = field.schema as JsonSchema;
    // only where a plain text control would go: an enum, a number, an object or a boolean keeps its own control
    if (
      fieldSchema.enum ||
      enumOptions(fieldSchema) ||
      ["boolean", "number", "integer", "object"].includes(schemaType(fieldSchema))
    )
      return undefined;
    if (isMediaAssetRef(fieldSchema)) {
      return (
        <MediaAssetField
          value={field.value}
          path={[...field.path]}
          collectionName={collectionName}
          mediaPurposes={mediaPurposes}
          language={language}
          onChange={field.setValue}
          cleared={field.cleared}
        />
      );
    }
    const ref = mantleRefOf(fieldSchema);
    if (ref && ref.schema !== "media_assets" && schemaType(fieldSchema) === "string") {
      // a reference is an id or cleared, never "": a required one has no clear button unless null is one of its values
      const scope = field.path.length === path.length + 1 ? refScopes?.[field.name] : undefined;
      return (
        <RefPicker
          target={ref}
          scope={scope}
          value={field.value}
          onChange={field.setValue}
          onClear={field.clearable ? () => field.setValue(field.cleared) : undefined}
          label={field.label}
          language={language}
          canonical={canonical}
          fallback={() => field.renderDefault()}
        />
      );
    }
    const text = stringForInput(field.value);
    // emptied rich text clears like the plain text control: null where the field clears to null, else ""
    const setText = (next: string) => field.setValue(next === "" ? (field.cleared === null ? null : "") : next);
    if (field.widget === "markdown")
      return (
        <React.Suspense fallback={<Skeleton className="h-32 w-full" />}>
          <MarkdownEditor value={text} onChange={setText} />
        </React.Suspense>
      );
    if (field.widget === "html")
      return (
        <React.Suspense fallback={<Skeleton className="h-32 w-full" />}>
          <HtmlEditor value={text} onChange={setText} />
        </React.Suspense>
      );
    return undefined;
  };
  const build = (field: FieldSlot): React.ReactNode =>
    builtIn(field) ?? field.renderDefault({ value: field.value, setValue: field.setValue });
  // a record form's top-level fields: the application's `input:` components wrap whatever control the field has
  const renderField = (field: FieldSlot): React.ReactNode | undefined =>
    !inputSlots || field.path.length !== path.length + 1 ? (
      builtIn(field)
    ) : (
      <RecordInput field={field} build={build} slots={inputSlots} />
    );
  return (
    // a record form saves through the entry PATCH, which clears a column only on null and keeps a key left out
    <SharedSchemaFields
      schema={schema}
      uiSchema={uiSchema}
      value={value}
      path={path}
      onChange={onChange}
      language={language}
      clearToNull={inputSlots !== undefined}
      canonical={canonical}
      hiddenRootFields={hiddenRootFields}
      labels={labels}
      renderField={renderField}
      propertyLabel={(name, fieldSchema, _language, fieldCanonical) =>
        propertyLabel(name, fieldSchema as JsonSchema, language, fieldCanonical)
      }
    />
  );
}

/** One root field owns its status even when its structured value contains arrays or nested objects. */
function RecordInput({
  field,
  build,
  slots,
}: {
  field: FieldSlot;
  build: (field: FieldSlot) => React.ReactNode;
  slots: NonNullable<React.ComponentProps<typeof SchemaFields>["inputSlots"]>;
}): React.ReactElement {
  const key = React.useId();
  const error = slots.readOnly ? undefined : slots.inputs?.[key]?.error || undefined;
  const errorId = error ? `${key}-error` : undefined;
  const active = React.useRef(true);
  const report = slots.report;
  const revision = slots.revision ?? 0;
  React.useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      // StrictMode replays descendant layout effects before this setup: keep their first report until a real unmount.
      queueMicrotask(() => {
        if (!active.current) report?.(key, revision);
      });
    };
  }, [key, report, revision]);
  const onStatusChange = React.useCallback(
    (status?: InputStatus) => {
      if (active.current) report?.(key, revision, status);
      // A descendant's layout setup may run before ours during StrictMode replay; true unmounts stay inactive.
      else
        queueMicrotask(() => {
          if (active.current) report?.(key, revision, status);
        });
    },
    [report, key, revision],
  );
  return (
    <div role="group" aria-label={field.label} aria-invalid={error ? true : undefined} aria-describedby={errorId}>
      <Slot
        name={`input:${slots.schema}.${field.name}`}
        Default={BuiltInInput}
        props={{
          value: field.value,
          onChange: field.setValue,
          readOnly: slots.readOnly,
          property: field.schema as Record<string, unknown>,
          onStatusChange,
          error,
          errorId,
          field,
          build,
        }}
      />
      {error ? (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface BuiltInInputProps extends InputProps {
  readonly field: FieldSlot;
  readonly build: (field: FieldSlot) => React.ReactNode;
}

/** The control a field has without an `input:` slot, for the `value` and `onChange` the slot's component passes on. */
function BuiltInInput({ value, onChange, field, build }: BuiltInInputProps): React.ReactElement {
  return <>{build({ ...field, value, setValue: onChange })}</>;
}

export function editorHiddenFields(
  collection: Pick<EntryEditorCollection, "localized" | "translates">,
): readonly string[] {
  return [...(collection.localized ? ["locale"] : []), ...(collection.translates ? [collection.translates.on] : [])];
}

/**
 * A publishing entry is edited only as a draft, or published under `liveEdits`: otherwise a published or archived one is
 * unpublished first, so no edit waits on a disabled Save. A row a declared Schema lock holds (`rowLocked`, #1822) is never
 * editable, whatever the unlock toggle says.
 */
export function canEditEntry({
  admin,
  isReadOnly,
  isOperational,
  isDraft,
  operationalEditUnlocked,
  rowLocked = false,
  liveEdits = false,
}: {
  admin: boolean | undefined;
  isReadOnly: boolean;
  isOperational: boolean;
  isDraft: boolean;
  operationalEditUnlocked: boolean;
  rowLocked?: boolean;
  liveEdits?: boolean;
}): boolean {
  return (
    admin === true && !isReadOnly && !rowLocked && (isOperational ? operationalEditUnlocked : isDraft || liveEdits)
  );
}

function MediaAssetField({
  value,
  path,
  collectionName,
  mediaPurposes,
  language,
  onChange,
  cleared,
}: {
  value: unknown;
  path: string[];
  collectionName: string;
  mediaPurposes: readonly MediaPurposePolicy[];
  language: AdminLanguage;
  onChange: (value: unknown) => void;
  /** What an emptied id writes: an asset id is never "", and in a record form a required one is null too, so Save
   *  cannot quietly keep the old id. */
  cleared: null | undefined;
}): React.ReactElement {
  const fileRef = React.useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [publicUrl, setPublicUrl] = React.useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const purpose = purposeForMediaField(mediaPurposes, collectionName, path);
  const assetId = typeof value === "string" ? value : "";

  // Resolve persisted asset ids so existing entries still show a preview.
  const assetQuery = useQuery({
    queryKey: ["media-asset", assetId],
    queryFn: () => api.get<MediaLibraryItem>(`/media/${encodeURIComponent(assetId)}`),
    enabled: assetId.length > 0,
    retry: false,
  });

  async function upload(file: File): Promise<void> {
    setUploading(true);
    setError(null);
    try {
      const asset = await uploadMediaAsset({
        file,
        purposes: mediaPurposes,
        preferredPurpose: purpose,
        language,
      });
      onChange(asset.id);
      setPublicUrl(primaryPublicUrl(asset));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <MediaAssetThumbnail
          assetId={assetId}
          asset={assetQuery.data}
          isError={assetQuery.isError}
          language={language}
        />
        <Input
          className="min-w-0 flex-1"
          value={stringForInput(value)}
          onChange={event => onChange(event.target.value === "" ? cleared : event.target.value)}
        />
        <Button type="button" variant="secondary" onClick={() => setPickerOpen(true)}>
          <Images className="size-4" aria-hidden />
          {t(language, "media.pick")}
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => fileRef.current?.click()}
          disabled={uploading || mediaPurposes.length === 0}
          title={purpose ?? t(language, "entryEdit.noMediaPurpose")}
        >
          <Upload className="size-4" aria-hidden />
          {uploading ? t(language, "entryEdit.uploadingMedia") : t(language, "entryEdit.uploadMedia")}
        </Button>
      </div>
      <input
        ref={fileRef}
        type="file"
        accept={acceptFor(mediaPurposes.find(p => p.name === purpose))}
        className="hidden"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          if (file) void upload(file);
        }}
      />
      {purpose ? <p className="text-xs text-muted-foreground">{purpose}</p> : null}
      {publicUrl ? (
        <a className="text-xs text-primary hover:underline" href={publicUrl} target="_blank" rel="noreferrer">
          {publicUrl}
        </a>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}

      <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
        <DialogContent closeLabel={t(language, "common.close")} className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t(language, "media.pickTitle")}</DialogTitle>
            <DialogDescription>{t(language, "media.pickDescription")}</DialogDescription>
          </DialogHeader>
          <MediaBrowser
            language={language}
            purposes={mediaPurposes}
            searchTerm=""
            emptyIcon={Images}
            onPick={item => {
              onChange(item.id);
              setPublicUrl(item.primaryUrl);
              setPickerOpen(false);
            }}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Preview a media reference without blocking edits when the asset is missing. */
function MediaAssetThumbnail({
  assetId,
  asset,
  isError,
  language,
}: {
  assetId: string;
  asset: MediaLibraryItem | undefined;
  isError: boolean;
  language: AdminLanguage;
}): React.ReactElement | null {
  if (!assetId) return null;
  return (
    <div
      className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/40"
      title={isError ? t(language, "entryEdit.mediaMissing") : assetId}
    >
      {asset?.mime && !asset.mime.startsWith("image/") ? (
        <FileText className="size-4 text-muted-foreground" aria-hidden />
      ) : asset?.primaryUrl ? (
        <img src={asset.primaryUrl} alt="" className="size-full object-cover" />
      ) : (
        <Images className="size-4 text-muted-foreground" aria-hidden />
      )}
    </div>
  );
}

function RelatedSections({
  sections,
  parentSchema,
  language,
  canonical,
  operations,
  onOperationSuccess,
}: {
  sections: RelatedEntrySection[];
  parentSchema: JsonSchema | null | undefined;
  language: AdminLanguage;
  canonical: string | null;
  /** Child rows derive their own bound operations. */
  operations: readonly AdminOperation[] | undefined;
  onOperationSuccess: () => void;
}): React.ReactElement {
  return (
    <>
      {sections.map(section => {
        const boundOperations = boundOperationsFor(operations, section.collection.name);
        return (
          <SectionCard key={`${section.collection.name}:${section.relationship.childField}`}>
            <SectionTitle
              title={resolveLocalizedText(section.collection.title, language, canonical) ?? section.collection.name}
              body={t(language, "entryEdit.relationship", {
                child: propertyLabel(
                  section.relationship.childField,
                  section.collection.schema?.properties?.[section.relationship.childField],
                  language,
                  canonical,
                ),
                parent:
                  section.relationship.parentField === "id"
                    ? "ID"
                    : propertyLabel(
                        section.relationship.parentField,
                        parentSchema?.properties?.[section.relationship.parentField],
                        language,
                        canonical,
                      ),
              })}
            />
            <div className="space-y-2">
              {section.entries.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t(language, "entryEdit.noChildEntries")}</p>
              ) : (
                section.entries.map(entry => (
                  <div
                    key={entry.id}
                    className="flex items-center justify-between gap-3 rounded-lg border bg-card p-3 text-sm text-foreground transition-colors hover:bg-accent"
                  >
                    <a
                      href={`/admin/c/${encodeURIComponent(entry.collection)}/${encodeURIComponent(entry.id)}`}
                      className="flex min-w-0 flex-1 items-center gap-3"
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-semibold">
                          {entryTitle(entry.data, t(language, "collection.untitled"), section.collection, entry.id)}
                        </span>
                        <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {entry.collection}
                          <StatusBadge status={entry.status} />
                          <span>v{entry.version}</span>
                        </span>
                      </span>
                      <ExternalLink className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    </a>
                    <RowOperationsMenu
                      row={entry}
                      collection={section.collection}
                      operations={boundOperations}
                      itemName={entryTitle(
                        entry.data,
                        t(language, "collection.untitled"),
                        section.collection,
                        entry.id,
                      )}
                      language={language}
                      canonical={canonical}
                      onSuccess={onOperationSuccess}
                    />
                  </div>
                ))
              )}
            </div>
          </SectionCard>
        );
      })}
    </>
  );
}

function TranslationTabs({
  section,
  currentCollection,
  currentEntryId,
  sharedHref,
  language,
  siteLocales,
  canCreate,
  pending,
  onCreate,
}: {
  section: RelatedEntrySection;
  currentCollection: string;
  currentEntryId: string;
  sharedHref: string | undefined;
  language: AdminLanguage;
  siteLocales: readonly string[] | undefined;
  canCreate: boolean;
  pending: boolean;
  onCreate: (locale: string) => void;
}): React.ReactElement {
  const locales = contentLocales(section.collection.schema, siteLocales);
  const sharedActive = currentCollection !== section.collection.name;
  return (
    <nav aria-label={t(language, "entryEdit.languageTabs")} className="-mt-2 border-b">
      <div role="tablist" className="flex max-w-full gap-1 overflow-x-auto pb-2">
        {sharedActive ? (
          <span role="tab" aria-selected="true" className={buttonVariants({ variant: "secondary", size: "sm" })}>
            {t(language, "entryEdit.sharedFields")}
          </span>
        ) : sharedHref ? (
          <a
            role="tab"
            aria-selected="false"
            href={sharedHref}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
          >
            {t(language, "entryEdit.sharedFields")}
          </a>
        ) : null}
        {locales.map(locale => {
          const entry = section.entries.find(candidate => candidate.locale === locale);
          const active = entry?.id === currentEntryId;
          const label = `${localeName(locale)} · ${locale}`;
          if (entry) {
            return (
              <Tooltip key={locale}>
                <TooltipTrigger asChild>
                  <a
                    role="tab"
                    aria-selected={active}
                    aria-current={active ? "page" : undefined}
                    href={`/admin/c/${encodeURIComponent(entry.collection)}/${encodeURIComponent(entry.id)}`}
                    className={buttonVariants({ variant: active ? "secondary" : "ghost", size: "sm" })}
                  >
                    <Globe aria-hidden />
                    <span className="max-w-40 truncate">{localeName(locale)}</span>
                    <span className="font-mono text-[0.625rem] text-muted-foreground">{locale}</span>
                  </a>
                </TooltipTrigger>
                <TooltipContent>{label}</TooltipContent>
              </Tooltip>
            );
          }
          const disabled = !canCreate || pending || section.relationship.parentValue === null;
          const button = (
            <Button
              type="button"
              role="tab"
              aria-selected="false"
              variant="outline"
              size="sm"
              className="border-dashed"
              disabled={disabled}
              onClick={() => onCreate(locale)}
            >
              <Plus aria-hidden />
              <span className="max-w-40 truncate">{localeName(locale)}</span>
              <span className="font-mono text-[0.625rem] text-muted-foreground">{locale}</span>
            </Button>
          );
          return section.relationship.parentValue === null ? (
            <Tooltip key={locale}>
              <TooltipTrigger asChild>
                <span className="inline-flex">{button}</span>
              </TooltipTrigger>
              <TooltipContent>{t(language, "entryEdit.saveSharedFirst")}</TooltipContent>
            </Tooltip>
          ) : (
            <React.Fragment key={locale}>{button}</React.Fragment>
          );
        })}
      </div>
    </nav>
  );
}

function ContentLanguageControl({
  language,
  locale,
  locales,
  disabled,
  onChange,
}: {
  language: AdminLanguage;
  locale: string;
  locales: readonly string[];
  disabled: boolean;
  onChange: (locale: string) => void;
}): React.ReactElement {
  if (disabled) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex cursor-default">
            <LocaleBadge locale={locale || null} />
          </span>
        </TooltipTrigger>
        <TooltipContent>{t(language, "entryEdit.languageLocked")}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Globe className="size-4 text-primary" aria-hidden />
      <span className="sr-only">{t(language, "entryEdit.contentLanguage")}</span>
      <Select value={locale || undefined} onValueChange={onChange}>
        <SelectTrigger size="sm" aria-label={t(language, "entryEdit.contentLanguage")}>
          <SelectValue placeholder={t(language, "entryEdit.selectLanguage")} />
        </SelectTrigger>
        <SelectContent>
          {locales.map(option => (
            <SelectItem key={option} value={option}>
              {localeName(option)} · {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function parentAdminLink(
  collection: EntryEditorPayload["collection"],
  data: Record<string, unknown>,
  parentEntryId: string | null,
  parentEntryTitle?: string | null,
): { href: string; label: string } | null {
  if (!collection.parent || !parentEntryId) return null;
  const parentValue = data[collection.parent.childField];
  if (typeof parentValue !== "string" && typeof parentValue !== "number" && typeof parentValue !== "boolean")
    return null;
  return {
    href: `/admin/c/${encodeURIComponent(collection.parent.collection)}/${encodeURIComponent(parentEntryId)}`,
    label: parentEntryTitle || String(parentValue),
  };
}

export { entryTitle } from "../../lib/entry-title";

export function hasMissingRequired(data: Record<string, unknown>, schema: JsonSchema): boolean {
  return missingRequiredFields(data, schema).length > 0;
}

function missingRequiredFields(data: Record<string, unknown>, schema: JsonSchema): string[] {
  return (schema.required ?? []).filter(key => {
    const value = data[key];
    return value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
  });
}

function isMediaAssetRef(schema: JsonSchema): boolean {
  const ref = mantleRefOf(schema);
  return ref?.schema === "media_assets" && ref.field === "id";
}

function schemaType(schema: JsonSchema): string {
  const raw = Array.isArray(schema.type) ? schema.type.find(item => item !== "null") : schema.type;
  if (raw) return raw;
  if (schema.properties) return "object";
  if (schema.items) return "array";
  return "string";
}

function stringForInput(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}
