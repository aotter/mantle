/** Required application seam `mcp-host-challenge` (packages/mantle/tests/application-seams.ts). */
import { mcp } from "@aotter/mantle/mcp";

export const serve = mcp([], { db: () => ({}), gateway: { tenant: "example" }, resourceMetadata: false });
