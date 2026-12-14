import * as React from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  CalendarClock,
  DatabaseZap,
  Database,
  Eye,
  Info,
  LayoutGrid,
  Workflow,
  X,
  Zap,
} from "lucide-react";
import {
  BaseEdge,
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MiniMap,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
  type ReactFlowInstance,
  useEdgesState,
  useNodesState,
} from "@xyflow/react";

import "@xyflow/react/dist/style.css";

import { t } from "../../app/i18n";
import type { AdminLanguage } from "../../app/preferences";
import { usePreferences } from "../../app/preferences";
import { resolveLocalizedText } from "../../lib/localized-text";
import type {
  DeveloperAudience,
  DeveloperSchemaModel,
  DeveloperTriggerModel,
  DeveloperAtom,
  DeveloperAtomRelation,
  DeveloperConsoleSnapshot,
  DeveloperRelationKind,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@aotter/mantle-ui/kit";
import { PageHeaderActions } from "../../layout/page-header-actions";
import { Tooltip, TooltipContent, TooltipTrigger } from "@aotter/mantle-ui/kit";

import { businessOverview, BusinessStepNode } from "./business-overview";
import { ProcedureLogicPreview } from "./procedure-logic-preview";

export const atomKindTone = {
  Schema: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  View: "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  Procedure: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  Trigger: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
} as const;

const audiences = [
  "public",
  "members",
  "admin",
  "system",
  "api-clients",
] as const satisfies readonly DeveloperAudience[];

export type ManifestGraphEdge = Edge<{ kind: DeveloperRelationKind; label: string; opacity: number }, "manifest">;
type FocusSlice = { nodeIds: Set<string>; relationIds: Set<string> };

export const manifestEdgeTypes = { manifest: ManifestEdge, wire: WireEdge } satisfies EdgeTypes;
const nodeTypes = { atom: AtomNode, column: ColumnNode, businessStep: BusinessStepNode } satisfies NodeTypes;
export const graphCanvasClassName =
  "bg-background [--graph-inactive-filter:none] [--graph-inactive-opacity:0.16] dark:[--graph-inactive-filter:brightness(0.42)_saturate(0.2)] dark:[--graph-inactive-opacity:1]";

export function GraphControls({ onRelayout }: { onRelayout: () => void }): React.ReactElement {
  const { language } = usePreferences();
  return (
    <Controls
      className="overflow-hidden rounded-lg border bg-background/95 shadow-md"
      showInteractive={false}
      fitViewOptions={{ padding: 0.08, duration: 240 }}
    >
      <ControlButton
        onClick={onRelayout}
        title={t(language, "developer.graph.relayout")}
        aria-label={t(language, "developer.graph.relayout")}
      >
        <LayoutGrid aria-hidden />
      </ControlButton>
    </Controls>
  );
}

export function relationLabel(language: AdminLanguage, kind: DeveloperRelationKind, pointer?: string): string {
  if (pointer === "/spec/insert/schema") return t(language, "developer.graph.insert");
  if (kind === "translation-parent") return t(language, "developer.graph.relation.translationParent");
  if (kind === "schema-reference") return t(language, "developer.graph.relation.schemaReference");
  if (kind === "view-source") return t(language, "developer.graph.relation.viewSource");
  if (kind === "authorization-guard") return t(language, "developer.graph.relation.guard");
  if (kind === "procedure-schema") return t(language, "developer.graph.relation.procedureSchema");
  if (kind === "trigger-target") return t(language, "developer.graph.relation.triggerTarget");
  return t(language, "developer.graph.relation.lifecycleSource");
}

export function audienceLabel(language: AdminLanguage, audience: DeveloperAudience | "store-only"): string {
  if (audience === "store-only") return t(language, "developer.graph.audience.storeOnly");
  if (audience === "public") return t(language, "developer.graph.audience.public");
  if (audience === "members") return t(language, "developer.graph.audience.members");
  if (audience === "admin") return t(language, "developer.graph.audience.admin");
  if (audience === "system") return t(language, "developer.graph.audience.system");
  return t(language, "developer.graph.audience.apiClients");
}

export function atomKindLabel(language: AdminLanguage, kind: DeveloperAtom["kind"]): string {
  if (kind === "Schema") return t(language, "developer.graph.kind.schema");
  if (kind === "View") return t(language, "developer.graph.kind.view");
  if (kind === "Procedure") return t(language, "developer.graph.kind.procedure");
  return t(language, "developer.graph.kind.trigger");
}

function audienceDescription(language: AdminLanguage, audience: DeveloperAudience | "store-only"): string {
  if (audience === "store-only") return t(language, "developer.graph.audienceDescription.storeOnly");
  if (audience === "public") return t(language, "developer.graph.audienceDescription.public");
  if (audience === "members") return t(language, "developer.graph.audienceDescription.members");
  if (audience === "admin") return t(language, "developer.graph.audienceDescription.admin");
  if (audience === "system") return t(language, "developer.graph.audienceDescription.system");
  return t(language, "developer.graph.audienceDescription.apiClients");
}

function AudienceBadge({
  language,
  audience,
  prominent = false,
}: {
  language: AdminLanguage;
  audience: DeveloperAudience | "store-only";
  prominent?: boolean;
}): React.ReactElement {
  const label = audienceLabel(language, audience);
  const description = audienceDescription(language, audience);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded border font-semibold uppercase tracking-wider",
        prominent
          ? "border-slate-300 bg-white px-2 py-1 text-sm text-slate-800 shadow-sm dark:border-slate-600 dark:bg-slate-800 dark:text-slate-100"
          : "border-border bg-muted px-1.5 py-0.5 text-[9px] text-muted-foreground",
      )}
    >
      {label}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="nodrag nopan pointer-events-auto inline-flex rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`${label}: ${description}`}
          >
            <Info className={prominent ? "size-3.5" : "size-3"} aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipContent>{description}</TooltipContent>
      </Tooltip>
    </span>
  );
}

