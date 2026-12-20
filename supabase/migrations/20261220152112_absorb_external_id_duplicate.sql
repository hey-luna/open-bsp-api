set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.absorb_external_id_duplicate()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  duplicate_status jsonb;
begin
  delete from public.messages
  where external_id = new.external_id
    and organization_id = new.organization_id
    and id <> new.id
  returning status into duplicate_status;

  if duplicate_status is not null then
    new.status := public.merge_update_jsonb(
      duplicate_status,
      '{}'::text[],
      new.status
    );
  end if;

  return new;
end;
$function$
;

CREATE OR REPLACE FUNCTION public.lock_message_external_id()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
begin
  perform pg_advisory_xact_lock(
    hashtext('messages.external_id'),
    hashtext(new.external_id)
  );

  return new;
end;
$function$
;

CREATE TRIGGER a_lock_external_id BEFORE INSERT OR UPDATE OF external_id ON public.messages FOR EACH ROW WHEN ((new.external_id IS NOT NULL)) EXECUTE FUNCTION public.lock_message_external_id();

CREATE TRIGGER b_absorb_external_id_duplicate BEFORE UPDATE OF external_id ON public.messages FOR EACH ROW WHEN (((new.external_id IS NOT NULL) AND (new.external_id IS DISTINCT FROM old.external_id))) EXECUTE FUNCTION public.absorb_external_id_duplicate();
