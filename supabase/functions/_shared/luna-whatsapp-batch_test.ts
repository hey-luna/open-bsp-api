import { assertEquals } from "jsr:@std/assert@1";
import {
  batchPartKindFromMime,
  exceedsLunaMediaByteCap,
  flushDueLunaWhatsAppBatches,
  FORWARDED_DEBOUNCE_SECONDS,
  ID_FILTER_CHUNK_SIZE,
  inlinedMediaBytes,
  LUNA_MEDIA_SIGNED_URL_PLACEHOLDER,
  lunaBatchMediaRefEnabled,
  lunaBatchPartFileKind,
  lunaFlowReplyFromContent,
  lunaMediaRefFromFile,
  lunaWhatsAppBatchDebounceSecondsForMessage,
  MAX_FLUSH_MESSAGES,
  MAX_LUNA_MEDIA_BYTES,
  openbspIdByExternalIdFromRows,
  planSiblingOpenBatchUpdates,
  replyToOpenbspIdFromMap,
  resolveAbsorbMessageIds,
  selectInChunks,
  shouldEnqueueLunaWhatsAppBatch,
  shouldInlineLunaMediaBytes,
  SIBLING_CREATED_WITHIN_MS,
  SIBLING_TIMESTAMP_WINDOW_MS,
  sortMessageIdsForLunaOrder,
  sortMessageRowsForLunaOrder,
  splitMessageIdsForFlush,
  storagePathFromInternalMediaUri,
  unsupportedOversizedMediaPlaceholderText,
  unsupportedVideoPlaceholderText,
} from "./luna-whatsapp-batch.ts";
import type { IncomingMessage, MessageRow } from "./supabase.ts";

function incomingText(opts: {
  id?: string;
  forwarded?: boolean;
  text?: string;
}): MessageRow {
  return {
    id: opts.id ?? crypto.randomUUID(),
    organization_id: "org",
    organization_address: "addr",
    contact_address: "972546646282",
    conversation_id: "conv",
    group_address: null,
    thread_id: null,
    service: "whatsapp",
    direction: "incoming",
    external_id: "wamid.test",
    timestamp: "2026-09-09T16:20:37Z",
    created_at: "2026-09-09T16:20:37Z",
    updated_at: "2026-09-09T16:20:37Z",
    agent_id: null,
    status: {},
    content: {
      version: "1",
      type: "text",
      kind: "text",
      text: opts.text ?? "hello",
      ...(opts.forwarded ? { forwarded: true } : {}),
    },
  } as unknown as MessageRow;
}

function incomingButton(): MessageRow {
  return {
    ...incomingText({}),
    content: {
      version: "1",
      type: "data",
      kind: "button",
      data: { payload: "yes", text: "Yes" },
    },
  } as unknown as MessageRow;
}

function incomingFlowReply(opts?: {
  body?: string;
  name?: string;
  response_json?: string;
  response?: Record<string, unknown>;
}): MessageRow {
  return {
    ...incomingText({}),
    content: {
      version: "1",
      type: "data",
      kind: "flow-reply",
      data: {
        name: opts?.name ?? "flow",
        body: opts?.body ?? "Sent",
        response_json: opts?.response_json ??
          '{"flow_token":"tok-123","answer":"yes"}',
        ...(opts?.response ? { response: opts.response } : {}),
      },
    },
  } as unknown as MessageRow;
}

Deno.test("debounce: normal text flushes immediately", () => {
  assertEquals(lunaWhatsAppBatchDebounceSecondsForMessage(incomingText({})), 0);
});

Deno.test("debounce: forwarded text waits 2s", () => {
  assertEquals(
    lunaWhatsAppBatchDebounceSecondsForMessage(
      incomingText({ forwarded: true }),
    ),
    FORWARDED_DEBOUNCE_SECONDS,
  );
  assertEquals(FORWARDED_DEBOUNCE_SECONDS, 2);
});

Deno.test("debounce: button tap flushes immediately", () => {
  assertEquals(lunaWhatsAppBatchDebounceSecondsForMessage(incomingButton()), 0);
});

Deno.test("debounce: flow-reply flushes immediately", () => {
  assertEquals(
    lunaWhatsAppBatchDebounceSecondsForMessage(incomingFlowReply()),
    0,
  );
});

