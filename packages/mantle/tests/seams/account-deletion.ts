/** Required application seam `account-deletion` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import { betterAuth } from "better-auth";
import { admin } from "better-auth/plugins";
import { accountDeletion } from "@aotter/mantle/auth/identity";

export const auth = betterAuth({
  plugins: [
    admin(),
    accountDeletion(async (subject, { requestId }) => ({ subject, requestId }), {
      planHash: "generated erasurePlan.planHash",
      deleteTokenExpiresIn: 3600,
    }),
  ],
});
