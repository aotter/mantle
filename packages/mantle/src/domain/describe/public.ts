/** `@aotter/mantle/describe`: match a request to its target, and its named variant, in saved `mantle describe` JSON. No compiler, parser or Node API. */
export { matchTarget, matchVariant, type TargetRequest } from "./match.js";
export type {
  AppDescription,
  DescribedDbTrigger,
  DescribedSchedule,
  DescribeTarget,
  ErasurePlan,
  ErasurePlanSchema,
} from "./index.js";
