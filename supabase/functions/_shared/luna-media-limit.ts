import type { SupabaseClient } from "@supabase/supabase-js";
import * as log from "./logger.ts";
import type { Database, MessageInsert, MessageRow } from "./supabase.ts";

/**
 * Most photos, videos and documents Luna gets from one contact in any
 * `MEDIA_LIMIT_WINDOW_MS`. WhatsApp does not say which photos were sent
 * together, so the window stands in for it. Hundreds of files at once are too
 * much for one batch, and hold up everything else the contact writes.
 */
export const MEDIA_LIMIT = 20;
export const MEDIA_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const WINDOW_MINUTES = MEDIA_LIMIT_WINDOW_MS / 60_000;

/**
 * Wait before Luna gets the signal, so that it joins the files that did pass
 * and she answers all of it together.
 */
export const MEDIA_LIMIT_SIGNAL_DEBOUNCE_SECONDS = 10;

type ThreadMessage = Pick<
  MessageRow,
  "organization_id" | "contact_address" | "service" | "timestamp"
>;

/** Voice notes are how people talk, so they never count and always pass. */
const LIMITED_KINDS = ["image", "video", "document"];

export function isLimitedMedia(content: MessageRow["content"]): boolean {
  return content.type === "file" && LIMITED_KINDS.includes(content.kind);
}

/**
 * Ids of the contact's files sent within one window of `message`, before or
 * after, in the order they arrived. In a flood, files can arrive minutes late
 * and out of order. Going by arrival keeps a late one from taking a place that
 * is already used, so an answer never changes afterwards.
 */
async function mediaIdsInWindow(
  client: SupabaseClient<Database>,
  message: ThreadMessage,
  limit = MEDIA_LIMIT + 1,
): Promise<string[]> {
  const at = new Date(message.timestamp).getTime();
  const { data } = await client
    .from("messages")
    .select("id")
    .eq("organization_id", message.organization_id)
    .eq("contact_address", message.contact_address!)
    .eq("service", message.service)
    .eq("direction", "incoming")
    .eq("content->>type", "file")
    .in("content->>kind", LIMITED_KINDS)
    .gt("timestamp", new Date(at - MEDIA_LIMIT_WINDOW_MS).toISOString())
    .lt("timestamp", new Date(at + MEDIA_LIMIT_WINDOW_MS).toISOString())
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit)
    .throwOnError();
  return (data ?? []).map((row) => row.id);
}

/**
 * Files in `rows` that are over the limit, one list per burst, oldest first.
 * Same rule as `checkMediaLimit`, for rows that are already loaded.
 */
export function overMediaLimitBursts(rows: MessageRow[]): MessageRow[][] {
  const files = rows
    .filter((row) =>
      row.direction === "incoming" && isLimitedMedia(row.content)
    )
    .map((row) => ({
      row,
      at: new Date(row.timestamp).getTime(),
      arrived: new Date(row.created_at).getTime(),
    }));
  const over = files.filter((file) => {
    let before = 0;
    for (const other of files) {
      const isBefore = other.arrived < file.arrived ||
        (other.arrived === file.arrived && other.row.id < file.row.id);
      if (isBefore && Math.abs(other.at - file.at) < MEDIA_LIMIT_WINDOW_MS) {
        before++;
      }
      if (before >= MEDIA_LIMIT) return true;
    }
    return false;
  }).sort((a, b) => a.at - b.at);

  const bursts: MessageRow[][] = [];
  let previousAt = -Infinity;
  for (const { row, at } of over) {
    if (at - previousAt >= MEDIA_LIMIT_WINDOW_MS) bursts.push([]);
    bursts[bursts.length - 1].push(row);
    previousAt = at;
  }
  return bursts;
}

/** Whether the contact sent more files than the limit up to this moment. */
export async function hasPassedMediaLimit(
  client: SupabaseClient<Database>,
  at: ThreadMessage,
): Promise<boolean> {
  return (await mediaIdsInWindow(client, at)).length > MEDIA_LIMIT;
}

