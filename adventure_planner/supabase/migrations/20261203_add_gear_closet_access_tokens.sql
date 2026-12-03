-- Read-only gear closet access for other apps (the /api/mcp connector and the
-- /api/gear JSON link).
--
-- A signed-in user creates one personal access key with
-- create_gear_access_token(). Only a SHA-256 hash of the key is stored, and the
-- plain key is shown once. The API server never uses the service role key: it
-- calls get_gear_closet_by_token() with the anon key, and that function returns
-- only the gear of the key's owner. Creating a new key replaces the old one;
-- revoke_gear_access_token() removes it.

CREATE TABLE IF NOT EXISTS public.gear_access_tokens (
  user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

ALTER TABLE public.gear_access_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.gear_access_tokens FROM anon, authenticated;
-- The app only needs to see when the caller's own key was made and last used.
GRANT SELECT (user_id, created_at, last_used_at) ON public.gear_access_tokens TO authenticated;

DROP POLICY IF EXISTS "Users can see their own gear access key" ON public.gear_access_tokens;
CREATE POLICY "Users can see their own gear access key"
ON public.gear_access_tokens
FOR SELECT
TO authenticated
USING (user_id = auth.uid());

-- Creates (or replaces) the caller's key and returns it. The key is two random
-- UUIDs (about 244 random bits) with a recognisable prefix.
CREATE OR REPLACE FUNCTION public.create_gear_access_token()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  new_token text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to create a gear access key.';
  END IF;

  new_token := 'apgear_'
    || replace(gen_random_uuid()::text, '-', '')
    || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.gear_access_tokens (user_id, token_hash, created_at, last_used_at)
  VALUES (auth.uid(), encode(sha256(convert_to(new_token, 'UTF8')), 'hex'), now(), NULL)
  ON CONFLICT (user_id) DO UPDATE SET
    token_hash = EXCLUDED.token_hash,
    created_at = EXCLUDED.created_at,
    last_used_at = NULL;

  RETURN new_token;
END;
$$;

REVOKE ALL ON FUNCTION public.create_gear_access_token() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_gear_access_token() TO authenticated;

CREATE OR REPLACE FUNCTION public.revoke_gear_access_token()
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  DELETE FROM public.gear_access_tokens WHERE user_id = auth.uid();
$$;

REVOKE ALL ON FUNCTION public.revoke_gear_access_token() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.revoke_gear_access_token() TO authenticated;

-- Returns the key owner's gear closet, or NULL when the key is unknown.
CREATE OR REPLACE FUNCTION public.get_gear_closet_by_token(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  owner_id uuid;
BEGIN
  IF p_token IS NULL OR length(p_token) < 20 OR length(p_token) > 200 THEN
    RETURN NULL;
  END IF;

  UPDATE public.gear_access_tokens
  SET last_used_at = now()
  WHERE token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
  RETURNING user_id INTO owner_id;

  IF owner_id IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', g.id,
      'name', g.name,
      'category', g.category,
      'weight', g.weight,
      'weight_unit', g.weight_unit,
      'description', g.description,
      'last_modified', g.last_modified
    ) ORDER BY g.name)
    FROM public.gear_closet g
    WHERE g.user_id::text = owner_id::text
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.get_gear_closet_by_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_gear_closet_by_token(text) TO anon, authenticated;