Deno.test("shouldEnqueue: includes WhatsApp Flow completions", () => {
  assertEquals(shouldEnqueueLunaWhatsAppBatch(incomingFlowReply()), true);
  assertEquals(shouldEnqueueLunaWhatsAppBatch(incomingText({})), true);
  assertEquals(
    shouldEnqueueLunaWhatsAppBatch({
      ...incomingFlowReply(),
      direction: "outgoing",
    } as unknown as MessageRow),
    false,
  );
});

Deno.test("lunaFlowReplyFromContent: maps nfm_reply fields for Luna", () => {
  const mapped = lunaFlowReplyFromContent(
    incomingFlowReply({
      body: "Sent",
      name: "flow",
      response: { flow_token: "tok-123", answer: "yes" },
    }).content as IncomingMessage,
  );
  assertEquals(mapped, {
    text: "Sent",
    flowName: "flow",
    flowToken: "tok-123",
    response: { flow_token: "tok-123", answer: "yes" },
  });
});

Deno.test("lunaFlowReplyFromContent: parses response_json when needed", () => {
  const mapped = lunaFlowReplyFromContent(
    incomingFlowReply({
      body: "",
      response_json: '{"flow_token":"tok-456","city":"TLV"}',
    }).content as IncomingMessage,
  );
  assertEquals(mapped?.flowToken, "tok-456");
  assertEquals(mapped?.response, { flow_token: "tok-456", city: "TLV" });
  assertEquals(mapped?.text, "[Flow completed: tok-456]");
});

Deno.test("lunaFlowReplyFromContent: ignores non-flow content", () => {
  assertEquals(
    lunaFlowReplyFromContent(incomingText({}).content as IncomingMessage),
    null,
  );
  assertEquals(
    lunaFlowReplyFromContent(incomingButton().content as IncomingMessage),
    null,
  );
});

Deno.test(
  "absorb: two regular same-Meta-second texts merge (e.g. copy-paste burst)",
  () => {
    const now = Date.parse("2026-09-09T16:20:41Z");
    const ts = "2026-09-09T16:20:37Z";
    const created = "2026-09-09T16:20:37.050Z";
    // Debounce is 0 for both (not forwarded); merge happens at flush via absorb.
    assertEquals(
      lunaWhatsAppBatchDebounceSecondsForMessage(
        incomingText({ text: "line one" }),
      ),
      0,
    );
    assertEquals(
      lunaWhatsAppBatchDebounceSecondsForMessage(
        incomingText({ text: "line two" }),
      ),
      0,
    );
    const result = resolveAbsorbMessageIds({
      claimedMessageIds: ["msg-1"],
      batchTimestampsById: new Map([
        ["msg-1", ts],
        ["msg-2", ts],
      ]),
      candidates: [
        { id: "msg-1", created_at: created },
        { id: "msg-2", created_at: created },
      ],
      alreadySentIds: new Set(),
      busyIds: new Set(),
      openBatchMessageIds: new Set(),
      nowMs: now,
    });
    assertEquals(result, ["msg-1", "msg-2"]);
  },
);

Deno.test("absorb: merges same-second fresh sibling (Sep 9 forward+follow-up)", () => {
  const now = Date.parse("2026-09-09T16:20:41Z");
  const ts = "2026-09-09T16:20:37Z";
  const created = "2026-09-09T16:20:37.100Z";
  const result = resolveAbsorbMessageIds({
    claimedMessageIds: ["msg-forward"],
    batchTimestampsById: new Map([
      ["msg-forward", ts],
      ["msg-followup", ts],
    ]),
    candidates: [
      { id: "msg-forward", created_at: created },
      { id: "msg-followup", created_at: created },
    ],
    alreadySentIds: new Set(),
    busyIds: new Set(),
    openBatchMessageIds: new Set(),
    nowMs: now,
  });
  assertEquals(result, ["msg-forward", "msg-followup"]);
});

