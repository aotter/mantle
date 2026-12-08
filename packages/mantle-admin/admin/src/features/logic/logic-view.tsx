import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Link2, Search } from "lucide-react";

import { t } from "../../app/i18n";
import { usePreferences } from "../../app/preferences";
import { useAdminLocation, useAdminRouter } from "../../app/router";
import { resolveLocalizedText } from "../../lib/localized-text";
import { developerConsoleQueryOptions } from "../../lib/queries";
import type {
  DeveloperAtom,
  DeveloperAudience,
  DeveloperConsoleSnapshot,
  DeveloperProcedureModel,
  DeveloperTriggerSource,
  DeveloperTriggerModel,
  JsonSchema,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import { ErrorBox } from "../../ui/page";
import { Badge } from "@aotter/mantle-ui/kit";
import { SidebarContent, SidebarHeader, SidebarInput } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@aotter/mantle-ui/kit";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@aotter/mantle-ui/kit";
import { atomKindLabel, atomKindTone, audienceLabel, focusSlice, traceAtomIds } from "./atom-graph";
import { CodeBlock, CodeTab, FactGrid, flattenSchemaFields } from "./data-model-view";
import { DeveloperExplorer } from "./developer-explorer";
import { developerDetailHref, developerSelectionHref } from "./developer-route";
import { ProcedureFlow } from "./procedure-flow";

type LogicItem =
  | { kind: "Trigger"; id: string; model: DeveloperTriggerModel }
  | { kind: "Procedure"; id: string; model: DeveloperProcedureModel };

type LogicTab = "overview" | "contract" | "manifest";

const triggerAudiences = [
  "public",
  "members",
  "admin",
  "api-clients",
  "system",
] as const satisfies readonly DeveloperAudience[];

export function LogicView(): React.ReactElement {
  const { language } = usePreferences();
  const location = useAdminLocation();
  const { navigate } = useAdminRouter();
  const [search, setSearch] = React.useState("");
  const snapshot = useQuery(developerConsoleQueryOptions());
  const params = new URLSearchParams(location.search);
  const requestedId = params.get("selected");
  const kind =
    location.pathname.endsWith("/procedures") ||
    (location.pathname === "/admin/dev/logic" && requestedId?.startsWith("Procedure:"))
      ? "Procedure"
      : "Trigger";
  const route = kind === "Procedure" ? "/admin/dev/logic/procedures" : "/admin/dev/logic/triggers";
  const items: LogicItem[] = snapshot.data
    ? kind === "Procedure"
      ? snapshot.data.logic.procedures.map(model => ({ kind, id: `Procedure:${model.name}`, model }))
      : snapshot.data.logic.triggers.map(model => ({ kind, id: `Trigger:${model.name}`, model }))
    : [];
  const selected = items.find(({ id }) => id === requestedId) ?? items[0] ?? null;
  const requestedTab = params.get("tab");
  const tab: LogicTab = requestedTab === "contract" || requestedTab === "manifest" ? requestedTab : "overview";
  const manifestFocus = tab === "manifest" ? params.get("pointer") : null;
  const query = search.trim().toLowerCase();
  const visibleItems = query
    ? items.filter(item =>
        `${item.kind} ${item.model.name} ${item.kind === "Procedure" ? (resolveLocalizedText(item.model.title, language) ?? "") : `${audienceLabel(language, item.model.audience)} ${triggerChannel(item.model.source)}`}`
          .toLowerCase()
          .includes(query),
      )
    : items;

  if (snapshot.isError)
    return (
      <div className="p-6">
        <ErrorBox error={snapshot.error} />
      </div>
    );
  if (snapshot.isLoading) return <Skeleton className="h-full w-full rounded-none" />;
  if (!snapshot.data || !selected) return <></>;

  const selectTab = (next: string): void => {
    if (next !== "overview" && next !== "contract" && next !== "manifest") return;
    navigate(developerSelectionHref(route, selected.id, next === "overview" ? undefined : { tab: next }));
  };

  return (
    <DeveloperExplorer
      label={t(language, "logic.title")}
      sidebarLabel={t(language, "logic.objects")}
      sidebar={
        <LogicSidebar
          items={visibleItems}
          selectedId={selected.id}
          search={search}
          onSearch={setSearch}
          onSelect={id => navigate(developerSelectionHref(route, id))}
        />
      }
      selectedId={selected.id}
      graph={snapshot.data.graph}
    >
      <LogicDefinition
        item={selected}
        snapshot={snapshot.data}
        tab={tab}
        manifestFocus={manifestFocus}
        onTabChange={selectTab}
        onNavigate={id => navigate(developerDetailHref(id))}
      />
    </DeveloperExplorer>
  );
}

function LogicSidebar({
  items,
  selectedId,
  search,
  onSearch,
  onSelect,
}: {
  items: LogicItem[];
  selectedId: string;
  search: string;
  onSearch: (value: string) => void;
  onSelect: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  return (
    <aside
      className="flex h-full min-h-0 flex-col border-e bg-sidebar text-sidebar-foreground"
      aria-label={t(language, "logic.objects")}
    >
      <SidebarHeader className="border-b border-sidebar-border">
        <label className="relative">
          <Search
            className="pointer-events-none absolute start-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <span className="sr-only">{t(language, "logic.search")}</span>
          <SidebarInput
            value={search}
            onChange={event => onSearch(event.currentTarget.value)}
            placeholder={t(language, "logic.search")}
            className="ps-8"
          />
        </label>
      </SidebarHeader>
      <SidebarContent className="gap-0 p-2">
        {items[0]?.kind === "Trigger" ? (
          <TriggerList
            items={items as Array<Extract<LogicItem, { kind: "Trigger" }>>}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        ) : (
          items.map(item => (
            <LogicItemButton key={item.id} item={item} selected={item.id === selectedId} onSelect={onSelect} />
          ))
        )}
      </SidebarContent>
    </aside>
  );
}

function TriggerList({
  items,
  selectedId,
  onSelect,
}: {
  items: Array<Extract<LogicItem, { kind: "Trigger" }>>;
  selectedId: string;
  onSelect: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  return (
    <>
      {triggerAudiences.map(audience => {
        const group = items.filter(item => item.model.audience === audience);
        return group.length ? (
          <section key={audience} className="mb-2" aria-label={audienceLabel(language, audience)}>
            <div className="flex h-6 items-center gap-2 px-2 text-[10px] font-semibold uppercase tracking-wider text-sidebar-foreground/60">
              <span className="flex-1">{audienceLabel(language, audience)}</span>
              <span className="font-mono">{group.length}</span>
            </div>
            {group.map(item => (
              <LogicItemButton key={item.id} item={item} selected={item.id === selectedId} onSelect={onSelect} />
            ))}
          </section>
        ) : null;
      })}
    </>
  );
}

function LogicItemButton({
  item,
  selected,
  onSelect,
}: {
  item: LogicItem;
  selected: boolean;
  onSelect: (id: string) => void;
}): React.ReactElement {
  const channel = item.kind === "Trigger" ? triggerChannel(item.model.source) : item.model.handler.kind;
  return (
    <button
      type="button"
      onClick={() => onSelect(item.id)}
      aria-pressed={selected}
      className={cn(
        "mt-1 flex h-8 w-full items-center gap-2 rounded-md px-2 text-start hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
        selected && "bg-sidebar-accent font-medium text-sidebar-accent-foreground",
      )}
    >
      <span className="min-w-0 flex-1 truncate font-mono text-xs">{item.model.name}</span>
      <span className="shrink-0 rounded border border-sidebar-border bg-sidebar-accent/50 px-1 py-0.5 font-mono text-[8px] font-medium uppercase text-sidebar-foreground/70">
        {channel}
      </span>
    </button>
  );
}

function LogicDefinition({
  item,
  snapshot,
  tab,
  manifestFocus,
  onTabChange,
  onNavigate,
}: {
  item: LogicItem;
  snapshot: DeveloperConsoleSnapshot;
  tab: LogicTab;
  manifestFocus: string | null;
  onTabChange: (tab: string) => void;
  onNavigate: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const procedure =
    item.kind === "Procedure"
      ? item.model
      : item.model.targetKind === "view" || item.model.targetKind === "schema"
        ? null
        : (snapshot.logic.procedures.find(({ name }) => name === item.model.target) ?? null);
  const title = item.kind === "Procedure" ? resolveLocalizedText(item.model.title, language) : null;
  const description = item.kind === "Procedure" ? resolveLocalizedText(item.model.description, language) : null;
  const atom = snapshot.graph.atoms.find(({ id }) => id === item.id);
  const summary =
    description ||
    (item.kind === "Trigger"
      ? t(language, "developer.graph.summary.trigger", {
          audience: audienceLabel(language, item.model.audience),
          transport: triggerChannel(item.model.source),
          target: item.model.target,
        })
      : item.model.handler.kind === "sql"
        ? t(language, "developer.sqlProcedure")
        : t(language, "developer.graph.summary.ref", { ref: item.model.handler.ref }));
  return (
    <>
      <div className="flex min-h-14 items-center gap-3 border-b px-5 py-3 pe-32">
        <span
          className={cn(
            "inline-flex rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider",
            atomKindTone[item.kind],
          )}
        >
          {atomKindLabel(language, item.kind)}
        </span>
        {item.kind === "Trigger" ? (
          <>
            <Badge variant="outline" className="text-[9px] uppercase">
              {audienceLabel(language, item.model.audience)}
            </Badge>
            <Badge variant="secondary" className="font-mono text-[9px]">
              {triggerChannel(item.model.source)}
            </Badge>
          </>
        ) : null}
        <h1 className="min-w-0 truncate font-mono text-sm font-semibold">{item.model.name}</h1>
        {title && title !== item.model.name ? (
          <span className="truncate text-sm text-muted-foreground">{title}</span>
        ) : null}
      </div>
      <Tabs value={tab} onValueChange={onTabChange} className="gap-0">
        <TabsList variant="line" className="h-10 w-full justify-start rounded-none border-b px-5">
          <TabsTrigger value="overview" className="flex-none px-3">
            {t(language, "logic.overview")}
          </TabsTrigger>
          <TabsTrigger value="contract" className="flex-none px-3">
            {t(language, "logic.contract")}
          </TabsTrigger>
          <TabsTrigger value="manifest" className="flex-none px-3">
            {t(language, "model.manifest")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="overview" className="space-y-6 p-5">
          <p className="max-w-3xl text-sm leading-6 text-muted-foreground">{summary}</p>
          {item.kind === "Procedure" && item.model.handler.kind === "ref" ? (
            <p className="text-sm text-muted-foreground">{t(language, "developer.unknownEffects")}</p>
          ) : null}
          {item.kind === "Procedure" && item.model.handler.kind === "sql" && item.model.handler.flow && atom ? (
            <ProcedureFlow
              key={item.id}
              atom={atom}
              schemas={snapshot.dataModel.schemas}
              statements={item.model.handler.flow}
              hooks={item.model.handler.hooks}
              authorization={item.model.authorization}
              guard={item.model.guard}
            />
          ) : null}
          {item.kind === "Procedure" && item.model.handler.kind === "sql" ? (
            <CodeBlock value={item.model.handler.statement} />
          ) : null}
          {atom ? <ExecutionStrip selectedId={item.id} graph={snapshot.graph} onNavigate={onNavigate} /> : null}
          <section className="space-y-3">
            <h2 className="text-sm font-medium">{t(language, "logic.configuration")}</h2>
            <FactGrid
              entries={
                item.kind === "Trigger" ? triggerFacts(language, item.model) : procedureFacts(language, item.model)
              }
            />
          </section>
          {procedure ? <Authorization predicates={procedure.authorization} guard={procedure.guard} /> : null}
        </TabsContent>
        <TabsContent value="contract" className="space-y-7 p-5">
          {item.kind === "Trigger" && procedure ? (
            <p className="text-sm text-muted-foreground">
              {t(language, "logic.contractFrom", { target: procedure.name })}
            </p>
          ) : null}
          {procedure ? (
            <>
              <ContractTable title={t(language, "logic.input")} schema={procedure.input} onNavigate={onNavigate} />
              <ContractTable title={t(language, "logic.output")} schema={procedure.output} onNavigate={onNavigate} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t(language, "logic.noContract")}</p>
          )}
        </TabsContent>
        <TabsContent value="manifest">
          <CodeTab value={item.model.manifest} label={t(language, "model.compiledManifest")} focus={manifestFocus} />
        </TabsContent>
      </Tabs>
    </>
  );
}

function ExecutionStrip({
  selectedId,
  graph,
  onNavigate,
}: {
  selectedId: string;
  graph: DeveloperConsoleSnapshot["graph"];
  onNavigate: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const slice = focusSlice(graph, selectedId);
  const atoms = new Map(graph.atoms.map(atom => [atom.id, atom]));
  const trace = traceAtomIds(graph, slice.nodeIds, slice.startId)
    .map(id => atoms.get(id))
    .filter((atom): atom is DeveloperAtom => Boolean(atom));
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium">{t(language, "logic.execution")}</h2>
      <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-muted/20 p-3">
        {trace.map((atom, index) => (
          <React.Fragment key={atom.id}>
            {index ? <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden /> : null}
            <button
              type="button"
              onClick={() => onNavigate(atom.id)}
              className={cn(
                "min-w-0 max-w-52 rounded-lg border bg-card px-3 py-2 text-start shadow-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                atom.id === selectedId && "ring-2 ring-primary/50",
              )}
            >
              <span
                className={cn(
                  "inline-flex rounded border px-1 py-0.5 text-[8px] font-semibold uppercase tracking-wider",
                  atomKindTone[atom.kind],
                )}
              >
                {atomKindLabel(language, atom.kind)}
              </span>
              <span className="mt-1 block truncate font-mono text-xs font-semibold">{atom.name}</span>
            </button>
          </React.Fragment>
        ))}
      </div>
    </section>
  );
}

function Authorization({ predicates, guard }: { predicates: unknown[]; guard: string | null }): React.ReactElement {
  const { language } = usePreferences();
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium">{t(language, "logic.authorization")}</h2>
      <div className="rounded-lg border bg-card p-3">
        {predicates.length ? (
          <div className="flex flex-wrap gap-2">
            {predicates.map((predicate, index) => (
              <Badge key={index} variant="secondary" className="font-mono text-[10px]">
                {formatPredicate(predicate)}
              </Badge>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">{t(language, "logic.noAuthorization")}</p>
        )}
        {guard ? (
          <p className="mt-3 text-xs text-muted-foreground">
            {t(language, "logic.guard")}: <code className="text-foreground">{guard}</code>
          </p>
        ) : null}
      </div>
    </section>
  );
}

function ContractTable({
  title,
  schema,
  onNavigate,
}: {
  title: string;
  schema: JsonSchema;
  onNavigate: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const fields = flattenSchemaFields(schema);
  return (
    <section>
      <h2 className="mb-3 text-sm font-medium">{title}</h2>
      <div className="overflow-hidden rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t(language, "model.path")}</TableHead>
              <TableHead>{t(language, "model.type")}</TableHead>
              <TableHead>{t(language, "model.required")}</TableHead>
              <TableHead>{t(language, "model.constraints")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {fields.map(field => (
              <TableRow key={field.path}>
                <TableCell>
                  <span className="font-mono text-xs">{field.path}</span>
                  {field.reference ? (
                    <button
                      type="button"
                      className="ms-2 inline-flex rounded p-0.5 text-violet-600 hover:bg-violet-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:text-violet-300"
                      onClick={() => onNavigate(`Schema:${field.reference}`)}
                      aria-label={t(language, "model.marker.reference", { target: field.reference })}
                    >
                      <Link2 className="size-3.5" aria-hidden />
                    </button>
                  ) : null}
                </TableCell>
                <TableCell>
                  <Badge variant="secondary" className="font-mono text-[10px]">
                    {field.type}
                  </Badge>
                </TableCell>
                <TableCell>{field.required ? t(language, "common.yes") : "—"}</TableCell>
                <TableCell className="max-w-md whitespace-normal text-xs text-muted-foreground">
                  {field.constraints.length ? field.constraints.join(" · ") : "—"}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {!fields.length ? <p className="p-4 text-sm text-muted-foreground">{t(language, "model.noFields")}</p> : null}
      </div>
    </section>
  );
}

function triggerFacts(
  language: ReturnType<typeof usePreferences>["language"],
  model: DeveloperTriggerModel,
): Array<[string, string]> {
  const base: Array<[string, string]> = [
    [t(language, "logic.target"), model.target],
    [t(language, "developer.graph.fact.audience"), audienceLabel(language, model.audience)],
    [t(language, "developer.graph.fact.transport"), triggerChannel(model.source)],
  ];
  if (model.source.kind === "http")
    return [
      ...base,
      [t(language, "logic.method"), model.source.method],
      [t(language, "model.path"), model.source.path],
    ];
  if (model.source.kind === "mcp") return [...base, [t(language, "logic.surface"), model.source.surface]];
  if (model.source.kind === "schedule")
    return [
      ...base,
      [t(language, "developer.operations.cronUtc"), model.source.cron],
      [
        t(language, "developer.operations.activation"),
        t(language, model.source.enabled === false ? "developer.operations.disabled" : "developer.operations.enabled"),
      ],
    ];
  if (model.source.kind === "database")
    return [
      ...base,
      [t(language, "developer.graph.fact.schema"), model.source.schema],
      [t(language, "logic.hooks"), model.source.events.join(", ")],
    ];
  return [
    ...base,
    [t(language, "developer.graph.fact.schema"), model.source.schema],
    [t(language, "logic.hooks"), model.source.on.join(", ")],
  ];
}

export function triggerChannel(source: DeveloperTriggerSource): "MCP" | "HTTP" | "SYSTEM" | "SCHEDULE" | "DATABASE" {
  return source.kind === "schedule"
    ? "SCHEDULE"
    : source.kind === "database"
      ? "DATABASE"
      : source.kind === "lifecycle"
        ? "SYSTEM"
        : source.kind === "mcp"
          ? "MCP"
          : "HTTP";
}

function procedureFacts(
  language: ReturnType<typeof usePreferences>["language"],
  model: DeveloperProcedureModel,
): Array<[string, string]> {
  const base: Array<[string, string]> = [
    [t(language, "developer.graph.fact.audience"), audienceLabel(language, model.audience)],
    [t(language, "developer.graph.fact.handler"), model.handler.kind === "sql" ? "SQL" : model.handler.ref],
  ];
  return base;
}

function formatPredicate(predicate: unknown): string {
  return typeof predicate === "string" ? predicate : JSON.stringify(predicate);
}
