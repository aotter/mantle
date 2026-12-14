import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Languages, Link2, ListTree, Search, type LucideIcon } from "lucide-react";

import { t } from "../../app/i18n";
import type { AdminLanguage } from "../../app/preferences";
import { usePreferences } from "../../app/preferences";
import { useAdminLocation, useAdminRouter } from "../../app/router";
import { resolveLocalizedText } from "../../lib/localized-text";
import { developerConsoleQueryOptions } from "../../lib/queries";
import type { DeveloperSchemaModel, DeveloperViewModel, JsonSchema } from "../../lib/types";
import { mantleRefOf } from "../../lib/types";
import { cn } from "../../lib/utils";
import { ErrorBox } from "../../ui/page";
import { Badge } from "@aotter/mantle-ui/kit";
import { Button } from "@aotter/mantle-ui/kit";
import { SidebarContent, SidebarHeader, SidebarInput } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@aotter/mantle-ui/kit";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@aotter/mantle-ui/kit";
import { Tooltip, TooltipContent, TooltipTrigger } from "@aotter/mantle-ui/kit";
import { DeveloperExplorer } from "./developer-explorer";
import { developerSelectionHref } from "./developer-route";
import { SchemaDataPreview, ViewDataPreview } from "./live-data-preview";
import { sqlCardText } from "./sql-card-text";

type ModelItem =
  | { kind: "Schema"; id: string; model: DeveloperSchemaModel }
  | { kind: "View"; id: string; model: DeveloperViewModel };

type ModelTab = "definition" | "raw" | "manifest" | "data";

export interface SchemaFieldRow {
  path: string;
  pointer: string;
  type: string;
  required: boolean;
  /** A property inside an object or array field: stored in its JSON column, so no column constraint covers it. */
  nested: boolean;
  /** The field's type allows null, so `required` never makes its column NOT NULL. */
  nullable: boolean;
  /** Carries value rules (enum, pattern, bounds) that only the generated input validation checks. */
  inputRules: boolean;
  constraints: string[];
  reference: string | null;
}

/**
 * Where a `required` field holds (reference/schema "Fields and storage"): the database keeps an operational top-level
 * field NOT NULL on every write; publishing checks a publishing Schema's; anything else, a nested property or a type
 * that allows null, only the generated input validation checks, which Store writes and direct Procedure calls skip.
 */
export type RequiredEnforcement = "database" | "publish" | "input";

export function requiredEnforcement(
  field: Pick<SchemaFieldRow, "required" | "nested" | "nullable">,
  lifecycle: DeveloperSchemaModel["lifecycle"],
): RequiredEnforcement | null {
  if (!field.required) return null;
  if (field.nested || field.nullable) return "input";
  return lifecycle === "publishing" ? "publish" : "database";
}

const INPUT_RULES = [
  "enum",
  "const",
  "pattern",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
] as const;

export type SchemaFieldMarker =
  | { kind: "reference"; target: string; sourceId: string; pointer: string }
  | { kind: "translation"; target: string; direction: "outgoing" | "incoming"; sourceId: string; pointer: string }
  | { kind: "unique"; index: number; fields: string[]; sourceId: string; pointer: string }
  | { kind: "index"; index: number; fields: string[]; sourceId: string; pointer: string };

export function flattenSchemaFields(schema: JsonSchema): SchemaFieldRow[] {
  const rows: SchemaFieldRow[] = [];
  const walk = (container: JsonSchema, prefix = "", pointer = "/spec/schema"): void => {
    const required = new Set(container.required ?? []);
    for (const [name, property] of Object.entries(container.properties ?? {})) {
      const path = prefix ? `${prefix}.${name}` : name;
      const fieldPointer = `${pointer}/properties/${jsonPointerSegment(name)}`;
      rows.push({
        path,
        pointer: fieldPointer,
        type: schemaType(property),
        required: required.has(name),
        nested: prefix !== "",
        nullable:
          property.nullable === true ||
          property.type === "null" ||
          (Array.isArray(property.type) && property.type.includes("null")),
        inputRules: INPUT_RULES.some(key => property[key] !== undefined),
        constraints: schemaConstraints(property),
        reference: mantleRefOf(property)?.schema ?? null,
      });
      if (property.properties) walk(property, path, fieldPointer);
      if (property.items?.properties) walk(property.items, `${path}[]`, `${fieldPointer}/items`);
    }
  };
  walk(schema);
  return rows;
}

