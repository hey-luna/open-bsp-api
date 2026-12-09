import { assertEquals } from "jsr:@std/assert@1";
import { buildOutgoingInteractiveMessage } from "./whatsapp-interactive-outgoing.ts";

Deno.test("buildOutgoingInteractiveMessage: WhatsApp Flow passthrough", () => {
  const flow = {
    type: "flow" as const,
    header: { type: "text" as const, text: "🛒 List" },
    body: { text: "Tap to open" },
    action: {
      name: "flow" as const,
      parameters: {
        flow_message_version: "3" as const,
        flow_token: "tok-1",
        flow_id: "1152077527704153",
        flow_cta: "Open list",
        flow_action: "data_exchange" as const,
      },
    },
  };

  const payload = buildOutgoingInteractiveMessage(flow);
  assertEquals(payload.type, "interactive");
  assertEquals(payload.interactive, flow);
  if (payload.interactive.type !== "flow") return;
  assertEquals(
    payload.interactive.action.parameters.flow_action,
    "data_exchange",
  );
});
