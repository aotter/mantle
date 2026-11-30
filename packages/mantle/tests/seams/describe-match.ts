/** Required application seam `describe-match-variant` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import { matchTarget, matchVariant, type AppDescription, type TargetRequest } from "@aotter/mantle/describe";

export const variantOf = (describe: AppDescription, request: TargetRequest) => {
  const matched = matchVariant(describe, request);
  return {
    variant: matched?.variant?.id ?? null,
    same: (matched?.target ?? null) === matchTarget(describe, request),
  };
};
