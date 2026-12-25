import type { Diagnostic, SourceLocation } from "../../kernel/diagnostic.js";
import { isDbTriggerSpec, isScheduleTriggerSpec } from "../model/ManifestGrammar.js";
import { resolveTtlSweepSchema } from "./TriggerGraphChecks.js";
import type { ManifestFilePaths } from "./ManifestPathDiagnoser.js";
import {
  sourceLocationAt,
  type ParsedManifest,
  type ParsedManifestEntry,
  type ParsedManifestSet,
  type ParseResult,
} from "./ManifestParser.js";
import { validateManifestGraph } from "./ManifestGraphValidator.js";

type ParsedSchema = Extract<ParsedManifest, { kind: "Schema" }>;
type ParsedView = Extract<ParsedManifest, { kind: "View" }>;
type ParsedProcedure = Extract<ParsedManifest, { kind: "Procedure" }>;
type ParsedTrigger = Extract<ParsedManifest, { kind: "Trigger" }>;
type ParsedUserField = Extract<ParsedManifest, { kind: "UserField" }>;

export interface ResolvedManifestReference<M extends ParsedManifest> {
  readonly manifest: M;
  readonly source: SourceLocation;
}

export interface LinkedSchema extends ResolvedManifestReference<ParsedSchema> {
  readonly translationParent?: ResolvedManifestReference<ParsedSchema>;
}

export type LinkedView = ResolvedManifestReference<ParsedView>;

export interface LinkedProcedure extends ResolvedManifestReference<ParsedProcedure> {
  readonly collectionActionSchema?: ResolvedManifestReference<ParsedSchema>;
}

export interface LinkedTrigger extends ResolvedManifestReference<ParsedTrigger> {
  /** The Procedure it invokes, the public View a GET Trigger reads (ADR-0047), or the target Schema a database-event Trigger inserts into (ADR-0048). */
  readonly target:
    | ResolvedManifestReference<ParsedProcedure>
    | ResolvedManifestReference<ParsedView>
    | ResolvedManifestReference<ParsedSchema>;
  /** Source Schema for a database-event Trigger (ADR-0048). */
  readonly sourceSchema?: ResolvedManifestReference<ParsedSchema>;
}

declare const linkedManifestSetBrand: unique symbol;

export interface LinkedManifestSet {
  readonly schemas: readonly LinkedSchema[];
  readonly views: readonly LinkedView[];
  readonly procedures: readonly LinkedProcedure[];
  readonly triggers: readonly LinkedTrigger[];
  readonly userFields: readonly ResolvedManifestReference<ParsedUserField>[];
  readonly [linkedManifestSetBrand]: true;
}

export type LinkResult<T> = ParseResult<T>;

/** Pure cross-manifest resolution. A failed graph never exposes a linked value. */
export function linkManifestSet(parsed: ParsedManifestSet, admin = false): LinkResult<LinkedManifestSet> {
  const manifests = parsed.entries.map(entry => entry.manifest);
  const filePaths = sourceFilePaths(parsed.entries);
  const graph = validateManifestGraph(manifests, filePaths, admin);
  const diagnostics = graph.diagnostics.map(diagnostic => attachSource(diagnostic, parsed.entries));
  if (diagnostics.some(diagnostic => diagnostic.severity === "error")) {
    return { ok: false, diagnostics };
  }

  const entriesByManifest = new Map(parsed.entries.map(entry => [entry.manifest, entry]));
  const schemasByName = new Map(graph.schemas.map(manifest => [manifest.metadata.name, manifest]));
  const proceduresByName = new Map(graph.procedures.map(manifest => [manifest.metadata.name, manifest]));
  const viewsByName = new Map(graph.views.map(manifest => [manifest.metadata.name, manifest]));
  const resolve = <M extends ParsedManifest>(manifest: M): ResolvedManifestReference<M> => {
    const entry = entriesByManifest.get(manifest);
    if (!entry) throw new Error(`linked manifest '${manifest.kind}/${manifest.metadata.name}' lost its source`);
    return Object.freeze({ manifest, source: entry.source });
  };
  const resolveSchema = (name: string): ResolvedManifestReference<ParsedSchema> =>
    resolve(schemasByName.get(name) as ParsedSchema);
  const resolveProcedure = (name: string): ResolvedManifestReference<ParsedProcedure> =>
    resolve(proceduresByName.get(name) as ParsedProcedure);
  const resolveView = (name: string): ResolvedManifestReference<ParsedView> =>
    resolve(viewsByName.get(name) as ParsedView);

  const schemas = graph.schemas.map(manifest =>
    Object.freeze({
      ...resolve(manifest as ParsedSchema),
      ...(manifest.spec.translates ? { translationParent: resolveSchema(manifest.spec.translates.parent) } : {}),
    }),
  );
  const views = graph.views.map(manifest => Object.freeze(resolve(manifest as ParsedView)));
  const procedures = graph.procedures.map(manifest =>
    Object.freeze({
      ...resolve(manifest as ParsedProcedure),
      ...(typeof manifest.spec.uiSchema?.["collectionAction"] === "string"
        ? { collectionActionSchema: resolveSchema(manifest.spec.uiSchema["collectionAction"] as string) }
        : {}),
    }),
  );
  const triggers = graph.triggers.map(manifest => {
    const spec = manifest.spec;
    return Object.freeze({
      ...resolve(manifest as ParsedTrigger),
      ...(isDbTriggerSpec(spec)
        ? {
            sourceSchema: resolveSchema(spec.on.schema),
            target: resolveSchema(spec.insert.schema),
          }
        : isScheduleTriggerSpec(spec)
          ? {
              target: (() => {
                const ttlSchema = resolveTtlSweepSchema(spec.target.procedure, schemasByName);
                return ttlSchema ? resolveSchema(ttlSchema.metadata.name) : resolveProcedure(spec.target.procedure);
              })(),
            }
          : {
              target: "view" in spec.target ? resolveView(spec.target.view) : resolveProcedure(spec.target.procedure),
            }),
    });
  });

  return {
    ok: true,
    value: Object.freeze({
      schemas: Object.freeze(schemas),
      views: Object.freeze(views),
      procedures: Object.freeze(procedures),
      triggers: Object.freeze(triggers),
      userFields: Object.freeze(graph.userFields.map(manifest => resolve(manifest as ParsedUserField))),
    }) as LinkedManifestSet,
    diagnostics,
  };
}

function sourceFilePaths(entries: readonly ParsedManifestEntry[]): ManifestFilePaths {
  const paths = new Map<string, Array<{ file: string; docIndex: number }>>();
  for (const entry of entries) {
    const key = `${entry.manifest.kind}/${entry.manifest.metadata.name}`;
    const location = {
      file: entry.source.sourceId,
      docIndex: entry.source.documentIndex,
    };
    const list = paths.get(key);
    if (list) list.push(location);
    else paths.set(key, [location]);
  }
  return paths;
}

function attachSource(diagnostic: Diagnostic, entries: readonly ParsedManifestEntry[]): Diagnostic {
  const matches = entries
    .map(entry => ({
      entry,
      prefix: `${entry.source.sourceId}#/${entry.source.documentIndex}`,
    }))
    .filter(({ prefix }) => diagnostic.path.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  const match = matches[0];
  if (!match) return diagnostic;
  const path = diagnostic.path.slice(match.prefix.length) || "/";
  return { ...diagnostic, path, source: sourceLocationAt(match.entry, path) };
}
