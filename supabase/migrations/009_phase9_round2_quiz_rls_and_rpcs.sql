-- ====================================================================
-- Migration 009: Phase 9 Round 2 RLS Lockdown, Explicit REVOKEs & Server RPCs
-- Note: Overrides schema.sql ALTER DEFAULT PRIVILEGES for anon/authenticated.
-- All browser requests go through verified server functions (service_role).
-- ====================================================================

-- 1. ENABLE ROW LEVEL SECURITY ON EVERY NEW TABLE
ALTER TABLE public.quiz_sets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_batch_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_attempt_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_rate_limits ENABLE ROW LEVEL SECURITY;

-- 2. EXPLICITLY REVOKE DIRECT BROWSER ACCESS FOR anon AND authenticated
REVOKE ALL ON TABLE
  public.quiz_sets,
  public.quiz_questions,
  public.quiz_config,
  public.quiz_imports,
  public.quiz_batch_assignments,
  public.quiz_attempts,
  public.quiz_attempt_events,
  public.quiz_rate_limits
FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE
  public.quiz_sets,
  public.quiz_questions,
  public.quiz_config,
  public.quiz_imports,
  public.quiz_batch_assignments,
  public.quiz_attempts,
  public.quiz_attempt_events,
  public.quiz_rate_limits
TO service_role;

-- 3. RLS POLICIES: ONLY service_role CAN READ/WRITE QUIZ TABLES
--    correct_answer and other teams' attempts are never exposed to anon/authenticated.
DROP POLICY IF EXISTS quiz_sets_service_all ON public.quiz_sets;
CREATE POLICY quiz_sets_service_all ON public.quiz_sets
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_questions_service_all ON public.quiz_questions;
CREATE POLICY quiz_questions_service_all ON public.quiz_questions
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_config_service_all ON public.quiz_config;
CREATE POLICY quiz_config_service_all ON public.quiz_config
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_imports_service_all ON public.quiz_imports;
CREATE POLICY quiz_imports_service_all ON public.quiz_imports
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_batch_assignments_service_all ON public.quiz_batch_assignments;
CREATE POLICY quiz_batch_assignments_service_all ON public.quiz_batch_assignments
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_attempts_service_all ON public.quiz_attempts;
CREATE POLICY quiz_attempts_service_all ON public.quiz_attempts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_attempt_events_service_all ON public.quiz_attempt_events;
CREATE POLICY quiz_attempt_events_service_all ON public.quiz_attempt_events
  FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS quiz_rate_limits_service_all ON public.quiz_rate_limits;
CREATE POLICY quiz_rate_limits_service_all ON public.quiz_rate_limits
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 4. PER-TEAM (TICKET) RATE LIMITING & STALE ROW CLEANUP USING NOW()
CREATE OR REPLACE FUNCTION public.round2_cleanup_rate_limits(
  p_older_than_minutes INT DEFAULT 60
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted INT := 0;
BEGIN
  DELETE FROM public.quiz_rate_limits
  WHERE updated_at < NOW() - make_interval(mins => GREATEST(1, COALESCE(p_older_than_minutes, 60)));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- Note: For optional scheduled cleanup via pg_cron on Supabase:
-- SELECT cron.schedule('round2-rate-limit-cleanup', '*/15 * * * *', $$SELECT public.round2_cleanup_rate_limits(60);$$);

CREATE OR REPLACE FUNCTION public.round2_check_rate_limit(
  p_key TEXT,
  p_max_requests INT,
  p_window_seconds INT
)
RETURNS TABLE(allowed BOOLEAN, remaining INT, retry_after_seconds INT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_rec public.quiz_rate_limits%ROWTYPE;
  v_elapsed INT;
BEGIN
  -- Bounded probabilistic cleanup of rows older than 1 hour (~5% of calls)
  -- to avoid full-table lock contention at 100+ concurrent requests/sec
  IF random() < 0.05 THEN
    DELETE FROM public.quiz_rate_limits
    WHERE rate_key IN (
      SELECT rate_key
      FROM public.quiz_rate_limits
      WHERE updated_at < v_now - INTERVAL '1 hour'
      ORDER BY updated_at ASC
      LIMIT 200
    );
  END IF;

  INSERT INTO public.quiz_rate_limits (rate_key, window_start, request_count, updated_at)
  VALUES (p_key, v_now, 1, v_now)
  ON CONFLICT (rate_key) DO UPDATE
  SET
    request_count = CASE
      WHEN EXTRACT(EPOCH FROM (v_now - public.quiz_rate_limits.window_start)) >= p_window_seconds
        THEN 1
      ELSE public.quiz_rate_limits.request_count + 1
    END,
    window_start = CASE
      WHEN EXTRACT(EPOCH FROM (v_now - public.quiz_rate_limits.window_start)) >= p_window_seconds
        THEN v_now
      ELSE public.quiz_rate_limits.window_start
    END,
    updated_at = v_now
  RETURNING * INTO v_rec;

  v_elapsed := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_now - v_rec.window_start)))::INT);
  RETURN QUERY SELECT
    (v_rec.request_count <= p_max_requests),
    GREATEST(0, p_max_requests - v_rec.request_count),
    GREATEST(1, p_window_seconds - v_elapsed);
END;
$$;

