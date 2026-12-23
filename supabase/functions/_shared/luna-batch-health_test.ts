import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase.ts";
import {
  readLunaBatchHealth,
  summarizeStuckBatches,
} from "./luna-batch-health.ts";

const NOW = new Date("2026-12-23T08:30:00Z");

function fakeClient(
  result: { data: { created_at: string }[]; count: number } | Error,
) {
  const calls: Record<string, unknown[]> = {};
  const query: Record<string, unknown> = {};
  for (const method of ["select", "in", "lt", "order", "limit"]) {
    query[method] = (...args: unknown[]) => {
      calls[method] = args;
      return query;
    };
  }
  query.throwOnError = () =>
    result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
  const client = { from: () => query } as unknown as SupabaseClient<Database>;
  return { client, calls };
}

Deno.test("healthy when nothing has waited too long", async () => {
  const { client, calls } = fakeClient({ data: [], count: 0 });
  assertEquals(await readLunaBatchHealth(client, NOW), {
    ok: true,
    stuck: 0,
    oldestMinutes: 0,
  });
  assertEquals(calls.in, ["status", ["open", "flushing"]]);
  assertEquals(calls.lt, ["created_at", "2026-12-23T08:20:00.000Z"]);
});

Deno.test("unhealthy with the count and the oldest age", async () => {
  const { client } = fakeClient({
    data: [{ created_at: "2026-12-23T06:09:30Z" }],
    count: 2,
  });
  assertEquals(await readLunaBatchHealth(client, NOW), {
    ok: false,
    stuck: 2,
    oldestMinutes: 140,
  });
});

Deno.test("a failed read throws instead of looking healthy", async () => {
  const { client } = fakeClient(new Error("connection refused"));
  await assertRejects(() => readLunaBatchHealth(client, NOW), Error, "refused");
});

Deno.test("no stuck batches never reports an age", () => {
  assertEquals(summarizeStuckBatches(0, null, NOW).oldestMinutes, 0);
});
