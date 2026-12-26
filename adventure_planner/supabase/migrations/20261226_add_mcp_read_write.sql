-- Read/write access for the /api/mcp connector: gear, packing lists and trip
-- planning.
--
-- Builds on 20261203_add_gear_closet_access_tokens.sql. Run that one first.
--
-- How access is limited to the key owner:
-- - The API server still only has the anon key. It can do nothing except call
--   the SECURITY DEFINER functions below, and every one of them starts by
--   turning the access key into its owner (resolve_gear_access_token).
-- - Gear: only rows where gear_closet.user_id is the key owner.
-- - Trips: only trips the owner could open in the app, meaning trips they own
--   or trips shared with their account email. Nobody else's trips, and no
--   public-link trips they never joined.
-- - Writes need a key made with "Allow edits" on (can_write). Keys made before
--   this migration stay read-only.
-- - Trip writes only touch planning fields (name, dates, itinerary, people,
--   packing list, tags, CalTopo link, completed). Owner, sharing, link
--   sharing, template flag and debrief are never written here.

ALTER TABLE public.gear_access_tokens
ADD COLUMN IF NOT EXISTS can_write boolean NOT NULL DEFAULT false;

GRANT SELECT (can_write) ON public.gear_access_tokens TO authenticated;

-- The old no-argument version is replaced by one with an optional argument,
-- so existing calls with no arguments keep working (and make read-only keys).
DROP FUNCTION IF EXISTS public.create_gear_access_token();

CREATE OR REPLACE FUNCTION public.create_gear_access_token(p_can_write boolean DEFAULT false)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  new_token text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to create an access key.';
  END IF;

  new_token := 'apgear_'
    || replace(gen_random_uuid()::text, '-', '')
    || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.gear_access_tokens (user_id, token_hash, created_at, last_used_at, can_write)
  VALUES (auth.uid(), encode(sha256(convert_to(new_token, 'UTF8')), 'hex'), now(), NULL, coalesce(p_can_write, false))
  ON CONFLICT (user_id) DO UPDATE SET
    token_hash = EXCLUDED.token_hash,
    created_at = EXCLUDED.created_at,
    last_used_at = NULL,
    can_write = EXCLUDED.can_write;

  RETURN new_token;
END;
$$;