-- 5. INTERNAL HELPER: TRANSITION READY -> LIVE WHEN scheduled_start_at <= NOW()
CREATE OR REPLACE FUNCTION public.round2_sync_scheduled_state(p_event_id TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.quiz_config
  SET
    state = 'live',
    started_at = COALESCE(started_at, scheduled_start_at, NOW()),
    updated_at = NOW()
  WHERE event_id = p_event_id
    AND state = 'ready'
    AND scheduled_start_at IS NOT NULL
    AND NOW() >= scheduled_start_at;
END;
$$;

-- 6. INTERNAL HELPER: VERIFY LEADER TICKET + PAYMENT STATUS
CREATE OR REPLACE FUNCTION public.round2_resolve_leader_ticket(
  p_event_id TEXT,
  p_user_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_event public.events%ROWTYPE;
  v_ticket public.tickets%ROWTYPE;
  v_fee NUMERIC(10, 2);
  v_has_approved BOOLEAN := FALSE;
  v_has_unapproved BOOLEAN := FALSE;
  v_payment_verified BOOLEAN := FALSE;
  v_batch INT := 1;
BEGIN
  SELECT * INTO v_event FROM public.events WHERE id = p_event_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', FALSE, 'error', 'Event not found');
  END IF;

  -- Only the Team Leader login (tickets.user_id = p_user_id) owns a team pass
  SELECT t.* INTO v_ticket
  FROM public.tickets t
  WHERE t.event_id = p_event_id
    AND t.user_id = p_user_id
  ORDER BY (t.status = 'confirmed') DESC, t.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'found', FALSE,
      'confirmed', FALSE,
      'payment_verified', FALSE,
      'error', 'No team registration found for your Team Leader account.'
    );
  END IF;

  v_fee := CASE
    WHEN v_ticket.visitor_type = 'outsider' THEN COALESCE(v_event.outsider_fee, 0)
    ELSE COALESCE(v_event.student_fee, 0)
  END;

  SELECT EXISTS(
    SELECT 1 FROM public.payments p
    WHERE p.ticket_id = v_ticket.id AND p.status = 'approved'
  ) INTO v_has_approved;

  SELECT EXISTS(
    SELECT 1 FROM public.payments p
    WHERE p.ticket_id = v_ticket.id AND p.status IN ('pending', 'rejected')
  ) INTO v_has_unapproved;

  v_payment_verified := (v_ticket.status = 'confirmed')
    AND (v_fee <= 0 OR v_has_approved OR NOT v_has_unapproved);

  SELECT COALESCE(b.batch_number, 1) INTO v_batch
  FROM public.quiz_batch_assignments b
  WHERE b.ticket_id = v_ticket.id;

  RETURN jsonb_build_object(
    'found', TRUE,
    'ticket_id', v_ticket.id,
    'ticket_code', v_ticket.code,
    'team_name', v_ticket.team_name,
    'status', v_ticket.status,
    'confirmed', (v_ticket.status = 'confirmed'),
    'payment_verified', v_payment_verified,
    'batch_number', COALESCE(v_batch, 1),
    'members_count', COALESCE(jsonb_array_length(v_ticket.members), 0)
  );
END;
$$;

-- 7. INTERNAL HELPER: SCORE AN ATTEMPT STRICTLY ON THE SERVER
CREATE OR REPLACE FUNCTION public.round2_score_attempt_internal(
  p_attempt_id TEXT,
  p_final_status TEXT
)
RETURNS public.quiz_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_att public.quiz_attempts%ROWTYPE;
  v_cfg public.quiz_config%ROWTYPE;
  v_qid TEXT;
  v_q public.quiz_questions%ROWTYPE;
  v_ans TEXT;
  v_total_delta INT := 0;
  v_correct INT := 0;
  v_wrong INT := 0;
  v_unanswered INT := 0;
  v_raw INT := 0;
  v_points NUMERIC(6, 2) := 0;
  v_total_allowed INT;
  v_remaining INT;
  v_time_taken INT;
BEGIN
  SELECT * INTO v_att FROM public.quiz_attempts WHERE id = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Attempt not found';
  END IF;

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = v_att.event_id;

  FOR v_qid IN SELECT jsonb_array_elements_text(v_att.question_order)
  LOOP
    SELECT * INTO v_q FROM public.quiz_questions WHERE id = v_qid AND set_id = v_att.set_id;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    v_ans := UPPER(TRIM(COALESCE(v_att.answers ->> v_qid, '')));
    IF v_ans = '' THEN
      v_unanswered := v_unanswered + 1;
      v_total_delta := v_total_delta + COALESCE(v_cfg.marks_unanswered, 0);
    ELSIF v_ans = v_q.correct_answer THEN
      v_correct := v_correct + 1;
      v_total_delta := v_total_delta + COALESCE(v_q.marks, v_cfg.marks_correct, 4);
    ELSE
      v_wrong := v_wrong + 1;
      v_total_delta := v_total_delta - COALESCE(v_cfg.marks_wrong, 1);
    END IF;
  END LOOP;

  v_raw := GREATEST(COALESCE(v_cfg.min_score, 0), v_total_delta);
  v_points := ROUND((v_raw::NUMERIC / GREATEST(COALESCE(v_cfg.total_marks, 100), 1)::NUMERIC) * 50.0, 2);

  v_total_allowed := GREATEST(
    60,
    COALESCE(
      v_att.allowed_seconds,
      (COALESCE(v_cfg.duration_minutes, 30) + COALESCE(v_cfg.extra_minutes, 0)) * 60
    )
  );
  IF v_cfg.state = 'paused' AND v_cfg.paused_at IS NOT NULL THEN
    v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - LEAST(v_now, v_cfg.paused_at))))::INT);
  ELSE
    v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - v_now)))::INT);
  END IF;
  v_time_taken := GREATEST(0, LEAST(v_total_allowed, v_total_allowed - v_remaining));

  UPDATE public.quiz_attempts
  SET
    status = p_final_status,
    submitted_at = COALESCE(submitted_at, v_now),
    time_taken_seconds = v_time_taken,
    raw_score = v_raw,
    correct_count = v_correct,
    wrong_count = v_wrong,
    unanswered_count = v_unanswered,
    round2_points = v_points
  WHERE id = p_attempt_id
  RETURNING * INTO v_att;

  RETURN v_att;
END;
$$;

