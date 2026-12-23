import { encodeBase64 } from "jsr:@std/encoding/base64";
import type { SupabaseClient } from "@supabase/supabase-js";
import ky from "ky";
import * as log from "./logger.ts";
import { downloadFromStorage } from "./media.ts";
import type {
  ButtonsMessageData,
  CarouselMessageData,
  Database,
  FlowMessageData,
  IncomingMessage,
  MessageRow,
  NfmReplyData,
  OrganizationRow,
  OutgoingMessage,
} from "./supabase.ts";
import { type MessageRowV0, toV1 } from "./messages-v0.ts";

export type LunaRecentMessagesPolicy = {
  hours: number;
  /** Floor of recent messages kept even when older than `hours`. */
  maxMessages: number;
  includeMedia: "batch_only" | "all_in_window";
};

/** Shared contact card for Luna batchParts / recentMessages (no vCard blob). */
export type LunaContact = {
  name: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  phones: Array<{
    phone: string;
    type?: string;
    waId?: string;
  }>;
};

/** Placeholder HTTPS URL while real Storage signing is disabled (RAM). */
export const LUNA_MEDIA_SIGNED_URL_PLACEHOLDER =
  "https://invalid.local/openbsp-media-unsigned";

/**
 * Pointer to inbound file bytes for Luna batchParts.
 *
 * Temporary: `signedDownloadUrl` is a valid-looking placeholder URL (signing
 * disabled — caused severe edge RAM). Luna still receives `base64Data`.
 * Re-enable real signed URLs later once hydrate is safe.
 */
export type LunaMediaRef = {
  /** Placeholder HTTPS URL until signed-URL generation is re-enabled. */
  signedDownloadUrl: string;
  mimeType?: string;
  size?: number;
  /** Content hash segment from the storage path (base64url SHA-256). */
  sha256?: string;
  name?: string;
};

export type LunaRecentMessage = {
  /** WhatsApp message id (WAMID), when known. */
  id?: string;
  /**
   * OpenBSP `messages.id` (same value returned from POST /rest/v1/messages).
   * Lets consumers join an outbound send to the later batch echo without
   * matching on body text.
   */
  openbspId: string;
  direction: "incoming" | "outgoing";
  timestamp: string;
  kind:
    | "text"
    | "image"
    | "audio"
    | "document"
    | "video"
    | "button"
    | "contacts"
    | "flow_reply"
    | "other";
  text?: string;
  /** Reply-button / list / template-button id when `kind` is `button`. */
  buttonId?: string;
  /** Shared WhatsApp contact cards when `kind` is `contacts`. */
  contacts?: LunaContact[];
  /**
   * WhatsApp Flow completion (`nfm_reply`) fields when `kind` is `flow_reply`.
   * `flowToken` is lifted from parsed `response.flow_token` when present.
   */
  flowName?: string;
  flowToken?: string;
  response?: Record<string, unknown>;
  mimeType?: string;
  /**
   * Legacy inline bytes. recentMessages unchanged in phase 1 (may be `null`
   * for `batch_only` / non-quoted media). No signed URLs here yet.
   */
  base64Data?: string | null;
  fileName?: string;
  /** WhatsApp message id (WAMID) this message replies to, when present. */
  replyToId?: string;
  /**
   * OpenBSP `messages.id` of the message referenced by `replyToId`, when we
   * can resolve that WAMID in-thread. Luna keys outbound sends by OpenBSP id
   * (WAMID is attached asynchronously), so cancel/quote joins need this.
   */
  replyToOpenbspId?: string;
  /** True when the WhatsApp message was forwarded. */
  forwarded?: boolean;
};

export type LunaBatchPart = {
  /** WhatsApp message id (WAMID) for this inbound part. */
  id: string;
  /**
   * OpenBSP `messages.id` for this part (same value as on `recentMessages`).
   * Stable key for the inbound row; WAMID is Meta’s id on `id`.
   */
  openbspId: string;
  kind:
    | "text"
    | "image"
    | "audio"
    | "document"
    | "button"
    | "contacts"
    | "flow_reply";
  text?: string;
  /** Reply-button / list / template-button id when `kind` is `button`. */
  buttonId?: string;
  /** Shared WhatsApp contact cards when `kind` is `contacts`. */
  contacts?: LunaContact[];
  /**
   * WhatsApp Flow completion (`nfm_reply`) fields when `kind` is `flow_reply`.
   * `flowToken` is lifted from parsed `response.flow_token` when present.
   */
  flowName?: string;
  flowToken?: string;
  response?: Record<string, unknown>;
  mimeType?: string;
  /**
   * Legacy inline bytes. Always sent in phase 1 (dual-send with `media`).
   * Omitted only when `LUNA_BATCH_MEDIA_REF=1` (phase 2) and `media` is set.
   */
  base64Data?: string;
  /**
   * Signed download URL (+ optional Storage metadata) for inbound file bytes.
   * Always set on image/audio/document batchParts when signing succeeds.
   */
  media?: LunaMediaRef;
  fileName?: string;
  /** WhatsApp message id (WAMID) this part replies to, when present. */
  replyToId?: string;
  /**
   * OpenBSP `messages.id` of the message referenced by `replyToId`, when we
   * can resolve that WAMID in-thread. Luna keys outbound sends by OpenBSP id
   * (WAMID is attached asynchronously), so cancel/quote joins need this.
   */
  replyToOpenbspId?: string;
  /** True when the WhatsApp message was forwarded. */
  forwarded?: boolean;
};

export type LunaWhatsAppBatchPayload = {
  idempotencyKey: string;
  senderPhone: string;
  receivedAt: string;
  contextHours: number;
  contextMaxMessages: number;
  recentMessagesPolicy: LunaRecentMessagesPolicy;
  recentMessages: LunaRecentMessage[];
  batchParts: LunaBatchPart[];
};

export type LunaWhatsAppBatchRow =
  Database["public"]["Tables"]["luna_whatsapp_batches"]["Row"];

const DEFAULT_CONTEXT_HOURS = 3;
const DEFAULT_CONTEXT_MAX_MESSAGES = 20;
/** Forwarded messages often arrive with a follow-up in the same burst. */
export const FORWARDED_DEBOUNCE_SECONDS = 2;
/** Pull other inbound msgs with Meta timestamp within ± this of the batch. */
export const SIBLING_TIMESTAMP_WINDOW_MS = 1_000;
/**
 * Sibling candidates must also be recent inserts (or still in an open batch).
 * Stops re-absorbing old already-sent rows that share a Meta second after the
 * sent-batch lookback expires.
 */
export const SIBLING_CREATED_WITHIN_MS = 30_000;
/** Look back this far for `sent`/`flushing` batches when skipping delivered ids. */
export const RECENTLY_SENT_LOOKBACK_MS = 60_000;
const MAX_FLUSH_ATTEMPTS = 5;
const STALE_FLUSHING_MS = 5 * 60 * 1000;
/**
 * Max ids per `.in()` filter. PostgREST filters travel in the URL, and a few
 * hundred uuids make it too long for the request to be sent at all.
 */
export const ID_FILTER_CHUNK_SIZE = 100;
/**
 * Max messages and inlined media bytes per Luna POST. Media is held in memory
 * as base64, so an unbounded batch kills the edge worker mid-flush. The rest
 * goes back to the contact's open batch for the next sweep.
 */
export const MAX_FLUSH_MESSAGES = 30;
export const MAX_FLUSH_MEDIA_BYTES = 15 * 1024 * 1024;
const SUPPORTED_FILE_KINDS = new Set(["audio", "image", "document", "video"]);

/** Cap inlined Luna media so one file cannot melt flush / Luna JSON parse. */
export const MAX_LUNA_MEDIA_BYTES = 5 * 1024 * 1024;

/** Luna batchParts has no video kind — stub so the event still reaches Luna. */
export function unsupportedVideoPlaceholderText(
  caption?: string | null,
): string {
  const stub = "[unsupported video]";
  const trimmed = caption?.trim();
  return trimmed ? `${stub} ${trimmed}` : stub;
}

/** Oversized image/audio/document — stub as text instead of huge base64. */
export function unsupportedOversizedMediaPlaceholderText(
  caption?: string | null,
): string {
  const stub = "[unsupported: exceeded size more than 5MB]";
  const trimmed = caption?.trim();
  return trimmed ? `${stub} ${trimmed}` : stub;
}

export function exceedsLunaMediaByteCap(size: number): boolean {
  return size > MAX_LUNA_MEDIA_BYTES;
}

