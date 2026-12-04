-- 4 Dec 2026 follow-up: fix array assignment in restore_yenting_locked_tee (Jack, t188u).
-- Restore that locked tee assignment from backup_20261204_pre_chr2 and make a
-- minimal legal repair among the remaining unlocked ugly-tee givers only.
-- Secret Santa rows and chat threads are not touched. These functions return
-- booleans and counts only and never name a pairing.

CREATE OR REPLACE FUNCTION private._ugly_tee_min_fill(
  p_givers uuid[],
  p_recvs uuid[],
  p_keep uuid[],
  p_pos int,
  p_cost int,
  p_used boolean[],
  p_cur uuid[],
  INOUT io_best_cost int,
  INOUT io_best uuid[]
)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  n int := coalesce(array_length(p_givers, 1), 0);
  i int;
  recv uuid;
  add_cost int;
  used boolean[];
  cur uuid[];
  legal boolean;
BEGIN
  IF p_cost >= io_best_cost THEN
    RETURN;
  END IF;
  IF p_pos > n THEN
    io_best_cost := p_cost;
    io_best := p_cur;
    RETURN;
  END IF;

  FOR i IN 1..n LOOP
    IF p_used[i] THEN
      CONTINUE;
    END IF;
    recv := p_recvs[i];
    legal := (p_givers[p_pos] <> recv) AND NOT EXISTS (
      SELECT 1 FROM pg_temp.couple_ids AS c
      WHERE (c.a = p_givers[p_pos] AND c.b = recv)
         OR (c.b = p_givers[p_pos] AND c.a = recv)
    );
    IF NOT legal THEN
      CONTINUE;
    END IF;
    add_cost := CASE WHEN p_keep[p_pos] IS DISTINCT FROM recv THEN 1 ELSE 0 END;
    IF p_cost + add_cost >= io_best_cost THEN
      CONTINUE;
    END IF;
    used := p_used;
    used[i] := true;
    cur := p_cur;
    cur[p_pos] := recv;
    SELECT s.io_best_cost, s.io_best
      INTO io_best_cost, io_best
    FROM private._ugly_tee_min_fill(
      p_givers, p_recvs, p_keep,
      p_pos + 1, p_cost + add_cost, used, cur,
      io_best_cost, io_best
    ) AS s;
  END LOOP;
END;
$function$;

CREATE OR REPLACE FUNCTION private.restore_yenting_locked_tee()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  yt_id uuid;
  yt_old uuid;
  michelle_id uuid;
  andrea_id uuid;
  locked_ids uuid[];
  reserved uuid[];
  clash_self boolean;
  clash_couple boolean;
  clash_locked_recv boolean;
  clash_rig boolean;
  n_free int;
  i int;
  already boolean;
  givers uuid[];
  recvs uuid[];
  keep uuid[];
  used boolean[];
  cur uuid[];
  best uuid[];
  best_cost int := 1000;
  changed int := 0;
  keepers_ok int := 0;
