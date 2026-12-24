import { assertEquals } from "jsr:@std/assert@1";
import type { MetaWebhookPayload } from "./supabase.ts";
import { isStatusOnly, withRetries } from "./webhook-ack.ts";

function payload(
  ...changes: { field?: string; value: Record<string, unknown> }[]
): MetaWebhookPayload {
  return {
    object: "whatsapp_business_account",
    entry: [{
      id: "waba",
      changes: changes.map((change) => ({ field: "messages", ...change })),
    }],
  } as unknown as MetaWebhookPayload;
}

const metadata = { phone_number_id: "1" };
const statuses = {
  value: { metadata, contacts: [], statuses: [{ status: "sent" }] },
};
const messages = { value: { metadata, messages: [{ type: "text" }] } };

Deno.test("only payloads made of statuses are answered first", () => {
  assertEquals(isStatusOnly(payload(statuses)), true);
  assertEquals(isStatusOnly(payload(statuses, statuses)), true);
  assertEquals(isStatusOnly(payload(messages)), false);
  assertEquals(isStatusOnly(payload(statuses, messages)), false);
  assertEquals(
    isStatusOnly(payload({ field: "history", value: { metadata } })),
    false,
  );
  assertEquals(
    isStatusOnly(payload({ field: "account_update", value: {} })),
    false,
  );
  assertEquals(isStatusOnly(payload()), false);
});

Deno.test("a status that fails to save is tried again", async () => {
  let calls = 0;
  await withRetries(() => {
    calls++;
    return calls < 3 ? Promise.reject(new Error("busy")) : Promise.resolve();
  }, [0, 0, 0]);
  assertEquals(calls, 3);
});

Deno.test("saving stops after the last delay without throwing", async () => {
  let calls = 0;
  await withRetries(() => {
    calls++;
    return Promise.reject(new Error("down"));
  }, [0, 0]);
  assertEquals(calls, 3);
});
