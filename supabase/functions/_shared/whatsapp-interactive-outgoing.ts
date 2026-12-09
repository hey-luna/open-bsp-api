import type {
  OutgoingInteractive,
  OutgoingInteractiveObject,
} from "./types/whatsapp_endpoint_types.ts";

/** Builds Cloud API payload for `content.kind: "interactive"` (passthrough). */
export function buildOutgoingInteractiveMessage(
  data: OutgoingInteractiveObject,
): OutgoingInteractive {
  return {
    type: "interactive",
    interactive: data,
  };
}