Deno.test("absorb: merges sibling still sitting in another open batch", () => {
  const now = Date.parse("2026-09-09T16:20:41Z");
  const ts = "2026-09-09T16:20:37Z";
  const result = resolveAbsorbMessageIds({
    claimedMessageIds: ["msg-forward"],
    batchTimestampsById: new Map([
      ["msg-forward", ts],
      ["msg-followup", ts],
    ]),
    candidates: [
      { id: "msg-followup", created_at: "2026-09-09T16:10:00Z" }, // old created_at
    ],
    alreadySentIds: new Set(),
    busyIds: new Set(),
    openBatchMessageIds: new Set(["msg-followup"]),
    nowMs: now,
  });
  assertEquals(result, ["msg-forward", "msg-followup"]);
});

Deno.test("absorb: does not resurrect old already-sent history", () => {
  const now = Date.parse("2026-09-09T16:20:41Z");
  const ts = "2026-09-09T16:20:37Z";
  const result = resolveAbsorbMessageIds({
    claimedMessageIds: ["msg-new"],
    batchTimestampsById: new Map([
      ["msg-new", ts],
      ["msg-old", ts],
    ]),
    candidates: [
      {
        id: "msg-old",
        // Outside freshness window and not in an open batch.
        created_at: new Date(now - SIBLING_CREATED_WITHIN_MS - 1_000)
          .toISOString(),
      },
    ],
    alreadySentIds: new Set(),
    busyIds: new Set(),
    openBatchMessageIds: new Set(),
    nowMs: now,
  });
  assertEquals(result, ["msg-new"]);
});

Deno.test("absorb: skips ids already in a recent sent batch", () => {
  const now = Date.parse("2026-09-09T16:20:41Z");
  const ts = "2026-09-09T16:20:37Z";
  const result = resolveAbsorbMessageIds({
    claimedMessageIds: ["msg-a"],
    batchTimestampsById: new Map([
      ["msg-a", ts],
      ["msg-b", ts],
    ]),
    candidates: [
      { id: "msg-b", created_at: "2026-09-09T16:20:37Z" },
    ],
    alreadySentIds: new Set(["msg-b"]),
    busyIds: new Set(["msg-b"]),
    openBatchMessageIds: new Set(),
    nowMs: now,
  });
  assertEquals(result, ["msg-a"]);
});

Deno.test("absorb: empty when claimed ids were already sent", () => {
  const result = resolveAbsorbMessageIds({
    claimedMessageIds: ["msg-a"],
    batchTimestampsById: new Map([["msg-a", "2026-09-09T16:20:37Z"]]),
    candidates: [],
    alreadySentIds: new Set(["msg-a"]),
    busyIds: new Set(["msg-a"]),
    openBatchMessageIds: new Set(),
  });
  assertEquals(result, "empty");
});

Deno.test("absorb: ignores candidate outside ±1s Meta window", () => {
  const now = Date.parse("2026-09-09T16:20:41Z");
  const ts = "2026-09-09T16:20:37Z";
  const far = new Date(Date.parse(ts) + SIBLING_TIMESTAMP_WINDOW_MS + 500)
    .toISOString();
  const result = resolveAbsorbMessageIds({
    claimedMessageIds: ["msg-a"],
    batchTimestampsById: new Map([
      ["msg-a", ts],
      ["msg-far", far],
    ]),
    candidates: [
      { id: "msg-far", created_at: "2026-09-09T16:20:40Z" },
    ],
    alreadySentIds: new Set(),
    busyIds: new Set(),
    openBatchMessageIds: new Set(),
    nowMs: now,
  });
  assertEquals(result, ["msg-a"]);
});

