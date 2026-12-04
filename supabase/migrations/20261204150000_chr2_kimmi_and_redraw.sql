-- CHR-2 (4 Dec 2026): add Kimmi as the 15th guest, support a constrained partial redraw,
-- make draw_assertions roster-size aware, and make the rehearsal match the 14-player party.
-- This migration does NOT redraw anything by itself. The redraw is a separate one-off call to
-- private.redraw_party_draws(...), which returns booleans and counts only.

-- 1. Kimmi (self-claim like everyone else: no PIN until she creates one on her own phone).
INSERT INTO public.guests (display_name, token, pin_hash, is_demo, is_test)
SELECT 'Kimmi', encode(extensions.gen_random_bytes(32), 'hex'), NULL, false, false
WHERE NOT EXISTS (SELECT 1 FROM public.guests WHERE display_name = 'Kimmi' AND NOT is_demo);

-- 2. Couples (nobody draws their partner in either game).
CREATE OR REPLACE FUNCTION private.party_couples()
 RETURNS TABLE(a text, b text)
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  SELECT * FROM (VALUES
    ('Zheng Yang', 'Yen Ting'),
    ('Dharshen', 'Hui Yi'),
    ('Jian Han', 'Megan'),
    ('Stuart', 'Yi Jia'),
    ('Jon', 'Kimmi'),
    ('Brenda', 'Jack')
  ) AS c(a, b);
$function$;