export function schemaFieldMarkers(
  field: SchemaFieldRow,
  model: DeveloperSchemaModel,
  schemas: readonly DeveloperSchemaModel[],
): SchemaFieldMarker[] {
  const sourceId = `Schema:${model.name}`;
  return [
    ...(field.reference
      ? [{ kind: "reference" as const, target: field.reference, sourceId, pointer: `${field.pointer}/x-mantle-ref` }]
      : []),
    ...(model.translates?.on === field.path
      ? [
          {
            kind: "translation" as const,
            target: `${model.translates.parent}.${field.path}`,
            direction: "outgoing" as const,
            sourceId,
            pointer: "/spec/translates",
          },
        ]
      : []),
    ...schemas.flatMap(schema =>
      schema.translates?.parent === model.name && schema.translates.on === field.path
        ? [
            {
              kind: "translation" as const,
              target: `${schema.name}.${field.path}`,
              direction: "incoming" as const,
              sourceId: `Schema:${schema.name}`,
              pointer: "/spec/translates",
            },
          ]
        : [],
    ),
    ...model.uniqueIndexes.flatMap((fields, index) =>
      fields.includes(field.path)
        ? [{ kind: "unique" as const, index, fields, sourceId, pointer: `/spec/uniqueIndexes/${index}` }]
        : [],
    ),
    ...model.indexes.flatMap((fields, index) =>
      fields.includes(field.path)
        ? [{ kind: "index" as const, index, fields, sourceId, pointer: `/spec/indexes/${index}` }]
        : [],
    ),
  ];
}

function jsonPointerSegment(value: string): string {
  return value.replace(/~/g, "~0").replace(/\//g, "~1");
}

function schemaType(schema: JsonSchema): string {
  if (Array.isArray(schema.type)) return schema.type.join(" | ");
  if (schema.type) return schema.type;
  if (schema.properties) return "object";
  if (schema.items) return "array";
  return "—";
}

function schemaConstraints(schema: JsonSchema): string[] {
  const constraints: string[] = [];
  if (schema.enum) constraints.push(`enum: ${schema.enum.map(displayValue).join(" | ")}`);
  if (schema.format) constraints.push(`format: ${schema.format}`);
  if (schema.pattern) constraints.push(`pattern: ${schema.pattern}`);
  for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (schema[key] !== undefined) constraints.push(`${key}: ${schema[key]}`);
  }
  if (schema.default !== undefined) constraints.push(`default: ${displayValue(schema.default)}`);
  if (schema.readOnly) constraints.push("readOnly");
  if (schema.nullable) constraints.push("nullable");
  if (schema.additionalProperties === false) constraints.push("closed object");
  for (const key of ["x-mantle-bind", "x-mcp-hint"] as const) {
    if (schema[key]) constraints.push(`${key}: ${schema[key]}`);
  }
  return constraints;
}

