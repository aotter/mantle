/** Set after the first deploy (`wrangler secret put`). Absent until then. */
interface Env {
  PUBLIC_ORIGIN?: string;
}
declare namespace Cloudflare {
  interface Env {
    PUBLIC_ORIGIN?: string;
  }
}
