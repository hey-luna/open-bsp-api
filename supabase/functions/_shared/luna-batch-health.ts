import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase.ts";

/** Normal batches reach Luna within seconds; past this, someone is waiting. */
export const STUCK_BATCH_MS = 10 * 60 * 1000;

export type LunaBatchHealth = {
  ok: boolean;
  /** Batches that have waited longer than STUCK_BATCH_MS. */
  stuck: number;
  /** Age of the oldest stuck batch, or 0 when nothing is stuck. */
  oldestMinutes: number;
};

export function summarizeStuckBatches(
  stuck: number,
  oldestCreatedAt: string | null,
  now: Date,
): LunaBatchHealth {
  if (stuck === 0 || !oldestCreatedAt) {
    return { ok: true, stuck: 0, oldestMinutes: 0 };
  }
  const ageMs = now.getTime() - new Date(oldestCreatedAt).getTime();
  return { ok: false, stuck, oldestMinutes: Math.floor(ageMs / 60_000) };
}

/**
 * Batches not delivered to Luna yet. Uses `created_at`, because `flush_at` and
 * `updated_at` move forward with every new message and retry. Throws when the
 * database can't be read, so that the caller reports it as unhealthy.
 */
export async function readLunaBatchHealth(
  client: SupabaseClient<Database>,
  now = new Date(),
): Promise<LunaBatchHealth> {
  const createdBefore = new Date(now.getTime() - STUCK_BATCH_MS).toISOString();

  const { data, count } = await client
    .from("luna_whatsapp_batches")
    .select("created_at", { count: "exact" })
    .in("status", ["open", "flushing"])
    .lt("created_at", createdBefore)
    .order("created_at", { ascending: true })
    .limit(1)
    .throwOnError();

  return summarizeStuckBatches(count ?? 0, data?.[0]?.created_at ?? null, now);
}
