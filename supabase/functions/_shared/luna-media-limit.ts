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
 * Ids of the contact's files in the window ending at `message`, oldest first.
 * Stops one past the limit. Meta timestamps are whole seconds, so the id
 * breaks ties and every worker sees the same order.
 */
async function mediaIdsInWindow(
  client: SupabaseClient<Database>,
  message: ThreadMessage,
  limit = MEDIA_LIMIT + 1,
): Promise<string[]> {
  const since = new Date(
    new Date(message.timestamp).getTime() - MEDIA_LIMIT_WINDOW_MS,
  ).toISOString();
  const { data } = await client
    .from("messages")
    .select("id")
    .eq("organization_id", message.organization_id)
    .eq("contact_address", message.contact_address!)
    .eq("service", message.service)
    .eq("direction", "incoming")
    .eq("content->>type", "file")
    .in("content->>kind", LIMITED_KINDS)
    .gt("timestamp", since)
    .lte("timestamp", message.timestamp)
    .order("timestamp", { ascending: true })
    .order("id", { ascending: true })
    .limit(limit)
    .throwOnError();
  return (data ?? []).map((row) => row.id);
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
 * need not be downloaded or stored. Only files from earlier seconds count,
 * because `withholdOverMediaLimit` may still pass one from the same second.
 * Files that arrive at the same time do not see each other here, so a burst
 * stores a few more than the limit. They are still withheld from Luna.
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

  const before = new Date(new Date(message.timestamp).getTime() - 1000);
  try {
    const ids = await mediaIdsInWindow(client, {
      organization_id: message.organization_id,
      contact_address: message.contact_address,
      service: message.service,
      timestamp: before.toISOString(),
    }, MEDIA_LIMIT);
    return ids.length >= MEDIA_LIMIT;
  } catch (error) {
    log.error("Failed to check the media limit before download", error);
    return false;
  }
}

export function mediaLimitNoticeText(hebrew: boolean): string {
  const minutes = MEDIA_LIMIT_WINDOW_MS / 60_000;
  return hebrew
    ? `אני יכולה לקבל עד ${MEDIA_LIMIT} תמונות או קבצים בכל פעם 📸 קיבלתי את ${MEDIA_LIMIT} הראשונים, והשאר לא הגיעו אליי. כמות גדולה יותר לא נתמכת כרגע. אם חסר משהו חשוב, אפשר לשלוח אותו שוב בעוד ${minutes} דקות.`
    : `I can receive up to ${MEDIA_LIMIT} photos or files at a time 📸 I got the first ${MEDIA_LIMIT}, and the rest didn't reach me. Larger amounts aren't supported right now. If something important is missing, send it again in ${minutes} minutes.`;
}

/** Same id for every worker that handles the same contact and time slot. */
async function noticeId(message: ThreadMessage, slot: number): Promise<string> {
  const key = [
    "media-limit",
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

/**
 * Tells the contact about the limit once per burst. A burst is handled by many
 * workers at the same time, so the primary key decides which one sends.
 */
export async function sendMediaLimitNotice(
  client: SupabaseClient<Database>,
  message: MessageRow,
): Promise<void> {
  const slot = Math.floor(
    new Date(message.timestamp).getTime() / MEDIA_LIMIT_WINDOW_MS,
  );
  const id = await noticeId(message, slot);
  const { data: sent } = await client
    .from("messages")
    .select("id")
    .in("id", [id, await noticeId(message, slot - 1)])
    .limit(1)
    .throwOnError();
  if (sent?.length) return;

  const { data: texts } = await client
    .from("messages")
    .select("content")
    .eq("organization_id", message.organization_id)
    .eq("contact_address", message.contact_address!)
    .eq("service", message.service)
    .eq("direction", "incoming")
    .eq("content->>type", "text")
    .order("timestamp", { ascending: false })
    .limit(1)
    .throwOnError();
  const lastText = (texts?.[0]?.content as { text?: string } | undefined)?.text;
  // Without any text to go by, assume Hebrew, as most contacts write it.
  const hebrew = !lastText || /[\u0590-\u05FF]/.test(lastText);

  const notice: MessageInsert = {
    id,
    organization_id: message.organization_id,
    conversation_id: message.conversation_id,
    organization_address: message.organization_address,
    contact_address: message.contact_address,
    service: message.service,
    direction: "outgoing",
    content: {
      version: "1",
      type: "text",
      kind: "text",
      text: mediaLimitNoticeText(hebrew),
    },
  };
  const { error } = await client.from("messages").insert(notice);
  // Another worker sent the notice first.
  if (error && error.code !== "23505") throw error;
}

/**
 * True when Luna should not get this message because its contact passed the
 * media limit. The message row stays in `messages`. If the check fails, the message
 * goes to Luna as usual.
 */
export async function withholdOverMediaLimit(
  client: SupabaseClient<Database>,
  message: MessageRow,
): Promise<boolean> {
  if (!isLimitedMedia(message.content)) return false;

  try {
    const ids = await mediaIdsInWindow(client, message);
    const allowed = ids.length <= MEDIA_LIMIT ||
      ids.slice(0, MEDIA_LIMIT).includes(message.id);
    if (allowed) return false;
  } catch (error) {
    log.error("Failed to check the Luna media limit", error);
    return false;
  }

  try {
    await sendMediaLimitNotice(client, message);
  } catch (error) {
    log.error("Failed to send the Luna media limit notice", error);
  }
  return true;
}