function displayValue(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

export function DataModelView(): React.ReactElement {
  const { language } = usePreferences();
  const location = useAdminLocation();
  const { navigate } = useAdminRouter();
  const [search, setSearch] = React.useState("");
  const snapshot = useQuery(developerConsoleQueryOptions());
  const params = new URLSearchParams(location.search);
  const requestedId = params.get("selected");
  const kind =
    location.pathname.endsWith("/views") ||
    (location.pathname === "/admin/dev/model" && requestedId?.startsWith("View:"))
      ? "View"
      : "Schema";
  const route = kind === "View" ? "/admin/dev/model/views" : "/admin/dev/model/schemas";
  const items: ModelItem[] = snapshot.data
    ? kind === "View"
      ? snapshot.data.dataModel.views.map(model => ({ kind, id: `View:${model.name}`, model }))
      : snapshot.data.dataModel.schemas.map(model => ({ kind, id: `Schema:${model.name}`, model }))
    : [];
  const selected = items.find(item => item.id === requestedId) ?? items[0] ?? null;
  const requestedTab = params.get("tab");
  const tab: ModelTab =
    requestedTab === "raw" || requestedTab === "manifest" || requestedTab === "data" ? requestedTab : "definition";
  const manifestFocus = tab === "manifest" ? params.get("pointer") : null;
  const query = search.trim().toLowerCase();
  const visibleItems = query
    ? items.filter(item =>
        `${item.kind} ${item.model.name} ${resolveLocalizedText(item.model.title, language) ?? ""}`
          .toLowerCase()
          .includes(query),
      )
    : items;
  const select = (id: string): void => {
    void navigate(developerSelectionHref(route, id));
  };
  const openManifest = (id: string, pointer: string): void => {
    navigate(developerSelectionHref(route, id, { tab: "manifest", pointer }));
  };
  const selectTab = (next: string): void => {
    if (next !== "definition" && next !== "raw" && next !== "manifest" && next !== "data") return;
    navigate(developerSelectionHref(route, selected!.id, next === "definition" ? undefined : { tab: next }));
  };

  if (snapshot.isError)
    return (
      <div className="p-6">
        <ErrorBox error={snapshot.error} />
      </div>
    );
  if (snapshot.isLoading) return <Skeleton className="h-full w-full rounded-none" />;
  if (!snapshot.data || !selected) return <></>;

  return (
    <DeveloperExplorer
      label={t(language, "model.title")}
      sidebarLabel={t(language, "model.objects")}
      sidebar={
        <ModelSidebar
          items={visibleItems}
          selectedId={selected.id}
          search={search}
          onSearch={setSearch}
          onSelect={select}
        />
      }
      selectedId={selected.id}
      graph={snapshot.data.graph}
    >
      {selected.kind === "Schema" ? (
        <SchemaDefinition
          model={selected.model}
          schemas={snapshot.data.dataModel.schemas}
          tab={tab}
          manifestFocus={manifestFocus}
          onTabChange={selectTab}
          onOpenManifest={openManifest}
        />
      ) : (
        <ViewDefinition model={selected.model} tab={tab} manifestFocus={manifestFocus} onTabChange={selectTab} />
      )}
    </DeveloperExplorer>
  );
}

function ModelSidebar({
  items,
  selectedId,
  search,
  onSearch,
  onSelect,
}: {
  items: ModelItem[];
  selectedId: string;
  search: string;
  onSearch: (value: string) => void;
  onSelect: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  return (
    <aside
      className="flex h-full min-h-0 flex-col border-e bg-sidebar text-sidebar-foreground"
      aria-label={t(language, "model.objects")}
    >
      <SidebarHeader className="border-b border-sidebar-border">
        <label className="relative">
          <Search
            className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <span className="sr-only">{t(language, "model.search")}</span>
          <SidebarInput
            value={search}
            onChange={event => onSearch(event.currentTarget.value)}
            placeholder={t(language, "model.search")}
            className="ps-8"
          />
        </label>
      </SidebarHeader>
      <SidebarContent className="gap-0 p-2">
        {items.map(item => (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            aria-pressed={item.id === selectedId}
            className={cn(
              "block h-8 w-full truncate rounded-md px-2 text-start font-mono text-xs hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
              item.id === selectedId && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
            )}
          >
            {item.model.name}
          </button>
        ))}
      </SidebarContent>
    </aside>
  );
}

function DefinitionHeader({ name, title }: { name: string; title: string | null }): React.ReactElement {
  return (
    <div className="flex min-h-14 items-center gap-3 border-b px-5 py-3 pe-32">
      <h1 className="min-w-0 font-mono text-sm font-semibold">{name}</h1>
      {title && title !== name ? <span className="truncate text-sm text-muted-foreground">{title}</span> : null}
    </div>
  );
}

function SchemaDefinition({
  model,
  schemas,
  tab,
  manifestFocus,
  onTabChange,
  onOpenManifest,
}: {
  model: DeveloperSchemaModel;
  schemas: readonly DeveloperSchemaModel[];
  tab: ModelTab;
  manifestFocus: string | null;
  onTabChange: (tab: string) => void;
  onOpenManifest: (id: string, pointer: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const fields = flattenSchemaFields(model.schema);
  return (
    <>
      <DefinitionHeader name={model.name} title={resolveLocalizedText(model.title, language)} />
      <DefinitionTabs
        definitionLabel={t(language, "model.fields")}
        rawLabel={t(language, "model.rawSchema")}
        rawValue={model.schema}
        manifestValue={model.manifest}
        tab={tab}
        manifestFocus={manifestFocus}
        onTabChange={onTabChange}
        data={<SchemaDataPreview key={model.name} model={model} />}
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="ps-5">{t(language, "model.path")}</TableHead>
              <TableHead>{t(language, "model.type")}</TableHead>
              <TableHead>{t(language, "model.required")}</TableHead>
              <TableHead>{t(language, "model.constraints")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {fields.map(field => (
              <TableRow key={field.path}>
                <TableCell className="ps-5">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs">{field.path}</span>
                    {model.ttl?.field === field.path && (
                      <Badge variant="secondary" className="font-mono text-[10px]">
                        TTL{model.ttl.expireAfterSeconds > 0 && ` +${model.ttl.expireAfterSeconds}s`}
                      </Badge>
                    )}
                    <FieldMarkers markers={schemaFieldMarkers(field, model, schemas)} onOpenManifest={onOpenManifest} />
                  </div>
                </TableCell>
                <TableCell>
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {field.type}
                  </Badge>
                </TableCell>
                <TableCell>
                  <EnforcementBadge enforcement={requiredEnforcement(field, model.lifecycle)} />
                </TableCell>
                <TableCell className="max-w-md whitespace-normal text-xs text-muted-foreground">
                  {field.inputRules ? <EnforcementBadge enforcement="input" /> : null}{" "}
                  {field.constraints.length ? field.constraints.join(" · ") : "—"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {!fields.length ? <p className="p-5 text-sm text-muted-foreground">{t(language, "model.noFields")}</p> : null}
        {model.checks?.length ? (
          <section className="border-t px-5 py-4" aria-label={t(language, "model.checks")}>
            <h2 className="text-xs font-semibold">{t(language, "model.checks")}</h2>
            <p className="mt-1 text-xs text-muted-foreground">{t(language, "model.checksHint")}</p>
            <ul className="mt-2 grid gap-1">
              {model.checks.map((check, index) => (
                <li key={index} className="whitespace-pre-wrap font-mono text-xs">
                  {sqlCardText(check)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {model.transitionChecks?.length ? (
          <section className="border-t px-5 py-4" aria-label="Transition checks">
            <h2 className="text-xs font-semibold">Transition checks</h2>
            <ul className="mt-2 grid gap-2">
              {model.transitionChecks.map(tc => (
                <li key={tc.name} className="grid gap-0.5 text-xs">
                  <span className="font-mono font-medium">{tc.name}</span>
                  <span className="whitespace-pre-wrap font-mono text-muted-foreground">{tc.when}</span>
                  <span className="text-muted-foreground">{tc.message}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </DefinitionTabs>
    </>
  );
}

const ENFORCEMENT = {
  database: [
    "model.enforcement.database",
    "model.enforcement.databaseHint",
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  ],
  publish: [
    "model.enforcement.publish",
    "model.enforcement.publishHint",
    "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  ],
  input: [
    "model.enforcement.input",
    "model.enforcement.inputHint",
    "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  ],
} as const;

/** Which layer holds a rule: the database on every write, publishing, or only the generated input validation. */
function EnforcementBadge({ enforcement }: { enforcement: RequiredEnforcement | null }): React.ReactElement {
  const { language } = usePreferences();
  if (!enforcement) return <>—</>;
  const [label, hint, tone] = ENFORCEMENT[enforcement];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn("inline-flex h-5 items-center rounded border px-1 text-[10px]", tone)} tabIndex={0}>
          {t(language, label)}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{t(language, hint)}</TooltipContent>
    </Tooltip>
  );
}

function FieldMarkers({
  markers,
  onOpenManifest,
}: {
  markers: readonly SchemaFieldMarker[];
  onOpenManifest: (id: string, pointer: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  return (
    <span className="inline-flex items-center gap-1">
      {markers.map(marker => {
        const presentation = markerPresentation(language, marker);
        const Icon = presentation.icon;
        return (
          <Tooltip key={`${marker.kind}:${marker.sourceId}:${marker.pointer}`}>
            <TooltipTrigger asChild>
              <button
                type="button"
                className={cn(
                  "inline-flex h-5 items-center gap-1 rounded border px-1 font-mono text-[9px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  presentation.tone,
                )}
                aria-label={presentation.label}
                onClick={() => onOpenManifest(marker.sourceId, marker.pointer)}
              >
                <Icon className="size-3" aria-hidden />
                {presentation.short ? <span>{presentation.short}</span> : null}
              </button>
            </TooltipTrigger>
            <TooltipContent>{presentation.label}</TooltipContent>
          </Tooltip>
        );
      })}
    </span>
  );
}

function markerPresentation(
  language: AdminLanguage,
  marker: SchemaFieldMarker,
): { icon: LucideIcon; label: string; short: string | null; tone: string } {
  if (marker.kind === "reference")
    return {
      icon: Link2,
      label: t(language, "model.marker.reference", { target: marker.target }),
      short: null,
      tone: "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300",
    };
  if (marker.kind === "translation")
    return {
      icon: Languages,
      label: t(
        language,
        marker.direction === "outgoing" ? "model.marker.translationParent" : "model.marker.translationChild",
        { target: marker.target },
      ),
      short: null,
      tone: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
    };
  if (marker.kind === "unique")
    return {
      icon: KeyRound,
      label: t(language, "model.marker.unique", { index: String(marker.index + 1), fields: marker.fields.join(" + ") }),
      short: `UQ${marker.index + 1}`,
      tone: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    };
  return {
    icon: ListTree,
    label: t(language, "model.marker.index", { index: String(marker.index + 1), fields: marker.fields.join(" + ") }),
    short: `IDX${marker.index + 1}`,
    tone: "border-border bg-muted/60 text-muted-foreground",
  };
}

function ViewDefinition({
  model,
  tab,
  manifestFocus,
  onTabChange,
}: {
  model: DeveloperViewModel;
  tab: ModelTab;
  manifestFocus: string | null;
  onTabChange: (tab: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const query = model.query;
  return (
    <>
      <DefinitionHeader name={model.name} title={resolveLocalizedText(model.title, language)} />
      <DefinitionTabs
        definitionLabel={t(language, "model.queryKind")}
        rawLabel={t(language, "model.rawQuery")}
        rawValue={query}
        manifestValue={model.manifest}
        tab={tab}
        manifestFocus={manifestFocus}
        onTabChange={onTabChange}
        data={<ViewDataPreview key={model.name} model={model} />}
      >
        <div className="space-y-5 p-5">
          <CodeBlock value={query.statement} />
          {query.params ? <RawSection label={t(language, "model.params")} value={query.params} /> : null}
        </div>
      </DefinitionTabs>
    </>
  );
}

export function FactGrid({ entries }: { entries: Array<[string, string]> }): React.ReactElement {
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
      {entries.map(([label, value]) => (
        <React.Fragment key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="break-words font-mono text-foreground">{value}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

function DefinitionTabs({
  definitionLabel,
  rawLabel,
  rawValue,
  manifestValue,
  tab,
  manifestFocus,
  onTabChange,
  data,
  children,
}: {
  definitionLabel: string;
  rawLabel: string;
  rawValue: unknown;
  manifestValue: unknown;
  tab: ModelTab;
  manifestFocus: string | null;
  onTabChange: (tab: string) => void;
  data: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  const { language } = usePreferences();
  return (
    <Tabs value={tab} onValueChange={onTabChange} className="gap-0">
      <TabsList variant="line" className="h-10 w-full justify-start rounded-none border-b px-5">
        <TabsTrigger value="definition" className="flex-none px-3">
          {definitionLabel}
        </TabsTrigger>
        <TabsTrigger value="raw" className="flex-none px-3">
          {rawLabel}
        </TabsTrigger>
        <TabsTrigger value="manifest" className="flex-none px-3">
          {t(language, "model.manifest")}
        </TabsTrigger>
        <TabsTrigger value="data" className="flex-none px-3">
          {t(language, "model.liveData")}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="definition">{children}</TabsContent>
      <TabsContent value="raw">
        <CodeTab value={rawValue} label={rawLabel} />
      </TabsContent>
      <TabsContent value="manifest">
        <CodeTab value={manifestValue} label={t(language, "model.compiledManifest")} focus={manifestFocus} />
      </TabsContent>
      <TabsContent value="data">{data}</TabsContent>
    </Tabs>
  );
}

export function CodeTab({
  value,
  label,
  focus,
}: {
  value: unknown;
  label: string;
  focus?: string | null;
}): React.ReactElement {
  const raw = JSON.stringify(value, null, 2) ?? "";
  return (
    <div className="space-y-3 p-5">
      {focus ? (
        <div className="rounded-md border border-primary/40 bg-primary/10 px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{label}</div>
          <code className="mt-1 block break-all text-xs font-medium text-foreground">{focus}</code>
        </div>
      ) : null}
      <div className="relative">
        <JsonCopyButton value={raw} label={label} />
        <CodeBlock value={raw} className="max-h-none pe-12" />
      </div>
    </div>
  );
}

function JsonCopyButton({ value, label }: { value: string; label: string }): React.ReactElement {
  const { language } = usePreferences();
  const [copied, setCopied] = React.useState(false);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }
  return (
    <Button
      type="button"
      variant="secondary"
      size="icon-sm"
      className="absolute end-2 top-2 z-10 shadow-sm"
      onClick={() => void copy()}
      aria-label={`${t(language, "common.copy")} ${label}`}
      aria-pressed={copied}
    >
      {copied ? <Check className="text-[color:var(--success)]" aria-hidden /> : <Copy aria-hidden />}
    </Button>
  );
}

function RawSection({ label, value }: { label: string; value: unknown }): React.ReactElement {
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium">{label}</h3>
      <CodeBlock value={JSON.stringify(value, null, 2) ?? ""} />
    </section>
  );
}

export function CodeBlock({ value, className }: { value: string; className?: string }): React.ReactElement {
  return (
    <pre
      className={cn(
        "max-h-72 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-[11px] leading-5",
        className,
      )}
    >
      <code>{value}</code>
    </pre>
  );
}