Deno.test(
  "luna order: same Meta second prefers webhook_index then created_at",
  () => {
    const ts = "2026-10-12T12:30:14.000Z";
    // Meta payload order [class, b6] wins over enqueue / UUID / created_at.
    const byWebhookIndex = sortMessageIdsForLunaOrder(
      ["msg-b6", "msg-class"],
      new Map([
        ["msg-b6", {
          timestamp: ts,
          webhook_index: 1,
          created_at: "2026-10-12T12:30:14.001Z",
        }],
        ["msg-class", {
          timestamp: ts,
          webhook_index: 0,
          created_at: "2026-10-12T12:30:14.002Z",
        }],
      ]),
    );
    assertEquals(byWebhookIndex, ["msg-class", "msg-b6"]);

    // Without webhook_index, enqueue order beats UUID lexicographic order.
    const rows = sortMessageRowsForLunaOrder(
      [
        {
          id: "msg-b",
          timestamp: ts,
          created_at: "2026-10-12T12:30:14.050Z",
        },
        {
          id: "msg-a",
          timestamp: ts,
          created_at: "2026-10-12T12:30:14.050Z",
        },
      ],
      ["msg-a", "msg-b"],
    );
    assertEquals(rows.map((r) => r.id), ["msg-a", "msg-b"]);

    // Distinct created_at beats enqueue / UUID order.
    const byCreated = sortMessageIdsForLunaOrder(
      ["msg-b6", "msg-class"],
      new Map([
        ["msg-b6", {
          timestamp: ts,
          created_at: "2026-10-12T12:30:14.002Z",
        }],
        ["msg-class", {
          timestamp: ts,
          created_at: "2026-10-12T12:30:14.001Z",
        }],
      ]),
    );
    assertEquals(byCreated, ["msg-class", "msg-b6"]);
  },
);

Deno.test("open-batch plan: cancels fully absorbed sibling batch", () => {
  assertEquals(
    planSiblingOpenBatchUpdates(
      [{ id: "batch-b", message_ids: ["msg-followup"] }],
      new Set(["msg-forward", "msg-followup"]),
    ),
    [{ type: "cancel", id: "batch-b" }],
  );
});

Deno.test("open-batch plan: trims partial overlap", () => {
  assertEquals(
    planSiblingOpenBatchUpdates(
      [{ id: "batch-b", message_ids: ["msg-followup", "msg-other"] }],
      new Set(["msg-forward", "msg-followup"]),
    ),
    [{
      type: "trim",
      id: "batch-b",
      message_ids: ["msg-other"],
    }],
  );
});

Deno.test("open-batch plan: no-op when no overlap", () => {
  assertEquals(
    planSiblingOpenBatchUpdates(
      [{ id: "batch-b", message_ids: ["msg-other"] }],
      new Set(["msg-forward"]),
    ),
    [],
  );
});

Deno.test("batchPartKindFromMime: documents stay documents (not image)", () => {
  assertEquals(batchPartKindFromMime("application/pdf"), "document");
  assertEquals(
    batchPartKindFromMime(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ),
    "document",
  );
  assertEquals(batchPartKindFromMime("text/csv"), "document");
  assertEquals(batchPartKindFromMime("text/plain"), "document");
  assertEquals(batchPartKindFromMime("text/csv; charset=utf-8"), "document");
});

Deno.test("batchPartKindFromMime: image and audio unchanged", () => {
  assertEquals(batchPartKindFromMime("image/jpeg"), "image");
  assertEquals(batchPartKindFromMime("audio/ogg"), "audio");
});

Deno.test("batchPartKindFromMime: video and unknown are not batch file parts", () => {
  assertEquals(batchPartKindFromMime("video/mp4"), null);
  assertEquals(batchPartKindFromMime("model/gltf-binary"), null);
});

Deno.test("lunaBatchPartFileKind: prefers stored content.kind document", () => {
  // Even with a weird/missing MIME, inbound WhatsApp documents map to document.
  assertEquals(lunaBatchPartFileKind("document", "text/csv"), "document");
  assertEquals(
    lunaBatchPartFileKind("document", "application/octet-stream"),
    "document",
  );
  assertEquals(lunaBatchPartFileKind("document", ""), "document");
  assertEquals(lunaBatchPartFileKind("image", "image/png"), "image");
  assertEquals(lunaBatchPartFileKind("audio", "audio/mpeg"), "audio");
});

Deno.test("openbspIdByExternalIdFromRows: maps WAMID to OpenBSP id", () => {
  const announceId = "11111111-1111-1111-1111-111111111111";
  const tapId = "22222222-2222-2222-2222-222222222222";
  const map = openbspIdByExternalIdFromRows([
    {
      ...incomingText({ id: announceId }),
      direction: "outgoing",
      external_id: "wamid.announce",
    } as unknown as MessageRow,
    {
      ...incomingButton(),
      id: tapId,
      external_id: "wamid.tap",
    } as unknown as MessageRow,
    // Rows without external_id are skipped (send not yet attached).
    {
      ...incomingText({ id: "33333333-3333-3333-3333-333333333333" }),
      external_id: null,
    } as unknown as MessageRow,
  ]);
  assertEquals(map.get("wamid.announce"), announceId);
  assertEquals(map.get("wamid.tap"), tapId);
  assertEquals(map.size, 2);
});

