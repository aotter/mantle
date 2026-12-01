import type {
  Manifest,
  ProcedureManifest,
  SchemaManifest,
  TriggerManifest,
  UserFieldManifest,
  ViewManifest,
} from "../model/ManifestGrammar.js";

/** Bucketize already parsed/generated manifests without importing the YAML parser. */
export function partitionManifests(manifests: readonly Manifest[]): {
  schemas: SchemaManifest[];
  views: ViewManifest[];
  procedures: ProcedureManifest[];
  triggers: TriggerManifest[];
  userFields: UserFieldManifest[];
} {
  const schemas: SchemaManifest[] = [];
  const views: ViewManifest[] = [];
  const procedures: ProcedureManifest[] = [];
  const triggers: TriggerManifest[] = [];
  const userFields: UserFieldManifest[] = [];
  for (const manifest of manifests) {
    if (manifest.kind === "Schema") schemas.push(manifest);
    else if (manifest.kind === "View") views.push(manifest);
    else if (manifest.kind === "Procedure") procedures.push(manifest);
    else if (manifest.kind === "Trigger") triggers.push(manifest);
    else userFields.push(manifest);
  }
  return { schemas, views, procedures, triggers, userFields };
}