REVOKE ALL ON FUNCTION public.create_gear_access_token(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_gear_access_token(boolean) TO authenticated;

-- Internal: key -> owner. Raises 'ap_key_invalid' for an unknown key and
-- 'ap_key_read_only' when a write is asked of a read-only key. Not callable
-- by anon or signed-in users directly.
CREATE OR REPLACE FUNCTION public.resolve_gear_access_token(p_token text, p_need_write boolean)
RETURNS TABLE (owner_id uuid, owner_email text, can_write boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  found_user uuid;
  found_write boolean;
BEGIN
  IF p_token IS NULL OR length(p_token) < 20 OR length(p_token) > 200 THEN
    RAISE EXCEPTION 'ap_key_invalid';
  END IF;

  UPDATE public.gear_access_tokens t
  SET last_used_at = now()
  WHERE t.token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
  RETURNING t.user_id, t.can_write INTO found_user, found_write;

  IF found_user IS NULL THEN
    RAISE EXCEPTION 'ap_key_invalid';
  END IF;
  IF p_need_write AND NOT found_write THEN
    RAISE EXCEPTION 'ap_key_read_only';
  END IF;

  RETURN QUERY
  SELECT found_user, lower(trim(coalesce(u.email, ''))), found_write
  FROM auth.users u
  WHERE u.id = found_user;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_gear_access_token(text, boolean) FROM PUBLIC, anon, authenticated;

-- Internal: can this account open this trip in the app?
CREATE OR REPLACE FUNCTION public.mcp_trip_is_accessible(p_trip public.trips, p_owner_id uuid, p_owner_email text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_trip.user_id::text = p_owner_id::text
    OR (p_owner_email <> '' AND p_owner_email = ANY (
      SELECT lower(trim(e)) FROM unnest(coalesce(p_trip.shared_with, ARRAY[]::text[])) AS e
    ));
$$;

REVOKE ALL ON FUNCTION public.mcp_trip_is_accessible(public.trips, uuid, text) FROM PUBLIC, anon, authenticated;

-- Whether the key can write. Used to decide which tools to list.
CREATE OR REPLACE FUNCTION public.mcp_key_info(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, false);
  RETURN jsonb_build_object('can_write', k.can_write);
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_key_info(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_key_info(text) TO anon, authenticated;

-- ---------- gear ----------

-- Adds and edits gear. Items with an "id" update that item (only if it is the
-- owner's); items without one are added. Returns the saved items.
CREATE OR REPLACE FUNCTION public.mcp_save_gear_items(p_token text, p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  item jsonb;
  saved jsonb := '[]'::jsonb;
  row_out jsonb;
  now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  v_name text;
  v_weight numeric;
  v_unit text;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);

  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) = 0
     OR jsonb_array_length(p_items) > 100 OR octet_length(p_items::text) > 200000 THEN
    RAISE EXCEPTION 'ap_invalid: pass 1 to 100 gear items';
  END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'ap_invalid: each gear item must be an object';
    END IF;
    v_name := nullif(trim(item ->> 'name'), '');
    v_unit := nullif(item ->> 'weight_unit', '');
    IF v_unit IS NOT NULL AND v_unit NOT IN ('g', 'kg', 'oz', 'lb') THEN
      RAISE EXCEPTION 'ap_invalid: weight_unit must be g, kg, oz or lb';
    END IF;
    IF length(coalesce(v_name, '')) > 200 OR length(coalesce(item ->> 'category', '')) > 100
       OR length(coalesce(item ->> 'description', '')) > 5000 THEN
      RAISE EXCEPTION 'ap_invalid: gear text is too long';
    END IF;
    BEGIN
      v_weight := nullif(item ->> 'weight', '')::numeric;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'ap_invalid: weight must be a number';
    END;
    IF v_weight IS NOT NULL AND (v_weight < 0 OR v_weight > 1000000) THEN
      RAISE EXCEPTION 'ap_invalid: weight is out of range';
    END IF;

    IF item ? 'id' THEN
      UPDATE public.gear_closet g SET
        name = coalesce(v_name, g.name),
        category = CASE WHEN item ? 'category' THEN nullif(trim(item ->> 'category'), '') ELSE g.category END,
        weight = CASE WHEN item ? 'weight' THEN v_weight ELSE g.weight END,
        weight_unit = CASE WHEN item ? 'weight_unit' THEN v_unit ELSE g.weight_unit END,
        description = CASE WHEN item ? 'description' THEN nullif(item ->> 'description', '') ELSE g.description END,
        last_modified = now_ms
      WHERE g.id::text = item ->> 'id' AND g.user_id::text = k.owner_id::text
      RETURNING jsonb_build_object('id', g.id, 'name', g.name, 'category', g.category, 'weight', g.weight,
        'weight_unit', g.weight_unit, 'description', g.description, 'last_modified', g.last_modified)
      INTO row_out;
      IF row_out IS NULL THEN
        RAISE EXCEPTION 'ap_not_found: gear item %', item ->> 'id';
      END IF;
    ELSE
      IF v_name IS NULL THEN
        RAISE EXCEPTION 'ap_invalid: new gear items need a name';
      END IF;
      INSERT INTO public.gear_closet (id, user_id, name, category, weight, weight_unit, description, last_modified)
      VALUES (gen_random_uuid(), k.owner_id, v_name, nullif(trim(item ->> 'category'), ''), v_weight,
        coalesce(v_unit, CASE WHEN v_weight IS NULL THEN NULL ELSE 'oz' END), nullif(item ->> 'description', ''), now_ms)
      RETURNING jsonb_build_object('id', id, 'name', name, 'category', category, 'weight', weight,
        'weight_unit', weight_unit, 'description', description, 'last_modified', last_modified)
      INTO row_out;
    END IF;
    saved := saved || jsonb_build_array(row_out);
    row_out := NULL;
  END LOOP;

  RETURN saved;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_save_gear_items(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_save_gear_items(text, jsonb) TO anon, authenticated;

-- Deletes the owner's gear items by id. Returns the ids that were deleted.
CREATE OR REPLACE FUNCTION public.mcp_delete_gear_items(p_token text, p_ids text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  deleted jsonb;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);
  IF p_ids IS NULL OR cardinality(p_ids) = 0 OR cardinality(p_ids) > 100 THEN
    RAISE EXCEPTION 'ap_invalid: pass 1 to 100 ids';
  END IF;

  WITH d AS (
    DELETE FROM public.gear_closet g
    WHERE g.id::text = ANY (p_ids) AND g.user_id::text = k.owner_id::text
    RETURNING g.id::text AS id
  )
  SELECT coalesce(jsonb_agg(d.id), '[]'::jsonb) INTO deleted FROM d;
  RETURN deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_delete_gear_items(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_delete_gear_items(text, text[]) TO anon, authenticated;

-- ---------- trips ----------

-- Short list of every trip and template the owner can open.
CREATE OR REPLACE FUNCTION public.mcp_list_trips(p_token text)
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
    SELECT jsonb_agg(jsonb_build_object(
      'id', t.id,
      'name', t.name,
      'start_date', t.start_date,
      'days', coalesce(to_jsonb(t.days), '[]'::jsonb),
      'people', coalesce(to_jsonb(t.people), '[]'::jsonb),
      'tags', coalesce(to_jsonb(t.tags), '[]'::jsonb),
      'completed', coalesce(t.completed, false),
      'is_template', coalesce(t.is_template, false),
      'is_owner', t.user_id::text = k.owner_id::text,
      'last_modified', t.last_modified
    ) ORDER BY t.last_modified DESC NULLS LAST)
    FROM public.trips t
    WHERE public.mcp_trip_is_accessible(t, k.owner_id, k.owner_email)
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_list_trips(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_list_trips(text) TO anon, authenticated;

-- One trip's planning data. Leaves out the sharing list, debrief and weather.
CREATE OR REPLACE FUNCTION public.mcp_get_trip(p_token text, p_trip_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  result jsonb;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, false);
  SELECT jsonb_build_object(
    'id', t.id,
    'name', t.name,
    'start_date', t.start_date,
    'days', coalesce(to_jsonb(t.days), '[]'::jsonb),
    'people', coalesce(to_jsonb(t.people), '[]'::jsonb),
    'categories', coalesce(to_jsonb(t.categories), '[]'::jsonb),
    'tags', coalesce(to_jsonb(t.tags), '[]'::jsonb),
    'caltopo_url', t.caltopo_url,
    'completed', coalesce(t.completed, false),
    'is_template', coalesce(t.is_template, false),
    'is_owner', t.user_id::text = k.owner_id::text,
    'last_modified', t.last_modified
  ) INTO result
  FROM public.trips t
  WHERE t.id::text = p_trip_id
    AND public.mcp_trip_is_accessible(t, k.owner_id, k.owner_email);

  IF result IS NULL THEN
    RAISE EXCEPTION 'ap_not_found: trip %', p_trip_id;
  END IF;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_get_trip(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_get_trip(text, text) TO anon, authenticated;

-- Saves a trip's planning fields. p_expected_last_modified must match the
-- stored value (from mcp_get_trip), so edits made in the app in the meantime
-- are never overwritten; on a mismatch it raises 'ap_conflict' and the
-- server reloads and retries. Account links on people are kept from the
-- stored trip. Returns the new last_modified.
CREATE OR REPLACE FUNCTION public.mcp_save_trip(p_token text, p_trip_id text, p_trip jsonb, p_expected_last_modified bigint)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  stored public.trips;
  stored_people jsonb;
  new_caltopo text := coalesce(p_trip ->> 'caltopo_url', '');
  now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);

  IF p_trip IS NULL
     OR jsonb_typeof(p_trip) <> 'object'
     OR octet_length(p_trip::text) > 2000000
     OR jsonb_typeof(p_trip -> 'people') <> 'array'
     OR jsonb_typeof(p_trip -> 'categories') <> 'array'
     OR jsonb_typeof(p_trip -> 'days') <> 'array'
     OR jsonb_typeof(p_trip -> 'tags') <> 'array'
     OR length(coalesce(p_trip ->> 'name', '')) > 200 THEN
    RAISE EXCEPTION 'ap_invalid: trip data is malformed';
  END IF;

  SELECT * INTO stored
  FROM public.trips t
  WHERE t.id::text = p_trip_id
  FOR UPDATE;

  IF NOT FOUND OR NOT public.mcp_trip_is_accessible(stored, k.owner_id, k.owner_email) THEN
    RAISE EXCEPTION 'ap_not_found: trip %', p_trip_id;
  END IF;

  IF p_expected_last_modified IS NOT NULL
     AND stored.last_modified::bigint IS DISTINCT FROM p_expected_last_modified THEN
    RAISE EXCEPTION 'ap_conflict';
  END IF;

  stored_people := to_jsonb(stored.people);
  IF jsonb_typeof(stored_people) IS DISTINCT FROM 'array' THEN
    stored_people := '[]'::jsonb;
  END IF;

  IF new_caltopo <> '' AND new_caltopo !~* '^https://(www\.)?caltopo\.com/' THEN
    RAISE EXCEPTION 'ap_invalid: caltopo_url must be a https://caltopo.com/ link';
  END IF;

  UPDATE public.trips
  SET
    name = coalesce(nullif(trim(p_trip ->> 'name'), ''), name),
    people = (
      SELECT coalesce(jsonb_agg(
        (np - 'userId') || coalesce((
          SELECT jsonb_build_object('userId', op ->> 'userId')
          FROM jsonb_array_elements(stored_people) AS op
          WHERE op ->> 'id' = np ->> 'id' AND op ->> 'userId' IS NOT NULL
          LIMIT 1
        ), '{}'::jsonb)
        ORDER BY ord
      ), '[]'::jsonb)
      FROM jsonb_array_elements(p_trip -> 'people') WITH ORDINALITY AS incoming(np, ord)
    ),
    categories = p_trip -> 'categories',
    tags = p_trip -> 'tags',
    days = p_trip -> 'days',
    completed = coalesce((p_trip ->> 'completed')::boolean, completed),
    start_date = coalesce(p_trip ->> 'start_date', ''),
    caltopo_url = new_caltopo,
    last_modified = now_ms
  WHERE id::text = p_trip_id;

  RETURN now_ms;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_save_trip(text, text, jsonb, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_save_trip(text, text, jsonb, bigint) TO anon, authenticated;

-- Creates a new trip owned by the key owner. Returns its id.
CREATE OR REPLACE FUNCTION public.mcp_create_trip(p_token text, p_trip jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  new_id text;
  new_caltopo text := coalesce(p_trip ->> 'caltopo_url', '');
  now_ms bigint := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  trip_count integer;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);

  IF p_trip IS NULL
     OR jsonb_typeof(p_trip) <> 'object'
     OR octet_length(p_trip::text) > 2000000
     OR jsonb_typeof(p_trip -> 'people') <> 'array'
     OR jsonb_typeof(p_trip -> 'categories') <> 'array'
     OR jsonb_typeof(p_trip -> 'days') <> 'array'
     OR jsonb_typeof(p_trip -> 'tags') <> 'array'
     OR nullif(trim(p_trip ->> 'name'), '') IS NULL
     OR length(p_trip ->> 'name') > 200 THEN
    RAISE EXCEPTION 'ap_invalid: trip data is malformed';
  END IF;

  IF new_caltopo <> '' AND new_caltopo !~* '^https://(www\.)?caltopo\.com/' THEN
    RAISE EXCEPTION 'ap_invalid: caltopo_url must be a https://caltopo.com/ link';
  END IF;

  -- A runaway client should not be able to fill the table.
  SELECT count(*) INTO trip_count FROM public.trips t WHERE t.user_id::text = k.owner_id::text;
  IF trip_count >= 1000 THEN
    RAISE EXCEPTION 'ap_invalid: too many trips';
  END IF;

  INSERT INTO public.trips (
    id, name, people, categories, tags, is_template, completed, is_public, start_date, days,
    caltopo_url, user_id, shared_with, last_modified
  ) VALUES (
    gen_random_uuid(), trim(p_trip ->> 'name'), p_trip -> 'people', p_trip -> 'categories', p_trip -> 'tags',
    false, false, false, coalesce(p_trip ->> 'start_date', ''), p_trip -> 'days',
    new_caltopo, k.owner_id, ARRAY[]::text[], now_ms
  )
  RETURNING id::text INTO new_id;

  RETURN new_id;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_create_trip(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_create_trip(text, jsonb) TO anon, authenticated;