Deno.test(
  "replyToOpenbspIdFromMap: joins reply WAMID to OpenBSP send id",
  () => {
    const announceOpenbspId = "11111111-1111-1111-1111-111111111111";
    const map = new Map([["wamid.announce", announceOpenbspId]]);
    assertEquals(
      replyToOpenbspIdFromMap("wamid.announce", map),
      announceOpenbspId,
    );
    assertEquals(replyToOpenbspIdFromMap("wamid.unknown", map), undefined);
    assertEquals(replyToOpenbspIdFromMap(undefined, map), undefined);
  },
);

Deno.test("storagePathFromInternalMediaUri: strips internal://media/ prefix", () => {
  const org = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const hash = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";
  assertEquals(
    storagePathFromInternalMediaUri(
      `internal://media/organizations/${org}/attachments/${hash}`,
    ),
    `organizations/${org}/attachments/${hash}`,
  );
  // Leading slash after the scheme is normalized away.
  assertEquals(
    storagePathFromInternalMediaUri(
      `internal://media//organizations/${org}/attachments/${hash}`,
    ),
    `organizations/${org}/attachments/${hash}`,
  );
  assertEquals(storagePathFromInternalMediaUri("wamid.media-id-only"), null);
  assertEquals(storagePathFromInternalMediaUri("https://cdn.example/x"), null);
});

Deno.test("lunaMediaRefFromFile: stubs signedDownloadUrl as placeholder HTTPS URL", () => {
  const org = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const hash = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-";
  const uri = `internal://media/organizations/${org}/attachments/${hash}`;
  assertEquals(
    lunaMediaRefFromFile({
      uri,
      mime_type: "application/pdf",
      size: 8_388_608,
      name: "invoice.pdf",
    }),
    {
      signedDownloadUrl: LUNA_MEDIA_SIGNED_URL_PLACEHOLDER,
      mimeType: "application/pdf",
      size: 8_388_608,
      sha256: hash,
      name: "invoice.pdf",
    },
  );
  assertEquals(
    URL.canParse(LUNA_MEDIA_SIGNED_URL_PLACEHOLDER),
    true,
  );
  assertEquals(
    lunaMediaRefFromFile({
      uri: "1234567890", // WhatsApp media id — not yet uploaded
      mime_type: "image/jpeg",
      size: 0,
    }),
    null,
  );
});

Deno.test("lunaBatchMediaRefEnabled: phase-2 omit-base64 when LUNA_BATCH_MEDIA_REF=1", () => {
  const prev = Deno.env.get("LUNA_BATCH_MEDIA_REF");
  try {
    Deno.env.delete("LUNA_BATCH_MEDIA_REF");
    assertEquals(lunaBatchMediaRefEnabled(), false);
    Deno.env.set("LUNA_BATCH_MEDIA_REF", "0");
    assertEquals(lunaBatchMediaRefEnabled(), false);
    Deno.env.set("LUNA_BATCH_MEDIA_REF", "true");
    assertEquals(lunaBatchMediaRefEnabled(), false);
    Deno.env.set("LUNA_BATCH_MEDIA_REF", "1");
    assertEquals(lunaBatchMediaRefEnabled(), true);
  } finally {
    if (prev === undefined) Deno.env.delete("LUNA_BATCH_MEDIA_REF");
    else Deno.env.set("LUNA_BATCH_MEDIA_REF", prev);
  }
});

Deno.test("video must never be inlined as Luna media bytes", () => {
  assertEquals(shouldInlineLunaMediaBytes("video"), false);
  assertEquals(shouldInlineLunaMediaBytes("image"), true);
  assertEquals(shouldInlineLunaMediaBytes("audio"), true);
  assertEquals(shouldInlineLunaMediaBytes("document"), true);
});

Deno.test("unsupported video placeholder keeps caption when present", () => {
  assertEquals(unsupportedVideoPlaceholderText(), "[unsupported video]");
  assertEquals(
    unsupportedVideoPlaceholderText("  look at this  "),
    "[unsupported video] look at this",
  );
});