-- 8. TEAM QUIZ LOBBY / RESUME STATE (NEVER EXPOSES correct_answer OR SCORE)
CREATE OR REPLACE FUNCTION public.round2_get_team_state(
  p_event_id TEXT,
  p_user_id TEXT,
  p_include_questions BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_cfg public.quiz_config%ROWTYPE;
  v_ticket JSONB;
  v_ticket_id TEXT;
  v_att public.quiz_attempts%ROWTYPE;
  v_has_attempt BOOLEAN := FALSE;
  v_remaining INT := 0;
  v_questions JSONB := '[]'::jsonb;
  v_qid TEXT;
  v_q public.quiz_questions%ROWTYPE;
  v_opt_order JSONB;
  v_opts JSONB;
  v_letter TEXT;
  v_idx INT := 0;
BEGIN
  PERFORM public.round2_sync_scheduled_state(p_event_id);

  INSERT INTO public.quiz_config (event_id)
  VALUES (p_event_id)
  ON CONFLICT (event_id) DO NOTHING;

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id;
  v_ticket := public.round2_resolve_leader_ticket(p_event_id, p_user_id);

  IF COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE) AND v_cfg.active_set_id IS NOT NULL THEN
    v_ticket_id := v_ticket ->> 'ticket_id';
    SELECT * INTO v_att
    FROM public.quiz_attempts a
    WHERE a.event_id = p_event_id
      AND a.set_id = v_cfg.active_set_id
      AND a.ticket_id = v_ticket_id
      AND NOT a.is_deleted
    LIMIT 1;
    v_has_attempt := FOUND;
  END IF;

  IF v_has_attempt THEN
    IF v_att.status = 'in_progress' THEN
      IF v_cfg.state = 'paused' AND v_cfg.paused_at IS NOT NULL THEN
        v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - LEAST(v_now, v_cfg.paused_at))))::INT);
      ELSE
        v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - v_now)))::INT);
      END IF;

      IF p_include_questions THEN
        -- Build shuffled question list WITHOUT correct_answer
        FOR v_qid IN SELECT jsonb_array_elements_text(v_att.question_order)
        LOOP
          SELECT * INTO v_q FROM public.quiz_questions WHERE id = v_qid AND set_id = v_att.set_id;
          IF NOT FOUND THEN
            CONTINUE;
          END IF;
          v_idx := v_idx + 1;
          v_opt_order := COALESCE(v_att.option_orders -> v_qid, '["A","B","C","D"]'::jsonb);
          v_opts := '[]'::jsonb;
          FOR v_letter IN SELECT jsonb_array_elements_text(v_opt_order)
          LOOP
            v_opts := v_opts || jsonb_build_array(
              jsonb_build_object(
                'key', v_letter,
                'text', CASE v_letter
                  WHEN 'A' THEN v_q.option_a
                  WHEN 'B' THEN v_q.option_b
                  WHEN 'C' THEN v_q.option_c
                  ELSE v_q.option_d
                END
              )
            );
          END LOOP;

          v_questions := v_questions || jsonb_build_array(
            jsonb_build_object(
              'id', v_q.id,
              'displayIndex', v_idx,
              'questionText', v_q.question_text,
              'codeBlock', v_q.code_block,
              'marks', v_q.marks,
              'difficulty', v_q.difficulty,
              'options', v_opts
            )
          );
        END LOOP;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'serverNow', v_now,
    'config', jsonb_build_object(
      'eventId', v_cfg.event_id,
      'state', v_cfg.state,
      'activeSetId', v_cfg.active_set_id,
      'questionCount', v_cfg.question_count,
      'totalMarks', v_cfg.total_marks,
      'durationMinutes', v_cfg.duration_minutes,
      'marksCorrect', v_cfg.marks_correct,
      'marksWrong', v_cfg.marks_wrong,
      'marksUnanswered', v_cfg.marks_unanswered,
      'minScore', v_cfg.min_score,
      'graceSeconds', v_cfg.grace_seconds,
      'scheduledStartAt', v_cfg.scheduled_start_at,
      'startedAt', v_cfg.started_at,
      'pausedAt', v_cfg.paused_at,
      'extraMinutes', v_cfg.extra_minutes,
      'endedAt', v_cfg.ended_at,
      'batchEnabled', v_cfg.batch_enabled,
      'activeBatch', v_cfg.active_batch,
      'batchSize', v_cfg.batch_size,
      'leaderboardVisible', v_cfg.leaderboard_visible
    ),
    'ticket', v_ticket,
    'attempt', CASE
      WHEN NOT v_has_attempt THEN NULL
      ELSE jsonb_build_object(
        'id', v_att.id,
        'status', v_att.status,
        'startedAt', v_att.started_at,
        'deadlineAt', v_att.deadline_at,
        'remainingSeconds', v_remaining,
        'lastSavedAt', v_att.last_saved_at,
        'lastSaveSeq', v_att.last_save_seq,
        'submittedAt', v_att.submitted_at,
        'tabSwitchCount', v_att.tab_switch_count,
        'fullscreenExitCount', v_att.fullscreen_exit_count,
        'answers', CASE WHEN v_att.status = 'in_progress' THEN v_att.answers ELSE '{}'::jsonb END,
        'skippedQuestions', CASE WHEN v_att.status = 'in_progress' THEN v_att.skipped_questions ELSE '[]'::jsonb END,
        'markedForReview', CASE WHEN v_att.status = 'in_progress' THEN v_att.marked_for_review ELSE '[]'::jsonb END
      )
    END,
    'questions', v_questions
  );
END;
$$;