-- 3. Constrained redraw of one game. Locked givers keep their rows untouched.
CREATE OR REPLACE FUNCTION private.redraw_kind(
  p_kind text,
  p_locked_names text[],
  p_rig_giver text,
  p_rig_giftee text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  all_ids uuid[];
  locked_ids uuid[];
  locked_recv uuid[];
  free_givers uuid[];
  free_recv uuid[];
  rig_giver_id uuid;
  rig_giftee_id uuid;
  pool_givers uuid[];
  pool_recv uuid[];
  shuffled uuid[];
  attempt int := 0;
  ok boolean;
  i int;
  n_free int;
  changed int;
BEGIN
  SELECT coalesce(array_agg(g.id), ARRAY[]::uuid[]) INTO all_ids FROM public.guests AS g WHERE NOT g.is_demo;
  SELECT coalesce(array_agg(g.id), ARRAY[]::uuid[]) INTO locked_ids
    FROM public.guests AS g WHERE NOT g.is_demo AND g.display_name = ANY (p_locked_names);
  IF coalesce(array_length(locked_ids, 1), 0) <> coalesce(array_length(p_locked_names, 1), 0) THEN
    RAISE EXCEPTION 'locked names did not resolve one-to-one';
  END IF;

  SELECT coalesce(array_agg(d.giftee_id), ARRAY[]::uuid[]) INTO locked_recv
    FROM public.draws AS d WHERE d.kind = p_kind AND d.guest_id = ANY (locked_ids);
  IF coalesce(array_length(locked_recv, 1), 0) <> coalesce(array_length(locked_ids, 1), 0) THEN
    RAISE EXCEPTION 'a locked giver has no current recipient';
  END IF;

  SELECT array_agg(x) INTO free_givers FROM unnest(all_ids) AS x WHERE NOT (x = ANY (locked_ids));
  SELECT array_agg(x) INTO free_recv FROM unnest(all_ids) AS x WHERE NOT (x = ANY (locked_recv));
  n_free := coalesce(array_length(free_givers, 1), 0);
  IF n_free <> coalesce(array_length(free_recv, 1), 0) THEN
    RAISE EXCEPTION 'free giver and receiver pools differ in size';
  END IF;

  SELECT g.id INTO rig_giver_id FROM public.guests AS g WHERE NOT g.is_demo AND g.display_name = p_rig_giver;
  SELECT g.id INTO rig_giftee_id FROM public.guests AS g WHERE NOT g.is_demo AND g.display_name = p_rig_giftee;
  IF rig_giver_id IS NULL OR rig_giftee_id IS NULL THEN
    RAISE EXCEPTION 'rig names did not resolve';
  END IF;
  IF NOT (rig_giver_id = ANY (free_givers)) OR NOT (rig_giftee_id = ANY (free_recv)) THEN
    RAISE EXCEPTION 'RIG_CONFLICT: the rig clashes with a locked assignment';
  END IF;

  SELECT array_agg(x) INTO pool_givers FROM unnest(free_givers) AS x WHERE x <> rig_giver_id;
  SELECT array_agg(x) INTO pool_recv FROM unnest(free_recv) AS x WHERE x <> rig_giftee_id;

  CREATE TEMP TABLE IF NOT EXISTS pg_temp.couple_ids (a uuid, b uuid) ON COMMIT DROP;
  TRUNCATE pg_temp.couple_ids;
  INSERT INTO pg_temp.couple_ids
  SELECT ga.id, gb.id
  FROM private.party_couples() AS c
  JOIN public.guests AS ga ON ga.display_name = c.a AND NOT ga.is_demo
  JOIN public.guests AS gb ON gb.display_name = c.b AND NOT gb.is_demo;
  IF (SELECT count(*) FROM pg_temp.couple_ids) <> (SELECT count(*) FROM private.party_couples()) THEN
    RAISE EXCEPTION 'couples did not resolve';
  END IF;

  -- The rig pair itself must be legal.
  IF rig_giver_id = rig_giftee_id OR EXISTS (
    SELECT 1 FROM pg_temp.couple_ids AS c
    WHERE (c.a = rig_giver_id AND c.b = rig_giftee_id) OR (c.b = rig_giver_id AND c.a = rig_giftee_id)
  ) THEN
    RAISE EXCEPTION 'RIG_CONFLICT: the rig pair is itself illegal';
  END IF;

  LOOP
    attempt := attempt + 1;
    IF attempt > 200000 THEN
      RAISE EXCEPTION 'no valid draw found';
    END IF;
    SELECT array_agg(x ORDER BY gen_random_uuid()) INTO shuffled FROM unnest(pool_recv) AS x;
    ok := true;
    FOR i IN 1..coalesce(array_length(pool_givers, 1), 0) LOOP
      IF pool_givers[i] = shuffled[i] OR EXISTS (
        SELECT 1 FROM pg_temp.couple_ids AS c
        WHERE (c.a = pool_givers[i] AND c.b = shuffled[i]) OR (c.b = pool_givers[i] AND c.a = shuffled[i])
      ) THEN
        ok := false;
        EXIT;
      END IF;
    END LOOP;
    EXIT WHEN ok;
  END LOOP;

  CREATE TEMP TABLE IF NOT EXISTS pg_temp.old_free (giver uuid, giftee uuid) ON COMMIT DROP;
  TRUNCATE pg_temp.old_free;
  INSERT INTO pg_temp.old_free
  SELECT d.guest_id, d.giftee_id FROM public.draws AS d
  WHERE d.kind = p_kind AND d.guest_id = ANY (free_givers);

  DELETE FROM public.draws WHERE kind = p_kind AND guest_id = ANY (free_givers);

  INSERT INTO public.draws (guest_id, kind, giftee_id) VALUES (rig_giver_id, p_kind, rig_giftee_id);
  INSERT INTO public.draws (guest_id, kind, giftee_id)
  SELECT pool_givers[gs.k], p_kind, shuffled[gs.k] FROM generate_series(1, coalesce(array_length(pool_givers, 1), 0)) AS gs(k);

  SELECT count(*) INTO changed
  FROM public.draws AS d
  LEFT JOIN pg_temp.old_free AS o ON o.giver = d.guest_id
  WHERE d.kind = p_kind AND d.guest_id = ANY (free_givers)
    AND (o.giver IS NULL OR o.giftee <> d.giftee_id);

  RETURN jsonb_build_object('kind', p_kind, 'locked_givers', array_length(locked_ids, 1), 'redrawn_givers', n_free, 'changed_givers', changed, 'attempts', attempt);
END;
$function$;

CREATE OR REPLACE FUNCTION private.redraw_party_draws(
  p_locked_tee text[],
  p_locked_ss text[],
  p_tee_rig_giver text,
  p_tee_rig_giftee text,
  p_ss_rig_giver text,
  p_ss_rig_giftee text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  tee jsonb;
  ss jsonb;
  checks jsonb;
BEGIN
  tee := private.redraw_kind('ugly_tee', p_locked_tee, p_tee_rig_giver, p_tee_rig_giftee);
  ss := private.redraw_kind('secret_santa', p_locked_ss, p_ss_rig_giver, p_ss_rig_giftee);

  -- A chat thread for every current Secret Santa pair (old threads stay in the table, unreachable).
  INSERT INTO public.chat_threads (santa_id, giftee_id)
  SELECT d.guest_id, d.giftee_id
  FROM public.draws AS d
  JOIN public.guests AS g ON g.id = d.guest_id
  WHERE d.kind = 'secret_santa' AND NOT g.is_demo
  ON CONFLICT (santa_id, giftee_id) DO NOTHING;

  checks := private.draw_assertions();
  IF EXISTS (SELECT 1 FROM jsonb_each(checks) AS e WHERE e.value <> 'true'::jsonb) THEN
    RAISE EXCEPTION 'draw assertions failed';
  END IF;

  RETURN jsonb_build_object('ugly_tee', tee, 'secret_santa', ss, 'assertions_all_true', true);
END;
$function$;

REVOKE ALL ON FUNCTION private.party_couples() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.redraw_kind(text, text[], text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.redraw_party_draws(text[], text[], text, text, text, text) FROM PUBLIC, anon, authenticated;

-- 4. Roster-size-aware assertions (booleans only).
CREATE OR REPLACE FUNCTION private.draw_assertions()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH real AS (SELECT id, display_name FROM public.guests WHERE NOT is_demo),
  n AS (SELECT count(*)::int AS n FROM real),
  dd AS (
    SELECT d.guest_id, d.giftee_id, d.kind, gg.display_name AS giver, gf.display_name AS giftee
    FROM public.draws AS d
    JOIN real AS gg ON gg.id = d.guest_id
    JOIN real AS gf ON gf.id = d.giftee_id
  )
  SELECT jsonb_build_object(
    'real_guest_count_15', (SELECT n = 15 FROM n),
    'demo_guest_count_0', (SELECT count(*) = 0 FROM public.guests WHERE is_demo),
    'ss_rows_n', (SELECT count(*) = (SELECT n FROM n) FROM dd WHERE kind = 'secret_santa'),
    'ut_rows_n', (SELECT count(*) = (SELECT n FROM n) FROM dd WHERE kind = 'ugly_tee'),
    'no_self_matches', (SELECT count(*) = 0 FROM public.draws WHERE guest_id = giftee_id),
    'ss_unique_giftees', (SELECT count(DISTINCT giftee_id) = (SELECT n FROM n) FROM dd WHERE kind = 'secret_santa'),
    'ut_unique_giftees', (SELECT count(DISTINCT giftee_id) = (SELECT n FROM n) FROM dd WHERE kind = 'ugly_tee'),
    'ss_unique_givers', (SELECT count(DISTINCT guest_id) = (SELECT n FROM n) FROM dd WHERE kind = 'secret_santa'),
    'ut_unique_givers', (SELECT count(DISTINCT guest_id) = (SELECT n FROM n) FROM dd WHERE kind = 'ugly_tee'),
    'no_couple_draws', NOT EXISTS (
      SELECT 1 FROM dd JOIN private.party_couples() AS c
        ON (dd.giver = c.a AND dd.giftee = c.b) OR (dd.giver = c.b AND dd.giftee = c.a)
    ),
    'rig_michelle_gives_andrea_tee', EXISTS (SELECT 1 FROM dd WHERE kind = 'ugly_tee' AND giver = 'Michelle' AND giftee = 'Andrea'),
    'rig_jack_santa_for_andrea', EXISTS (SELECT 1 FROM dd WHERE kind = 'secret_santa' AND giver = 'Jack' AND giftee = 'Andrea'),
    'every_santa_pair_has_thread', NOT EXISTS (
      SELECT 1 FROM dd WHERE kind = 'secret_santa'
        AND NOT EXISTS (SELECT 1 FROM public.chat_threads AS t WHERE t.santa_id = dd.guest_id AND t.giftee_id = dd.giftee_id)
    ),
    'all_real_tokens_present', (SELECT count(*) = (SELECT n FROM n) FROM public.guests WHERE NOT is_demo AND token IS NOT NULL AND length(token) >= 32)
  );
$function$;
REVOKE ALL ON FUNCTION private.draw_assertions() FROM PUBLIC, anon, authenticated;

-- 5. Rehearsal now seats 14 QA elves (the real party is 14 players plus Jack hosting).
CREATE OR REPLACE FUNCTION private.game_ensure_rehearsal_elves()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  i integer;
  v_name text;
  gid uuid;
  sess_id uuid;
BEGIN
  SELECT s.id INTO sess_id FROM public.game_sessions AS s WHERE s.is_current;
  IF sess_id IS NULL THEN
    RETURN;
  END IF;

  FOR i IN 1..14 LOOP
    v_name := 'QA Elf ' || lpad(i::text, 2, '0');
    SELECT g.id INTO gid
    FROM public.guests AS g
    WHERE g.is_test AND NOT g.is_demo AND g.display_name = v_name
    LIMIT 1;
    IF gid IS NULL THEN
      INSERT INTO public.guests (display_name, token, pin_hash, is_test, is_demo)
      VALUES (
        v_name,
        encode(extensions.gen_random_bytes(32), 'hex'),
        extensions.crypt('482917', extensions.gen_salt('bf')),
        true,
        false
      )
      RETURNING id INTO gid;
    ELSE
      UPDATE public.guests
      SET pin_hash = extensions.crypt('482917', extensions.gen_salt('bf'))
      WHERE id = gid;
    END IF;

    INSERT INTO private.game_lobby_players (session_id, guest_id)
    VALUES (sess_id, gid)
    ON CONFLICT DO NOTHING;
  END LOOP;
END;
$function$;
