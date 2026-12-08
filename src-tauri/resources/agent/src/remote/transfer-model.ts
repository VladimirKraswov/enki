import type { ModelRef } from "../protocol.ts";

/** Owner's free LAN route for remote handoffs; never pick a cloud lookalike. */
export const remoteTransferModel = Object.freeze({
  providerID: "local-qwen", modelID: "qwen38-flash-next", variant: "medium",
} satisfies ModelRef);
export const transferModelPolicy = "handoff";

export function handoffModel(saved?: ModelRef | null): ModelRef {
  return saved ?? remoteTransferModel;
}