export function AtomGraph({
  graph,
  schemas = [],
  selectedAtomId,
  diagramMode,
  onDiagramModeChange,
  onSelect,
  onOpen,
}: {
  graph: DeveloperConsoleSnapshot["graph"];
  schemas?: readonly DeveloperSchemaModel[];
  selectedAtomId: string | null;
  diagramMode: string | null;
  onDiagramModeChange: (mode: "business" | "system") => void;
  onSelect: (id: string | null) => void;
  onOpen: (atom: DeveloperAtom) => void;
}): React.ReactElement {
  const { language, theme } = usePreferences();
  const business = diagramMode === "business"; // system wiring is the default view
  const [showDetails, setShowDetails] = React.useState(Boolean(selectedAtomId));
  const canvasRef = React.useRef<HTMLDivElement>(null);
  const hudRef = React.useRef<HTMLDivElement>(null);

  const layout = React.useMemo(
    () => (business ? businessOverview(graph, schemas, language) : layoutGraph(graph, language, schemas)),
    [graph, language, schemas, business],
  );
  const [canvas, setCanvas] = React.useState<{ width: number; height: number } | null>(null);
  React.useLayoutEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const measure = (): void =>
      setCanvas(current =>
        current?.width === element.clientWidth && current.height === element.clientHeight
          ? current
          : { width: element.clientWidth, height: element.clientHeight },
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // System wiring can be far larger than the canvas: the floor drops below 0.25 only as far as Fit View
  // needs to show the whole layout on the measured canvas (#1666).
  const minZoom = business ? 0.25 : fitZoomFloor(layout.nodes, canvas);
  const [nodes, setNodes, onNodesChange] = useNodesState(layout.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(layout.edges);
  const [flow, setFlow] = React.useState<ReactFlowInstance<Node, Edge> | null>(null);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!showDetails) return;
    const media = window.matchMedia("(max-width: 767px)");
    const previousFocus = document.activeElement as HTMLElement | null;
    const update = (): void => {
      if (canvasRef.current) canvasRef.current.inert = media.matches;
      if (media.matches) hudRef.current?.querySelector<HTMLButtonElement>("[data-inspector-close]")?.focus();
    };
    update();
    media.addEventListener("change", update);
    return () => {
      media.removeEventListener("change", update);
      if (canvasRef.current) canvasRef.current.inert = false;
      if (media.matches && previousFocus?.isConnected) previousFocus.focus();
    };
  }, [showDetails, selectedId]);
  const [trace, setTrace] = React.useState<FocusSlice | null>(null);
  const atomsById = React.useMemo(() => new Map(graph.atoms.map(atom => [atom.id, atom])), [graph.atoms]);
  const selected = selectedId ? (atomsById.get(selectedId) ?? null) : null;
  const traceAtoms = React.useMemo(
    () =>
      trace
        ? traceAtomIds(graph, trace)
            .map(id => atomsById.get(id))
            .filter((atom): atom is DeveloperAtom => Boolean(atom))
        : [],
    [atomsById, graph, trace],
  );

  React.useEffect(() => {
    setNodes(layout.nodes);
    setEdges(layout.edges);
    setSelectedId(null);
    setTrace(null);
    window.requestAnimationFrame(
      () => void flow?.fitView({ padding: 0.08, ...(business && { minZoom: 0.4 }), duration: 240 }),
    );
  }, [layout, setEdges, setNodes]);

  const highlight = (nodeIds: ReadonlySet<string>, relationIds: ReadonlySet<string>): void => {
    setNodes(current =>
      current.map(node => {
        const inactive = atomsById.has(node.id) && !nodeIds.has(node.id);
        return {
          ...node,
          style: {
            ...node.style,
            opacity: inactive ? "var(--graph-inactive-opacity)" : 1,
            filter: inactive ? "var(--graph-inactive-filter)" : "none",
            transition: "filter 180ms ease, opacity 180ms ease",
          },
          zIndex: atomsById.has(node.id) ? (nodeIds.has(node.id) ? 1 : 0) : -1,
        };
      }),
    );
    setEdges(current =>
      current.map(edge => {
        const active = relationIds.has(edge.id);
        return {
          ...edge,
          style: {
            ...edge.style,
            opacity: active ? 1 : 0.08,
            stroke: edge.id.startsWith("RuleEdge:")
              ? edge.style?.stroke
              : active
                ? "var(--foreground)"
                : "var(--muted-foreground)",
            strokeWidth: active ? 2.5 : 1.25,
          },
          data: edge.data ? { ...edge.data, opacity: active ? 1 : 0.08 } : edge.data,
          markerEnd: edge.id.startsWith("RuleEdge:")
            ? edge.markerEnd
            : typeof edge.markerEnd === "object"
              ? { ...edge.markerEnd, color: active ? "var(--foreground)" : "var(--muted-foreground)" }
              : edge.markerEnd,
          zIndex: active ? 1 : 0,
        };
      }),
    );
  };

  const inspect = (id: string, slice = focusSlice(graph, id)): void => {
    setSelectedId(id);
    setTrace(slice);
    setNodes(current => current.map(node => ({ ...node, selected: node.id === id })));
    highlight(slice.nodeIds, slice.relationIds);
  };

  React.useEffect(() => {
    if (!flow || !canvas) return;
    if (business) {
      if (selectedId) {
        const compact = window.innerWidth < 640;
        void flow.fitView({
          nodes: layout.nodes.some(node => node.id === selectedId) ? [{ id: selectedId }] : undefined,
          padding: 0.2,
          minZoom: compact ? 0.5 : 0.7,
          maxZoom: compact ? 1 : 1.2,
          duration: 320,
        });
      }
      return;
    }
    if (!selectedId || !trace) {
      void flow.fitView({ padding: 0.08, duration: 220 });
      return;
    }
    void flow.fitView({
      nodes: layout.nodes.filter(node => trace.nodeIds.has(node.id)),
      padding: 0.09,
      maxZoom: 1.2,
      duration: 320,
    });
  }, [flow, selectedId, canvas, business, layout, trace]);

  const selectAtom = (id: string, slice = focusSlice(graph, id)): void => {
    setShowDetails(true);
    inspect(id, slice);
    onSelect(id);
  };

  const moveAlongTrace = (id: string): void =>
    selectAtom(id, traceAtoms.length && trace?.nodeIds.has(id) ? trace : focusSlice(graph, id));

  const closeHud = (): void => {
    setShowDetails(false);
    setSelectedId(null);
    setTrace(null);
    setNodes(current =>
      current.map(node => ({
        ...node,
        selected: false,
        style: { ...node.style, opacity: 1, filter: "none" },
        zIndex: atomsById.has(node.id) ? 0 : -1,
      })),
    );
    setEdges(layout.edges);
  };

  const clearSelection = (): void => {
    closeHud();
    onSelect(null);
  };

  React.useEffect(() => {
    if (selectedAtomId && atomsById.has(selectedAtomId)) {
      if (selectedAtomId !== selectedId) {
        inspect(selectedAtomId);
        setShowDetails(true);
      }
      return;
    }
    if (selectedId) closeHud();
  }, [atomsById, layout, selectedAtomId, selectedId]);

  const relayout = (): void => {
    setShowDetails(false);
    setNodes(layout.nodes);
    setEdges(layout.edges);
    setSelectedId(null);
    setTrace(null);
    onSelect(null);
    window.requestAnimationFrame(() => void flow?.fitView({ padding: 0.08, duration: 240 }));
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeaderActions>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              variant="ghost"
              className="min-w-0 max-w-full shrink"
              aria-label={t(language, "developer.wiring.mode")}
            >
              <span className="truncate">
                {t(language, business ? "developer.wiring.mode.business" : "developer.wiring.mode.system")}
              </span>
              <ChevronDown aria-hidden className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup
              value={business ? "business" : "system"}
              onValueChange={value => onDiagramModeChange(value === "business" ? "business" : "system")}
            >
              <DropdownMenuRadioItem value="business">
                {t(language, "developer.wiring.mode.business")}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="system">
                {t(language, "developer.wiring.mode.system")}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </PageHeaderActions>
      {!business && !selected && graph.atoms.length > 0 && (
        <div className="border-b bg-background px-4 py-2 sm:hidden">
          <select
            aria-label={t(language, "developer.graph.pick")}
            className="h-10 w-full truncate rounded-md border bg-card px-3 text-sm"
            value=""
            onChange={event => selectAtom(event.target.value)}
          >
            <option value="" disabled>
              {t(language, "developer.graph.pick")}
            </option>
            {graph.atoms.map(atom => (
              <option key={atom.id} value={atom.id}>
                {atom.transport?.toUpperCase() ?? atomKindLabel(language, atom.kind)} · {atom.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="relative flex min-h-0 flex-1">
        <div ref={canvasRef} className="min-w-0 flex-1">
          <ReactFlow
            className={graphCanvasClassName}
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onInit={setFlow}
            edgeTypes={manifestEdgeTypes}
            nodeTypes={nodeTypes}
            colorMode={theme}
            fitView
            fitViewOptions={{ padding: 0.08, ...(business && { minZoom: 0.65 }) }}
            minZoom={minZoom}
            maxZoom={1.8}
            deleteKeyCode={null}
            nodesConnectable={false}
            nodesDraggable={false}
            onNodeClick={(_, node) => {
              if (atomsById.has(node.id)) moveAlongTrace(node.id);
            }}
            onKeyDownCapture={event => {
              if (event.key !== "Enter" && event.key !== " ") return;
              const node = (event.target as HTMLElement).closest(".react-flow__node[data-id]");
              const id = node?.getAttribute("data-id");
              if (id && atomsById.has(id)) {
                event.preventDefault();
                moveAlongTrace(id);
              }
            }}
            onPaneClick={clearSelection}
          >
            <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--border)" />
            <GraphControls onRelayout={relayout} />
            {business || showDetails || graph.atoms.length < 24 ? null : (
              <MiniMap
                pannable
                zoomable
                position="bottom-right"
                className="!mb-5 !mr-3 hidden overflow-hidden rounded-lg border shadow-md sm:block"
                style={{ width: 160, height: 110 }}
                nodeColor={node =>
                  node.type === "atom"
                    ? wiringKindColor[(node.data as { atom: DeveloperAtom }).atom.kind]
                    : "transparent"
                }
              />
            )}
          </ReactFlow>
        </div>
        {selected && showDetails ? (
          <div
            ref={hudRef}
            onKeyDown={event => {
              if (event.key === "Escape" && hudRef.current?.contains(event.target as HTMLElement)) clearSelection();
            }}
            className="absolute inset-y-0 right-0 z-20 w-[min(24rem,calc(100%-1rem))] border-l bg-background shadow-xl backdrop-blur-xl md:relative md:w-[24rem] md:max-w-[50%] md:shrink-0 md:shadow-none"
          >
            <GraphHud
              key={selected.id}
              atom={selected}
              schemas={schemas}
              graph={graph}
              atomsById={atomsById}
              traceAtoms={traceAtoms}
              onClose={clearSelection}
              onSelect={moveAlongTrace}
              onOpen={onOpen}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function layoutGraph(
  graph: DeveloperConsoleSnapshot["graph"],
  language: AdminLanguage,
  schemas: readonly DeveloperSchemaModel[],
): { nodes: Node[]; edges: Edge[] } {
  const { positions, columns, groups, eventCount, lanes } = layoutColumns(graph);
  const ttl = new Set(schemas.filter(s => s.ttl).map(s => `Schema:${s.name}`));
  const schemaWidth = wiringNode.width + (eventCount ? indent : 0);
  return {
    nodes: [
      ...groups.map(({ label, count, y }) => ({
        id: "Group:" + label,
        type: "column",
        position: { x: 0, y },
        data: { label, count, group: true },
        style: { width: wiringNode.width, height: 24 },
        selectable: false,
        draggable: false,
        focusable: false,
        connectable: false,
        zIndex: -1,
      })),
      ...columns.map(
        ({ kind, x, count }) =>
          ({
            id: `Column:${kind}`,
            type: "column",
            position: { x, y: -56 },
            data: {
              label: t(
                language,
                `developer.wiring.column.${kind.toLowerCase() as "trigger" | "procedure" | "schema" | "view"}`,
              ),
              count,
              eventLabel:
                kind === "Schema" && eventCount ? t(language, "developer.graph.events") + " " + eventCount : undefined,
            },
            style: { width: kind === "Schema" ? schemaWidth : wiringNode.width, height: 32 },
            selectable: false,
            draggable: false,
            connectable: false,
            focusable: false,
            zIndex: -1,
          }) satisfies Node,
      ),
      ...graph.atoms.map(atom => {
        const target = graph.relations.find(
          relation => relation.kind === "trigger-target" && relation.sourceId === atom.id,
        );
        const targetAtom = target ? graph.atoms.find(({ id }) => id === target.targetId) : undefined;
        const targetTitle = targetAtom ? resolveLocalizedText(targetAtom.title, language) || targetAtom.name : null;
        const title =
          resolveLocalizedText(atom.title, language) ||
          (atom.kind === "Trigger" && atom.transport !== "database" && atom.transport !== "schedule"
            ? targetTitle
            : null) ||
          atom.name;
        return {
          id: atom.id,
          type: "atom",
          position: positions.get(atom.id) ?? { x: 0, y: 0 },
          data: {
            atom,
            title,
            language,
            grouped: groups.length > 0 && lane(atom) === "Trigger",
            ttl: ttl.has(atom.id),
          },
          style: {
            width: atom.kind === "Schema" ? schemaWidth : wiringNode.width,
            height: lane(atom) === "Event" ? eventHeight : wiringNode.height,
          },
          ariaLabel: `${atomKindLabel(language, atom.kind)} ${atom.name}`,
        } satisfies Node;
      }),
    ],
    // Edges leave a node on the side that faces the other end: right to left along the columns, left to right for a
    // View reading the Schema column before it, and right to right within one column.
    edges: graph.relations.map(relation => {
      const from = wiringColumn[lanes.get(relation.sourceId) ?? "Trigger"];
      const to = wiringColumn[lanes.get(relation.targetId) ?? "Trigger"];
      const child = relation.kind === "lifecycle-source" && lanes.get(relation.targetId) === "Event";
      const reference =
        relation.kind === "schema-reference" &&
        lanes.get(relation.sourceId) === "Schema" &&
        lanes.get(relation.targetId) === "Schema";
      const reads =
        relation.kind === "view-source" ||
        relation.kind === "schema-reference" ||
        relation.kind === "translation-parent";
      return {
        id: relation.id,
        source: relation.sourceId,
        target: relation.targetId,
        sourceHandle: reference ? "ref" : child ? "child" : from > to ? "l" : "r",
        targetHandle: reference ? "ref" : child || from < to ? "l" : "r",
        type: "wire",
        data: { kind: relation.kind, label: relationLabel(language, relation.kind, relation.pointer), opacity: 1 },
        ariaLabel: `${relationLabel(language, relation.kind, relation.pointer)}: ${relation.sourceId} to ${relation.targetId}`,
        markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: "var(--muted-foreground)" },
        style: {
          opacity: relationOpacity(relation.kind),
          stroke: "var(--muted-foreground)",
          strokeWidth: 1.25,
          ...(reads && { strokeDasharray: "5 4" }),
        },
      } satisfies Edge;
    }),
  };
}

const indent = 32;
const eventHeight = 40;
const wiringNode = { width: 236, height: 50 };
const wiringColumn = { Trigger: 0, Procedure: 1, Schema: 2, Event: 2, View: 3 } as const;
type Lane = keyof typeof wiringColumn;
function lane(atom: DeveloperAtom): Lane {
  return atom.transport === "database" ? "Event" : atom.kind;
}
const wiringKindAccent = {
  Trigger: "bg-rose-500",
  Procedure: "bg-amber-500",
  Schema: "bg-blue-500",
  View: "bg-violet-500",
} as const;
const wiringKindIcon = { Trigger: Zap, Procedure: Workflow, Schema: Database, View: Eye } as const;
const wiringKindColor = { Trigger: "#f43f5e", Procedure: "#f59e0b", Schema: "#3b82f6", View: "#8b5cf6" } as const;

type AtomGraphNode = Node<
  { atom: DeveloperAtom; title: string; language: AdminLanguage; grouped: boolean; ttl: boolean },
  "atom"
>;
type ColumnGraphNode = Node<{ label: string; count: number; group?: boolean; eventLabel?: string }, "column">;

/** One compact card per atom: a kind accent and icon, one line of title, and the one badge that tells entries apart. */
function AtomNode({ data, selected }: NodeProps<AtomGraphNode>): React.ReactElement {
  const { atom, title, language } = data;
  const audience = atom.storeOnly ? "store-only" : atom.audience;
  const Icon =
    atom.transport === "schedule"
      ? CalendarClock
      : atom.transport === "database"
        ? DatabaseZap
        : wiringKindIcon[atom.kind];
  const source = atom.trigger?.source;
  const badge = source?.kind === "database" ? source.events.join(", ").toUpperCase() : atom.transport;
  const handleClass = "!size-1 !min-h-0 !min-w-0 !border-0 !bg-transparent";
  const sides = (["l", "r"] as const).flatMap(side =>
    (["source", "target"] as const).map(type => (
      <Handle
        key={type + side}
        id={side}
        type={type}
        position={side === "l" ? Position.Left : Position.Right}
        isConnectable={false}
        className={handleClass}
      />
    )),
  );
  return (
    <div
      title={`${atomKindLabel(language, atom.kind)} · ${atom.name}`}
      className={cn(
        "flex h-full items-center gap-2 overflow-hidden rounded-lg border bg-card pe-2 text-card-foreground shadow-sm transition-[box-shadow,border-color]",
        selected ? "border-foreground/60 ring-2 ring-ring/40" : "border-border hover:border-foreground/30",
      )}
    >
      {sides}
      {atom.kind === "Schema" &&
        (["source", "target"] as const).map(type => (
          <Handle
            key={type}
            type={type}
            id="ref"
            position={Position.Right}
            style={{ top: "80%" }}
            isConnectable={false}
            className={handleClass}
          />
        ))}
      {atom.kind === "Schema" && (
        <Handle
          type="source"
          position={Position.Bottom}
          id="child"
          style={{ left: 14 }}
          isConnectable={false}
          className={handleClass}
        />
      )}
      <span className={cn("h-full w-1 shrink-0", wiringKindAccent[atom.kind])} aria-hidden />
      <Icon
        className={cn(
          "size-4 shrink-0",
          atom.kind === "Trigger"
            ? "text-rose-500"
            : atom.kind === "Procedure"
              ? "text-amber-600"
              : atom.kind === "Schema"
                ? "text-blue-500"
                : "text-violet-500",
        )}
        aria-hidden
      />
      <span className="min-w-0 flex-1 truncate text-sm font-semibold">
        {title}
        {source?.kind === "schedule" && (
          <span className="block truncate text-[11px] font-medium text-muted-foreground">{source.cron} UTC</span>
        )}
      </span>
      {data.ttl && (
        <span className="rounded bg-muted px-1 py-0.5 text-[10px] font-semibold text-muted-foreground">TTL</span>
      )}
      {badge && !data.grouped && source?.kind !== "schedule" ? (
        <span className="shrink-0 rounded bg-muted px-1 py-px font-mono text-[9px] font-semibold uppercase text-muted-foreground">
          {badge}
        </span>
      ) : null}
      {atom.transport !== "schedule" && atom.transport !== "database" && audience && audience !== "public" ? (
        <span className="shrink-0 text-[9px] font-medium uppercase tracking-wide text-muted-foreground">
          {audienceLabel(language, audience)}
        </span>
      ) : null}
    </div>
  );
}

function ColumnNode({ data }: NodeProps<ColumnGraphNode>): React.ReactElement {
  if (data.group)
    return (
      <div className="pointer-events-none flex h-full items-center gap-2 px-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <span>{data.label}</span>
        <span className="font-mono text-[11px]">{data.count}</span>
        <span className="flex-1 border-b" />
      </div>
    );
  return (
    <div className="pointer-events-none flex h-full items-end justify-between border-b px-1 pb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
      <span>{data.label}</span>
      <span className={data.eventLabel ? "font-mono ms-2" : "font-mono"}>{data.count}</span>
      {data.eventLabel && <span className="ms-auto ps-2">{data.eventLabel}</span>}
    </div>
  );
}

function WireEdge({
  id,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  markerEnd,
  style,
}: EdgeProps<ManifestGraphEdge>): React.ReactElement {
  const [path] =
    sourcePosition === Position.Bottom
      ? [`M ${sourceX} ${sourceY} V ${targetY - 7} q 0 7 7 7 H ${targetX}`]
      : sourcePosition === targetPosition
        ? getSmoothStepPath({
            sourceX,
            sourceY,
            sourcePosition,
            targetX,
            targetY,
            targetPosition,
            // Keep references outside the shorter event-to-target arrows.
            offset: style?.strokeDasharray ? 48 : Math.min(38, 12 + Math.abs(targetY - sourceY) / 8),
            borderRadius: 12,
          })
        : getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  return <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />;
}

export function ManifestEdge({
  id,
  data,
  sourceX,
  sourceY,
  sourcePosition,
  targetX,
  targetY,
  targetPosition,
  markerEnd,
  style,
}: EdgeProps<ManifestGraphEdge>): React.ReactElement {
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} />
      <EdgeLabelRenderer>
        <div
          className="nodrag nopan pointer-events-none absolute z-20 whitespace-nowrap rounded-md border bg-popover px-1.5 py-0.5 text-xs font-semibold text-popover-foreground shadow-sm"
          style={{
            transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            opacity: data?.opacity ?? 1,
            boxShadow: "0 0 0 3px var(--background)",
            transition: "opacity 180ms ease",
          }}
        >
          {data?.label}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

// The usual 0.25 floor, or lower when the layout bounds (atoms are 220x88, audience groups carry their
// size) only fit the canvas below it, with headroom for Fit View's padding.
function fitZoomFloor(nodes: readonly Node[], canvas: { width: number; height: number } | null): number {
  if (!canvas?.width || !canvas.height || !nodes.length) return 0.25;
  const right = Math.max(...nodes.map(({ position, style }) => position.x + Number(style?.width ?? 220)));
  const bottom = Math.max(...nodes.map(({ position, style }) => position.y + Number(style?.height ?? 88)));
  const left = Math.min(...nodes.map(({ position }) => position.x));
  const top = Math.min(...nodes.map(({ position }) => position.y));
  return Math.min(0.25, 0.8 * Math.min(canvas.width / (right - left), canvas.height / (bottom - top)));
}

export function layoutComponents(graph: DeveloperConsoleSnapshot["graph"]): Map<string, { x: number; y: number }> {
  return layoutColumns(graph).positions;
}

// Order by downstream neighbours within each transport. A database trigger belongs to its source Schema.
function layoutColumns(graph: DeveloperConsoleSnapshot["graph"]) {
  const slot = wiringNode.height + 14;
  const eventSlot = eventHeight + 12;
  const kinds = (Object.keys(wiringColumn) as Lane[]).filter(kind => graph.atoms.some(atom => lane(atom) === kind));
  const eventCount = graph.atoms.filter(a => lane(a) === "Event").length;
  const columns = kinds.filter(kind => kind !== "Event");
  const x = (kind: Exclude<Lane, "Event">): number =>
    columns.indexOf(kind) * (wiringNode.width + 74) + (kind === "View" && eventCount ? indent : 0);
  const groups: Array<{ label: string; count: number; y: number }> = [];
  const neighbours = new Map<string, string[]>();
  graph.relations.forEach(({ sourceId, targetId }) => {
    if (sourceId === targetId) return;
    (neighbours.get(sourceId) ?? neighbours.set(sourceId, []).get(sourceId)!).push(targetId);
    (neighbours.get(targetId) ?? neighbours.set(targetId, []).get(targetId)!).push(sourceId);
  });
  const audience = (atom: DeveloperAtom): number =>
    atom.storeOnly ? audiences.length : audiences.indexOf(atom.audience ?? "public");
  const positions = new Map<string, { x: number; y: number }>();
  const kindOf = new Map(graph.atoms.map(atom => [atom.id, lane(atom)]));
  const children = new Map<string, string[]>();
  const targets = new Map<string, string>();
  const sweeps = new Map<string, string>();
  for (const edge of graph.relations) {
    const { sourceId, targetId } = edge;
    if (edge.kind === "lifecycle-source" && kindOf.get(sourceId) === "Schema" && kindOf.get(targetId) === "Event") {
      const list = children.get(sourceId) ?? [];
      list.push(targetId);
      children.set(sourceId, list);
    }
    if (edge.kind !== "trigger-target" || kindOf.get(targetId) !== "Schema") continue;
    if (kindOf.get(sourceId) === "Event") targets.set(sourceId, targetId);
    else if (kindOf.get(sourceId) === "Trigger") sweeps.set(sourceId, targetId);
  }

  // `from` lists neighbour kinds in order of preference: the first kind with a placed neighbour decides the height.
  const place = (kind: Exclude<Lane, "Event">, ...from: Lane[]): void => {
    const wanted = graph.atoms
      .filter(atom => lane(atom) === kind)
      .map(atom => {
        for (const other of from) {
          const ys = (neighbours.get(atom.id) ?? [])
            .filter(id => kindOf.get(id) === other)
            .map(id => positions.get(id)?.y)
            .filter((y): y is number => y !== undefined);
          if (ys.length) return { atom, y: ys.reduce((sum, y) => sum + y, 0) / ys.length };
        }
        return { atom, y: null };
      })
      .sort(
        (a, b) =>
          Number(sweeps.has(a.atom.id)) - Number(sweeps.has(b.atom.id)) ||
          (a.y ?? Infinity) - (b.y ?? Infinity) ||
          audience(a.atom) - audience(b.atom) ||
          a.atom.name.localeCompare(b.atom.name),
      );
    let next = 0;
    if (kind === "Trigger") {
      groups.length = 0;
      const transports = ["http", "mcp", "lifecycle", "schedule"].filter(t =>
        wanted.some(({ atom }) => atom.transport === t),
      );
      if (transports.length > 1 && wanted.every(({ atom }) => atom.transport)) {
        for (const label of transports) {
          const entries = wanted.filter(({ atom }) => atom.transport === label);
          groups.push({ label, count: entries.length, y: next });
          next += 32;
          for (const { atom } of entries) {
            positions.set(atom.id, { x: x(kind), y: next });
            next += slot;
          }
          next += 12;
        }
        return;
      }
    }
    for (const { atom, y } of wanted) {
      const top = Math.max(y ?? next, next);
      positions.set(atom.id, { x: x(kind), y: top });
      next = top + slot;
    }
  };
  place("Trigger");
  place("Procedure", "Trigger");
  place("Schema", "Procedure");
  place("Trigger", "Procedure", "Schema");
  place("Procedure", "Trigger", "Schema");
  place("Schema", "Procedure");

  // Each sweep bypasses the Procedure column. Keep its lane clear even with internal Procedures.
  const sweepRows = new Map<string, number>();
  if (sweeps.size) {
    let floor = 0;
    for (const [id, point] of positions) if (kindOf.get(id) === "Procedure") floor = Math.max(floor, point.y + slot);
    for (const [id, point] of positions) {
      const target = sweeps.get(id);
      if (!target) continue;
      point.y = Math.max(point.y, floor);
      sweepRows.set(target, point.y);
      floor = point.y + slot;
    }
  }

  // Keep each source with its events. Only pull a destination into the block if
  // no Procedure, sweep or event on that destination needs its own row.
  if (eventCount || sweeps.size) {
    const destinations = new Set<string>();
    for (const events of children.values())
      for (const event of events) {
        const target = targets.get(event);
        if (
          target &&
          !children.has(target) &&
          !sweepRows.has(target) &&
          !neighbours.get(target)?.some(n => kindOf.get(n) === "Procedure")
        )
          destinations.add(target);
      }
    const schemas = [...positions.keys()]
      .filter(id => kindOf.get(id) === "Schema" && !destinations.has(id))
      .sort((a, b) => Number(sweepRows.has(a)) - Number(sweepRows.has(b)) || positions.get(a)!.y - positions.get(b)!.y);
    let next = 0;
    for (const id of schemas) {
      const events = children.get(id) ?? [];
      const extra: string[] = [];
      for (const event of events) {
        const target = targets.get(event);
        if (target && destinations.delete(target)) extra.push(target);
      }
      const height = events.length * eventSlot + extra.length * slot;
      const point = positions.get(id)!;
      point.y = Math.max(next, sweepRows.get(id) ?? point.y - height / 2);
      next = point.y + slot;
      for (const event of events) {
        positions.set(event, { x: x("Schema") + indent, y: next });
        next += eventSlot;
      }
      // Reverse order nests the outgoing arrows instead of crossing them.
      for (const target of extra.reverse()) {
        positions.set(target, { x: x("Schema"), y: next });
        next += slot;
      }
      if (events.length) next += 12;
    }
    for (const atom of graph.atoms) {
      if (lane(atom) === "Event" && !positions.has(atom.id)) {
        positions.set(atom.id, { x: x("Schema") + indent, y: next });
        next += eventSlot;
      }
    }
  }
  place("View", "Schema");
  return {
    positions,
    groups,
    lanes: kindOf,
    eventCount,
    columns: columns.map(kind => ({ kind, x: x(kind), count: graph.atoms.filter(atom => lane(atom) === kind).length })),
  };
}

// Only follow declared SQL writes. Custom code and the outcome of WHEN are unknown.
function mayFireEvent(
  procedure: DeveloperAtom | undefined,
  source: Extract<DeveloperTriggerModel["source"], { kind: "database" }>,
): boolean {
  const handler = procedure?.handler;
  if (handler?.kind !== "sql") return false;
  return (
    handler.flow?.some(step => {
      if (step.table?.toLowerCase() !== source.schema.toLowerCase()) return false;
      const operation = step.operation.toLowerCase();
      if (operation !== "update" && source.events.includes(operation)) return true;
      if (!source.events.includes("update")) return false;
      const clauses = step.logic?.children;
      const update = operation === "update" ? clauses : clauses?.find(c => c.kind === "conflict")?.children;
      const set = update?.find(c => c.label === "SET");
      if (operation !== "update" && !set) return false;
      if (!source.of?.length) return true;
      const fields = new Set(set?.children.map(field => field.label.toLowerCase()));
      return source.of.some(key => fields.has(key.toLowerCase()));
    }) ?? false
  );
}

export function focusSlice(graph: DeveloperConsoleSnapshot["graph"], selectedId: string): FocusSlice {
  const nodeIds = new Set([selectedId]);
  const relationIds = new Set<string>();
  const selected = graph.atoms.find(({ id }) => id === selectedId);
  const selectedKind = selected?.kind;
  const add = (relation: DeveloperAtomRelation): void => {
    relationIds.add(relation.id);
    nodeIds.add(relation.sourceId);
    nodeIds.add(relation.targetId);
  };
  const direct = graph.relations.filter(({ sourceId, targetId }) => sourceId === selectedId || targetId === selectedId);

  if (selectedKind === "Trigger") {
    const targets = graph.relations.filter(
      ({ sourceId, kind }) => sourceId === selectedId && kind === "trigger-target",
    );
    targets.forEach(relation => add(relation));
    graph.relations
      .filter(({ targetId, kind }) => targetId === selectedId && kind === "lifecycle-source")
      .forEach(relation => add(relation));
    const procedureIds = new Set(targets.map(({ targetId }) => targetId));
    graph.relations
      .filter(({ sourceId, kind }) => procedureIds.has(sourceId) && kind === "procedure-schema")
      .forEach(relation => add(relation));
  } else if (selectedKind === "Procedure") {
    direct
      .filter(({ kind }) => ["trigger-target", "procedure-schema"].includes(kind))
      .forEach(relation => add(relation));
  } else if (selectedKind === "View") {
    direct.filter(({ kind }) => kind === "view-source").forEach(relation => add(relation));
  } else if (selectedKind === "Schema") {
    direct
      .filter(
        ({ sourceId, kind }) =>
          sourceId === selectedId && ["schema-reference", "translation-parent", "lifecycle-source"].includes(kind),
      )
      .forEach(relation => add(relation));
    const upstream = direct.filter(
      ({ targetId, kind }) =>
        targetId === selectedId && ["procedure-schema", "lifecycle-source", "trigger-target"].includes(kind),
    );
    upstream.forEach(relation => add(relation));
    const procedureIds = new Set(
      upstream.filter(({ sourceId }) => sourceId.startsWith("Procedure:")).map(({ sourceId }) => sourceId),
    );
    graph.relations
      .filter(({ targetId, kind }) => procedureIds.has(targetId) && kind === "trigger-target")
      .forEach(relation => add(relation));
  }

  // A database event can append once. Follow only actual write targets, never schema references.
  if (selectedKind === "Procedure" || selectedKind === "Trigger") {
    const writes = graph.relations.filter(r => relationIds.has(r.id) && r.kind === "procedure-schema");
    const atoms = new Map(graph.atoms.map(a => [a.id, a]));
    const events = new Set<string>();
    for (const edge of graph.relations) {
      if (edge.kind !== "lifecycle-source") continue;
      const source = atoms.get(edge.targetId)?.trigger?.source;
      if (source?.kind !== "database") continue;
      const matches = writes.some(
        write => write.targetId === edge.sourceId && mayFireEvent(atoms.get(write.sourceId), source),
      );
      const sweep =
        selected?.transport === "schedule" &&
        direct.some(r => r.kind === "trigger-target" && r.targetId === edge.sourceId) &&
        source.events.includes("delete");
      if (matches || sweep) {
        add(edge);
        events.add(edge.targetId);
      }
    }
    for (const edge of graph.relations) if (edge.kind === "trigger-target" && events.has(edge.sourceId)) add(edge);
  }
  return { nodeIds, relationIds };
}

// Number steps only for a single directed path. Branches have no implied execution order.
export function traceAtomIds(graph: DeveloperConsoleSnapshot["graph"], slice: FocusSlice): string[] {
  const roots = new Set(slice.nodeIds);
  const next = new Map<string, string>();
  for (const edge of graph.relations) {
    if (!slice.relationIds.has(edge.id)) continue;
    if (next.has(edge.sourceId) || !roots.delete(edge.targetId)) return [];
    next.set(edge.sourceId, edge.targetId);
  }
  if (roots.size !== 1) return [];
  const path: string[] = [];
  for (let id = roots.values().next().value; id !== undefined; id = next.get(id)) path.push(id);
  return path.length === slice.nodeIds.size ? path : [];
}

function relationOpacity(kind: DeveloperRelationKind): number {
  return kind === "translation-parent" || kind === "authorization-guard" ? 0.12 : 0.58;
}

function GraphHud({
  atom,
  schemas,
  graph,
  atomsById,
  traceAtoms,
  onClose,
  onSelect,
  onOpen,
}: {
  atom: DeveloperAtom;
  schemas: readonly DeveloperSchemaModel[];
  graph: DeveloperConsoleSnapshot["graph"];
  atomsById: ReadonlyMap<string, DeveloperAtom>;
  traceAtoms: readonly DeveloperAtom[];
  onClose: () => void;
  onSelect: (id: string) => void;
  onOpen: (atom: DeveloperAtom) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const title = resolveLocalizedText(atom.title, language);
  const audience = atom.storeOnly ? "store-only" : atom.audience;
  const description = resolveLocalizedText(atom.description ?? null, language);
  const outgoing = graph.relations.filter(({ sourceId }) => sourceId === atom.id);
  const incoming = graph.relations.filter(({ targetId }) => targetId === atom.id);
  const modelAtom = atom.kind === "Schema" || atom.kind === "View";
  const OpenIcon = modelAtom ? Database : Workflow;
  const openLabel = t(language, modelAtom ? "developer.graph.openModel" : "developer.graph.openLogic");
  const currentIndex = Math.max(
    0,
    traceAtoms.findIndex(({ id }) => id === atom.id),
  );
  const previous = traceAtoms[currentIndex - 1];
  const next = traceAtoms[currentIndex + 1];
  const facts = hudFacts(language, atom);
  const ttl = atom.kind === "Schema" && schemas.find(s => s.name === atom.name)?.ttl;
  if (ttl)
    facts.push({
      label: "TTL",
      value: ttl.expireAfterSeconds ? `${ttl.field} + ${ttl.expireAfterSeconds}s` : ttl.field,
    });
  const trigger = atom.trigger;
  return (
    <aside
      className="h-full overflow-y-auto bg-background text-card-foreground"
      aria-label={t(language, "developer.graph.details")}
    >
      <header className="sticky top-0 z-10 border-b bg-background p-4 backdrop-blur-xl">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={cn(
                  "inline-flex rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider",
                  atomKindTone[atom.kind],
                )}
              >
                {atomKindLabel(language, atom.kind)}
              </span>
              {atom.transport ? (
                <span className="inline-flex rounded border bg-muted px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {atom.transport}
                </span>
              ) : null}
              {audience ? <AudienceBadge language={language} audience={audience} /> : null}
            </div>
            <h2 className="mt-2 truncate text-sm font-semibold">{title || atom.name}</h2>
            {title && title !== atom.name ? (
              <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">{atom.name}</p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onOpen(atom)}
                  aria-label={openLabel}
                >
                  <OpenIcon aria-hidden />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{openLabel}</TooltipContent>
            </Tooltip>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-inspector-close
              onClick={onClose}
              aria-label={t(language, "common.close")}
            >
              <X aria-hidden />
            </Button>
          </div>
        </div>
        {traceAtoms.length > 1 && (
          <div className="mt-3 flex items-center gap-2 border-t pt-3">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={!previous}
              onClick={() => previous && onSelect(previous.id)}
              aria-label={t(language, "developer.graph.previous")}
            >
              <ChevronUp aria-hidden />
            </Button>
            <span className="min-w-0 flex-1 text-center text-[11px] font-medium text-muted-foreground">
              {t(language, "developer.graph.step", {
                current: String(currentIndex + 1),
                total: String(traceAtoms.length),
              })}
            </span>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={!next}
              onClick={() => next && onSelect(next.id)}
              aria-label={t(language, "developer.graph.next")}
            >
              <ChevronDown aria-hidden />
            </Button>
          </div>
        )}
      </header>
      <div className="space-y-5 p-4">
        {traceAtoms.some(a => a.transport === "database") && (
          <section>
            <h3 className="mb-2 text-xs font-semibold text-muted-foreground">
              {t(language, "developer.graph.possible")}
            </h3>
            <div className="space-y-1">
              {traceAtoms.map(step => (
                <button
                  type="button"
                  key={step.id}
                  onClick={() => onSelect(step.id)}
                  aria-current={atom.id === step.id ? "step" : undefined}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-muted aria-[current=step]:bg-primary/10"
                >
                  <span
                    className={cn(
                      "shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium",
                      atomKindTone[step.kind],
                    )}
                  >
                    {atomKindLabel(language, step.kind)}
                  </span>
                  <span className="truncate font-mono text-xs">{step.name}</span>
                </button>
              ))}
            </div>
          </section>
        )}
        <ProcedureLogicPreview atom={atom} schemas={schemas} />
        <p className="text-sm leading-6 text-popover-foreground">
          {description ||
            (trigger && triggerSummary(language, trigger)) ||
            hudSummary(language, atom, outgoing, incoming, atomsById)}
        </p>
        {atom.handler?.kind === "ref" ? (
          <p className="text-xs text-muted-foreground">{t(language, "developer.unknownEffects")}</p>
        ) : null}
        {facts.length ? (
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border bg-muted/35 p-3">
            {facts.map(({ label, value }) => (
              <div key={label} className="min-w-0 odd:last:col-span-full">
                <dt className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{label}</dt>
                <dd className="mt-1 break-words font-mono text-xs font-semibold">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {incoming.length ? (
          <HudRelationGroup
            title={t(language, "developer.graph.comesFrom")}
            relations={incoming}
            outgoing={false}
            atomsById={atomsById}
            onSelect={onSelect}
          />
        ) : null}
        {outgoing.length ? (
          <HudRelationGroup
            title={t(language, "developer.graph.continuesTo")}
            relations={outgoing}
            outgoing
            atomsById={atomsById}
            onSelect={onSelect}
          />
        ) : null}
        {!outgoing.length && !incoming.length ? (
          <p className="text-sm text-muted-foreground">{t(language, "model.noRelations")}</p>
        ) : null}
      </div>
    </aside>
  );
}

function hudSummary(
  language: AdminLanguage,
  atom: DeveloperAtom,
  outgoing: readonly DeveloperAtomRelation[],
  incoming: readonly DeveloperAtomRelation[],
  atomsById: ReadonlyMap<string, DeveloperAtom>,
): string {
  const target = outgoing[0] ? atomsById.get(outgoing[0].targetId)?.name : null;
  if (atom.kind === "Trigger")
    return t(language, "developer.graph.summary.trigger", {
      audience: audienceLabel(language, atom.audience ?? "public"),
      transport: atom.transport?.toUpperCase() ?? "manifest",
      target: target ?? "—",
    });
  if (atom.kind === "Procedure" && atom.handler?.kind === "sql") return t(language, "developer.sqlProcedure");
  if (atom.kind === "Procedure" && atom.handler?.kind === "ref")
    return t(language, "developer.graph.summary.ref", { ref: atom.handler.ref });
  if (atom.kind === "View")
    return t(language, "developer.graph.summary.view", {
      audience: audienceLabel(language, atom.audience ?? "public"),
      target: target ?? "—",
    });
  return t(language, "developer.graph.summary.schema", {
    incoming: String(incoming.length),
    outgoing: String(outgoing.length),
  });
}

export function triggerSummary(language: AdminLanguage, model: DeveloperTriggerModel) {
  if (model.source.kind === "database")
    return t(language, "developer.graph.databaseSummary", { source: model.source.schema, target: model.target });
  if (model.source.kind === "schedule")
    return t(language, "developer.graph.scheduleSummary", {
      target: model.targetKind === "schema" ? model.target + ".sweepExpired" : model.target,
    });
}

export function triggerDetails(language: AdminLanguage, model: DeveloperTriggerModel): Array<[string, string]> {
  const source = model.source;
  if (source.kind === "schedule") return [[t(language, "developer.cronUtc"), source.cron]];
  if (source.kind !== "database") return [];
  const facts: Array<[string, string]> = [
    [t(language, "developer.graph.fact.schema"), source.schema],
    [t(language, "logic.hooks"), source.events.join(", ")],
  ];
  if (source.of?.length) facts.push([t(language, "developer.graph.watched"), source.of.join(", ")]);
  const manifest = model.manifest;
  if (manifest && typeof manifest === "object" && "when" in manifest && typeof manifest.when === "string")
    facts.push([t(language, "developer.graph.condition"), manifest.when]);
  return facts;
}

function hudFacts(language: AdminLanguage, atom: DeveloperAtom): Array<{ label: string; value: string }> {
  const facts: Array<{ label: string; value: string }> = [];
  if (atom.trigger) for (const [label, value] of triggerDetails(language, atom.trigger)) facts.push({ label, value });
  else if (atom.transport)
    facts.push({ label: t(language, "developer.graph.fact.transport"), value: atom.transport.toUpperCase() });
  if (atom.handler?.kind === "ref")
    facts.push({ label: t(language, "developer.graph.fact.handler"), value: atom.handler.ref });
  if (atom.handler?.kind === "sql") facts.push({ label: t(language, "developer.graph.fact.handler"), value: "SQL" });
  return facts;
}

function HudRelationGroup({
  title,
  relations,
  outgoing,
  atomsById,
  onSelect,
}: {
  title: string;
  relations: readonly DeveloperAtomRelation[];
  outgoing: boolean;
  atomsById: ReadonlyMap<string, DeveloperAtom>;
  onSelect: (id: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const DirectionIcon = outgoing ? ArrowDownRight : ArrowUpRight;
  return (
    <section>
      <h3 className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{title}</h3>
      <div className="space-y-2">
        {relations.map(relation => {
          const related = atomsById.get(outgoing ? relation.targetId : relation.sourceId);
          return related ? (
            <div key={relation.id} className="rounded-lg border bg-white p-3 text-card-foreground dark:bg-[#0a1124]">
              <button
                type="button"
                className="flex w-full min-w-0 items-center gap-2 text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelect(related.id)}
              >
                <DirectionIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="text-xs font-medium">{relationLabel(language, relation.kind, relation.pointer)}</span>
                <span className="ms-auto min-w-0 truncate font-mono text-xs font-semibold">{related.name}</span>
              </button>
              <details className="mt-2 border-t pt-2">
                <summary className="cursor-pointer text-[10px] font-medium text-muted-foreground">
                  {t(language, "developer.graph.manifestSource")}
                </summary>
                <code className="mt-2 block break-all rounded bg-muted p-2 text-[10px] text-muted-foreground">
                  {relation.sourceId.replace(":", "/")}
                  {relation.pointer} = {JSON.stringify(relation.value)}
                </code>
              </details>
            </div>
          ) : null;
        })}
      </div>
    </section>
  );
}