/**
 * Whether a file that is not in `messages` yet is surely over the limit, so it
 * need not be downloaded or stored. Files that arrive at the same time do not
 * see each other here, so a burst can store a few more than the limit. They are
 * still withheld from Luna.
 */
export async function shouldSkipMediaDownload(
  client: SupabaseClient<Database>,
  message: MessageInsert,
): Promise<boolean> {
  if (message.direction !== "incoming" || message.service !== "whatsapp") {
    return false;
  }
  if (!message.contact_address || !message.timestamp) return false;
  if (!isLimitedMedia(message.content)) return false;

  try {
    const ids = await mediaIdsInWindow(client, {
      organization_id: message.organization_id,
      contact_address: message.contact_address,
      service: message.service,
      timestamp: message.timestamp,
    }, MEDIA_LIMIT);
    return ids.length >= MEDIA_LIMIT;
  } catch (error) {
    log.error("Failed to check the media limit before download", error);
    return false;
  }
}

/** What Luna reads in place of the first file over the limit. */
export function mediaLimitSignalText(ignored: number): string {
  return `[System note, not written by the user: the user sent more than ${MEDIA_LIMIT} photos, videos or documents in a short time. Only the first ${MEDIA_LIMIT} reached you. The rest (at least ${ignored} so far, maybe more on the way) were ignored: you do not have them and cannot open them. Larger amounts are not supported. Tell the user this once, briefly, in the language of the chat. If something important is missing, they can send up to ${MEDIA_LIMIT} chosen files again in ${WINDOW_MINUTES} minutes.]`;
}

/** Stands in for the ignored files of one burst in later chat history. */
export function ignoredMediaHistoryText(ignored: number): string {
  return `[System note, not written by the user: at least ${ignored} photos, videos or documents sent here were over the limit of ${MEDIA_LIMIT} in ${WINDOW_MINUTES} minutes and were ignored. You do not have them.]`;
}

