import type { ModelRef } from "../protocol.ts";

/** Owner's free LAN route for remote handoffs; never pick a cloud lookalike. */
export const remoteTransferModel = Object.freeze({
  providerID: "local-glimmer", modelID: "muse-glimmer-1.5-30b-nvfp4", variant: "high",
} satisfies ModelRef);
export const transferModelPolicy = "handoff";

export function handoffModel(saved?: ModelRef | null): ModelRef {
  return saved ?? remoteTransferModel;
}