/** Video bytes must never be inlined — they poison reply-context batches. */
export function shouldInlineLunaMediaBytes(kind: string): boolean {
  return kind !== "video";
}

/** Luna marks inbound messages read/typing when it starts handling a batch. */
function messageLikelyDeliveredToLuna(
  status: MessageRow["status"],
): boolean {
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return false;
  }
  const record = status as Record<string, unknown>;
  return record.read != null || record.typing != null;
}

/** Runs an `.in()` query in URL-safe chunks. Row order is not preserved. */
export async function selectInChunks<T>(
  ids: string[],
  selectChunk: (chunk: string[]) => PromiseLike<{ data: T[] | null }>,
  chunkSize = ID_FILTER_CHUNK_SIZE,
): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const { data } = await selectChunk(ids.slice(i, i + chunkSize));
    rows.push(...(data ?? []));
  }
  return rows;
}

/**
 * Splits ordered message ids into what fits in one Luna POST and the rest.
 * Always sends at least one message, so a batch cannot stall on its first id.
 */
export function splitMessageIdsForFlush(
  messageIds: string[],
  mediaBytesById: Map<string, number>,
  maxMessages = MAX_FLUSH_MESSAGES,
  maxMediaBytes = MAX_FLUSH_MEDIA_BYTES,
): { head: string[]; rest: string[] } {
  let bytes = 0;
  let count = 0;
  for (const id of messageIds) {
    bytes += mediaBytesById.get(id) ?? 0;
    if (count > 0 && (count >= maxMessages || bytes > maxMediaBytes)) break;
    count++;
  }
  return { head: messageIds.slice(0, count), rest: messageIds.slice(count) };
}

/** Bytes this message adds to a Luna POST (0 when it is sent as text). */
export function inlinedMediaBytes(content: MessageRow["content"]): number {
  const file = content as {
    type?: string;
    kind?: string;
    file?: { size?: number };
  };
  if (file?.type !== "file" || !file.kind) return 0;
  if (!shouldInlineLunaMediaBytes(file.kind)) return 0;
  const size = file.file?.size ?? 0;
  return exceedsLunaMediaByteCap(size) ? 0 : size;
}

async function findOpenBatchForContact(
  client: SupabaseClient<Database>,
  batch: Pick<
    LunaWhatsAppBatchRow,
    "organization_id" | "contact_address" | "service"
  >,
): Promise<LunaWhatsAppBatchRow | null> {
  const { data } = await client
    .from("luna_whatsapp_batches")
    .select()
    .eq("organization_id", batch.organization_id)
    .eq("contact_address", batch.contact_address)
    .eq("service", batch.service)
    .eq("status", "open")
    .maybeSingle();
  return data;
}

/** Fields used to order messages for Luna batchParts / merges. */
export type MessageTimeOrderFields = {
  id: string;
  timestamp: string;
  /** 0-based index in Meta webhook `messages` / `message_echoes` array. */
  webhook_index?: number | null;
  created_at?: string | null;
};

/**
 * Meta WhatsApp timestamps are second-precision; ties are common.
 * Prefer Meta time, then Meta webhook array index, then ingest `created_at`,
 * then enqueue index, then id.
 */
