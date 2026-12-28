-- Checklists: reusable lists (e.g. "Before leaving home", "Avalanche
-- go/no-go") that a trip can link to. Each trip keeps its own check marks.
--
-- Builds on 20261226_add_mcp_read_write.sql (run that one first).
--
-- Tables:
-- - checklists: owned by one user. Items are a JSON array of {id, text}.
-- - trip_checklists: a link from a trip (or template) to a checklist, with the
--   ids of the items checked on that trip.
--
-- Who can see what:
-- - You can read, edit and delete your own checklists.
-- - Anyone who can open a trip (owner, or shared with their email) can see the
--   checklists linked to it, check items, and unlink them. Only the owner of
--   a checklist can link it to a trip, and only they can change it.
-- - Trip saves do not touch these tables, so trips keep saving even if this
--   migration has not been run yet.

CREATE TABLE IF NOT EXISTS public.checklists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'New checklist',
  description text,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_modified bigint NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000)::bigint,
  CONSTRAINT checklists_items_is_array CHECK (jsonb_typeof(items) = 'array'),
  CONSTRAINT checklists_name_length CHECK (length(name) <= 200),
  CONSTRAINT checklists_size CHECK (octet_length(items::text) <= 500000)
);

CREATE INDEX IF NOT EXISTS checklists_user_id_idx ON public.checklists (user_id);

CREATE TABLE IF NOT EXISTS public.trip_checklists (
  trip_id text NOT NULL,
  checklist_id uuid NOT NULL REFERENCES public.checklists (id) ON DELETE CASCADE,
  checked_item_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trip_id, checklist_id)
);

CREATE INDEX IF NOT EXISTS trip_checklists_checklist_id_idx ON public.trip_checklists (checklist_id);

ALTER TABLE public.checklists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trip_checklists ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.checklists TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.trip_checklists TO authenticated;
REVOKE ALL ON public.checklists FROM anon;
REVOKE ALL ON public.trip_checklists FROM anon;

-- Can the signed-in user open this trip in the app? (Owner, or shared with
-- their email.) SECURITY DEFINER so policies don't depend on the trips
-- table's own policies.
CREATE OR REPLACE FUNCTION public.ap_can_open_trip(p_trip_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.trips t
    WHERE t.id::text = p_trip_id
      AND (
        t.user_id::text = auth.uid()::text
        OR lower(trim(coalesce(auth.email(), ''))) = ANY (
          SELECT lower(trim(e)) FROM unnest(coalesce(t.shared_with, ARRAY[]::text[])) AS e
        )
      )
  );
$$;

