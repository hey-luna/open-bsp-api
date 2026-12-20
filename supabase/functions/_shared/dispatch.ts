import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./types/database_types.ts";
import type { Json } from "./db_types.ts";

/**
 * Persists the result of dispatching an outgoing message: stamps the
 * service-assigned `external_id` and merges in the given status.
 *
 * A webhook for the same `external_id` can land before this update and insert
 * its own row (e.g. a `sent`/`delivered` status or an echo arriving before the
 * dispatcher finished writing). The `b_absorb_external_id_duplicate` trigger
 * folds that row's status into ours and deletes it within this update,
 * serialized against concurrent webhook upserts by `a_lock_external_id`, so
 * the unique constraint on `external_id` holds.
 *
 * `externalId` is optional: some sends (e.g. Instagram reactions) yield no id to
 * track, in which case we just merge the status onto our row.
 */
export async function commitDispatchedMessage({
  client,
  messageId,
  externalId,
  status,
}: {
  client: SupabaseClient<Database>;
  messageId: string;
  externalId?: string;
  status: Record<string, Json>;
}): Promise<void> {
  await client
    .from("messages")
    .update({ ...(externalId && { external_id: externalId }), status })
    .eq("id", messageId)
    .throwOnError();
}