/** Same id for every worker that handles the same contact and time slot. */
async function claimId(message: ThreadMessage, slot: number): Promise<string> {
  const key = [
    "media-limit-signal",
    message.organization_id,
    message.service,
    message.contact_address,
    slot,
  ].join(":");
  const hash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)),
  ).slice(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x80; // UUID version 8 (custom)
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

function slotOf(timestamp: string): number {
  return Math.floor(new Date(timestamp).getTime() / MEDIA_LIMIT_WINDOW_MS);
}

type SignalClaim = {
  skipped: true;
  reason: "media_limit";
  /** Null when the burst began in the slot before. */
  signal_message_id: string | null;
  /** Timestamp of the file that made this claim. */
  file_at: string;
};

/** PostgREST returns no more rows than this. */
const MAX_ROWS = 1000;

/** Whether the burst of `message` is a new one, begun after `claimedAt`. */
async function startsAfter(
  client: SupabaseClient<Database>,
  message: MessageRow,
  claimedAt: string[],
): Promise<boolean> {
  // Back to the start of the previous slot, plus one window before it.
  const at = new Date(message.timestamp).getTime();
  const { data } = await client
    .from("messages")
    .select()
    .eq("organization_id", message.organization_id)
    .eq("contact_address", message.contact_address!)
    .eq("service", message.service)
    .eq("direction", "incoming")
    .eq("content->>type", "file")
    .in("content->>kind", LIMITED_KINDS)
    .gt("timestamp", new Date(at - 3 * MEDIA_LIMIT_WINDOW_MS).toISOString())
    .lt("timestamp", new Date(at + MEDIA_LIMIT_WINDOW_MS).toISOString())
    .order("timestamp", { ascending: false })
    .limit(MAX_ROWS)
    .throwOnError();
  const rows = data ?? [];
  if (rows.length >= MAX_ROWS) return false; // Surely still the same flood.
  const burst = overMediaLimitBursts(rows).find((files) =>
    files.some((file) => file.id === message.id)
  );
  if (!burst) return false;
  const start = new Date(burst[0].timestamp).getTime();
  return claimedAt.every((at) => new Date(at).getTime() < start);
}

/**
 * Whether `message` is the one that tells Luna about its burst.
 *
 * Every worker that withholds a file asks this, many at the same time. The
 * answer is kept as a closed row without messages in `luna_whatsapp_batches`,
 * one per contact and time slot, so the primary key picks one winner. A flood
 * that goes on into the next slot extends the burst and does not signal again.
 */
async function claimSignal(
  client: SupabaseClient<Database>,
  message: MessageRow,
): Promise<boolean> {
  const slot = slotOf(message.timestamp);
  const [previous, id, next] = await Promise.all(
    [slot - 1, slot, slot + 1].map((s) => claimId(message, s)),
  );
  const { data } = await client
    .from("luna_whatsapp_batches")
    .select("id, luna_response")
    .in("id", [previous, id, next])
    .throwOnError();
  const claims = data ?? [];
  if (claims.some((claim) => claim.id === id)) return false;

  const isSignal = claims.length === 0 ||
    await startsAfter(
      client,
      message,
      claims.map((claim) => (claim.luna_response as SignalClaim).file_at),
    );
  const { error } = await client.from("luna_whatsapp_batches").insert({
    id,
    organization_id: message.organization_id,
    contact_address: message.contact_address!,
    service: message.service,
    status: "sent",
    message_ids: [],
    flush_at: new Date().toISOString(),
    luna_response: {
      skipped: true,
      reason: "media_limit",
      signal_message_id: isSignal ? message.id : null,
      file_at: message.timestamp,
    } satisfies SignalClaim,
  });
  if (error?.code === "23505") return false; // Another worker was first.
  if (error) throw error;
  return isSignal;
}

/** Lets the next file over the limit signal, if this one could not. */
export async function releaseSignal(
  client: SupabaseClient<Database>,
  message: MessageRow,
): Promise<void> {
  await client
    .from("luna_whatsapp_batches")
    .delete()
    .eq("id", await claimId(message, slotOf(message.timestamp)))
    .throwOnError();
}

/** Those of `messages` that stand for a burst over the limit. */
export async function findSignalMessageIds(
  client: SupabaseClient<Database>,
  messages: MessageRow[],
): Promise<Set<string>> {
  const files = messages.filter((message) => isLimitedMedia(message.content));
  if (files.length === 0) return new Set();
  const ids = await Promise.all(
    files.map((file) => claimId(file, slotOf(file.timestamp))),
  );
  const { data } = await client
    .from("luna_whatsapp_batches")
    .select("luna_response")
    .in("id", [...new Set(ids)])
    .throwOnError();
  const signals = (data ?? []).map((row) =>
    (row.luna_response as SignalClaim).signal_message_id
  );
  return new Set(
    files.map((file) => file.id).filter((id) => signals.includes(id)),
  );
}

/**
 * What to do with an incoming message:
 * - `pass`: it goes to Luna as usual, also when the check fails.
 * - `withhold`: it is over the limit, so Luna does not get it.
 * - `signal`: over the limit too, and the one that tells Luna about the burst.
 *
 * The message row stays in `messages` in every case.
 */
export async function checkMediaLimit(
  client: SupabaseClient<Database>,
  message: MessageRow,
): Promise<"pass" | "withhold" | "signal"> {
  if (!isLimitedMedia(message.content)) return "pass";

  try {
    const ids = await mediaIdsInWindow(client, message);
    const allowed = ids.length <= MEDIA_LIMIT ||
      ids.slice(0, MEDIA_LIMIT).includes(message.id);
    if (allowed) return "pass";
  } catch (error) {
    log.error("Failed to check the Luna media limit", error);
    return "pass";
  }

  try {
    return await claimSignal(client, message) ? "signal" : "withhold";
  } catch (error) {
    log.error("Failed to signal the media limit to Luna", error);
    return "withhold";
  }
}