REVOKE ALL ON FUNCTION public.ap_can_open_trip(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ap_can_open_trip(text) TO authenticated;

-- Is this checklist linked to a trip the signed-in user can open?
CREATE OR REPLACE FUNCTION public.ap_checklist_on_my_trip(p_checklist_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.trip_checklists tc
    WHERE tc.checklist_id = p_checklist_id AND public.ap_can_open_trip(tc.trip_id)
  );
$$;

REVOKE ALL ON FUNCTION public.ap_checklist_on_my_trip(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ap_checklist_on_my_trip(uuid) TO authenticated;

-- Does the signed-in user own this checklist?
CREATE OR REPLACE FUNCTION public.ap_owns_checklist(p_checklist_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.checklists c
    WHERE c.id = p_checklist_id AND c.user_id = auth.uid()
  );
$$;

REVOKE ALL ON FUNCTION public.ap_owns_checklist(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ap_owns_checklist(uuid) TO authenticated;

DROP POLICY IF EXISTS "Read own or trip-linked checklists" ON public.checklists;
CREATE POLICY "Read own or trip-linked checklists"
ON public.checklists FOR SELECT TO authenticated
USING (user_id = auth.uid() OR public.ap_checklist_on_my_trip(id));

DROP POLICY IF EXISTS "Create own checklists" ON public.checklists;
CREATE POLICY "Create own checklists"
ON public.checklists FOR INSERT TO authenticated
WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "Edit own checklists" ON public.checklists;
CREATE POLICY "Edit own checklists"
ON public.checklists FOR UPDATE TO authenticated
USING (user_id = auth.uid())
WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "Delete own checklists" ON public.checklists;
CREATE POLICY "Delete own checklists"
ON public.checklists FOR DELETE TO authenticated
USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Read checklist links on my trips" ON public.trip_checklists;
CREATE POLICY "Read checklist links on my trips"
ON public.trip_checklists FOR SELECT TO authenticated
USING (public.ap_can_open_trip(trip_id));

DROP POLICY IF EXISTS "Link own checklists to my trips" ON public.trip_checklists;
CREATE POLICY "Link own checklists to my trips"
ON public.trip_checklists FOR INSERT TO authenticated
WITH CHECK (public.ap_can_open_trip(trip_id) AND public.ap_owns_checklist(checklist_id));

DROP POLICY IF EXISTS "Check items on my trips" ON public.trip_checklists;
CREATE POLICY "Check items on my trips"
ON public.trip_checklists FOR UPDATE TO authenticated
USING (public.ap_can_open_trip(trip_id))
WITH CHECK (public.ap_can_open_trip(trip_id));

DROP POLICY IF EXISTS "Unlink checklists from my trips" ON public.trip_checklists;
CREATE POLICY "Unlink checklists from my trips"
ON public.trip_checklists FOR DELETE TO authenticated
USING (public.ap_can_open_trip(trip_id));

-- Checks or unchecks items on a trip's checklist in one step, so two people
-- ticking items at the same time don't undo each other. Runs as the caller,
-- so the policies above apply. Returns the checked ids afterwards.
CREATE OR REPLACE FUNCTION public.set_trip_checklist_items(
  p_trip_id text,
  p_checklist_id uuid,
  p_item_ids text[],
  p_checked boolean
)
RETURNS text[]
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  UPDATE public.trip_checklists tc
  SET checked_item_ids = CASE
    WHEN p_checked THEN ARRAY(
      SELECT DISTINCT x FROM unnest(tc.checked_item_ids || coalesce(p_item_ids, ARRAY[]::text[])) AS x
    )
    ELSE ARRAY(
      SELECT x FROM unnest(tc.checked_item_ids) AS x WHERE NOT (x = ANY (coalesce(p_item_ids, ARRAY[]::text[])))
    )
  END
  WHERE tc.trip_id = p_trip_id AND tc.checklist_id = p_checklist_id
  RETURNING tc.checked_item_ids;
$$;

REVOKE ALL ON FUNCTION public.set_trip_checklist_items(text, uuid, text[], boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_trip_checklist_items(text, uuid, text[], boolean) TO authenticated;

-- Links every checklist of one trip to another (unchecked), e.g. when a trip
-- is made from a template. Only links the caller may make are copied.
CREATE OR REPLACE FUNCTION public.copy_trip_checklists(p_from_trip_id text, p_to_trip_id text)
RETURNS integer
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  WITH inserted AS (
    INSERT INTO public.trip_checklists (trip_id, checklist_id)
    SELECT p_to_trip_id, tc.checklist_id
    FROM public.trip_checklists tc
    WHERE tc.trip_id = p_from_trip_id AND public.ap_owns_checklist(tc.checklist_id)
    ORDER BY tc.added_at
    ON CONFLICT DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::integer FROM inserted;
$$;

REVOKE ALL ON FUNCTION public.copy_trip_checklists(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.copy_trip_checklists(text, text) TO authenticated;

-- ---------- /api/mcp connector ----------
-- Same model as 20261226_add_mcp_read_write.sql: the server only has the anon
-- key and every function starts by turning the access key into its owner.

-- Internal: a checklist row as the connector sees it.
CREATE OR REPLACE FUNCTION public.mcp_checklist_json(c public.checklists, p_owner_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'description', c.description,
    'items', c.items,
    'is_owner', c.user_id = p_owner_id,
    'last_modified', c.last_modified
  );
$$;

REVOKE ALL ON FUNCTION public.mcp_checklist_json(public.checklists, uuid) FROM PUBLIC, anon, authenticated;

-- The owner's checklists, each with the trips it is linked to.
CREATE OR REPLACE FUNCTION public.mcp_list_checklists(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, false);
  RETURN coalesce((
    SELECT jsonb_agg(
      public.mcp_checklist_json(c, k.owner_id) || jsonb_build_object('trips', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', t.id, 'name', t.name, 'is_template', coalesce(t.is_template, false))
          ORDER BY t.start_date NULLS LAST)
        FROM public.trip_checklists tc
        JOIN public.trips t ON t.id::text = tc.trip_id
        WHERE tc.checklist_id = c.id
          AND public.mcp_trip_is_accessible(t, k.owner_id, k.owner_email)
      ), '[]'::jsonb))
      ORDER BY lower(c.name)
    )
    FROM public.checklists c
    WHERE c.user_id = k.owner_id
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_list_checklists(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_list_checklists(text) TO anon, authenticated;

-- Creates (no id) or replaces (with id) one of the owner's checklists.
-- p_expected_last_modified, when given, must match the stored value, or it
-- raises 'ap_conflict' so the server can reload and retry.
CREATE OR REPLACE FUNCTION public.mcp_save_checklist(p_token text, p_checklist jsonb, p_expected_last_modified bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  stored public.checklists;
  saved public.checklists;
  v_name text := nullif(trim(p_checklist ->> 'name'), '');
  v_items jsonb := p_checklist -> 'items';
  now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  checklist_count integer;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);

  IF p_checklist IS NULL OR jsonb_typeof(p_checklist) <> 'object'
     OR jsonb_typeof(v_items) IS DISTINCT FROM 'array'
     OR jsonb_array_length(v_items) > 500
     OR octet_length(v_items::text) > 500000
     OR length(coalesce(v_name, '')) > 200
     OR length(coalesce(p_checklist ->> 'description', '')) > 5000
     OR EXISTS (
       SELECT 1 FROM jsonb_array_elements(v_items) AS i
       WHERE jsonb_typeof(i) <> 'object' OR nullif(i ->> 'id', '') IS NULL OR length(coalesce(i ->> 'text', '')) > 1000
     ) THEN
    RAISE EXCEPTION 'ap_invalid: checklist data is malformed';
  END IF;

  IF p_checklist ? 'id' THEN
    SELECT * INTO stored FROM public.checklists c
    WHERE c.id::text = p_checklist ->> 'id' AND c.user_id = k.owner_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ap_not_found: checklist %', p_checklist ->> 'id';
    END IF;
    IF p_expected_last_modified IS NOT NULL AND stored.last_modified IS DISTINCT FROM p_expected_last_modified THEN
      RAISE EXCEPTION 'ap_conflict';
    END IF;
    UPDATE public.checklists c SET
      name = coalesce(v_name, c.name),
      description = nullif(p_checklist ->> 'description', ''),
      items = v_items,
      last_modified = now_ms
    WHERE c.id = stored.id
    RETURNING * INTO saved;
  ELSE
    IF v_name IS NULL THEN
      RAISE EXCEPTION 'ap_invalid: a new checklist needs a name';
    END IF;
    SELECT count(*) INTO checklist_count FROM public.checklists c WHERE c.user_id = k.owner_id;
    IF checklist_count >= 500 THEN
      RAISE EXCEPTION 'ap_invalid: too many checklists';
    END IF;
    INSERT INTO public.checklists (id, user_id, name, description, items, last_modified)
    VALUES (gen_random_uuid(), k.owner_id, v_name, nullif(p_checklist ->> 'description', ''), v_items, now_ms)
    RETURNING * INTO saved;
  END IF;

  RETURN public.mcp_checklist_json(saved, k.owner_id);
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_save_checklist(text, jsonb, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_save_checklist(text, jsonb, bigint) TO anon, authenticated;

-- Deletes one of the owner's checklists (and its links to trips).
CREATE OR REPLACE FUNCTION public.mcp_delete_checklist(p_token text, p_checklist_id text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  deleted_name text;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);
  DELETE FROM public.checklists c
  WHERE c.id::text = p_checklist_id AND c.user_id = k.owner_id
  RETURNING c.name INTO deleted_name;
  IF deleted_name IS NULL THEN
    RAISE EXCEPTION 'ap_not_found: checklist %', p_checklist_id;
  END IF;
  RETURN deleted_name;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_delete_checklist(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_delete_checklist(text, text) TO anon, authenticated;

-- The checklists linked to a trip the owner can open, with that trip's checks.
CREATE OR REPLACE FUNCTION public.mcp_get_trip_checklists(p_token text, p_trip_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, false);
  IF NOT EXISTS (
    SELECT 1 FROM public.trips t
    WHERE t.id::text = p_trip_id AND public.mcp_trip_is_accessible(t, k.owner_id, k.owner_email)
  ) THEN
    RAISE EXCEPTION 'ap_not_found: trip %', p_trip_id;
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(
      public.mcp_checklist_json(c, k.owner_id) || jsonb_build_object('checked_item_ids', to_jsonb(tc.checked_item_ids))
      ORDER BY tc.added_at
    )
    FROM public.trip_checklists tc
    JOIN public.checklists c ON c.id = tc.checklist_id
    WHERE tc.trip_id = p_trip_id
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_get_trip_checklists(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_get_trip_checklists(text, text) TO anon, authenticated;

-- Links (p_link true) one of the owner's checklists to a trip, or unlinks
-- (p_link false) any checklist from a trip the owner can open.
CREATE OR REPLACE FUNCTION public.mcp_link_trip_checklist(p_token text, p_trip_id text, p_checklist_id text, p_link boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  changed integer;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);
  IF NOT EXISTS (
    SELECT 1 FROM public.trips t
    WHERE t.id::text = p_trip_id AND public.mcp_trip_is_accessible(t, k.owner_id, k.owner_email)
  ) THEN
    RAISE EXCEPTION 'ap_not_found: trip %', p_trip_id;
  END IF;

  IF p_link THEN
    IF NOT EXISTS (SELECT 1 FROM public.checklists c WHERE c.id::text = p_checklist_id AND c.user_id = k.owner_id) THEN
      RAISE EXCEPTION 'ap_not_found: checklist %', p_checklist_id;
    END IF;
    INSERT INTO public.trip_checklists (trip_id, checklist_id)
    VALUES (p_trip_id, p_checklist_id::uuid)
    ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM public.trip_checklists tc
    WHERE tc.trip_id = p_trip_id AND tc.checklist_id::text = p_checklist_id;
  END IF;
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_link_trip_checklist(text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_link_trip_checklist(text, text, text, boolean) TO anon, authenticated;

-- Checks or unchecks items of a checklist linked to a trip. Returns the
-- checked ids afterwards.
CREATE OR REPLACE FUNCTION public.mcp_set_trip_checklist_items(
  p_token text, p_trip_id text, p_checklist_id text, p_item_ids text[], p_checked boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  result text[];
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);
  IF p_item_ids IS NULL OR cardinality(p_item_ids) > 500 THEN
    RAISE EXCEPTION 'ap_invalid: pass up to 500 item ids';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.trips t
    WHERE t.id::text = p_trip_id AND public.mcp_trip_is_accessible(t, k.owner_id, k.owner_email)
  ) THEN
    RAISE EXCEPTION 'ap_not_found: trip %', p_trip_id;
  END IF;

  UPDATE public.trip_checklists tc
  SET checked_item_ids = CASE
    WHEN p_checked THEN ARRAY(SELECT DISTINCT x FROM unnest(tc.checked_item_ids || p_item_ids) AS x)
    ELSE ARRAY(SELECT x FROM unnest(tc.checked_item_ids) AS x WHERE NOT (x = ANY (p_item_ids)))
  END
  WHERE tc.trip_id = p_trip_id AND tc.checklist_id::text = p_checklist_id
  RETURNING tc.checked_item_ids INTO result;

  IF result IS NULL THEN
    RAISE EXCEPTION 'ap_not_found: checklist % is not linked to this trip', p_checklist_id;
  END IF;
  RETURN to_jsonb(result);
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_set_trip_checklist_items(text, text, text, text[], boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_set_trip_checklist_items(text, text, text, text[], boolean) TO anon, authenticated;
