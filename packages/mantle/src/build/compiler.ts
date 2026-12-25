/** Deployment compiler leaves. Optional request surfaces are never constructed. */
export { compilePlan, tableOutputs, viewOutputs, jsonOutputs } from "./spec/infrastructure/sql/compilePlan.js";
export { refChecks, userScopeTerm } from "./spec/domain/service/SqlRowPolicy.js";
export { BUILT_IN_NAV_GROUPS } from "./spec/domain/model/AdminNav.js";
export {
  enumOptions,
  parseNumeric,
  NATIVE_NOT_NULL,
  NATIVE_COLUMNS,
  notNullColumns,
  protectedColumns,
  rowPolicy,
  writePolicy,
  mcpTools,
  mcpToolNameSegment,
  toolTitle,
  viewAnnotations,
  procedureAnnotations,
  procedureOutputSchema,
  assertSiteDefaultsCanonical,
  canonicalizeLocaleList,
  expandPolicyRequired,
  INPUT_RULE_KEYWORDS,
  JSON_SCHEMA_KEYWORDS,
  lookupLocalRef,
  rootRefChain,
} from "./spec/domain/index.js";
export { canonical, fnv } from "./spec/domain/service/PlanFingerprint.js";
export type { ManifestSourceSet } from "./spec/domain/service/ManifestParser.js";
export type { JsonSchema } from "./spec/domain/model/ManifestGrammar.js";
export type {
  RuntimePlan,
  PlanSchema,
  PlanDbTrigger,
  PlanSchedule,
  PlanErasure,
  PlanLowered,
  LoweredStatement,
  LoweredView,
  LoweredPage,
} from "./spec/domain/model/RuntimePlan.js";
export type { SqlNode } from "./spec/domain/model/SqlIr.js";
export type { RowMode } from "./spec/domain/service/SqlRowPolicy.js";
export type { SiteDefaults } from "./spec/domain/model/SiteConfig.js";
export { indexDefinitions } from "./core/sql/storage.js";
export { pgType } from "./postgres/codec.js";
export { sqliteType } from "./d1/codec.js";
export { lowerPlan } from "./core/sql/lowered.js";
export { q as quoteIdentifier } from "./core/sql/ast.js";
export { d1Dialect } from "./d1/dialect.js";
export { postgresDialect } from "./postgres/dialect.js";
export { initialStorageSql as sqliteSchema } from "./d1/storage.js";
export { initialStorageSql as postgresSchema } from "./postgres/storage.js";
export { adminProperty, entryChecks, singletonTools } from "./admin/entry.js";
export { collectionOf, isPrimaryCollection, adminIndexColumns } from "./admin/collections.js";
export { developerConsole } from "./admin/developerConsole.js";
export { rowPreconditions } from "./admin/procedureFlow.js";
export { appCatalog, entrySchema } from "./mcp/catalog.js";
export type { AppRowAction } from "./mcp/catalog.js";
export { compileProgram } from "./core/sql/compile.js";
export { lockCondition } from "./core/sql/policy.js";
export { pagedOf } from "./core/sql/run.js";
export { parsePgSql } from "./spec/infrastructure/sql/PgQueryParser.js";
export type { MantleDialect } from "./core/dialect.js";
