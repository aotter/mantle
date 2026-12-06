/** Optional until set in .dev.vars, `wrangler secret put`, or `wrangler dev --var`. */
interface Env {
  PUBLIC_ORIGIN?: string;
  SUPPLIER_API_URL?: string;
  SUPPLIER_WEBHOOK_SECRET?: string;
}
declare namespace Cloudflare {
  interface Env {
    PUBLIC_ORIGIN?: string;
    SUPPLIER_API_URL?: string;
    SUPPLIER_WEBHOOK_SECRET?: string;
  }
}