export function compareMessagesForLunaOrder(
  a: MessageTimeOrderFields,
  b: MessageTimeOrderFields,
  enqueueIndex?: Map<string, number>,
): number {
  if (a.timestamp !== b.timestamp) {
    return a.timestamp < b.timestamp ? -1 : 1;
  }
  const wa = a.webhook_index;
  const wb = b.webhook_index;
  if (wa != null && wb != null && wa !== wb) return wa - wb;
  // Prefer the row that still knows its Meta payload position.
  if (wa != null && wb == null) return -1;
  if (wa == null && wb != null) return 1;
  const ca = a.created_at ?? "";
  const cb = b.created_at ?? "";
  if (ca !== cb) return ca < cb ? -1 : 1;
  if (enqueueIndex) {
    const ia = enqueueIndex.get(a.id);
    const ib = enqueueIndex.get(b.id);
    if (ia != null && ib != null && ia !== ib) return ia - ib;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortMessageRowsForLunaOrder<T extends MessageTimeOrderFields>(
  rows: T[],
  enqueueOrderIds?: string[],
): T[] {
  const enqueueIndex = enqueueOrderIds
    ? new Map(enqueueOrderIds.map((id, i) => [id, i]))
    : undefined;
  return [...rows].sort((a, b) =>
    compareMessagesForLunaOrder(a, b, enqueueIndex)
  );
}

export function sortMessageIdsForLunaOrder(
  messageIds: string[],
  byId: Map<
    string,
    {
      timestamp?: string;
      webhook_index?: number | null;
      created_at?: string | null;
    }
  >,
): string[] {
  const enqueueIndex = new Map(messageIds.map((id, i) => [id, i]));
  return [...messageIds].sort((a, b) =>
    compareMessagesForLunaOrder(
      {
        id: a,
        timestamp: byId.get(a)?.timestamp ?? "",
        webhook_index: byId.get(a)?.webhook_index,
        created_at: byId.get(a)?.created_at,
      },
      {
        id: b,
        timestamp: byId.get(b)?.timestamp ?? "",
        webhook_index: byId.get(b)?.webhook_index,
        created_at: byId.get(b)?.created_at,
      },
      enqueueIndex,
    )
  );
}

async function sortMessageIdsByTimestamp(
  client: SupabaseClient<Database>,
  messageIds: string[],
): Promise<string[]> {
  if (messageIds.length <= 1) return messageIds;

  const messages = await selectInChunks(messageIds, (chunk) =>
    client
      .from("messages")
      .select("id, timestamp, webhook_index, created_at")
      .in("id", chunk)
      .throwOnError());

  const byId = new Map(
    messages.map((
      row: {
        id: string;
        timestamp: string;
        webhook_index: number | null;
        created_at: string | null;
      },
    ) => [
      row.id,
      {
        timestamp: row.timestamp,
        webhook_index: row.webhook_index,
        created_at: row.created_at,
      },
    ]),
  );
  return sortMessageIdsForLunaOrder(messageIds, byId);
}

/**
 * Message ids from a stale/failed flushing batch that still need Luna.
 * Skips ids Luna already handled (read/typing) so we never re-deliver.
 * If the batch itself has a luna_response, treat all ids as already delivered.
 */
async function undeliveredMessageIdsFromBatch(
  client: SupabaseClient<Database>,
  batch: LunaWhatsAppBatchRow,
): Promise<string[]> {
  if (batch.luna_response != null) return [];
  if (batch.message_ids.length === 0) return [];

  const messages = await selectInChunks(batch.message_ids, (chunk) =>
    client
      .from("messages")
      .select("id, status, timestamp, webhook_index, created_at")
      .in("id", chunk)
      .throwOnError());

  type StatusRow = {
    id: string;
    status: MessageRow["status"];
    timestamp: string;
    webhook_index?: number | null;
    created_at?: string | null;
  };
  const rows = messages as StatusRow[];
  const found = new Set(rows.map((row) => row.id));
  const undelivered = sortMessageRowsForLunaOrder(
    rows.filter((row) => !messageLikelyDeliveredToLuna(row.status)),
  ).map((row) => row.id);

  // Preserve ids that vanished from messages — safer to retry than drop.
  for (const id of batch.message_ids) {
    if (!found.has(id)) undelivered.push(id);
  }
  return undelivered;
}

/**
 * Merge undelivered ids into an existing open batch (timestamp order), then
 * close `flushingBatch` as sent. Never reopens flushing when open already
 * exists — that unique-index conflict was bricking the minute flush cron.
 */
async function mergeFlushingIntoOpenBatch(
  client: SupabaseClient<Database>,
  flushingBatch: LunaWhatsAppBatchRow,
  openBatch: LunaWhatsAppBatchRow,
): Promise<void> {
  const undelivered = await undeliveredMessageIdsFromBatch(
    client,
    flushingBatch,
  );
  const openIds = new Set(openBatch.message_ids);
  const toMerge = undelivered.filter((id) => !openIds.has(id));

  if (toMerge.length > 0) {
    const mergedIds = await sortMessageIdsByTimestamp(client, [
      ...toMerge,
      ...openBatch.message_ids,
    ]);
    await client
      .from("luna_whatsapp_batches")
      .update({
        message_ids: mergedIds,
        // Become due immediately so this same sweep can flush them.
        flush_at: new Date().toISOString(),
      })
      .eq("id", openBatch.id)
      .eq("status", "open")
      .throwOnError();
  }

  await client
    .from("luna_whatsapp_batches")
    .update({
      status: "sent",
      luna_response: {
        skipped: true,
        reason: toMerge.length > 0
          ? "merged_into_open_batch"
          : "abandoned_stale_flushing_open_exists",
        openBatchId: openBatch.id,
        mergedMessageIds: toMerge,
      },
      error_message: null,
    })
    .eq("id", flushingBatch.id)
    .eq("status", "flushing")
    .throwOnError();

  log.info("Reclaimed stale flushing Luna WhatsApp batch into open", {
    flushingBatchId: flushingBatch.id,
    openBatchId: openBatch.id,
    mergedCount: toMerge.length,
  });
}

/**
 * Puts message ids back into the contact's open batch, creating it if needed.
 * New messages are appended to the open batch concurrently, so the update only
 * applies to the version that was read, and retries otherwise.
 */
async function requeueMessageIds(
  client: SupabaseClient<Database>,
  batch: LunaWhatsAppBatchRow,
  messageIds: string[],
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = new Date().toISOString();
    const openBatch = await findOpenBatchForContact(client, batch);

    if (!openBatch) {
      const { error } = await client.from("luna_whatsapp_batches").insert({
        organization_id: batch.organization_id,
        contact_address: batch.contact_address,
        service: batch.service,
        message_ids: messageIds,
        flush_at: now,
      });
      if (!error) return;
      // Another open batch appeared for this contact: merge into it instead.
      if (error.code === "23505") continue;
      throw error;
    }

    const { data: updated } = await client
      .from("luna_whatsapp_batches")
      .update({
        message_ids: await sortMessageIdsByTimestamp(client, [
          ...new Set([...messageIds, ...openBatch.message_ids]),
        ]),
        flush_at: now,
      })
      .eq("id", openBatch.id)
      .eq("status", "open")
      .eq("updated_at", openBatch.updated_at)
      .select("id")
      .maybeSingle()
      .throwOnError();
    if (updated) return;
  }

  throw new Error("Could not requeue Luna WhatsApp batch overflow");
}

/**
 * After a failed flush (or stale reclaim with no sibling open), return the
 * batch to `open` — or merge into an existing open batch if one appeared
 * while we were flushing (unique index on one open per contact).
 */
async function releaseFlushingBatchToOpenOrMerge(
  client: SupabaseClient<Database>,
  batch: LunaWhatsAppBatchRow,
  patch: {
    attempt_count: number;
    error_message: string | null;
    flush_at: string;
    idempotency_key?: string | null;
    luna_response?: LunaWhatsAppBatchRow["luna_response"];
  },
): Promise<void> {
  const openBatch = await findOpenBatchForContact(client, batch);
  if (openBatch) {
    await mergeFlushingIntoOpenBatch(client, batch, openBatch);
    return;
  }

  const { error } = await client
    .from("luna_whatsapp_batches")
    .update({
      status: "open",
      attempt_count: patch.attempt_count,
      error_message: patch.error_message,
      flush_at: patch.flush_at,
      ...(patch.idempotency_key !== undefined && {
        idempotency_key: patch.idempotency_key,
      }),
      ...(patch.luna_response !== undefined && {
        luna_response: patch.luna_response,
      }),
    })
    .eq("id", batch.id)
    .eq("status", "flushing");

  if (!error) return;

  // Race: an open batch appeared between our check and update.
  const racedOpen = await findOpenBatchForContact(client, batch);
  if (racedOpen) {
    await mergeFlushingIntoOpenBatch(client, batch, racedOpen);
    return;
  }

  throw error;
}

/**
 * Stale `flushing` rows must not be bulk-updated to `open` — if the contact
 * already has an open batch, that unique violation aborts the whole cron
 * sweep and leaves every overdue batch stuck.
 */
async function reclaimStaleFlushingBatches(
  client: SupabaseClient<Database>,
  limit = 50,
): Promise<void> {
  const staleBefore = new Date(Date.now() - STALE_FLUSHING_MS).toISOString();
  const { data: stale } = await client
    .from("luna_whatsapp_batches")
    .select()
    .eq("status", "flushing")
    .lt("updated_at", staleBefore)
    .order("updated_at", { ascending: true })
    .limit(limit);

  for (const batch of stale ?? []) {
    // One bad batch must not stop the sweep for every other contact.
    try {
      await releaseFlushingBatchToOpenOrMerge(client, batch, {
        // The worker died mid-flush: count it, so a batch that keeps killing
        // workers ends up `failed` instead of looping forever.
        attempt_count: batch.attempt_count + 1,
        error_message: "Flush did not finish",
        flush_at: batch.flush_at,
      });
    } catch (error) {
      log.error("Failed to reclaim stale flushing Luna WhatsApp batch", {
        batchId: batch.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Debounce before flushing a Luna batch for this message.
 * - Forwarded: 2s so a same-burst follow-up can join the open batch.
 * - Everything else (incl. button/list taps and Flow completions): 0 —
 *   flush immediately.
 */
export function lunaWhatsAppBatchDebounceSecondsForMessage(
  message: MessageRow,
): number {
  const content = normalizeMessageRow(message).content as IncomingMessage;
  if (content.forwarded) return FORWARDED_DEBOUNCE_SECONDS;
  return 0;
}

export function lunaWhatsAppBatchContextHours(
  org?: OrganizationRow | null,
): number {
  const orgHours =
    (org?.extra as { luna_whatsapp_batch_context_hours?: number } | null)
      ?.luna_whatsapp_batch_context_hours;
  if (typeof orgHours === "number" && orgHours > 0) return orgHours;

  const raw = Deno.env.get("LUNA_WHATSAPP_BATCH_CONTEXT_HOURS");
  const parsed = raw ? Number.parseInt(raw, 10) : DEFAULT_CONTEXT_HOURS;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CONTEXT_HOURS;
}

export function lunaWhatsAppBatchContextMaxMessages(
  org?: OrganizationRow | null,
): number {
  const orgMax = (org?.extra as {
    luna_whatsapp_batch_context_max_messages?: number;
  } | null)?.luna_whatsapp_batch_context_max_messages;
  if (typeof orgMax === "number" && orgMax > 0) return orgMax;

  const raw = Deno.env.get("LUNA_WHATSAPP_BATCH_CONTEXT_MAX_MESSAGES");
  const parsed = raw ? Number.parseInt(raw, 10) : DEFAULT_CONTEXT_MAX_MESSAGES;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CONTEXT_MAX_MESSAGES;
}

export function normalizeSenderPhone(contactAddress: string): string {
  return contactAddress.replace(/\D/g, "");
}

/**
 * Reserved for phase 2 (omit base64 once real signed URLs work). Currently
 * unused on the flush path — we always send `base64Data` while signed URLs
 * are placeholders.
 */
export function lunaBatchMediaRefEnabled(): boolean {
  return Deno.env.get("LUNA_BATCH_MEDIA_REF") === "1";
}

/**
 * Map an OpenBSP internal media URI to the Storage object path in bucket
 * `media`. Returns null when the URI is not an internal media pointer (e.g.
 * still a WhatsApp media id after a failed download).
 */
export function storagePathFromInternalMediaUri(uri: string): string | null {
  if (!uri.startsWith("internal://media/")) return null;
  const path = uri.slice("internal://media/".length).replace(/^\/+/, "");
  return path.length > 0 ? path : null;
}

/**
 * Build a Luna `media` pointer. Signed URLs are temporarily a valid HTTPS
 * placeholder (no Storage signing) to avoid edge RAM pressure; Luna uses
 * `base64Data`.
 */
export function lunaMediaRefFromFile(file: {
  uri: string;
  mime_type: string;
  size: number;
  name?: string;
}): LunaMediaRef | null {
  const path = storagePathFromInternalMediaUri(file.uri);
  if (!path) return null;
  const sha256 = path.split("/").filter(Boolean).pop();
  return {
    signedDownloadUrl: LUNA_MEDIA_SIGNED_URL_PLACEHOLDER,
    mimeType: file.mime_type,
    size: file.size,
    ...(sha256 && { sha256 }),
    ...(file.name && { name: file.name }),
  };
}

function normalizeMessageRow(row: MessageRow): MessageRow {
  const content = row.content as { version?: string };
  if (content.version === "1") return row;
  const converted = toV1(row as unknown as MessageRowV0);
  if (!converted) return row;
  return converted;
}

function lunaKindFromFileMime(
  mimeType: string,
): "image" | "audio" | "document" | "video" | "other" {
  const mime = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  // Documents: PDF/Office/etc, CSV and other text attachments WhatsApp sends
  // as documents (text/csv, text/plain, …).
  if (mime.startsWith("application/") || mime.startsWith("text/")) {
    return "document";
  }
  return "other";
}

/** Map a MIME type to a Luna batchParts file kind (not video/other). */
export function batchPartKindFromMime(
  mimeType: string,
): "image" | "audio" | "document" | null {
  const kind = lunaKindFromFileMime(mimeType);
  if (kind === "audio" || kind === "image" || kind === "document") return kind;
  return null;
}

/**
 * Resolve Luna batchParts file kind. Prefer OpenBSP's stored inbound
 * `content.kind === "document"` so text/csv etc. are not dropped by MIME alone.
 */
export function lunaBatchPartFileKind(
  contentKind: string,
  mimeType: string,
): "image" | "audio" | "document" | null {
  if (contentKind === "document") return "document";
  return batchPartKindFromMime(mimeType);
}

async function fileToBase64(
  client: SupabaseClient<Database>,
  uri: string,
): Promise<string | null> {
  if (!uri.startsWith("internal://media/")) return null;
  try {
    const blob = await downloadFromStorage(client, uri);
    const buffer = await blob.arrayBuffer();
    return encodeBase64(new Uint8Array(buffer));
  } catch (error) {
    log.warn("Failed to read media for Luna WhatsApp batch", {
      uri,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function replyToIdFromContent(
  content: IncomingMessage | OutgoingMessage,
): string | undefined {
  return content.re_message_id || undefined;
}

/** Map WhatsApp external_id (WAMID) → OpenBSP `messages.id` for reply joins. */
export function openbspIdByExternalIdFromRows(
  rows: Iterable<MessageRow>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.external_id) map.set(row.external_id, row.id);
  }
  return map;
}

/**
 * OpenBSP id for `replyToId` when that WAMID is in `openbspIdByExternalId`.
 * Pure helper for tests and batch/recent context enrichment.
 */
export function replyToOpenbspIdFromMap(
  replyToId: string | undefined,
  openbspIdByExternalId: Map<string, string>,
): string | undefined {
  if (!replyToId) return undefined;
  return openbspIdByExternalId.get(replyToId);
}

function lunaButtonTapFromContent(
  content: IncomingMessage,
): { buttonId: string; text: string } | null {
  if (content.type !== "data") return null;

  if (content.kind === "button") {
    const payload = content.data.payload?.trim() ?? "";
    const text = content.data.text?.trim() ?? "";
    if (!payload && !text) return null;
    return { buttonId: payload || text, text: text || payload };
  }

  if (content.kind === "interactive") {
    const data = content.data;
    if (data.type === "button_reply") {
      const buttonId = data.button_reply.id?.trim() ?? "";
      const text = data.button_reply.title?.trim() ?? "";
      if (!buttonId && !text) return null;
      return { buttonId: buttonId || text, text: text || buttonId };
    }
    if (data.type === "list_reply") {
      const buttonId = data.list_reply.id?.trim() ?? "";
      const text = data.list_reply.title?.trim() ?? "";
      if (!buttonId && !text) return null;
      return { buttonId: buttonId || text, text: text || buttonId };
    }
  }

  return null;
}

function lunaOutgoingButtonsText(data: ButtonsMessageData): string {
  const body = data.body?.trim() ?? "";
  const labels = (data.buttons ?? [])
    .map((button) => {
      if (button.type === "website") {
        const title = button.title?.trim() ?? "";
        const url = button.url?.trim() ?? "";
        if (!title && !url) return "";
        return url ? `${title || "Link"} (${url})` : title;
      }
      return button.title?.trim() ?? "";
    })
    .filter((title): title is string => Boolean(title));
  if (labels.length === 0) return body;
  const suffix = `[${labels.join(" / ")}]`;
  return body ? `${body}\n${suffix}` : suffix;
}

function lunaOutgoingCarouselText(data: CarouselMessageData): string {
  const body = data.body?.trim() ?? "";
  const cardCount = data.cards?.length ?? 0;
  const suffix = cardCount > 0
    ? `[Carousel: ${cardCount} card${cardCount === 1 ? "" : "s"}]`
    : "[Carousel]";
  return body ? `${body}\n${suffix}` : suffix;
}

function lunaOutgoingFlowText(data: FlowMessageData): string {
  const body = data.body?.trim() ?? "";
  const cta = data.flow_cta?.trim() ?? "";
  if (!cta) return body;
  const suffix = `[Flow: ${cta}]`;
  return body ? `${body}\n${suffix}` : suffix;
}

function parseFlowReplyResponse(
  data: NfmReplyData,
): Record<string, unknown> | undefined {
  if (
    data.response && typeof data.response === "object" &&
    !Array.isArray(data.response)
  ) {
    return data.response as Record<string, unknown>;
  }
  if (typeof data.response_json !== "string" || !data.response_json.trim()) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(data.response_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // leave unparsed
  }
  return undefined;
}

/** Map inbound WhatsApp Flow completion (`nfm_reply` / `flow-reply`) for Luna. */
export function lunaFlowReplyFromContent(
  content: IncomingMessage,
): {
  text: string;
  flowName?: string;
  flowToken?: string;
  response?: Record<string, unknown>;
} | null {
  if (content.type !== "data" || content.kind !== "flow-reply") return null;

  const data = content.data;
  const response = parseFlowReplyResponse(data);
  const flowToken = stringField(response ?? null, "flow_token");
  const flowName = data.name?.trim() || undefined;
  const body = data.body?.trim() ?? "";
  const text = body ||
    (flowToken ? `[Flow completed: ${flowToken}]` : "[Flow completed]");

  return {
    text,
    ...(flowName && { flowName }),
    ...(flowToken && { flowToken }),
    ...(response && { response }),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringField(
  record: Record<string, unknown> | null,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Normalize WhatsApp contact cards; drop vCard blobs (large / unused by Luna). */
export function lunaContactsFromContentData(
  data: unknown,
): LunaContact[] {
  if (!Array.isArray(data)) return [];

  const contacts: LunaContact[] = [];
  for (const item of data) {
    const row = asRecord(item);
    if (!row) continue;

    const nameObj = asRecord(row.name);
    const orgObj = asRecord(row.org);
    const formattedName = stringField(nameObj, "formatted_name");
    const firstName = stringField(nameObj, "first_name");
    const lastName = stringField(nameObj, "last_name");
    const company = stringField(orgObj, "company");

    const phones: LunaContact["phones"] = [];
    if (Array.isArray(row.phones)) {
      for (const phoneRow of row.phones) {
        const phoneObj = asRecord(phoneRow);
        const phone = stringField(phoneObj, "phone");
        if (!phone) continue;
        const type = stringField(phoneObj, "type");
        const waId = stringField(phoneObj, "wa_id");
        phones.push({
          phone,
          ...(type && { type }),
          ...(waId && { waId }),
        });
      }
    }

    const name = formattedName ||
      [firstName, lastName].filter(Boolean).join(" ") ||
      company ||
      phones[0]?.phone;
    if (!name) continue;

    contacts.push({
      name,
      ...(firstName && { firstName }),
      ...(lastName && { lastName }),
      ...(company && { company }),
      phones,
    });
  }
  return contacts;
}

export function lunaContactsText(contacts: LunaContact[]): string {
  const lines = contacts.map((contact) => {
    const phoneBits = contact.phones.map((p) => {
      const wa = p.waId ? ` (wa:${p.waId})` : "";
      return `${p.phone}${wa}`;
    });
    const company = contact.company ? ` @ ${contact.company}` : "";
    const phones = phoneBits.length ? ` — ${phoneBits.join(", ")}` : "";
    return `${contact.name}${company}${phones}`;
  });
  return [`[אנשי קשר]`, ...lines].join("\n");
}

function lunaContextFields(
  content: IncomingMessage | OutgoingMessage,
  openbspIdByExternalId?: Map<string, string>,
): {
  replyToId?: string;
  replyToOpenbspId?: string;
  forwarded?: boolean;
} {
  const replyToId = replyToIdFromContent(content);
  const replyToOpenbspId = openbspIdByExternalId
    ? replyToOpenbspIdFromMap(replyToId, openbspIdByExternalId)
    : undefined;
  return {
    ...(replyToId && { replyToId }),
    ...(replyToOpenbspId && { replyToOpenbspId }),
    ...(content.forwarded && { forwarded: true as const }),
  };
}

function collectReplyToIds(rows: MessageRow[]): Set<string> {
  const ids = new Set<string>();
  for (const message of rows) {
    const content = normalizeMessageRow(message).content as IncomingMessage;
    const replyToId = replyToIdFromContent(content);
    if (replyToId) ids.add(replyToId);
  }
  return ids;
}

async function messageToLunaRecent(
  client: SupabaseClient<Database>,
  message: MessageRow,
  opts: {
    includeMedia: boolean;
    openbspIdByExternalId?: Map<string, string>;
  },
): Promise<LunaRecentMessage | null> {
  const row = normalizeMessageRow(message);
  const content = row.content as IncomingMessage | OutgoingMessage;
  const base = {
    ...(row.external_id ? { id: row.external_id } : {}),
    openbspId: row.id,
    direction: row.direction === "outgoing"
      ? "outgoing" as const
      : "incoming" as const,
    timestamp: row.timestamp,
    ...lunaContextFields(content, opts.openbspIdByExternalId),
  };

  const flowReply = content.type === "data"
    ? lunaFlowReplyFromContent(content as IncomingMessage)
    : null;
  if (flowReply) {
    return {
      ...base,
      kind: "flow_reply",
      text: flowReply.text,
      ...(flowReply.flowName && { flowName: flowReply.flowName }),
      ...(flowReply.flowToken && { flowToken: flowReply.flowToken }),
      ...(flowReply.response && { response: flowReply.response }),
    };
  }

  const tap = content.type === "data" && content.kind !== "buttons"
    ? lunaButtonTapFromContent(content as IncomingMessage)
    : null;
  if (tap) {
    return {
      ...base,
      kind: "button",
      text: tap.text,
      buttonId: tap.buttonId,
    };
  }

  if (content.type === "data" && content.kind === "buttons") {
    return {
      ...base,
      kind: "text",
      text: lunaOutgoingButtonsText(content.data),
    };
  }

  if (content.type === "data" && content.kind === "carousel") {
    return {
      ...base,
      kind: "text",
      text: lunaOutgoingCarouselText(content.data),
    };
  }

  if (content.type === "data" && content.kind === "flow") {
    return {
      ...base,
      kind: "text",
      text: lunaOutgoingFlowText(content.data),
    };
  }

  if (content.type === "data" && content.kind === "interactive") {
    const interactive = content.data;
    if (interactive.type === "flow") {
      const body = interactive.body?.text?.trim() ?? "";
      const cta = interactive.action.parameters.flow_cta?.trim() ?? "";
      const suffix = cta ? `[Flow: ${cta}]` : "";
      const text = body && suffix ? `${body}\n${suffix}` : body || suffix;
      if (!text) return null;
      return { ...base, kind: "text", text };
    }
  }

  if (content.type === "data" && content.kind === "contacts") {
    const contacts = lunaContactsFromContentData(content.data);
    if (contacts.length === 0) return null;
    return {
      ...base,
      kind: "contacts",
      contacts,
      text: lunaContactsText(contacts),
    };
  }

  if (content.type === "text") {
    return {
      ...base,
      kind: "text",
      text: content.text,
    };
  }

  if (content.type === "file" && SUPPORTED_FILE_KINDS.has(content.kind)) {
    const mimeType = content.file.mime_type;
    // Prefer OpenBSP's stored file kind (e.g. WhatsApp document) over MIME guess.
    const kind = content.kind === "audio" || content.kind === "image" ||
        content.kind === "document" || content.kind === "video"
      ? content.kind
      : lunaKindFromFileMime(mimeType);
    const oversized = exceedsLunaMediaByteCap(content.file.size);
    const text = kind === "video" && !content.text?.trim()
      ? unsupportedVideoPlaceholderText()
      : oversized && !content.text?.trim()
      ? unsupportedOversizedMediaPlaceholderText()
      : content.text;
    const recent: LunaRecentMessage = {
      ...base,
      kind,
      text,
      mimeType,
      fileName: content.file.name,
    };
    // Phase 1: recentMessages unchanged — no media refs / signed URLs here.
    // Never inline video bytes — a single large video pulled in via
    // reply-context previously blew up every later flush for the contact
    // (~10MB JSON parse failures on Luna). Also skip >5MB files.
    let base64Data: string | null = null;
    if (
      opts.includeMedia && shouldInlineLunaMediaBytes(kind) && !oversized
    ) {
      base64Data = await fileToBase64(client, content.file.uri);
    }
    return { ...recent, base64Data };
  }

  return {
    ...base,
    kind: "other",
    text: content.type === "data" ? JSON.stringify(content.data) : undefined,
  };
}

async function messageToBatchPart(
  client: SupabaseClient<Database>,
  message: MessageRow,
  openbspIdByExternalId?: Map<string, string>,
): Promise<LunaBatchPart | LunaBatchPart[] | null> {
  const row = normalizeMessageRow(message);
  const content = row.content as IncomingMessage;
  // Luna requires batchParts[].id; skip rather than 422 when WhatsApp id is missing.
  if (!row.external_id) {
    log.warn("Skipping Luna batch part without external_id", {
      messageId: row.id,
    });
    return null;
  }
  const base = {
    id: row.external_id,
    openbspId: row.id,
    ...lunaContextFields(content, openbspIdByExternalId),
  };

  if (content.type === "text" && content.text?.trim()) {
    return { ...base, kind: "text", text: content.text.trim() };
  }

  const flowReply = lunaFlowReplyFromContent(content);
  if (flowReply) {
    return {
      ...base,
      kind: "flow_reply",
      text: flowReply.text,
      ...(flowReply.flowName && { flowName: flowReply.flowName }),
      ...(flowReply.flowToken && { flowToken: flowReply.flowToken }),
      ...(flowReply.response && { response: flowReply.response }),
    };
  }

  const tap = lunaButtonTapFromContent(content);
  if (tap) {
    return {
      ...base,
      kind: "button",
      text: tap.text,
      buttonId: tap.buttonId,
    };
  }

  if (content.type === "data" && content.kind === "contacts") {
    const contacts = lunaContactsFromContentData(content.data);
    if (contacts.length === 0) return null;
    return {
      ...base,
      kind: "contacts",
      contacts,
      text: lunaContactsText(contacts),
    };
  }

  if (content.type !== "file" || !SUPPORTED_FILE_KINDS.has(content.kind)) {
    return null;
  }

  // Video is not a Luna batchParts file kind. Stub as text so Luna still sees
  // the inbound event instead of an emptyBatch skip that drops the turn.
  if (!shouldInlineLunaMediaBytes(content.kind)) {
    return {
      ...base,
      kind: "text",
      text: unsupportedVideoPlaceholderText(content.text),
    };
  }

  // Cap inlined bytes — oversized media becomes a text stub (no base64 download).
  if (exceedsLunaMediaByteCap(content.file.size)) {
    return {
      ...base,
      kind: "text",
      text: unsupportedOversizedMediaPlaceholderText(content.text),
    };
  }

  const partKind = lunaBatchPartFileKind(content.kind, content.file.mime_type);
  if (!partKind) return null;

  const fileFields = {
    mimeType: content.file.mime_type,
    fileName: content.file.name,
    text: content.text?.trim() || undefined,
  };

  // Base64 only until real signed URLs ship. A placeholder signedDownloadUrl
  // made Luna try HTTPS first and miss base64Data entirely.
  const base64Data = await fileToBase64(client, content.file.uri);
  if (!base64Data) {
    log.warn("Skipping Luna batch part without base64Data", {
      messageId: row.id,
      uri: content.file.uri,
    });
    return null;
  }

  return {
    ...base,
    kind: partKind,
    ...fileFields,
    base64Data,
  };
}

export async function buildLunaWhatsAppBatchPayload(
  client: SupabaseClient<Database>,
  input: {
    batch: LunaWhatsAppBatchRow;
    organization: OrganizationRow;
  },
): Promise<LunaWhatsAppBatchPayload> {
  const contextHours = lunaWhatsAppBatchContextHours(input.organization);
  const contextMaxMessages = lunaWhatsAppBatchContextMaxMessages(
    input.organization,
  );
  const policy: LunaRecentMessagesPolicy = {
    hours: contextHours,
    maxMessages: contextMaxMessages,
    includeMedia: "batch_only",
  };

  const batchMessageIds = input.batch.message_ids;
  const since = new Date(Date.now() - contextHours * 60 * 60 * 1000)
    .toISOString();

  const threadFilter = {
    organization_id: input.batch.organization_id,
    contact_address: input.batch.contact_address,
    service: input.batch.service,
  };

  // Union: messages in the last N hours OR among the last K for this thread.
  // Hours covers dense recent chat; maxMessages covers delayed replies.
  const [
    batchMessages,
    { data: recentByHours },
    { data: recentByCount },
  ] = await Promise.all([
    // Sorted below, together with the enqueue order.
    selectInChunks(batchMessageIds, (chunk) =>
      client
        .from("messages")
        .select()
        .in("id", chunk)
        .throwOnError()),
    client
      .from("messages")
      .select()
      .eq("organization_id", threadFilter.organization_id)
      .eq("contact_address", threadFilter.contact_address)
      .eq("service", threadFilter.service)
      .gt("timestamp", since)
      .order("timestamp", { ascending: true })
      .order("webhook_index", { ascending: true })
      .order("created_at", { ascending: true })
      .throwOnError(),
    client
      .from("messages")
      .select()
      .eq("organization_id", threadFilter.organization_id)
      .eq("contact_address", threadFilter.contact_address)
      .eq("service", threadFilter.service)
      .order("timestamp", { ascending: false })
      .order("webhook_index", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(contextMaxMessages)
      .throwOnError(),
  ]);

  const recentById = new Map<string, MessageRow>();
  for (const row of [...(recentByHours ?? []), ...(recentByCount ?? [])]) {
    recentById.set(row.id, row);
  }

  // Any message we send Luna (batch or recent history) that has replyToId
  // should also include that quoted message in recentMessages. Prefer rows
  // already selected; fetch only missing ids (batched).
  const recentRows = [...recentById.values()];
  const recentExternalIds = new Set(
    recentRows.map((m) => m.external_id).filter((id): id is string =>
      Boolean(id)
    ),
  );
  const repliedToIds = collectReplyToIds([
    ...batchMessages,
    ...recentRows,
  ]);
  const lookupAttempted = new Set<string>();

  for (let pass = 0; pass < 3; pass++) {
    const missingReplyToIds = [...repliedToIds].filter((id) =>
      !recentExternalIds.has(id) && !lookupAttempted.has(id)
    );
    if (missingReplyToIds.length === 0) break;
    for (const id of missingReplyToIds) lookupAttempted.add(id);

    const fetched = await selectInChunks(missingReplyToIds, (chunk) =>
      client
        .from("messages")
        .select()
        .eq("organization_id", threadFilter.organization_id)
        .eq("contact_address", threadFilter.contact_address)
        .eq("service", threadFilter.service)
        .in("external_id", chunk)
        .throwOnError());
    if (fetched.length === 0) break;

    for (const row of fetched) {
      recentRows.push(row);
      if (row.external_id) recentExternalIds.add(row.external_id);
    }
    for (const id of collectReplyToIds(fetched)) repliedToIds.add(id);
  }

  const orderedRecentRows = sortMessageRowsForLunaOrder(recentRows);

  // WAMID → OpenBSP id for replyToOpenbspId on batchParts / recentMessages.
  // Includes batch rows and any reply targets we pulled into recentRows.
  const openbspIdByExternalId = openbspIdByExternalIdFromRows([
    ...batchMessages,
    ...orderedRecentRows,
  ]);

  // Include media bytes for quoted messages (in-window or fetched), so Luna
  // can resolve image/audio/doc quotes under batch_only. Phase 1 leaves
  // recentMessages without signed URLs / media refs.
  const includeMediaInRecent = policy.includeMedia === "all_in_window";
  const recent = (await Promise.all(
    orderedRecentRows.map((message) =>
      messageToLunaRecent(client, message, {
        includeMedia: includeMediaInRecent ||
          Boolean(message.external_id && repliedToIds.has(message.external_id)),
        openbspIdByExternalId,
      })
    ),
  )).filter((row): row is LunaRecentMessage => row !== null);

  // Prefer Meta time, then created_at, then enqueue order in message_ids —
  // never rely on UUID lexicographic order when Meta seconds collide.
  const orderedBatchMessages = sortMessageRowsForLunaOrder(
    batchMessages,
    batchMessageIds,
  );

  const batchParts: LunaBatchPart[] = [];
  for (const message of orderedBatchMessages) {
    const part = await messageToBatchPart(
      client,
      message,
      openbspIdByExternalId,
    );
    if (!part) continue;
    if (Array.isArray(part)) batchParts.push(...part);
    else batchParts.push(part);
  }

  const sortedIds = [...batchMessageIds].sort();
  const idempotencyKey = `${input.batch.organization_id}:${
    normalizeSenderPhone(input.batch.contact_address)
  }:${sortedIds.join(",")}`;

  return {
    idempotencyKey,
    senderPhone: normalizeSenderPhone(input.batch.contact_address),
    receivedAt: new Date().toISOString(),
    contextHours,
    contextMaxMessages,
    recentMessagesPolicy: policy,
    recentMessages: recent,
    batchParts,
  };
}

export async function sendLunaWhatsAppBatch(
  payload: LunaWhatsAppBatchPayload,
): Promise<{ status: number; body: unknown }> {
  const url = Deno.env.get("LUNA_WHATSAPP_BATCH_URL");
  const secret = Deno.env.get("LUNA_WEBHOOK_SECRET");
  if (!url || !secret) {
    throw new Error(
      "LUNA_WHATSAPP_BATCH_URL and LUNA_WEBHOOK_SECRET must be set",
    );
  }

  const response = await ky.post(url, {
    json: payload,
    headers: { Authorization: `Bearer ${secret}` },
    timeout: 120_000,
    throwHttpErrors: false,
  });

  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // keep raw text
  }

  return { status: response.status, body };
}

export async function claimBatchForFlush(
  client: SupabaseClient<Database>,
  batchId: string,
): Promise<LunaWhatsAppBatchRow | null> {
  const { data: openBatch } = await client
    .from("luna_whatsapp_batches")
    .select()
    .eq("id", batchId)
    .eq("status", "open")
    .lte("flush_at", new Date().toISOString())
    .maybeSingle();

  if (!openBatch) return null;

  // One flush per contact at a time — late siblings should wait and absorb/skip.
  const { data: otherFlushing } = await client
    .from("luna_whatsapp_batches")
    .select("id")
    .eq("organization_id", openBatch.organization_id)
    .eq("contact_address", openBatch.contact_address)
    .eq("service", openBatch.service)
    .eq("status", "flushing")
    .neq("id", batchId)
    .limit(1)
    .maybeSingle();

  if (otherFlushing) return null;

  const { data } = await client
    .from("luna_whatsapp_batches")
    .update({ status: "flushing" })
    .eq("id", batchId)
    .eq("status", "open")
    .lte("flush_at", new Date().toISOString())
    .select()
    .maybeSingle();

  return data;
}

function uniqueMessageIds(ids: string[]): string[] {
  return [...new Set(ids)];
}

export type SiblingAbsorbCandidate = {
  id: string;
  created_at: string | null;
};

/**
 * Pure merge of claimed ids with same-Meta-second siblings.
 * Returns `"empty"` when nothing left to send (all already delivered).
 */
export function resolveAbsorbMessageIds(input: {
  claimedMessageIds: string[];
  /** WhatsApp `timestamp` by message id (for claimed rows). */
  batchTimestampsById: Map<string, string>;
  candidates: SiblingAbsorbCandidate[];
  alreadySentIds: Set<string>;
  busyIds: Set<string>;
  openBatchMessageIds: Set<string>;
  nowMs?: number;
  windowMs?: number;
  createdWithinMs?: number;
}): string[] | "empty" {
  const nowMs = input.nowMs ?? Date.now();
  const windowMs = input.windowMs ?? SIBLING_TIMESTAMP_WINDOW_MS;
  const createdWithinMs = input.createdWithinMs ?? SIBLING_CREATED_WITHIN_MS;

  const messageIds = uniqueMessageIds(
    input.claimedMessageIds.filter((id) => !input.alreadySentIds.has(id)),
  );
  if (messageIds.length === 0) return "empty";

  const times = messageIds
    .map((id) => input.batchTimestampsById.get(id))
    .filter((ts): ts is string => Boolean(ts))
    .map((ts) => new Date(ts).getTime());
  if (times.length === 0) return "empty";

  const minTs = Math.min(...times) - windowMs;
  const maxTs = Math.max(...times) + windowMs;
  const createdAfter = new Date(nowMs - createdWithinMs).toISOString();

  for (const row of input.candidates) {
    if (input.busyIds.has(row.id) && !messageIds.includes(row.id)) continue;
    if (input.alreadySentIds.has(row.id)) continue;
    const ts = input.batchTimestampsById.get(row.id);
    // Candidates are pre-filtered by SQL window; when a timestamp is known on
    // the claimed map only, still require freshness for non-claimed ids.
    const isFresh = input.openBatchMessageIds.has(row.id) ||
      (row.created_at != null && row.created_at >= createdAfter);
    if (!isFresh && !messageIds.includes(row.id)) continue;
    // If we somehow got a candidate outside the window (tests), skip it.
    if (ts) {
      const t = new Date(ts).getTime();
      if (t < minTs || t > maxTs) continue;
    }
    messageIds.push(row.id);
  }

  return uniqueMessageIds(messageIds);
}

export type SiblingOpenBatchUpdate =
  | { type: "cancel"; id: string }
  | { type: "trim"; id: string; message_ids: string[] };

/** True for batches closed as `sent` without a POST to Luna. */
export function isSkippedLunaResponse(
  response: LunaWhatsAppBatchRow["luna_response"],
): boolean {
  return typeof response === "object" && response !== null &&
    !Array.isArray(response) && response.skipped === true;
}

/** Decide how to clear absorbed ids from other open batches. */
export function planSiblingOpenBatchUpdates(
  otherOpen: Array<{ id: string; message_ids: string[] }>,
  mergedIds: Set<string>,
): SiblingOpenBatchUpdate[] {
  const updates: SiblingOpenBatchUpdate[] = [];
  for (const other of otherOpen) {
    const remaining = other.message_ids.filter((id) => !mergedIds.has(id));
    if (remaining.length === other.message_ids.length) continue;
    if (remaining.length === 0) {
      updates.push({ type: "cancel", id: other.id });
    } else {
      updates.push({
        type: "trim",
        id: other.id,
        message_ids: remaining,
      });
    }
  }
  return updates;
}

/**
 * After claim: fold in other inbound messages for this contact whose WhatsApp
 * `timestamp` is within ±1s of the batch. Cancels or trims other open batches
 * that only held those siblings so Luna gets one POST.
 *
 * DB shape: 2 parallel reads → 1 sibling read → optional parallel writes.
 */
export async function absorbTimestampSiblingMessages(
  client: SupabaseClient<Database>,
  claimed: LunaWhatsAppBatchRow,
): Promise<
  | { batch: LunaWhatsAppBatchRow; mediaBytesById: Map<string, number> }
  | "empty"
> {
  const thread = {
    organization_id: claimed.organization_id,
    contact_address: claimed.contact_address,
    service: claimed.service,
  };
  const lookbackIso = new Date(Date.now() - RECENTLY_SENT_LOOKBACK_MS)
    .toISOString();

  const [batchMessages, { data: contactBatches }] = await Promise.all(
    [
      selectInChunks(claimed.message_ids, (chunk) =>
        client
          .from("messages")
          .select(
            "id, timestamp, webhook_index, created_at, direction, service, contact_address, content",
          )
          .in("id", chunk)
          .throwOnError()),
      client
        .from("luna_whatsapp_batches")
        .select("id, status, message_ids, luna_response")
        .eq("organization_id", thread.organization_id)
        .eq("contact_address", thread.contact_address)
        .eq("service", thread.service)
        .in("status", ["open", "flushing", "sent"])
        .neq("id", claimed.id)
        // Always keep open rows; only recent flushing/sent for dedupe.
        .or(`status.eq.open,updated_at.gte."${lookbackIso}"`)
        .throwOnError(),
    ],
  );

  if (!batchMessages.length) return "empty";

  const alreadySentIds = new Set<string>();
  const busyIds = new Set<string>();
  const openBatchMessageIds = new Set<string>();
  const otherOpen: Array<{ id: string; message_ids: string[] }> = [];

  for (const row of contactBatches ?? []) {
    const ids = row.message_ids ?? [];
    if (row.status === "open") {
      otherOpen.push({ id: row.id, message_ids: ids });
      for (const id of ids) openBatchMessageIds.add(id);
      continue;
    }
    // Closed without posting to Luna (e.g. merged into the open batch): its
    // messages still need sending, so they must not count as delivered.
    if (row.status === "sent" && isSkippedLunaResponse(row.luna_response)) {
      continue;
    }
    for (const id of ids) {
      busyIds.add(id);
      if (row.status === "sent") alreadySentIds.add(id);
    }
  }

  const remainingClaimed = claimed.message_ids.filter((id) =>
    !alreadySentIds.has(id)
  );
  if (remainingClaimed.length === 0) return "empty";

  const batchTimestampsById = new Map(
    batchMessages.map((m) => [m.id, m.timestamp]),
  );
  const times = remainingClaimed
    .map((id) => batchTimestampsById.get(id))
    .filter((ts): ts is string => Boolean(ts))
    .map((ts) => new Date(ts).getTime());
  if (times.length === 0) return "empty";

  const minTs = new Date(Math.min(...times) - SIBLING_TIMESTAMP_WINDOW_MS)
    .toISOString();
  const maxTs = new Date(Math.max(...times) + SIBLING_TIMESTAMP_WINDOW_MS)
    .toISOString();

  const { data: candidates } = await client
    .from("messages")
    .select(
      "id, timestamp, webhook_index, created_at, direction, service, contact_address, content",
    )
    .eq("organization_id", thread.organization_id)
    .eq("contact_address", thread.contact_address)
    .eq("service", thread.service)
    .eq("direction", "incoming")
    .gte("timestamp", minTs)
    .lte("timestamp", maxTs)
    .throwOnError();

  const eligibleCandidates: SiblingAbsorbCandidate[] = [];
  const orderFieldsById = new Map<
    string,
    { webhook_index: number | null; created_at: string | null }
  >();
  for (const row of batchMessages) {
    orderFieldsById.set(row.id, {
      webhook_index: row.webhook_index ?? null,
      created_at: row.created_at ?? null,
    });
  }
  for (const row of candidates ?? []) {
    if (!shouldEnqueueLunaWhatsAppBatch(row as MessageRow)) continue;
    eligibleCandidates.push({
      id: row.id,
      created_at: row.created_at ?? null,
    });
    orderFieldsById.set(row.id, {
      webhook_index: row.webhook_index ?? null,
      created_at: row.created_at ?? null,
    });
    if (row.timestamp) batchTimestampsById.set(row.id, row.timestamp);
  }

  const absorbed = resolveAbsorbMessageIds({
    claimedMessageIds: claimed.message_ids,
    batchTimestampsById,
    candidates: eligibleCandidates,
    alreadySentIds,
    busyIds,
    openBatchMessageIds,
  });
  if (absorbed === "empty") return "empty";

  const orderMeta = new Map(
    [...batchTimestampsById.entries()].map(([id, timestamp]) => [
      id,
      {
        timestamp,
        webhook_index: orderFieldsById.get(id)?.webhook_index ?? null,
        created_at: orderFieldsById.get(id)?.created_at ?? null,
      },
    ]),
  );
  const messageIds = sortMessageIdsForLunaOrder(absorbed, orderMeta);

  const mergedSet = new Set(messageIds);
  const idsChanged = messageIds.length !== claimed.message_ids.length ||
    messageIds.some((id, i) => id !== claimed.message_ids[i]);
  const openUpdates = planSiblingOpenBatchUpdates(otherOpen, mergedSet);

  const writes: Promise<unknown>[] = [];
  if (idsChanged) {
    writes.push(
      Promise.resolve(
        client
          .from("luna_whatsapp_batches")
          .update({ message_ids: messageIds })
          .eq("id", claimed.id)
          .throwOnError(),
      ),
    );
  }

  for (const update of openUpdates) {
    if (update.type === "cancel") {
      writes.push(
        Promise.resolve(
          client
            .from("luna_whatsapp_batches")
            .update({
              status: "sent",
              luna_response: {
                skipped: true,
                reason: "absorbed_into_sibling_batch",
                absorbed_by: claimed.id,
              },
              error_message: null,
            })
            .eq("id", update.id)
            .eq("status", "open")
            .throwOnError(),
        ),
      );
    } else {
      writes.push(
        Promise.resolve(
          client
            .from("luna_whatsapp_batches")
            .update({ message_ids: update.message_ids })
            .eq("id", update.id)
            .eq("status", "open")
            .throwOnError(),
        ),
      );
    }
  }

  if (writes.length) await Promise.all(writes);

  if (idsChanged) {
    log.info("Absorbed timestamp-sibling messages into Luna batch", {
      batchId: claimed.id,
      messageIds,
    });
  }

  const mediaBytesById = new Map(
    [...batchMessages, ...(candidates ?? [])].map((row) => [
      row.id,
      inlinedMediaBytes(row.content),
    ]),
  );

  return { batch: { ...claimed, message_ids: messageIds }, mediaBytesById };
}

export async function flushLunaWhatsAppBatch(
  client: SupabaseClient<Database>,
  batchId: string,
): Promise<"flushed" | "not_ready" | "skipped"> {
  const claimed = await claimBatchForFlush(client, batchId);
  if (!claimed) return "not_ready";

  if (claimed.attempt_count >= MAX_FLUSH_ATTEMPTS) {
    await client
      .from("luna_whatsapp_batches")
      .update({
        status: "failed",
        error_message: "Max flush attempts exceeded",
      })
      .eq("id", batchId)
      .throwOnError();
    return "skipped";
  }

  try {
    const absorbResult = await absorbTimestampSiblingMessages(client, claimed);
    if (absorbResult === "empty") {
      await client
        .from("luna_whatsapp_batches")
        .update({
          status: "sent",
          luna_response: {
            skipped: true,
            reason: "messages_already_sent_in_sibling_batch",
          },
          error_message: null,
        })
        .eq("id", batchId)
        .throwOnError();
      return "flushed";
    }

    let absorbed = absorbResult.batch;
    const { head, rest } = splitMessageIdsForFlush(
      absorbed.message_ids,
      absorbResult.mediaBytesById,
    );
    if (rest.length > 0) {
      // Requeue before trimming: if the worker dies in between, the ids are in
      // both batches (deduped on reclaim) rather than in neither.
      await requeueMessageIds(client, claimed, rest);
      await client
        .from("luna_whatsapp_batches")
        .update({ message_ids: head })
        .eq("id", batchId)
        .throwOnError();
      absorbed = { ...absorbed, message_ids: head };
      claimed.message_ids = head;
      log.info("Split oversized Luna WhatsApp batch", {
        batchId,
        sending: head.length,
        requeued: rest.length,
      });
    }

    const { data: organization } = await client
      .from("organizations")
      .select()
      .eq("id", absorbed.organization_id)
      .single()
      .throwOnError();

    const payload = await buildLunaWhatsAppBatchPayload(client, {
      batch: absorbed,
      organization,
    });

    if (
      !payload.batchParts.length && !payload.recentMessages.some((m) => m.text)
    ) {
      await client
        .from("luna_whatsapp_batches")
        .update({
          status: "sent",
          idempotency_key: payload.idempotencyKey,
          luna_response: { skipped: true, reason: "empty_batch" },
          error_message: null,
        })
        .eq("id", batchId)
        .throwOnError();
      return "flushed";
    }

    const result = await sendLunaWhatsAppBatch(payload);

    if (result.status >= 200 && result.status < 300) {
      await client
        .from("luna_whatsapp_batches")
        .update({
          status: "sent",
          idempotency_key: payload.idempotencyKey,
          luna_response: result
            .body as Database["public"]["Tables"]["luna_whatsapp_batches"][
              "Row"
            ]["luna_response"],
          error_message: null,
        })
        .eq("id", batchId)
        .throwOnError();
      log.info("Luna WhatsApp batch flush succeeded", {
        batchId,
        idempotencyKey: payload.idempotencyKey,
        status: result.status,
      });
      return "flushed";
    }

    const errorMessage = typeof result.body === "object" && result.body &&
        "error" in result.body
      ? String((result.body as { error: unknown }).error)
      : `Luna returned HTTP ${result.status}`;

    if (result.status === 404) {
      await client
        .from("luna_whatsapp_batches")
        .update({
          status: "failed",
          attempt_count: claimed.attempt_count + 1,
          idempotency_key: payload.idempotencyKey,
          luna_response: result
            .body as Database["public"]["Tables"]["luna_whatsapp_batches"][
              "Row"
            ]["luna_response"],
          error_message: errorMessage,
        })
        .eq("id", batchId)
        .throwOnError();
    } else {
      await releaseFlushingBatchToOpenOrMerge(client, claimed, {
        attempt_count: claimed.attempt_count + 1,
        idempotency_key: payload.idempotencyKey,
        luna_response: result
          .body as Database["public"]["Tables"]["luna_whatsapp_batches"][
            "Row"
          ]["luna_response"],
        error_message: errorMessage,
        flush_at: new Date(Date.now() + 30_000).toISOString(),
      });
    }

    log.warn("Luna WhatsApp batch flush failed", {
      batchId,
      status: result.status,
      error: errorMessage,
    });
    return "skipped";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await releaseFlushingBatchToOpenOrMerge(client, claimed, {
      attempt_count: claimed.attempt_count + 1,
      error_message: message,
      flush_at: new Date(Date.now() + 30_000).toISOString(),
    });
    log.error("Luna WhatsApp batch flush error", { batchId, error: message });
    return "skipped";
  }
}

export async function flushLunaWhatsAppBatchWhenReady(
  client: SupabaseClient<Database>,
  batchId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const { data: batch } = await client
      .from("luna_whatsapp_batches")
      .select("id, status, flush_at")
      .eq("id", batchId)
      .maybeSingle();

    if (!batch || batch.status !== "open") return;

    const waitMs = new Date(batch.flush_at).getTime() - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    const result = await flushLunaWhatsAppBatch(client, batchId);
    if (result === "flushed" || result === "skipped") return;

    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  log.warn("Luna WhatsApp batch debounce watcher gave up", { batchId });
}

export async function flushDueLunaWhatsAppBatches(
  client: SupabaseClient<Database>,
  limit = 20,
): Promise<number> {
  await reclaimStaleFlushingBatches(client);

  const { data: due } = await client
    .from("luna_whatsapp_batches")
    .select("id")
    .eq("status", "open")
    .lte("flush_at", new Date().toISOString())
    .order("flush_at", { ascending: true })
    .limit(limit);

  let flushed = 0;
  for (const row of due ?? []) {
    try {
      const result = await flushLunaWhatsAppBatch(client, row.id);
      if (result === "flushed") flushed += 1;
    } catch (error) {
      log.error("Luna WhatsApp batch flush sweep skipped a batch", {
        batchId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return flushed;
}

export type OpenBspOutboundWebhookPayload<T> = {
  data: T;
  entity: string;
  action: string;
};

export function isLunaWhatsAppBatchWebhookPayload(
  body: unknown,
): body is OpenBspOutboundWebhookPayload<MessageRow> {
  if (!body || typeof body !== "object") return false;
  const payload = body as OpenBspOutboundWebhookPayload<MessageRow>;
  return payload.entity === "messages" &&
    payload.action === "insert" &&
    Boolean(payload.data);
}

export function runAfterResponse(promise: Promise<unknown>): void {
  const runtime = globalThis as {
    EdgeRuntime?: { waitUntil(p: Promise<unknown>): void };
  };
  if (runtime.EdgeRuntime) {
    runtime.EdgeRuntime.waitUntil(promise);
    return;
  }
  promise.catch((error) => {
    log.error("Luna WhatsApp batch background task failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function shouldEnqueueLunaWhatsAppBatch(message: MessageRow): boolean {
  if (message.direction !== "incoming") return false;
  if (message.service !== "whatsapp") return false;
  if (!message.contact_address) return false;
  return true;
}

export function authorizeLunaWhatsAppBatchWebhookRequest(
  req: Request,
): boolean {
  const expected = Deno.env.get("LUNA_WEBHOOK_TOKEN");
  if (!expected) {
    log.warn("LUNA_WEBHOOK_TOKEN is not set");
    return false;
  }
  const auth = req.headers.get("Authorization");
  const token = auth?.replace(/^Bearer\s+/i, "");
  return token === expected;
}

export function authorizeLunaWhatsAppBatchFlushRequest(req: Request): boolean {
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const webhookToken = Deno.env.get("LUNA_WEBHOOK_TOKEN");
  const auth = req.headers.get("Authorization");
  const token = auth?.replace(/^Bearer\s+/i, "");
  return Boolean(
    (serviceKey && token === serviceKey) ||
      (webhookToken && token === webhookToken),
  );
}
