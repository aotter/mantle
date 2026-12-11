/** Required application seam `cron-cloudflare-mapping` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import { fromCloudflareCron, normalizePosixCron, toCloudflareCron } from "@aotter/mantle/cron";

export const roundTripCron = (posix: string) => {
  const cloudflare = toCloudflareCron(posix);
  return {
    cloudflare,
    posix: fromCloudflareCron(cloudflare),
    normalized: normalizePosixCron(posix),
  };
};
