import { assertEquals } from "jsr:@std/assert@1";
import {
  checkMediaLimit,
  MEDIA_LIMIT,
  releaseSignal,
  shouldSkipMediaDownload,
} from "./luna-media-limit.ts";
import {
  absorbTimestampSiblingMessages,
  buildLunaWhatsAppBatchPayload,
} from "./luna-whatsapp-batch.ts";
import type { MessageRow } from "./supabase.ts";

type Client = Parameters<typeof checkMediaLimit>[0];
// deno-lint-ignore no-explicit-any
type Row = Record<string, any>;

const START = Date.parse("2026-12-23T06:10:00Z");

/** In-memory tables with the filters these functions use. */
function fakeClient(tables: Record<string, Row[]>, failReads = false) {
  const value = (row: Row, column: string) =>
    column.split("->>").reduce<unknown>((v, key) => (v as Row)?.[key], row);
  return {
    from(table: string) {
      const rows = tables[table] ??= [];
      const filters: ((row: Row) => boolean)[] = [];
      let max = Infinity;
      const order: { column: string; ascending: boolean }[] = [];
      let remove = false;
      const run = () => {
        if (failReads) throw new Error("read failed");
        if (remove) {
          tables[table] = rows.filter((row) => !filters.every((f) => f(row)));
          return { data: null, error: null };
        }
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
        lt: (c: string, v: string) => add((r) => time(r[c]) < time(v)),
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
        delete: () => {
          remove = true;
          return query;
        },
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

/** Runs the check for all messages at the same time, as in a real burst. */
async function check(client: Client, messages: MessageRow[]) {
  const results = await Promise.all(
    messages.map((message) => checkMediaLimit(client, message)),
  );
  const count = (result: string) => results.filter((r) => r === result).length;
  return {
    pass: count("pass"),
    withhold: count("withhold"),
    signal: count("signal"),
  };
}

const images = (count: number, atSec = 0) =>
  Array.from({ length: count }, (_, i) => incoming("image", atSec + i));

Deno.test("files up to the limit reach Luna without a signal", async () => {
  const files = images(MEDIA_LIMIT);
  assertEquals(await check(fakeClient({ messages: [...files] }), files), {
    pass: MEDIA_LIMIT,
    withhold: 0,
    signal: 0,
  });
});

Deno.test("files over the limit give Luna one signal", async () => {
  const files = Array.from(
    { length: 200 },
    (_, i) => incoming(i % 5 ? "image" : "video", i),
  );
  const messages = [...files] as Row[];
  assertEquals(await check(fakeClient({ messages }), files), {
    pass: MEDIA_LIMIT,
    withhold: 200 - MEDIA_LIMIT - 1,
    signal: 1,
  });
  // Nothing is sent to the user from here.
  assertEquals(messages.length, files.length);
});

Deno.test("exactly the limit passes when files share one second", async () => {
  const files = Array.from({ length: 40 }, () => incoming("image", 0));
  assertEquals(await check(fakeClient({ messages: [...files] }), files), {
    pass: MEDIA_LIMIT,
    withhold: 40 - MEDIA_LIMIT - 1,
    signal: 1,
  });
});

Deno.test("files that arrive late do not take used places", async () => {
  // 60 files sent in a minute, arriving in the opposite order.
  const files = Array.from({ length: 60 }, (_, i) =>
    incoming("image", i, {
      created_at: new Date(START + (200 - i) * 1000).toISOString(),
    }));
  const messages: Row[] = [];
  const client = fakeClient({ messages });
  const results: string[] = [];
  for (const file of files.toReversed()) {
    messages.push(file);
    results.push(await checkMediaLimit(client, file));
  }
  assertEquals(results.indexOf("signal"), MEDIA_LIMIT);
  assertEquals(results.lastIndexOf("pass"), MEDIA_LIMIT - 1);
});

Deno.test("a flood over many slots signals once, a later burst again", async () => {
  // One file every 10 seconds for an hour, handled in order.
  const flood = Array.from(
    { length: 360 },
    (_, i) => incoming("image", i * 10),
  );
  // Sent again as soon as the limit is free.
  const again = images(30, 3600 + 11 * 60);
  const messages = [...flood, ...again] as Row[];
  const client = fakeClient({ messages });
  const total = { pass: 0, withhold: 0, signal: 0 };
  for (const file of flood) {
    total[await checkMediaLimit(client, file)]++;
  }
  assertEquals(total.signal, 1);
  assertEquals(total.pass, MEDIA_LIMIT);
  assertEquals(await check(client, again), {
    pass: MEDIA_LIMIT,
    withhold: 9,
    signal: 1,
  });
});

Deno.test("another file signals when the first could not", async () => {
  const files = images(MEDIA_LIMIT + 2);
  const client = fakeClient({ messages: [...files] });
  const [first, second] = files.slice(MEDIA_LIMIT);
  assertEquals(await checkMediaLimit(client, first), "signal");
  assertEquals(await checkMediaLimit(client, second), "withhold");
  await releaseSignal(client, first);
  assertEquals(await checkMediaLimit(client, second), "signal");
});

Deno.test("Luna reads the signal as text, and later one history note", async () => {
  const now = Date.now();
  const at = (secondsAgo: number) => {
    const timestamp = new Date(now - secondsAgo * 1000).toISOString();
    return {
      timestamp,
      created_at: timestamp,
      external_id: `wamid.${secondsAgo}`,
    };
  };
  const files = Array.from(
    { length: 60 },
    (_, i) => incoming("image", 0, at(100 - i)),
  );
  const text = incoming("text", 0, at(1));
  const client = fakeClient({ messages: [...files, text] });
  let signal: MessageRow | undefined;
  for (const file of files) {
    if (await checkMediaLimit(client, file) === "signal") signal = file;
  }

  const payload = (ids: string[]) =>
    buildLunaWhatsAppBatchPayload(
      client,
      {
        batch: {
          id: "batch",
          organization_id: "org",
          contact_address: "contact",
          service: "whatsapp",
          message_ids: ids,
        },
        organization: { extra: null },
      } as unknown as Parameters<typeof buildLunaWhatsAppBatchPayload>[1],
    );

  const first = await payload([signal!.id]);
  assertEquals(first.batchParts.length, 1);
  assertEquals(first.batchParts[0].kind, "text");
  assertEquals(first.batchParts[0].text?.includes("at least 40 so far"), true);

  const later = await payload([text.id]);
  assertEquals(later.batchParts.map((part) => part.text), ["hello"]);
  const kinds = later.recentMessages.map((message) => message.kind);
  assertEquals(kinds.filter((kind) => kind === "image").length, MEDIA_LIMIT);
  const notes = later.recentMessages.filter((message) =>
    message.text?.startsWith("[System note")
  );
  assertEquals(notes.length, 1);
  assertEquals(notes[0].text?.includes("at least 40 photos"), true);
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
  assertEquals((await check(fakeClient({ messages }), talk)).pass, 2);
});

Deno.test("limit is per contact and frees up after the window", async () => {
  const files = Array.from({ length: 50 }, (_, i) => incoming("image", i));
  const later = incoming("image", 11 * 60);
  const other = incoming("image", 60, { contact_address: "someone else" });
  const messages = [...files, later, other] as Row[];
  assertEquals(
    (await check(fakeClient({ messages }), [later, other])).pass,
    2,
  );
});

Deno.test("files reach Luna when the limit cannot be checked", async () => {
  const file = incoming("image", 0);
  assertEquals(
    await checkMediaLimit(fakeClient({ messages: [] }, true), file),
    "pass",
  );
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