Deno.test("Luna media byte cap is 5MB exclusive", () => {
  assertEquals(MAX_LUNA_MEDIA_BYTES, 5 * 1024 * 1024);
  assertEquals(exceedsLunaMediaByteCap(MAX_LUNA_MEDIA_BYTES), false);
  assertEquals(exceedsLunaMediaByteCap(MAX_LUNA_MEDIA_BYTES + 1), true);
});

Deno.test("unsupported oversized media placeholder keeps caption", () => {
  assertEquals(
    unsupportedOversizedMediaPlaceholderText(),
    "[unsupported: exceeded size more than 5MB]",
  );
  assertEquals(
    unsupportedOversizedMediaPlaceholderText("  look at this  "),
    "[unsupported: exceeded size more than 5MB] look at this",
  );
});

Deno.test("selectInChunks keeps id filters short and returns every row", async () => {
  const ids = Array.from({ length: 522 }, (_, i) => `id-${i}`);
  const sizes: number[] = [];
  const rows = await selectInChunks(ids, (chunk) => {
    sizes.push(chunk.length);
    return Promise.resolve({ data: chunk });
  });
  assertEquals(rows, ids);
  assertEquals(Math.max(...sizes), ID_FILTER_CHUNK_SIZE);
  assertEquals(sizes.length, 6);
});

Deno.test("splitMessageIdsForFlush caps message count and keeps order", () => {
  const ids = Array.from({ length: 522 }, (_, i) => `id-${i}`);
  const { head, rest } = splitMessageIdsForFlush(ids, new Map());
  assertEquals(head.length, MAX_FLUSH_MESSAGES);
  assertEquals([...head, ...rest], ids);
});

Deno.test("splitMessageIdsForFlush caps media bytes but always sends one", () => {
  const bytes = new Map([["a", 6], ["b", 5], ["c", 5]]);
  assertEquals(splitMessageIdsForFlush(["a", "b", "c"], bytes, 30, 11), {
    head: ["a", "b"],
    rest: ["c"],
  });
  assertEquals(splitMessageIdsForFlush(["a", "b"], bytes, 30, 1), {
    head: ["a"],
    rest: ["b"],
  });
});

Deno.test("inlinedMediaBytes ignores media that is sent as text", () => {
  const file = (kind: string, size: number) =>
    ({ version: "1", type: "file", kind, file: { size } }) as never;
  assertEquals(inlinedMediaBytes(file("image", 100)), 100);
  assertEquals(inlinedMediaBytes(file("video", 100)), 0);
  assertEquals(inlinedMediaBytes(file("image", MAX_LUNA_MEDIA_BYTES + 1)), 0);
  assertEquals(inlinedMediaBytes(incomingText({}).content), 0);
});

type FakeRow = Record<string, unknown> & { id: string };

/** Minimal in-memory PostgREST stand-in for the flush sweep. */
function fakeClient(
  tables: Record<string, FakeRow[]>,
  opts: { failOnMessageId?: string } = {},
) {
  let clock = 0;
  const from = (table: string) => {
    const filters: Array<(row: FakeRow) => boolean> = [];
    let patch: Record<string, unknown> | null = null;
    let inserted: FakeRow | null = null;
    let max = Infinity;
    let single = false;
    const run = () => {
      if (inserted) {
        tables[table].push(inserted);
        return { data: null, error: null };
      }
      const rows = tables[table].filter((r) => filters.every((f) => f(r)));
      if (patch) {
        for (const r of rows) {
          Object.assign(r, patch, { updated_at: `t${++clock}` });
        }
      }
      const data = rows.slice(0, max).map((r) => ({ ...r }));
      return { data: single ? data[0] ?? null : data, error: null };
    };
    const add = (f: (row: FakeRow) => boolean) => {
      filters.push(f);
      return query;
    };
    const query = {
      select: () => query,
      update: (p: Record<string, unknown>) => {
        patch = p;
        return query;
      },
      insert: (row: Record<string, unknown>) => {
        inserted = {
          id: crypto.randomUUID(),
          status: "open",
          attempt_count: 0,
          luna_response: null,
          updated_at: `t${++clock}`,
          ...row,
        };
        return query;
      },
      eq: (k: string, v: unknown) => add((r) => r[k] === v),
      neq: (k: string, v: unknown) => add((r) => r[k] !== v),
      lt: (k: string, v: string) => add((r) => String(r[k]) < v),
      lte: (k: string, v: string) => add((r) => String(r[k]) <= v),
      gt: (k: string, v: string) => add((r) => String(r[k]) > v),
      gte: (k: string, v: string) => add((r) => String(r[k]) >= v),
      in: (k: string, v: unknown[]) => {
        if (v.length > ID_FILTER_CHUNK_SIZE) throw new Error("URL too long");
        if (v.includes(opts.failOnMessageId)) throw new Error("poison batch");
        return add((r) => v.includes(r[k]));
      },
      or: () => query,
      order: () => query,
      limit: (n: number) => {
        max = n;
        return query;
      },
      single: () => {
        single = true;
        return query;
      },
      maybeSingle: () => {
        single = true;
        return query;
      },
      throwOnError: () => query,
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve),
    };
    return query;
  };
  return { from } as never;
}