-- 9. START OR RESUME ATTEMPT (ATOMIC, DB TIME now(), ONE ATTEMPT PER TEAM)
CREATE OR REPLACE FUNCTION public.round2_start_attempt(
  p_event_id TEXT,
  p_user_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_cfg public.quiz_config%ROWTYPE;
  v_set public.quiz_sets%ROWTYPE;
  v_ticket JSONB;
  v_ticket_id TEXT;
  v_team_batch INT;
  v_existing public.quiz_attempts%ROWTYPE;
  v_q_ids TEXT[];
  v_opt_orders JSONB := '{}'::jsonb;
  v_qid TEXT;
  v_opts TEXT[];
  v_att_id TEXT;
  v_deadline TIMESTAMPTZ;
  v_total_secs INT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_event_id || ':' || p_user_id));
  PERFORM public.round2_sync_scheduled_state(p_event_id);

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_CONFIGURED', 'error', 'Round 2 quiz is not configured yet.');
  END IF;

  v_ticket := public.round2_resolve_leader_ticket(p_event_id, p_user_id);
  IF NOT COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_TICKET', 'error', COALESCE(v_ticket ->> 'error', 'Team registration required.'));
  END IF;

  IF NOT COALESCE((v_ticket ->> 'confirmed')::BOOLEAN, FALSE)
     OR NOT COALESCE((v_ticket ->> 'payment_verified')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'PAYMENT_UNVERIFIED',
      'error', 'Only teams with verified payment and a confirmed pass can start Round 2.'
    );
  END IF;

  v_ticket_id := v_ticket ->> 'ticket_id';
  v_team_batch := COALESCE((v_ticket ->> 'batch_number')::INT, 1);

  IF v_cfg.active_set_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_ACTIVE_SET', 'error', 'No active question set selected by admin.');
  END IF;

  SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id;
  IF NOT FOUND OR v_set.status <> 'approved' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'SET_NOT_APPROVED', 'error', 'Active question set is not approved yet.');
  END IF;

  SELECT * INTO v_existing
  FROM public.quiz_attempts
  WHERE event_id = p_event_id
    AND set_id = v_cfg.active_set_id
    AND ticket_id = v_ticket_id
    AND NOT is_deleted
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status <> 'in_progress' THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'ALREADY_SUBMITTED',
        'error', 'Your team has already submitted Round 2. Only one attempt is allowed per team.'
      );
    END IF;
    -- Resume in-progress attempt
    RETURN jsonb_build_object('ok', TRUE, 'resumed', TRUE)
      || public.round2_get_team_state(p_event_id, p_user_id);
  END IF;

  IF v_cfg.state <> 'live' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'QUIZ_NOT_LIVE',
      'state', v_cfg.state,
      'error', CASE v_cfg.state
        WHEN 'draft' THEN 'Quiz is still being prepared.'
        WHEN 'ready' THEN 'Quiz opens soon. Please wait for the start time.'
        WHEN 'paused' THEN 'Quiz is currently paused by the organizers.'
        ELSE 'Quiz has ended.'
      END
    );
  END IF;

  IF v_cfg.batch_enabled AND v_team_batch <> v_cfg.active_batch THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'BATCH_LOCKED',
      'error', format('Your team is assigned to Batch %s. Currently Batch %s is active.', v_team_batch, v_cfg.active_batch)
    );
  END IF;

  IF v_cfg.shuffle_questions THEN
    SELECT ARRAY(
      SELECT id FROM (
        SELECT id
        FROM public.quiz_questions
        WHERE set_id = v_cfg.active_set_id
        ORDER BY question_number ASC
        LIMIT v_cfg.question_count
      ) sub
      ORDER BY random()
    ) INTO v_q_ids;
  ELSE
    SELECT ARRAY(
      SELECT id
      FROM public.quiz_questions
      WHERE set_id = v_cfg.active_set_id
      ORDER BY question_number ASC
      LIMIT v_cfg.question_count
    ) INTO v_q_ids;
  END IF;

  IF v_q_ids IS NULL OR array_length(v_q_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_QUESTIONS', 'error', 'No questions available in active quiz set.');
  END IF;

  FOREACH v_qid IN ARRAY v_q_ids
  LOOP
    IF v_cfg.shuffle_options THEN
      SELECT ARRAY(SELECT x FROM unnest(ARRAY['A','B','C','D']) AS x ORDER BY random()) INTO v_opts;
    ELSE
      v_opts := ARRAY['A','B','C','D'];
    END IF;
    v_opt_orders := v_opt_orders || jsonb_build_object(v_qid, to_jsonb(v_opts));
  END LOOP;

  v_total_secs := GREATEST(60, (v_cfg.duration_minutes + v_cfg.extra_minutes) * 60);
  v_deadline := v_now + make_interval(secs => v_total_secs);
  v_att_id := 'att-' || replace(gen_random_uuid()::TEXT, '-', '');

  INSERT INTO public.quiz_attempts (
    id, event_id, set_id, ticket_id, user_id, team_name, batch_number,
    status, question_order, option_orders, answers, skipped_questions, marked_for_review,
    started_at, deadline_at, allowed_seconds, paused_seconds, last_saved_at, last_save_seq
  ) VALUES (
    v_att_id, p_event_id, v_cfg.active_set_id, v_ticket_id, p_user_id,
    v_ticket ->> 'team_name', v_team_batch,
    'in_progress', to_jsonb(v_q_ids), v_opt_orders, '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
    v_now, v_deadline, v_total_secs, 0, v_now, 0
  );

  INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
  VALUES (
    'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
    v_att_id, v_ticket_id, 'start',
    jsonb_build_object('batch', v_team_batch, 'questionCount', array_length(v_q_ids, 1)),
    v_now
  );

  RETURN jsonb_build_object('ok', TRUE, 'resumed', FALSE)
    || public.round2_get_team_state(p_event_id, p_user_id);
END;
$$;

-- 10. SAVE PROGRESS (SERVER TIME ENFORCED, STALE-SEQ SAFE, LOGS PROCTORING EVENTS)
CREATE OR REPLACE FUNCTION public.round2_save_progress(
  p_attempt_id TEXT,
  p_user_id TEXT,
  p_answers JSONB,
  p_skipped JSONB,
  p_marked JSONB,
  p_tab_switches INT,
  p_fullscreen_exits INT,
  p_save_seq INT,
  p_events JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_att public.quiz_attempts%ROWTYPE;
  v_cfg public.quiz_config%ROWTYPE;
  v_ticket JSONB;
  v_valid_qids TEXT[];
  v_clean_answers JSONB := '{}'::jsonb;
  v_k TEXT;
  v_v TEXT;
  v_ev JSONB;
  v_ev_type TEXT;
  v_remaining INT;
BEGIN
  SELECT * INTO v_att FROM public.quiz_attempts WHERE id = p_attempt_id AND NOT is_deleted FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Quiz attempt not found.');
  END IF;

  IF v_att.user_id <> p_user_id THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN', 'error', 'You do not own this quiz attempt.');
  END IF;

  v_ticket := public.round2_resolve_leader_ticket(v_att.event_id, p_user_id);
  IF NOT COALESCE((v_ticket ->> 'confirmed')::BOOLEAN, FALSE)
     OR NOT COALESCE((v_ticket ->> 'payment_verified')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'PAYMENT_UNVERIFIED', 'error', 'Confirmed team pass required.');
  END IF;

  IF v_att.status <> 'in_progress' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'ALREADY_SUBMITTED',
      'status', v_att.status,
      'error', 'Attempt has already been submitted.'
    );
  END IF;

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = v_att.event_id;

  IF v_cfg.state = 'paused' THEN
    v_remaining := GREATEST(
      0,
      FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - LEAST(v_now, COALESCE(v_cfg.paused_at, v_now)))))::INT
    );
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'QUIZ_PAUSED',
      'state', 'paused',
      'remainingSeconds', v_remaining,
      'serverNow', v_now,
      'error', 'Quiz is paused. Saving is disabled until resumed.'
    );
  END IF;

  IF v_cfg.state = 'ended' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ENDED', 'state', 'ended', 'error', 'Quiz has already ended.');
  END IF;

  IF v_now > (v_att.deadline_at + make_interval(secs => COALESCE(v_cfg.grace_seconds, 30))) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'TIME_EXPIRED',
      'serverNow', v_now,
      'error', 'Save rejected: quiz time limit plus grace period has expired.'
    );
  END IF;

  SELECT ARRAY(SELECT jsonb_array_elements_text(v_att.question_order)) INTO v_valid_qids;

  IF p_answers IS NOT NULL AND jsonb_typeof(p_answers) = 'object' THEN
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each_text(p_answers)
    LOOP
      IF v_k = ANY(v_valid_qids) AND UPPER(TRIM(v_v)) IN ('A', 'B', 'C', 'D') THEN
        v_clean_answers := v_clean_answers || jsonb_build_object(v_k, UPPER(TRIM(v_v)));
      END IF;
    END LOOP;
  ELSE
    v_clean_answers := v_att.answers;
  END IF;

  IF COALESCE(p_save_seq, 0) >= v_att.last_save_seq THEN
    UPDATE public.quiz_attempts
    SET
      answers = v_clean_answers,
      skipped_questions = CASE WHEN p_skipped IS NOT NULL AND jsonb_typeof(p_skipped) = 'array' THEN p_skipped ELSE skipped_questions END,
      marked_for_review = CASE WHEN p_marked IS NOT NULL AND jsonb_typeof(p_marked) = 'array' THEN p_marked ELSE marked_for_review END,
      tab_switch_count = GREATEST(tab_switch_count, COALESCE(p_tab_switches, 0)),
      fullscreen_exit_count = GREATEST(fullscreen_exit_count, COALESCE(p_fullscreen_exits, 0)),
      last_saved_at = v_now,
      last_save_seq = GREATEST(last_save_seq, COALESCE(p_save_seq, 0))
    WHERE id = p_attempt_id
    RETURNING * INTO v_att;
  ELSE
    -- Still keep proctoring counters monotonic even if out-of-order seq
    UPDATE public.quiz_attempts
    SET
      tab_switch_count = GREATEST(tab_switch_count, COALESCE(p_tab_switches, 0)),
      fullscreen_exit_count = GREATEST(fullscreen_exit_count, COALESCE(p_fullscreen_exits, 0))
    WHERE id = p_attempt_id
    RETURNING * INTO v_att;
  END IF;

  IF p_events IS NOT NULL AND jsonb_typeof(p_events) = 'array' THEN
    FOR v_ev IN SELECT value FROM jsonb_array_elements(p_events) LIMIT 50
    LOOP
      v_ev_type := v_ev ->> 'type';
      IF v_ev_type IN ('tab_switch', 'fullscreen_exit') THEN
        INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
        VALUES (
          'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
          v_att.id,
          v_att.ticket_id,
          v_ev_type,
          COALESCE(v_ev -> 'metadata', '{}'::jsonb),
          v_now
        );
      END IF;
    END LOOP;
  END IF;

  v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - v_now)))::INT);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'serverNow', v_now,
    'lastSavedAt', v_att.last_saved_at,
    'lastSaveSeq', v_att.last_save_seq,
    'remainingSeconds', v_remaining,
    'state', v_cfg.state
  );