BEGIN
  SELECT g.id INTO yt_id FROM public.guests AS g WHERE g.display_name = 'Yen Ting' AND NOT g.is_demo;
  SELECT g.id INTO michelle_id FROM public.guests AS g WHERE g.display_name = 'Michelle' AND NOT g.is_demo;
  SELECT g.id INTO andrea_id FROM public.guests AS g WHERE g.display_name = 'Andrea' AND NOT g.is_demo;
  IF yt_id IS NULL OR michelle_id IS NULL OR andrea_id IS NULL THEN
    RAISE EXCEPTION 'required guests did not resolve';
  END IF;

  SELECT b.giftee_id INTO yt_old
  FROM backup_20261204_pre_chr2.draws AS b
  WHERE b.guest_id = yt_id AND b.kind = 'ugly_tee';
  IF yt_old IS NULL THEN
    RAISE EXCEPTION 'Yen Ting had no pre-CHR2 ugly tee row';
  END IF;

  SELECT coalesce(array_agg(g.id), ARRAY[]::uuid[]) INTO locked_ids
  FROM public.guests AS g
  WHERE NOT g.is_demo AND g.display_name IN ('Jack','Andrea','Brenda','Zheng Yang','Yen Ting');
  IF coalesce(array_length(locked_ids, 1), 0) <> 5 THEN
    RAISE EXCEPTION 'locked tee givers did not resolve 5';
  END IF;

  clash_self := (yt_old = yt_id);
  clash_couple := EXISTS (
    SELECT 1
    FROM private.party_couples() AS c
    JOIN public.guests AS ga ON ga.display_name = c.a AND NOT ga.is_demo
    JOIN public.guests AS gb ON gb.display_name = c.b AND NOT gb.is_demo
    WHERE (ga.id = yt_id AND gb.id = yt_old) OR (gb.id = yt_id AND ga.id = yt_old)
  );
  clash_locked_recv := EXISTS (
    SELECT 1
    FROM public.draws AS d
    JOIN public.guests AS g ON g.id = d.guest_id
    WHERE d.kind = 'ugly_tee'
      AND g.display_name IN ('Jack','Andrea','Brenda','Zheng Yang')
      AND d.giftee_id = yt_old
  );
  clash_rig := (yt_old = andrea_id);
  IF clash_self OR clash_couple OR clash_locked_recv OR clash_rig THEN
    RETURN jsonb_build_object(
      'ok', false,
      'stopped', true,
      'clash_self', clash_self,
      'clash_couple', clash_couple,
      'clash_already_received_by_locked_giver', clash_locked_recv,
      'clash_with_michelle_andrea_rig', clash_rig
    );
  END IF;

  already := EXISTS (
    SELECT 1 FROM public.draws AS d
    WHERE d.guest_id = yt_id AND d.kind = 'ugly_tee' AND d.giftee_id = yt_old
  );

  SELECT array_agg(x.giftee_id) INTO reserved
  FROM (
    SELECT d.giftee_id
    FROM public.draws AS d
    JOIN public.guests AS g ON g.id = d.guest_id
    WHERE d.kind = 'ugly_tee' AND g.display_name IN ('Jack','Andrea','Brenda','Zheng Yang')
    UNION ALL
    SELECT yt_old
  ) AS x;

  SELECT coalesce(array_agg(g.id ORDER BY g.id), ARRAY[]::uuid[]) INTO givers
  FROM public.guests AS g
  WHERE NOT g.is_demo
    AND NOT (g.id = ANY (locked_ids))
    AND g.id <> michelle_id;

  SELECT coalesce(array_agg(g.id ORDER BY g.id), ARRAY[]::uuid[]) INTO recvs
  FROM public.guests AS g
  WHERE NOT g.is_demo
    AND NOT (g.id = ANY (reserved))
    AND g.id <> andrea_id;

  n_free := coalesce(array_length(givers, 1), 0);
  IF n_free <> coalesce(array_length(recvs, 1), 0) THEN
    RAISE EXCEPTION 'free giver and receiver pools differ in size';
  END IF;

  keep := array_fill(NULL::uuid, ARRAY[n_free]);
  used := array_fill(false, ARRAY[n_free]);
  cur := array_fill(NULL::uuid, ARRAY[n_free]);
  FOR i IN 1..n_free LOOP
    DECLARE
      cur_giftee uuid;
    BEGIN
      SELECT d.giftee_id INTO cur_giftee
      FROM public.draws AS d
      WHERE d.guest_id = givers[i] AND d.kind = 'ugly_tee';
      IF cur_giftee IS NULL OR NOT (cur_giftee = ANY (recvs)) THEN
        cur_giftee := NULL;
      END IF;
      keep[i] := cur_giftee;
      IF cur_giftee IS NOT NULL THEN
        keepers_ok := keepers_ok + 1;
      END IF;
    END;
  END LOOP;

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

  SELECT s.io_best_cost, s.io_best
    INTO best_cost, best
  FROM private._ugly_tee_min_fill(
    givers, recvs, keep, 1, 0, used, cur, best_cost, best
  ) AS s;

  IF best IS NULL OR coalesce(array_length(best, 1), 0) <> n_free THEN
    RAISE EXCEPTION 'no valid minimal ugly tee repair found';
  END IF;

  -- Free-pool rows come out first so Yen Ting can take her old recipient without a unique clash.
  DELETE FROM public.draws
  WHERE kind = 'ugly_tee' AND guest_id = ANY (givers);

  UPDATE public.draws
  SET giftee_id = yt_old
  WHERE guest_id = yt_id AND kind = 'ugly_tee' AND giftee_id IS DISTINCT FROM yt_old;

  INSERT INTO public.draws (guest_id, kind, giftee_id)
  SELECT givers[gs.k], 'ugly_tee', best[gs.k]
  FROM generate_series(1, n_free) AS gs(k);

  IF NOT EXISTS (
    SELECT 1 FROM public.draws
    WHERE kind = 'ugly_tee' AND guest_id = michelle_id AND giftee_id = andrea_id
  ) THEN
    RAISE EXCEPTION 'Michelle-Andrea ugly tee rig was not preserved';
  END IF;

  -- Assertions for this kind only; Secret Santa is not read for pairings here.
  IF NOT (
    (SELECT count(*) FROM public.draws WHERE kind = 'ugly_tee') = 15
    AND (SELECT count(DISTINCT giftee_id) FROM public.draws WHERE kind = 'ugly_tee') = 15
    AND (SELECT count(DISTINCT guest_id) FROM public.draws WHERE kind = 'ugly_tee') = 15
    AND NOT EXISTS (SELECT 1 FROM public.draws WHERE kind = 'ugly_tee' AND guest_id = giftee_id)
    AND NOT EXISTS (
      SELECT 1
      FROM public.draws AS d
      JOIN public.guests AS gg ON gg.id = d.guest_id
      JOIN public.guests AS gf ON gf.id = d.giftee_id
      JOIN private.party_couples() AS c
        ON (gg.display_name = c.a AND gf.display_name = c.b)
        OR (gg.display_name = c.b AND gf.display_name = c.a)
      WHERE d.kind = 'ugly_tee' AND NOT gg.is_demo AND NOT gf.is_demo
    )
  ) THEN
    RAISE EXCEPTION 'ugly tee assertions failed after repair';
  END IF;

  SELECT count(*) INTO changed
  FROM public.draws AS d
  JOIN backup_20261204_pre_yenting_tee.draws AS b
    ON b.guest_id = d.guest_id AND b.kind = d.kind
  WHERE d.kind = 'ugly_tee' AND d.giftee_id IS DISTINCT FROM b.giftee_id;

  RETURN jsonb_build_object(
    'ok', true,
    'already_had_old_recipient', already,
    'free_givers_searched', n_free,
    'free_givers_that_could_keep', keepers_ok,
    'free_givers_reassigned_in_search', best_cost,
    'tee_givers_changed_vs_pre_fix', changed,
    'michelle_still_andreas_tee', true
  );
END;
$function$;

REVOKE ALL ON FUNCTION private._ugly_tee_min_fill(uuid[], uuid[], uuid[], int, int, boolean[], uuid[], int, uuid[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.restore_yenting_locked_tee() FROM PUBLIC, anon, authenticated;
