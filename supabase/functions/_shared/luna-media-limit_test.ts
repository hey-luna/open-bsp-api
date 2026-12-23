import { assertEquals } from "jsr:@std/assert@1";
import {
  MEDIA_LIMIT,
  mediaLimitNoticeText,
  shouldSkipMediaDownload,
  withholdOverMediaLimit,
} from "./luna-media-limit.ts";
import { absorbTimestampSiblingMessages } from "./luna-whatsapp-batch.ts";
import type { MessageRow } from "./supabase.ts";

type Client = Parameters<typeof withholdOverMediaLimit>[0];
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const START = Date.parse("2026-12-23T06:10:00Z");

/** In-memory tables with the filters these functions use. */
function fakeClient(tables: Record<string, Row[]>, failReads = false) {
  const value = (row: Row, column: string) =>
    column.split("->>").reduce<unknown>((v, key) => (v as Row)?.[key], row);
  return {
    from(table: string) {
      const rows = tables[table];
      const filters: ((row: Row) => boolean)[] = [];
      let max = Infinity;
      const order: { column: string; ascending: boolean }[] = [];
      const run = () => {
        if (failReads) throw new Error("read failed");
        const data = rows.filter((row) => filters.every((f) => f(row)));
        data.sort((a, b) => {
          for (const { column, ascending } of order) {
            if (a[column] === b[column]) continue;
            return (a[column] < b[column]) === ascending ? -1 : 1;
          }
          return 0;
        });
        return { data: data.slice(0, max), error: null };
      };
      const add = (f: (row: Row) => boolean) => {
        filters.push(f);
        return query;
      };
      const query = {
        select: () => query,
        eq: (c: string, v: unknown) => add((r) => value(r, c) === v),
        neq: (c: string, v: unknown) => add((r) => value(r, c) !== v),
        in: (c: string, v: unknown[]) => add((r) => v.includes(value(r, c))),
        or: () => query,
        gt: (c: string, v: string) => add((r) => time(r[c]) > time(v)),
        gte: (c: string, v: string) => add((r) => time(r[c]) >= time(v)),
        lte: (c: string, v: string) => add((r) => time(r[c]) <= time(v)),
        order: (column: string, { ascending }: { ascending: boolean }) => {
          order.push({ column, ascending });
          return query;
        },
        limit: (n: number) => {
          max = n;
          return query;
        },
        throwOnError: () => query,
        insert: (row: Row) => {
          if (rows.some((r) => r.id === row.id)) {
            return Promise.resolve({ error: { code: "23505" } });
          }
          rows.push({ timestamp: new Date().toISOString(), ...row });
          return Promise.resolve({ error: null });
        },
        then: (
          resolve: (v: unknown) => unknown,
          reject: (e: unknown) => unknown,
        ) => Promise.resolve().then(run).then(resolve, reject),
      };
      return query;
    },
  } as unknown as Client;
}

const time = (value: string) => Date.parse(value);

function incoming(kind: string, atSec: number, over: Row = {}): MessageRow {
  const timestamp = new Date(START + atSec * 1000).toISOString();
  return {
    id: crypto.randomUUID(),
    organization_id: "org",
    organization_address: "luna",
    conversation_id: "conv",
    contact_address: "contact",
    service: "whatsapp",
    direction: "incoming",
    timestamp,
    created_at: timestamp,
    content: kind === "text"
      ? { version: "1", type: "text", kind, text: "hello" }
      : { version: "1", type: "file", kind, file: { size: 1 } },
    ...over,
  } as unknown as MessageRow;
}

const outgoing = (rows: Row[]) =>
  rows.filter((row) => row.direction === "outgoing");

async function withheld(client: Client, messages: MessageRow[]) {
  const results = await Promise.all(
    messages.map((message) => withholdOverMediaLimit(client, message)),
  );
  return results.filter(Boolean).length;
}

Deno.test("files up to the limit reach Luna without a notice", async () => {
  const files = Array.from(
    { length: MEDIA_LIMIT },
    (_, i) => incoming("image", i),
  );
  const messages = [...files] as Row[];
  assertEquals(await withheld(fakeClient({ messages }), files), 0);
  assertEquals(outgoing(messages).length, 0);
});