END;
$$;

-- 11. SUBMIT ATTEMPT (ATOMIC SERVER-SIDE SCORING, REJECTS AFTER DEADLINE + GRACE)
CREATE OR REPLACE FUNCTION public.round2_submit_attempt(
  p_attempt_id TEXT,
  p_user_id TEXT,
  p_answers JSONB DEFAULT NULL,
  p_skipped JSONB DEFAULT NULL,
  p_marked JSONB DEFAULT NULL,
  p_tab_switches INT DEFAULT NULL,
  p_fullscreen_exits INT DEFAULT NULL,
  p_auto BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_att public.quiz_attempts%ROWTYPE;
  v_cfg public.quiz_config%ROWTYPE;
  v_ticket JSONB;
  v_valid_qids TEXT[];
  v_clean_answers JSONB := '{}'::jsonb;
  v_k TEXT;
  v_v TEXT;
  v_final_status TEXT;
  v_remaining INT := 0;
BEGIN
  SELECT * INTO v_att FROM public.quiz_attempts WHERE id = p_attempt_id AND NOT is_deleted FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Quiz attempt not found.');
  END IF;

  IF v_att.user_id <> p_user_id THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN', 'error', 'You do not own this quiz attempt.');
  END IF;

  v_ticket := public.round2_resolve_leader_ticket(v_att.event_id, p_user_id);
  IF NOT COALESCE((v_ticket ->> 'confirmed')::BOOLEAN, FALSE)
     OR NOT COALESCE((v_ticket ->> 'payment_verified')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'PAYMENT_UNVERIFIED', 'error', 'Confirmed team pass required.');
  END IF;

  IF v_att.status <> 'in_progress' THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'alreadySubmitted', TRUE,
      'status', v_att.status,
      'submittedAt', v_att.submitted_at
    );
  END IF;

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = v_att.event_id;

  IF v_cfg.state = 'paused' THEN
    v_remaining := GREATEST(
      0,
      FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - LEAST(v_now, COALESCE(v_cfg.paused_at, v_now)))))::INT
    );
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'QUIZ_PAUSED',
      'state', 'paused',
      'remainingSeconds', v_remaining,
      'serverNow', v_now,
      'error', 'Quiz is paused by organizers. Submitting is disabled until resumed.'
    );
  END IF;

  IF v_cfg.state = 'ended' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'QUIZ_ENDED',
      'error', 'Submission rejected: quiz has already ended.'
    );
  END IF;

  IF v_now > (v_att.deadline_at + make_interval(secs => COALESCE(v_cfg.grace_seconds, 30))) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'TIME_EXPIRED',
      'error', 'Submission rejected: time limit plus grace period has expired.'
    );
  END IF;

  IF p_answers IS NOT NULL AND jsonb_typeof(p_answers) = 'object' THEN
    SELECT ARRAY(SELECT jsonb_array_elements_text(v_att.question_order)) INTO v_valid_qids;
    FOR v_k, v_v IN SELECT key, value FROM jsonb_each_text(p_answers)
    LOOP
      IF v_k = ANY(v_valid_qids) AND UPPER(TRIM(v_v)) IN ('A', 'B', 'C', 'D') THEN
        v_clean_answers := v_clean_answers || jsonb_build_object(v_k, UPPER(TRIM(v_v)));
      END IF;
    END LOOP;

    UPDATE public.quiz_attempts
    SET
      answers = v_clean_answers,
      skipped_questions = CASE WHEN p_skipped IS NOT NULL AND jsonb_typeof(p_skipped) = 'array' THEN p_skipped ELSE skipped_questions END,
      marked_for_review = CASE WHEN p_marked IS NOT NULL AND jsonb_typeof(p_marked) = 'array' THEN p_marked ELSE marked_for_review END,
      tab_switch_count = GREATEST(tab_switch_count, COALESCE(p_tab_switches, 0)),
      fullscreen_exit_count = GREATEST(fullscreen_exit_count, COALESCE(p_fullscreen_exits, 0)),
      last_saved_at = v_now
    WHERE id = p_attempt_id;
  END IF;

  v_final_status := CASE WHEN p_auto THEN 'auto_submitted' ELSE 'submitted' END;
  v_att := public.round2_score_attempt_internal(p_attempt_id, v_final_status);

  INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
  VALUES (
    'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
    v_att.id,
    v_att.ticket_id,
    CASE WHEN p_auto THEN 'auto_submit' ELSE 'submit' END,
    jsonb_build_object('timeTakenSeconds', v_att.time_taken_seconds),
    v_now
  );

  -- Never return score to the team browser
  RETURN jsonb_build_object(
    'ok', TRUE,
    'alreadySubmitted', FALSE,
    'status', v_att.status,
    'submittedAt', v_att.submitted_at
  );
