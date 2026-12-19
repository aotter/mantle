import { AsyncLocalStorage } from "node:async_hooks";
/**
 * The current request's `waitUntil`, set by `withAuthTasks` (`@aotter/mantle/auth/hardening`). Absent on a host or a
 * request that does not set it: a caller then awaits its work instead. Concurrent requests stay isolated.
 */
export const background = new AsyncLocalStorage<(task: Promise<unknown>) => void>();
