-- organization_id is useful for realtime. It could be argued that if there
-- is organization_id then there is room for contact_id, but it is not necessary now.
create table public.messages (
  organization_id uuid not null,
  conversation_id uuid not null,
  id uuid default gen_random_uuid() not null,
  external_id text,
  direction public.direction not null,
  agent_id uuid, -- internal sender (should be not null for internal and outgoing)
  contact_address text, -- external sender (should be not null for incoming)
  -- denormalized properties
  service public.service not null,
  organization_address text not null,
  group_address text,
  -- Logical partition of a conversation (Slack/Discord-style threads): the
  -- external_id of the thread's root message, shared by the root (which points
  -- to itself) and all of its replies. null = top-level / main channel
  -- timeline. Soft reference like content.re_message_id — not a FK, so it
  -- tolerates out-of-order arrival and out-of-window roots.
  thread_id text,
  ----
  content jsonb not null,
  status jsonb default jsonb_build_object('pending', now()) not null,
  timestamp timestamp with time zone default now() not null,
  -- 0-based index in Meta's webhook `messages` / `message_echoes` array.
  -- Same-second Meta timestamps are common; this preserves payload order for
  -- Luna batchParts without rewriting Meta's second-precision timestamp.
  webhook_index integer,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null
);

alter table only public.messages
add constraint messages_organization_id_fkey
foreign key (organization_id)
references public.organizations(id)
on delete cascade;

alter table only public.messages
add constraint messages_conversation_id_fkey
foreign key (conversation_id)
references public.conversations(id)
on delete cascade;

alter table only public.messages
add constraint messages_agent_id_fkey
foreign key (agent_id)
references public.agents(id)
on delete set null;

alter table only public.messages
add constraint messages_pkey primary key (id);

alter table only public.messages
add constraint messages_external_id_key unique (external_id);

-- Declared NOT VALID (not inline) to match the deployed state. ~46k legacy
-- messages predate the v1 content schema (no version/kind) and were never
-- checked, so the constraint cannot be validated; it still enforces the shape
-- for every new row. Declaring NOT VALID here keeps `supabase db diff` from
-- re-emitting a drop/re-add on every run. See migration
-- 20260424132025_fix_messages_content_schema_allow_empty.
alter table only public.messages
add constraint messages_content_schema check (
  content = '{}'::jsonb -- status-only upserts (content merged later)
  or (
    content->>'version' is not null
    and content->>'type' in ('text', 'file', 'data')
    and content->>'kind' is not null
  )
) not valid;

create index messages_organization_id_idx
on public.messages
using btree (organization_id);

create index messages_conversation_id_idx
on public.messages
using btree (conversation_id);

create index messages_timestamp_idx
on public.messages
using btree (timestamp);

create index messages_updated_at_idx
on public.messages
using btree (updated_at);

create index messages_org_conv_timestamp_idx
on public.messages
using btree (organization_id, conversation_id, timestamp desc);

-- Supports polling by org + direction + time (agent / UI catch-up queries).
create index messages_org_direction_timestamp_idx
on public.messages
using btree (organization_id, direction, timestamp desc);

-- Supports Luna WhatsApp batch flush recent-history lookup:
-- WHERE organization_id + contact_address + service ORDER BY timestamp DESC.
create index messages_org_contact_service_timestamp_idx
on public.messages
using btree (organization_id, contact_address, service, timestamp desc);

-- a_/b_ prefixes order these ahead of the other BEFORE triggers (name order).
create trigger a_lock_external_id
before insert or update of external_id
on public.messages
for each row
when (new.external_id is not null)
execute function public.lock_message_external_id();

create trigger b_absorb_external_id_duplicate
before update of external_id
on public.messages
for each row
when (
  new.external_id is not null
  and new.external_id is distinct from old.external_id
)
execute function public.absorb_external_id_duplicate();

create trigger handle_new_message
before insert
on public.messages
for each row
execute function public.before_insert_on_messages();

create trigger handle_incoming_message_to_agent
after insert
on public.messages
for each row
when (
  new.direction = 'incoming'::public.direction
  and (new.status ->> 'pending') is not null
)
execute function public.edge_function('/agent-client', 'post');

create trigger handle_mark_as_read_to_dispatcher
after update
on public.messages
for each row
when (
  new.direction = 'incoming'::public.direction
  and new.service <> 'local'::public.service
  -- IS DISTINCT FROM: NULL -> value must fire (<> treats NULL as unknown and skips)
  and (
    (old.status ->> 'read') is distinct from (new.status ->> 'read')
    or (old.status ->> 'typing') is distinct from (new.status ->> 'typing')
  )
  and (new.status ->> 'pending') is not null
)
execute function public.dispatcher_edge_function();

create trigger handle_outgoing_message_to_dispatcher
after insert
on public.messages
for each row
when (
  new.direction = 'outgoing'::public.direction
  and new.timestamp <= now()
  and (new.status ->> 'pending') is not null
)
execute function public.dispatcher_edge_function();

-- There are four sources of outgoing messages:
-- 1. history webhook
-- 2. messages echoes webhook (messages sent from WA Business app)
-- 3. UI
-- 4. agent-client
--
-- 1 and 2 do not set status.pending to avoid dispatch.
-- 2 and 3 should pause the conversation.
create trigger pause_conversation_on_human_message
after insert
on public.messages
for each row
when (
  new.direction = 'outgoing'::public.direction
  and new.service <> 'local'::public.service
  and new.timestamp <= now() -- messages not in the future
  and new.timestamp >= now() - interval '10 seconds' -- recent messages
)
execute function public.pause_conversation_on_human_message();

create trigger handle_message_to_media_preprocessor
after insert
on public.messages
for each row
when (
  (
    new.direction = 'outgoing'::public.direction
    or new.direction = 'incoming'::public.direction
  )
  and (new.status ->> 'pending') is not null
  and (new.content ->> 'type') = 'file'
)
execute function public.edge_function('/media-preprocessor', 'post');

-- Notify Luna when Meta (or dispatcher) sets delivered / failed / read on an
-- outgoing WhatsApp message. Compact callback is built in luna-outbound-status.
create trigger handle_outgoing_status_to_luna
after update
on public.messages
for each row
when (
  new.direction = 'outgoing'::public.direction
  and new.service = 'whatsapp'::public.service
  and (
    (
      (old.status ->> 'failed') is distinct from (new.status ->> 'failed')
      and (new.status ->> 'failed') is not null
    )
    or (
      (old.status ->> 'delivered') is distinct from (new.status ->> 'delivered')
      and (new.status ->> 'delivered') is not null
    )
    or (
      (old.status ->> 'read') is distinct from (new.status ->> 'read')
      and (new.status ->> 'read') is not null
    )
  )
)
execute function public.edge_function('/luna-outbound-status', 'post');

create trigger z_notify_webhook_messages
after insert or update
on public.messages
for each row
execute function public.notify_webhook();

create trigger preserve_direction
before update
on public.messages
for each row
execute function public.preserve_message_direction();

create trigger set_message
before update
on public.messages
for each row
when (
  new.content is not null
)
execute function public.merge_update('content');

create trigger set_status
before update
on public.messages
for each row
when (
  new.status is not null
)
execute function public.merge_update('status');

create trigger set_updated_at
before update
on public.messages
for each row
execute function public.moddatetime('updated_at');