END;
$$;

-- 12. ADMIN LIVE CONTROL (START, SCHEDULE, PAUSE, RESUME, EXTEND, END+AUTOSUBMIT)
CREATE OR REPLACE FUNCTION public.round2_admin_control(
  p_event_id TEXT,
  p_action TEXT,
  p_admin_name TEXT,
  p_payload JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_cfg public.quiz_config%ROWTYPE;
  v_set public.quiz_sets%ROWTYPE;
  v_pause_delta INT := 0;
  v_extra_mins INT := 0;
  v_ext_secs INT := 0;
  v_scheduled TIMESTAMPTZ;
  v_att RECORD;
  v_scored public.quiz_attempts%ROWTYPE;
  v_auto_count INT := 0;
  v_extend_affected INT := 0;
  v_audit_details JSONB := NULL;
  v_result JSONB;
BEGIN
  INSERT INTO public.quiz_config (event_id)
  VALUES (p_event_id)
  ON CONFLICT (event_id) DO NOTHING;

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR UPDATE;

  IF p_action IN ('start_now', 'resume') THEN
    IF p_action = 'resume' AND v_cfg.state <> 'paused' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Only a Paused quiz can be resumed.');
    END IF;
    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Select and approve a question set before starting.');
    END IF;
    SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id;
    IF NOT FOUND OR v_set.status <> 'approved' OR v_set.total_questions <= 0 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Active question set must be approved with questions before starting.');
    END IF;

    IF v_cfg.state = 'paused' AND v_cfg.paused_at IS NOT NULL THEN
      v_pause_delta := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_now - v_cfg.paused_at)))::INT);
      FOR v_att IN
        WITH upd AS (
          UPDATE public.quiz_attempts
          SET
            deadline_at = deadline_at + make_interval(secs => v_pause_delta),
            paused_seconds = paused_seconds + v_pause_delta
          WHERE event_id = p_event_id
            AND status = 'in_progress'
            AND NOT is_deleted
          RETURNING id, ticket_id, deadline_at
        )
        SELECT id, ticket_id, deadline_at FROM upd
      LOOP
        INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
        VALUES (
          'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
          v_att.id,
          v_att.ticket_id,
          'admin_resume',
          jsonb_build_object('by', p_admin_name, 'pauseDeltaSeconds', v_pause_delta, 'newDeadlineAt', v_att.deadline_at),
          v_now
        );
      END LOOP;
    END IF;

    UPDATE public.quiz_config
    SET
      state = 'live',
      started_at = COALESCE(started_at, v_now),
      scheduled_start_at = NULL,
      paused_at = NULL,
      total_paused_seconds = total_paused_seconds + v_pause_delta,
      ended_at = NULL,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    v_audit_details := jsonb_build_object(
      'state', v_cfg.state,
      'pauseDeltaSeconds', v_pause_delta,
      'activeSetId', v_cfg.active_set_id
    );
    v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'pauseDeltaSeconds', v_pause_delta, 'serverNow', v_now);

  ELSIF p_action = 'schedule' THEN
    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Select and approve a question set before scheduling.');
    END IF;
    SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id;
    IF NOT FOUND OR v_set.status <> 'approved' OR v_set.total_questions <= 0 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Active question set must be approved before scheduling.');
    END IF;

    v_scheduled := (p_payload ->> 'scheduledStartAt')::TIMESTAMPTZ;
    IF v_scheduled IS NULL OR v_scheduled <= v_now THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Scheduled start time must be in the future.');
    END IF;

    UPDATE public.quiz_config
    SET
      state = 'ready',
      scheduled_start_at = v_scheduled,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    v_audit_details := jsonb_build_object('state', v_cfg.state, 'scheduledStartAt', v_cfg.scheduled_start_at);
    v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'scheduledStartAt', v_cfg.scheduled_start_at, 'serverNow', v_now);

  ELSIF p_action = 'set_ready' THEN
    UPDATE public.quiz_config
    SET
      state = 'ready',
      scheduled_start_at = NULL,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    v_audit_details := jsonb_build_object('state', v_cfg.state);
    v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'serverNow', v_now);

  ELSIF p_action = 'set_draft' THEN
    IF EXISTS (SELECT 1 FROM public.quiz_attempts WHERE event_id = p_event_id AND status = 'in_progress' AND NOT is_deleted) THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Cannot move to Draft while attempts are in progress.');
    END IF;

    UPDATE public.quiz_config
    SET
      state = 'draft',
      scheduled_start_at = NULL,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    v_audit_details := jsonb_build_object('state', v_cfg.state);
    v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'serverNow', v_now);

  ELSIF p_action = 'pause' THEN
    IF v_cfg.state <> 'live' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Only a Live quiz can be paused.');
    END IF;

    UPDATE public.quiz_config
    SET
      state = 'paused',
      paused_at = v_now,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    FOR v_att IN
      SELECT id, ticket_id, deadline_at
      FROM public.quiz_attempts
      WHERE event_id = p_event_id AND status = 'in_progress' AND NOT is_deleted
    LOOP
      INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
      VALUES (
        'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
        v_att.id,
        v_att.ticket_id,
        'admin_pause',
        jsonb_build_object(
          'by', p_admin_name,
          'pausedAt', v_now,
          'remainingSecondsAtPause', GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_att.deadline_at - v_now)))::INT)
        ),
        v_now
      );
      v_extend_affected := v_extend_affected + 1;
    END LOOP;

    v_audit_details := jsonb_build_object('state', v_cfg.state, 'pausedAt', v_cfg.paused_at, 'affectedAttempts', v_extend_affected);
    v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'pausedAt', v_cfg.paused_at, 'serverNow', v_now);

  ELSIF p_action = 'extend_time' THEN
    IF v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Cannot extend time after the quiz has ended.');
    END IF;
    v_extra_mins := COALESCE((p_payload ->> 'extraMinutes')::INT, 0);
    IF v_extra_mins <= 0 OR v_extra_mins > 180 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Extension minutes must be between 1 and 180.');
    END IF;
    v_ext_secs := v_extra_mins * 60;

    UPDATE public.quiz_config
    SET
      extra_minutes = extra_minutes + v_extra_mins,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    FOR v_att IN
      WITH upd AS (
        UPDATE public.quiz_attempts
        SET
          deadline_at = CASE
            WHEN v_cfg.state = 'paused' THEN deadline_at + make_interval(mins => v_extra_mins)
            ELSE GREATEST(deadline_at, v_now) + make_interval(mins => v_extra_mins)
          END,
          allowed_seconds = allowed_seconds + v_ext_secs + CASE
            WHEN v_cfg.state <> 'paused' AND v_now > deadline_at
              THEN GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_now - deadline_at)))::INT)
            ELSE 0
          END
        WHERE event_id = p_event_id
          AND status = 'in_progress'
          AND NOT is_deleted
        RETURNING id, ticket_id, deadline_at
      )
      SELECT id, ticket_id, deadline_at FROM upd
    LOOP
      INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
      VALUES (
        'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
        v_att.id,
        v_att.ticket_id,
        'admin_extend',
        jsonb_build_object('by', p_admin_name, 'extraMinutes', v_extra_mins, 'newDeadlineAt', v_att.deadline_at),
        v_now
      );
      v_extend_affected := v_extend_affected + 1;
    END LOOP;

    v_audit_details := jsonb_build_object(
      'extraMinutesAdded', v_extra_mins,
      'totalExtraMinutes', v_cfg.extra_minutes,
      'affectedAttempts', v_extend_affected
    );
    v_result := jsonb_build_object('ok', TRUE, 'extraMinutes', v_cfg.extra_minutes, 'serverNow', v_now);

  ELSIF p_action = 'end_quiz' THEN
    IF v_cfg.state = 'paused' AND v_cfg.paused_at IS NOT NULL THEN
      v_pause_delta := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_now - v_cfg.paused_at)))::INT);
      UPDATE public.quiz_attempts
      SET
        deadline_at = deadline_at + make_interval(secs => v_pause_delta),
        paused_seconds = paused_seconds + v_pause_delta
      WHERE event_id = p_event_id AND status = 'in_progress' AND NOT is_deleted;
    END IF;

    UPDATE public.quiz_config
    SET
      state = 'ended',
      ended_at = v_now,
      paused_at = NULL,
      total_paused_seconds = total_paused_seconds + v_pause_delta,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id;

    FOR v_att IN
      SELECT id, ticket_id
      FROM public.quiz_attempts
      WHERE event_id = p_event_id AND status = 'in_progress' AND NOT is_deleted
      FOR UPDATE
    LOOP
      v_scored := public.round2_score_attempt_internal(v_att.id, 'auto_submitted');
      INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
      VALUES
        (
          'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
          v_att.id,
          v_att.ticket_id,
          'admin_end',
          jsonb_build_object('by', p_admin_name),
          v_now
        ),
        (
          'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
          v_att.id,
          v_att.ticket_id,
          'auto_submit',
          jsonb_build_object('reason', 'admin_ended_quiz', 'by', p_admin_name, 'timeTakenSeconds', v_scored.time_taken_seconds),
          v_now
        );
      v_auto_count := v_auto_count + 1;
    END LOOP;

    v_audit_details := jsonb_build_object('state', 'ended', 'autoSubmittedCount', v_auto_count);
    v_result := jsonb_build_object('ok', TRUE, 'state', 'ended', 'autoSubmittedCount', v_auto_count, 'serverNow', v_now);

  ELSE
    RETURN jsonb_build_object('ok', FALSE, 'error', 'Unknown control action.');
  END IF;

  IF to_regclass('public.quiz_admin_logs') IS NOT NULL THEN
    INSERT INTO public.quiz_admin_logs (
      id, event_id, actor_user_id, actor_name, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
      'qadm-' || replace(gen_random_uuid()::TEXT, '-', ''),
      p_event_id,
      NULLIF(TRIM(COALESCE(p_payload ->> '_actorId', '')), ''),
      COALESCE(NULLIF(TRIM(p_admin_name), ''), 'System'),
      COALESCE(NULLIF(TRIM(COALESCE(p_payload ->> '_actorRole', '')), ''), 'admin'),
      'control:' || p_action,
      'quiz_config',
      p_event_id,
      COALESCE(v_audit_details, '{}'::jsonb),
      v_now
    );
  END IF;

  RETURN v_result;