Deno.test("files over the limit are withheld with one notice", async () => {
  const files = Array.from(
    { length: 200 },
    (_, i) => incoming(i % 5 ? "image" : "video", i),
  );
  const messages = [...files] as Row[];
  // Handled at the same time, as in a real burst.
  assertEquals(
    await withheld(fakeClient({ messages }), files),
    200 - MEDIA_LIMIT,
  );
  assertEquals(outgoing(messages).length, 1);
});

Deno.test("exactly the limit passes when files share one second", async () => {
  const files = Array.from({ length: 40 }, () => incoming("image", 0));
  const messages = [...files] as Row[];
  assertEquals(
    await withheld(fakeClient({ messages }), files),
    40 - MEDIA_LIMIT,
  );
});

Deno.test("files are not saved once earlier ones fill the limit", async () => {
  const stored = Array.from(
    { length: MEDIA_LIMIT },
    (_, i) => incoming("image", i),
  );
  const client = fakeClient({ messages: stored as Row[] });
  const skip = (message: MessageRow) =>
    shouldSkipMediaDownload(client, message as never);

  assertEquals(await skip(incoming("image", 60)), true);
  assertEquals(await skip(incoming("audio", 60)), false);
  assertEquals(await skip(incoming("text", 60)), false);
  assertEquals(
    await skip(incoming("image", 60, { direction: "outgoing" })),
    false,
  );
  // Same second as the last stored file: it may still be within the limit.
  assertEquals(await skip(incoming("image", MEDIA_LIMIT - 1)), false);
  assertEquals(
    await shouldSkipMediaDownload(
      fakeClient({ messages: [] }, true),
      incoming("image", 60) as never,
    ),
    false,
  );
});

Deno.test("texts and voice notes always reach Luna", async () => {
  const files = Array.from({ length: 50 }, (_, i) => incoming("image", i));
  const talk = [incoming("text", 60), incoming("audio", 61)];
  const messages = [...files, ...talk] as Row[];
  assertEquals(await withheld(fakeClient({ messages }), talk), 0);
});

Deno.test("limit is per contact and frees up after the window", async () => {
  const files = Array.from({ length: 50 }, (_, i) => incoming("image", i));
  const later = incoming("image", 11 * 60);
  const other = incoming("image", 60, { contact_address: "someone else" });
  const messages = [...files, later, other] as Row[];
  assertEquals(await withheld(fakeClient({ messages }), [later, other]), 0);
});

Deno.test("notice uses the language of the last text", async () => {
  const files = Array.from(
    { length: MEDIA_LIMIT + 1 },
    (_, i) => incoming("image", i),
  );
  for (
    const [text, hebrew] of [["more photos", false], ["עוד", true]] as const
  ) {
    const last = incoming("text", -5);
    (last.content as { text: string }).text = text;
    const messages = [last, ...files] as Row[];
    await withheld(fakeClient({ messages }), files);
    assertEquals(
      outgoing(messages)[0].content.text,
      mediaLimitNoticeText(hebrew),
    );
  }
});

Deno.test("files reach Luna when the limit cannot be checked", async () => {
  const file = incoming("image", 0);
  assertEquals(await withheld(fakeClient({ messages: [] }, true), [file]), 0);
});

Deno.test("withheld files are not pulled in by a text of the same second", async () => {
  for (const [count, expected] of [[1, 2], [50, 1]]) {
    const now = new Date().toISOString();
    const recent = { timestamp: now, created_at: now };
    const text = incoming("text", 0, recent);
    const files = Array.from(
      { length: count },
      () => incoming("image", 0, recent),
    );
    const claimed = {
      id: "batch",
      organization_id: "org",
      contact_address: "contact",
      service: "whatsapp",
      message_ids: [text.id],
    };
    const client = fakeClient({
      messages: [text, ...files],
      luna_whatsapp_batches: [],
    });
    // deno-lint-ignore no-explicit-any
    (client as any).from = withUpdate((client as any).from);
    const result = await absorbTimestampSiblingMessages(
      client,
      claimed as unknown as Parameters<
        typeof absorbTimestampSiblingMessages
      >[1],
    );
    const passed = [text, ...files].filter((message) =>
      JSON.stringify(result).includes(message.id)
    );
    assertEquals(passed.length, expected);
  }
});

/** Accepts the batch update that follows an absorb. */
// deno-lint-ignore no-explicit-any
function withUpdate(from: (table: string) => any) {
  return (table: string) => {
    const query = from(table);
    query.update = () => query;
    return query;
  };
}
