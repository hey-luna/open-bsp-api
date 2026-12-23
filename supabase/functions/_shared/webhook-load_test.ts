import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { includesSentStatus, LookupCache } from "./webhook-load.ts";

Deno.test("LookupCache shares concurrent loads and expires", async () => {
  let now = 0;
  let loads = 0;
  const cache = new LookupCache<number>(1000, () => now);
  const load = () => Promise.resolve(++loads);

  assertEquals(
    await Promise.all([cache.get("a", load), cache.get("a", load)]),
    [1, 1],
  );
  now = 999;
  assertEquals(await cache.get("a", load), 1);
  now = 1000;
  assertEquals(await cache.get("a", load), 2);
  cache.clear();
  assertEquals(await cache.get("a", load), 3);
});

Deno.test("LookupCache does not keep misses or errors", async () => {
  const cache = new LookupCache<string>(1000);
  assertEquals(await cache.get("a", () => Promise.resolve(null)), null);
  await assertRejects(() => cache.get("a", () => Promise.reject(new Error())));
  await Promise.resolve();
  assertEquals(await cache.get("a", () => Promise.resolve("row")), "row");
});

Deno.test("contacts refresh once per outgoing message", () => {
  const statuses = (...names: string[]) => names.map((status) => ({ status }));
  assertEquals(includesSentStatus(statuses("sent")), true);
  assertEquals(includesSentStatus(statuses("delivered")), false);
  assertEquals(includesSentStatus(statuses("read")), false);
  assertEquals(includesSentStatus(statuses("delivered", "sent")), true);
});