END;
$$;

-- 13. COMBINED ROUND 2 + ROUND 3 LEADERBOARD (READS ROUND 3 FROM public.submissions)
CREATE OR REPLACE FUNCTION public.round2_get_combined_leaderboard(
  p_event_id TEXT,
  p_include_unpublished BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cfg public.quiz_config%ROWTYPE;
  v_visible BOOLEAN := FALSE;
  v_rows JSONB := '[]'::jsonb;
BEGIN
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id;

  v_visible := COALESCE(v_cfg.leaderboard_visible, FALSE);

  IF NOT v_visible AND NOT p_include_unpublished THEN
    RETURN jsonb_build_object(
      'published', FALSE,
      'rows', '[]'::jsonb
    );
  END IF;

  WITH team_attempts AS (
    SELECT DISTINCT ON (a.ticket_id)
      a.ticket_id,
      a.raw_score,
      a.round2_points,
      a.time_taken_seconds,
      a.status AS round2_status,
      a.submitted_at
    FROM public.quiz_attempts a
    WHERE a.event_id = p_event_id
      AND a.status IN ('submitted', 'auto_submitted')
      AND NOT a.is_deleted
      AND (v_cfg.active_set_id IS NULL OR a.set_id = v_cfg.active_set_id)
    ORDER BY a.ticket_id, a.submitted_at DESC NULLS LAST
  ),
  team_round3 AS (
    SELECT
      t.id AS ticket_id,
      (
        SELECT s.score
        FROM public.submissions s
        WHERE s.event_id = p_event_id
          AND s.score IS NOT NULL
          AND (
            s.round_id = COALESCE(v_cfg.round3_round_id, 'r-hb-3')
            OR COALESCE(s.rubric ->> 'source', '') = 'round3_rubric'
          )
          AND (
            s.ticket_id = t.id
            OR (s.ticket_id IS NULL AND (s.user_id = t.user_id OR LOWER(s.team_name) = LOWER(t.team_name)))
          )
        ORDER BY
          (s.ticket_id = t.id) DESC,
          (s.round_id = COALESCE(v_cfg.round3_round_id, 'r-hb-3')) DESC,
          s.evaluated_at DESC NULLS LAST,
          s.created_at DESC
        LIMIT 1
      ) AS round3_raw_score,
      (
        SELECT s.rubric
        FROM public.submissions s
        WHERE s.event_id = p_event_id
          AND s.score IS NOT NULL
          AND (
            s.round_id = COALESCE(v_cfg.round3_round_id, 'r-hb-3')
            OR COALESCE(s.rubric ->> 'source', '') = 'round3_rubric'
          )
          AND (
            s.ticket_id = t.id
            OR (s.ticket_id IS NULL AND (s.user_id = t.user_id OR LOWER(s.team_name) = LOWER(t.team_name)))
          )
        ORDER BY
          (s.ticket_id = t.id) DESC,
          (s.round_id = COALESCE(v_cfg.round3_round_id, 'r-hb-3')) DESC,
          s.evaluated_at DESC NULLS LAST,
          s.created_at DESC
        LIMIT 1
      ) AS round3_rubric
    FROM public.tickets t
    WHERE t.event_id = p_event_id
      AND t.status = 'confirmed'
  ),
  combined AS (
    SELECT
      t.id AS ticket_id,
      t.code AS team_code,
      t.team_name,
      COALESCE(ta.raw_score, 0) AS round2_raw_score,
      ROUND(COALESCE(ta.round2_points, 0)::NUMERIC, 2) AS round2_points,
      ta.time_taken_seconds,
      COALESCE(ta.round2_status, 'not_started') AS round2_status,
      COALESCE(tr.round3_raw_score, 0) AS round3_raw_score,
      ROUND(((COALESCE(tr.round3_raw_score, 0)::NUMERIC) / 100.0) * 50.0, 2) AS round3_points,
      ROUND(
        COALESCE(ta.round2_points, 0)::NUMERIC
        + (((COALESCE(tr.round3_raw_score, 0)::NUMERIC) / 100.0) * 50.0),
        2
      ) AS final_score,
      (tr.round3_raw_score IS NOT NULL) AS round3_evaluated,
      tr.round3_rubric
    FROM public.tickets t
    LEFT JOIN team_attempts ta ON ta.ticket_id = t.id
    LEFT JOIN team_round3 tr ON tr.ticket_id = t.id
    WHERE t.event_id = p_event_id
      AND t.status = 'confirmed'
      AND (ta.ticket_id IS NOT NULL OR tr.round3_raw_score IS NOT NULL)
  ),
  ranked AS (
    SELECT
      ROW_NUMBER() OVER (
        ORDER BY
          final_score DESC,
          round3_raw_score DESC,
          COALESCE(time_taken_seconds, 999999) ASC,
          team_name ASC
      ) AS rank,
      *
    FROM combined
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'rank', rank,
        'ticketId', ticket_id,
        'teamCode', team_code,
        'teamName', team_name,
        'round2RawScore', round2_raw_score,
        'round2Points', round2_points,
        'round3RawScore', round3_raw_score,
        'round3Points', round3_points,
        'finalScore', final_score,
        'timeTakenSeconds', time_taken_seconds,
        'round2Status', round2_status,
        'round3Evaluated', round3_evaluated,
        'round3Rubric', CASE WHEN p_include_unpublished THEN round3_rubric ELSE NULL END
      )
      ORDER BY rank
    ),
    '[]'::jsonb
  ) INTO v_rows
  FROM ranked;

  RETURN jsonb_build_object(
    'published', v_visible,
    'rows', v_rows
  );