function batchRow(id: string, contact: string, over = {}): FakeRow {
  return {
    id,
    organization_id: "org",
    contact_address: contact,
    service: "whatsapp",
    status: "open",
    flush_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    attempt_count: 0,
    luna_response: null,
    message_ids: [],
    ...over,
  };
}

async function withLunaServer(
  run: (posted: string[][]) => Promise<void>,
): Promise<void> {
  const posted: string[][] = [];
  const realFetch = globalThis.fetch;
  Deno.env.set("LUNA_WHATSAPP_BATCH_URL", "https://luna.test/batch");
  Deno.env.set("LUNA_WEBHOOK_SECRET", "test");
  globalThis.fetch = async (input, init) => {
    const body = await new Request(input, init).json();
    posted.push(
      body.batchParts.map((p: { openbspId: string }) => p.openbspId),
    );
    return Response.json({ ok: true });
  };
  try {
    await run(posted);
  } finally {
    globalThis.fetch = realFetch;
    Deno.env.delete("LUNA_WHATSAPP_BATCH_URL");
    Deno.env.delete("LUNA_WEBHOOK_SECRET");
  }
}

function threadMessage(i: number, contact: string): FakeRow {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i * 10)).toISOString();
  return {
    ...incomingText({ id: `${contact}-${i}`, text: `m${i}` }),
    contact_address: contact,
    external_id: `wamid.${contact}.${i}`,
    timestamp: at,
    created_at: at,
  } as unknown as FakeRow;
}

Deno.test("sweep delivers an oversized stuck batch in order, without loss or repeats", async () => {
  const messages = Array.from({ length: 522 }, (_, i) => threadMessage(i, "c"));
  const ids = messages.map((m) => m.id);
  const tables = {
    messages,
    organizations: [{ id: "org", extra: null }],
    luna_whatsapp_batches: [
      batchRow("stale", "c", {
        status: "flushing",
        message_ids: ids.slice(0, 170),
      }),
      batchRow("open", "c", { message_ids: ids.slice(170) }),
    ],
  };
  await withLunaServer(async (posted) => {
    for (let i = 0; i < 25; i++) {
      await flushDueLunaWhatsAppBatches(fakeClient(tables));
    }
    assertEquals(posted.flat(), ids);
    assertEquals(
      posted.every((p) => p.length <= MAX_FLUSH_MESSAGES),
      true,
    );
  });
});

Deno.test("sweep still flushes other contacts when one batch fails", async () => {
  const tables = {
    messages: [threadMessage(1, "bad"), threadMessage(1, "good")],
    organizations: [{ id: "org", extra: null }],
    luna_whatsapp_batches: [
      batchRow("stale", "bad", {
        status: "flushing",
        message_ids: ["bad-1"],
      }),
      batchRow("bad-open", "bad", { message_ids: ["bad-1"] }),
      batchRow("good", "good", { message_ids: ["good-1"] }),
    ],
  };
  await withLunaServer(async (posted) => {
    const client = fakeClient(tables, { failOnMessageId: "bad-1" });
    await flushDueLunaWhatsAppBatches(client);
    assertEquals(posted, [["good-1"]]);
  });
});
