import * as log from "./logger.ts";
import type { MetaWebhookPayload } from "./supabase.ts";

/**
 * True when a webhook carries only message statuses (sent, delivered, read,
 * failed). Meta sends an event again when the answer is slow, so in a busy
 * minute these multiply. They are safe to answer before they are saved.
 */
export function isStatusOnly(payload: MetaWebhookPayload): boolean {
  const changes = payload.entry.flatMap((entry) => entry.changes);
  return changes.length > 0 &&
    changes.every(({ field, value }) =>
      field === "messages" && "statuses" in value &&
      Array.isArray(value.statuses) &&
      !("messages" in value && value.messages) &&
      !("errors" in value && value.errors)
    );
}

/**
 * Runs `task` again after each delay while it fails. After the answer is sent,
 * Meta does not send the event again, so a short failure must not lose it.
 */
export async function withRetries(
  task: () => Promise<unknown>,
  delaysMs: number[] = [2_000, 10_000, 30_000],
): Promise<void> {
  for (let attempt = 0;; attempt++) {
    try {
      await task();
      return;
    } catch (error) {
      const delay = delaysMs[attempt];
      const details = {
        attempt: attempt + 1,
        error: error instanceof Error ? error.message : String(error),
      };
      if (delay === undefined) {
        log.error("Gave up on saving a WhatsApp status event", details);
        return;
      }
      log.warn("Will save a WhatsApp status event again", details);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