END;
$$;

-- 14. LOCK DOWN FUNCTION EXECUTE PERMISSIONS (ONLY service_role CAN EXECUTE)
REVOKE ALL ON FUNCTION
  public.round2_cleanup_rate_limits(INT),
  public.round2_check_rate_limit(TEXT, INT, INT),
  public.round2_sync_scheduled_state(TEXT),
  public.round2_resolve_leader_ticket(TEXT, TEXT),
  public.round2_score_attempt_internal(TEXT, TEXT),
  public.round2_get_team_state(TEXT, TEXT, BOOLEAN),
  public.round2_start_attempt(TEXT, TEXT),
  public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB),
  public.round2_submit_attempt(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, BOOLEAN),
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB),
  public.round2_get_combined_leaderboard(TEXT, BOOLEAN)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.round2_cleanup_rate_limits(INT),
  public.round2_check_rate_limit(TEXT, INT, INT),
  public.round2_sync_scheduled_state(TEXT),
  public.round2_resolve_leader_ticket(TEXT, TEXT),
  public.round2_score_attempt_internal(TEXT, TEXT),
  public.round2_get_team_state(TEXT, TEXT, BOOLEAN),
  public.round2_start_attempt(TEXT, TEXT),
  public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB),
  public.round2_submit_attempt(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, BOOLEAN),
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB),
  public.round2_get_combined_leaderboard(TEXT, BOOLEAN)
TO service_role;
