import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import * as log from "../_shared/logger.ts";
import { readLunaBatchHealth } from "../_shared/luna-batch-health.ts";
import { createUnsecureClient } from "../_shared/supabase.ts";

/**
 * Read by an outside heartbeat that alerts on Slack. Public on purpose: it
 * returns only a count and an age, never contact or message data.
 */
Deno.serve(async (req) => {
  if (req.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  try {
    const health = await readLunaBatchHealth(createUnsecureClient());
    return Response.json(health, { status: health.ok ? 200 : 503 });
  } catch (error) {
    log.error("Luna batch health check failed", error);
    return Response.json({ ok: false, error: "check_failed" }, { status: 500 });
  }
});
