import type { Handlers } from "../generated/generated.js";

export const handlers: Handlers = {
  "place-order": ({ store }, { lines }) =>
    store.procedures["place-order-write"]({ orderId: crypto.randomUUID(), lines }),
};
