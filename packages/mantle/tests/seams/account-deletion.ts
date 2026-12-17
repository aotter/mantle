/** Required application seam `account-deletion` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import { accountDeletion } from "@aotter/mantle/auth/identity";

export const deleteUser = accountDeletion(async (subject, { requestId }) => ({ subject, requestId }), {
  deleteTokenExpiresIn: 3600,
});
