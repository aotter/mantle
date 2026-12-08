/** Required application seam `grant-ended` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import { oauthGrantRevocation } from "@aotter/mantle/auth/oauth";

export const plugin = (told: (userId: string, clientId?: string) => Promise<void>) =>
  oauthGrantRevocation({ onGrantEnded: told });
