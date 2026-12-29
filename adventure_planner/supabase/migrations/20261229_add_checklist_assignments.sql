-- Checklist assignments: lets several people work through a trip's
-- checklists at the same time.
--
-- Builds on 20261228_add_checklists.sql (run that one first). Safe to run
-- more than once.
--
-- The reusable checklist says who does each item, in its items JSON:
--   {id, text, assignees: ["Kiren", "Adult 1", "Everyone"], mode: "each"|"any"}
-- and phase headings are items with {heading: true}. Those need no change
-- here. On a trip, the names match the trip's people. This adds, per trip:
-- - trip_checklists.roles: role name (lower case) -> person id, e.g.
--   "adult 1" -> Sam's id. Kept the same on every checklist of a trip.
-- - trip_checklists.assignments: item id -> array of person ids, overriding
--   the checklist's assignees on this trip ([] = nobody).
-- "each" items with several people are checked per person, stored in
-- checked_item_ids as "<item id>:<person id>".

ALTER TABLE public.trip_checklists
  ADD COLUMN IF NOT EXISTS assignments jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS roles jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trip_checklists_assignments_valid') THEN
    ALTER TABLE public.trip_checklists
      ADD CONSTRAINT trip_checklists_assignments_valid CHECK (
        jsonb_typeof(assignments) = 'object' AND octet_length(assignments::text) <= 200000
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trip_checklists_roles_valid') THEN
    ALTER TABLE public.trip_checklists
      ADD CONSTRAINT trip_checklists_roles_valid CHECK (
        jsonb_typeof(roles) = 'object' AND octet_length(roles::text) <= 20000
      );
  END IF;
END;
$$;

-- A newly linked checklist takes the roles already set on the trip.
CREATE OR REPLACE FUNCTION public.ap_trip_checklist_copy_roles()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.roles IS NULL OR NEW.roles = '{}'::jsonb THEN
    SELECT tc.roles INTO NEW.roles
    FROM public.trip_checklists tc
    WHERE tc.trip_id = NEW.trip_id AND tc.roles <> '{}'::jsonb
    ORDER BY tc.added_at DESC
    LIMIT 1;
    NEW.roles := coalesce(NEW.roles, '{}'::jsonb);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ap_trip_checklist_copy_roles() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trip_checklists_copy_roles ON public.trip_checklists;
CREATE TRIGGER trip_checklists_copy_roles
BEFORE INSERT ON public.trip_checklists
FOR EACH ROW EXECUTE FUNCTION public.ap_trip_checklist_copy_roles();

-- Internal: sets (array) or clears (null) the per-trip assignees of items.
CREATE OR REPLACE FUNCTION public.ap_apply_checklist_assignments(p_assignments jsonb, p_item_ids text[], p_person_ids text[])
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_person_ids IS NULL THEN coalesce(p_assignments, '{}'::jsonb) - coalesce(p_item_ids, ARRAY[]::text[])
    ELSE coalesce(p_assignments, '{}'::jsonb) || coalesce((
      SELECT jsonb_object_agg(x, to_jsonb(ARRAY(SELECT DISTINCT p FROM unnest(p_person_ids) AS p WHERE p <> '')))
      FROM unnest(p_item_ids) AS x
    ), '{}'::jsonb)
  END;
$$;

-- Internal: sets (person id) or clears (null) one role in a roles object.
CREATE OR REPLACE FUNCTION public.ap_apply_checklist_role(p_roles jsonb, p_role text, p_person_id text)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN nullif(p_person_id, '') IS NULL THEN coalesce(p_roles, '{}'::jsonb) - lower(trim(p_role))
    ELSE coalesce(p_roles, '{}'::jsonb) || jsonb_build_object(lower(trim(p_role)), p_person_id)
  END;
$$;

-- Sets who does items of a trip's checklist on this trip (p_person_ids), or
-- goes back to the checklist's own assignees (null). One step, so two people
-- assigning at once don't undo each other. Runs as the caller, so the
-- trip_checklists policies apply. Returns that link's assignments.
CREATE OR REPLACE FUNCTION public.set_trip_checklist_assignees(
  p_trip_id text,
  p_checklist_id uuid,
  p_item_ids text[],
  p_person_ids text[]
)
RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  UPDATE public.trip_checklists tc
  SET assignments = public.ap_apply_checklist_assignments(tc.assignments, p_item_ids, p_person_ids)
  WHERE tc.trip_id = p_trip_id AND tc.checklist_id = p_checklist_id
  RETURNING tc.assignments;
$$;

REVOKE ALL ON FUNCTION public.set_trip_checklist_assignees(text, uuid, text[], text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_trip_checklist_assignees(text, uuid, text[], text[]) TO authenticated;

-- Says who plays a role (e.g. "Adult 1") on a trip, on all its checklists,
-- or clears it (null). Returns the trip's roles afterwards.
CREATE OR REPLACE FUNCTION public.set_trip_checklist_role(p_trip_id text, p_role text, p_person_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  result jsonb;
BEGIN
  IF nullif(trim(coalesce(p_role, '')), '') IS NULL OR length(p_role) > 100 THEN
    RAISE EXCEPTION 'ap_invalid: role name is empty or too long';
  END IF;
  UPDATE public.trip_checklists tc
  SET roles = public.ap_apply_checklist_role(tc.roles, p_role, p_person_id)
  WHERE tc.trip_id = p_trip_id;
  SELECT tc.roles INTO result FROM public.trip_checklists tc WHERE tc.trip_id = p_trip_id LIMIT 1;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.set_trip_checklist_role(text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_trip_checklist_role(text, text, text) TO authenticated;

-- ---------- /api/mcp connector ----------

-- Same as in 20261228_add_checklists.sql, plus each link's assignments and roles.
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
      public.mcp_checklist_json(c, k.owner_id) || jsonb_build_object(
        'checked_item_ids', to_jsonb(tc.checked_item_ids),
        'assignments', tc.assignments,
        'roles', tc.roles
      )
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

-- Internal: raises unless the key's owner can open the trip.
CREATE OR REPLACE FUNCTION public.mcp_require_trip(p_owner_id uuid, p_owner_email text, p_trip_id text)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.trips t
    WHERE t.id::text = p_trip_id AND public.mcp_trip_is_accessible(t, p_owner_id, p_owner_email)
  ) THEN
    RAISE EXCEPTION 'ap_not_found: trip %', p_trip_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_require_trip(uuid, text, text) FROM PUBLIC, anon, authenticated;

-- Sets who does items of a checklist on one trip (person ids from the trip),
-- or goes back to the checklist's own assignees (null). Returns the link's
-- assignments afterwards.
CREATE OR REPLACE FUNCTION public.mcp_set_trip_checklist_assignees(
  p_token text, p_trip_id text, p_checklist_id text, p_item_ids text[], p_person_ids text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  result jsonb;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);
  IF p_item_ids IS NULL OR cardinality(p_item_ids) > 500 OR coalesce(cardinality(p_person_ids), 0) > 50 THEN
    RAISE EXCEPTION 'ap_invalid: pass up to 500 item ids and 50 people';
  END IF;
  PERFORM public.mcp_require_trip(k.owner_id, k.owner_email, p_trip_id);

  UPDATE public.trip_checklists tc
  SET assignments = public.ap_apply_checklist_assignments(tc.assignments, p_item_ids, p_person_ids)
  WHERE tc.trip_id = p_trip_id AND tc.checklist_id::text = p_checklist_id
  RETURNING tc.assignments INTO result;

  IF result IS NULL THEN
    RAISE EXCEPTION 'ap_not_found: checklist % is not linked to this trip', p_checklist_id;
  END IF;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_set_trip_checklist_assignees(text, text, text, text[], text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_set_trip_checklist_assignees(text, text, text, text[], text[]) TO anon, authenticated;

-- Says who plays a role on a trip (all its checklists), or clears it (null).
CREATE OR REPLACE FUNCTION public.mcp_set_trip_checklist_role(p_token text, p_trip_id text, p_role text, p_person_id text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  k record;
  result jsonb;
BEGIN
  SELECT * INTO k FROM public.resolve_gear_access_token(p_token, true);
  IF nullif(trim(coalesce(p_role, '')), '') IS NULL OR length(p_role) > 100 OR length(coalesce(p_person_id, '')) > 100 THEN
    RAISE EXCEPTION 'ap_invalid: role name is empty or too long';
  END IF;
  PERFORM public.mcp_require_trip(k.owner_id, k.owner_email, p_trip_id);
  UPDATE public.trip_checklists tc
  SET roles = public.ap_apply_checklist_role(tc.roles, p_role, p_person_id)
  WHERE tc.trip_id = p_trip_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ap_not_found: no checklists are linked to this trip';
  END IF;
  SELECT tc.roles INTO result FROM public.trip_checklists tc WHERE tc.trip_id = p_trip_id LIMIT 1;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.mcp_set_trip_checklist_role(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.mcp_set_trip_checklist_role(text, text, text, text) TO anon, authenticated;
