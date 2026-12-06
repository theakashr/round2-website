-- ====================================================================
-- Migration 014: Strict Single Official Attempt Per Team Per Event
-- Enforces at the PostgreSQL schema, trigger, and RPC layers that:
--   1. At most ONE row can exist in quiz_attempts for (event_id, ticket_id),
--      regardless of question set switches or soft-delete flags.
--   2. Completed attempts (submitted / auto_submitted) and team bindings
--      are immutable and cannot be deleted, reset, or restarted.
--   3. Expired attempts cannot be resumed or restarted; saved answers are
--      preserved and finalized once.
--   4. Concurrent start calls serialize cleanly per team and return or
--      reject deterministically without ever creating a second attempt.
--   5. Admins cannot reopen an ended quiz or revert to setup once attempts exist.
-- Preserves all historical records and prior migrations 008-013 untouched.
-- DO NOT EXECUTE WITHOUT EXPLICIT REVIEW APPROVAL.
-- ====================================================================

-- 1. Unconditional database-level unique index: strictly one attempt per team per event
CREATE UNIQUE INDEX IF NOT EXISTS uq_quiz_attempts_one_per_team_event
  ON public.quiz_attempts(event_id, ticket_id);

-- 2. Trigger-level immutability & anti-reset/delete protection on quiz_attempts
CREATE OR REPLACE FUNCTION public.round2_enforce_single_attempt_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Preserve real attempts permanently; allow cleanup only for synthetic evt-r2s-* integration runs
    IF OLD.event_id NOT LIKE 'evt-r2s-%' THEN
      RAISE EXCEPTION 'Round 2 attempts cannot be deleted; only one official attempt per team is allowed.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.is_deleted THEN
      RAISE EXCEPTION 'Round 2 attempts cannot be soft-deleted or reset.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.event_id IS DISTINCT FROM OLD.event_id
       OR NEW.ticket_id IS DISTINCT FROM OLD.ticket_id
       OR NEW.set_id IS DISTINCT FROM OLD.set_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.started_at IS DISTINCT FROM OLD.started_at THEN
      RAISE EXCEPTION 'Attempt identity fields are immutable once created.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF OLD.status IN ('submitted', 'auto_submitted') THEN
      RAISE EXCEPTION 'Submitted or auto-submitted Round 2 attempts are final and cannot be modified or restarted.'
        USING ERRCODE = 'check_violation';
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.is_deleted THEN
      RAISE EXCEPTION 'Cannot insert soft-deleted quiz attempt.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_quiz_attempts_single_immutable ON public.quiz_attempts;
CREATE TRIGGER trg_quiz_attempts_single_immutable
  BEFORE INSERT OR UPDATE OR DELETE ON public.quiz_attempts
  FOR EACH ROW
  EXECUTE FUNCTION public.round2_enforce_single_attempt_immutability();

-- 3. Resolve single team attempt by (event_id, ticket_id), independent of active_set_id edits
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

  IF COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE) THEN
    v_ticket_id := v_ticket ->> 'ticket_id';
    SELECT * INTO v_att
    FROM public.quiz_attempts a
    WHERE a.event_id = p_event_id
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

-- 4. Atomic Start or Resume Attempt (team-ticket advisory lock + expiry auto-lock + unique_violation safe)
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
  v_scored public.quiz_attempts%ROWTYPE;
  v_q_ids TEXT[];
  v_opt_orders JSONB := '{}'::jsonb;
  v_qid TEXT;
  v_opts TEXT[];
  v_att_id TEXT;
  v_deadline TIMESTAMPTZ;
  v_total_secs INT;
  v_grace INT;
BEGIN
  PERFORM public.round2_sync_scheduled_state(p_event_id);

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

  -- Lock strictly per (event_id, ticket_id) so concurrent or multi-device requests serialize per team
  PERFORM pg_advisory_xact_lock(hashtext(p_event_id || ':ticket:' || v_ticket_id));

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_CONFIGURED', 'error', 'Round 2 quiz is not configured yet.');
  END IF;
  v_grace := COALESCE(v_cfg.grace_seconds, 15);

  SELECT * INTO v_existing
  FROM public.quiz_attempts
  WHERE event_id = p_event_id
    AND ticket_id = v_ticket_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status <> 'in_progress' OR v_existing.is_deleted THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'ALREADY_SUBMITTED',
        'status', v_existing.status,
        'submittedAt', v_existing.submitted_at,
        'error', 'Your team has already completed Round 2. Only one attempt is allowed per team.'
      );
    END IF;

    -- Reject and permanently lock expired or post-end in-progress attempts while preserving saved answers
    IF v_cfg.state = 'ended'
       OR (v_cfg.state <> 'paused' AND v_now > (v_existing.deadline_at + make_interval(secs => v_grace))) THEN
      v_scored := public.round2_score_attempt_internal(v_existing.id, 'auto_submitted');
      INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
      VALUES (
        'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
        v_scored.id,
        v_scored.ticket_id,
        'auto_submit',
        jsonb_build_object('reason', 'attempt_expired_locked', 'timeTakenSeconds', v_scored.time_taken_seconds),
        v_now
      );
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'ATTEMPT_EXPIRED',
        'status', v_scored.status,
        'submittedAt', v_scored.submitted_at,
        'error', 'Your team''s official attempt has expired and saved answers were locked. Only one attempt is allowed per team.'
      );
    END IF;

    IF v_cfg.state <> 'live' THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'QUIZ_NOT_LIVE',
        'state', v_cfg.state,
        'error', CASE v_cfg.state
          WHEN 'paused' THEN 'Quiz is currently paused by the organizers.'
          WHEN 'ready' THEN 'Quiz opens soon. Please wait for the start signal.'
          ELSE 'Quiz is not currently accepting active entry.'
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

  IF v_cfg.active_set_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_ACTIVE_SET', 'error', 'No active question set selected by admin.');
  END IF;

  SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id;
  IF NOT FOUND OR v_set.status <> 'approved' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'SET_NOT_APPROVED', 'error', 'Active question set is not approved yet.');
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

  BEGIN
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
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.quiz_attempts
    WHERE event_id = p_event_id
      AND ticket_id = v_ticket_id;
    IF NOT FOUND OR v_existing.status <> 'in_progress' THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'ALREADY_SUBMITTED',
        'error', 'Your team has already started or completed Round 2. Only one attempt is allowed per team.'
      );
    END IF;
    RETURN jsonb_build_object('ok', TRUE, 'resumed', TRUE)
      || public.round2_get_team_state(p_event_id, p_user_id);
  END;

  RETURN jsonb_build_object('ok', TRUE, 'resumed', FALSE)
    || public.round2_get_team_state(p_event_id, p_user_id);
END;
$$;

-- 5. Verify team ticket ownership cleanly in save/submit (supports shared team access, blocks cross-team)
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

  v_ticket := public.round2_resolve_leader_ticket(v_att.event_id, p_user_id);
  IF NOT COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE)
     OR (v_ticket ->> 'ticket_id') IS DISTINCT FROM v_att.ticket_id THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN', 'error', 'You do not own this quiz attempt.');
  END IF;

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

  IF v_now > (v_att.deadline_at + make_interval(secs => COALESCE(v_cfg.grace_seconds, 15))) THEN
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

  v_ticket := public.round2_resolve_leader_ticket(v_att.event_id, p_user_id);
  IF NOT COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE)
     OR (v_ticket ->> 'ticket_id') IS DISTINCT FROM v_att.ticket_id THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'FORBIDDEN', 'error', 'You do not own this quiz attempt.');
  END IF;

  IF NOT COALESCE((v_ticket ->> 'confirmed')::BOOLEAN, FALSE)
     OR NOT COALESCE((v_ticket ->> 'payment_verified')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'PAYMENT_UNVERIFIED', 'error', 'Confirmed team pass required.');
  END IF;

  IF v_att.status <> 'in_progress' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'ALREADY_SUBMITTED',
      'alreadySubmitted', TRUE,
      'status', v_att.status,
      'submittedAt', v_att.submitted_at,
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

  IF v_now > (v_att.deadline_at + make_interval(secs => COALESCE(v_cfg.grace_seconds, 15))) THEN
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

  RETURN jsonb_build_object(
    'ok', TRUE,
    'alreadySubmitted', FALSE,
    'status', v_att.status,
    'submittedAt', v_att.submitted_at
  );
END;
$$;

-- 6. Harden round2_admin_control against accidental quiz reopen/reset after attempts or end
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
  v_scheduled TIMESTAMPTZ;
  v_att RECORD;
  v_scored public.quiz_attempts%ROWTYPE;
  v_auto_count INT := 0;
  v_extend_affected INT := 0;
  v_required_questions INT := 1;
  v_actual_questions INT := 0;
  v_ext_secs INT := 0;
  v_audit_details JSONB := NULL;
  v_result JSONB;
BEGIN
  INSERT INTO public.quiz_config (event_id)
  VALUES (p_event_id)
  ON CONFLICT (event_id) DO NOTHING;

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR UPDATE;

  IF p_action IN ('start_now', 'resume') THEN
    IF p_action = 'start_now' AND v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Quiz has already ended and cannot be restarted.');
    END IF;
    IF p_action = 'start_now' AND v_cfg.state IN ('live', 'paused') THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', CASE WHEN v_cfg.state = 'paused' THEN 'Quiz is currently paused. Use Resume Quiz instead.' ELSE 'Quiz is already live.' END
      );
    END IF;
    IF p_action = 'resume' AND v_cfg.state <> 'paused' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Only a Paused quiz can be resumed.');
    END IF;
    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Select and approve a question set before starting.');
    END IF;
    SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id AND event_id = p_event_id;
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

  ELSIF p_action IN ('set_ready', 'schedule') THEN
    IF v_cfg.state IN ('live', 'paused', 'ended') THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', format('Cannot move to Ready from %s state.', v_cfg.state)
      );
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.quiz_attempts
      WHERE event_id = p_event_id
        AND NOT is_deleted
    ) THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', 'Cannot move to Ready once team attempts have been recorded.'
      );
    END IF;

    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', CASE
          WHEN p_action = 'schedule' THEN 'Select and approve a question set before scheduling.'
          ELSE 'Select and approve a question set before marking Ready.'
        END
      );
    END IF;

    SELECT *
    INTO v_set
    FROM public.quiz_sets
    WHERE id = v_cfg.active_set_id
      AND event_id = p_event_id;

    IF NOT FOUND OR v_set.status <> 'approved' OR v_set.total_questions <= 0 THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', CASE
          WHEN p_action = 'schedule' THEN 'Active question set must be approved before scheduling.'
          ELSE 'Active question set must be approved with questions before marking Ready.'
        END
      );
    END IF;

    v_required_questions := GREATEST(1, COALESCE(v_cfg.question_count, 1));
    v_actual_questions := (
      SELECT COUNT(*)::INT
      FROM public.quiz_questions
      WHERE set_id = v_cfg.active_set_id
    );

    IF COALESCE(v_set.total_questions, 0) < v_required_questions
       OR v_actual_questions < v_required_questions THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', format(
          'Active question set has %s questions, but %s questions are required before marking Ready.',
          LEAST(COALESCE(v_set.total_questions, 0), v_actual_questions),
          v_required_questions
        )
      );
    END IF;

    IF p_action = 'schedule' THEN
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
    ELSE
      UPDATE public.quiz_config
      SET
        state = 'ready',
        scheduled_start_at = NULL,
        updated_by = p_admin_name,
        updated_at = v_now
      WHERE event_id = p_event_id
      RETURNING * INTO v_cfg;

      v_audit_details := jsonb_build_object('state', v_cfg.state, 'activeSetId', v_cfg.active_set_id);
      v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'serverNow', v_now);
    END IF;

  ELSIF p_action = 'set_draft' THEN
    IF v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Cannot return an ended quiz to Draft.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.quiz_attempts WHERE event_id = p_event_id AND NOT is_deleted) THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Cannot move to Draft after teams have started or submitted attempts.');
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

-- 7. Combined leaderboard reads each team's single event attempt without set_id filtering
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
    RETURN jsonb_build_object('published', FALSE, 'rows', '[]'::jsonb);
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
          c.final_score DESC,
          c.round2_points DESC,
          COALESCE(c.time_taken_seconds, 2147483647) ASC,
          c.team_code ASC
      ) AS rank,
      c.*
    FROM combined c
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'rank', r.rank,
        'ticketId', r.ticket_id,
        'teamCode', r.team_code,
        'teamName', r.team_name,
        'round2RawScore', r.round2_raw_score,
        'round2Points', r.round2_points,
        'timeTakenSeconds', r.time_taken_seconds,
        'round2Status', r.round2_status,
        'round3RawScore', r.round3_raw_score,
        'round3Points', r.round3_points,
        'finalScore', r.final_score,
        'round3Evaluated', r.round3_evaluated,
        'round3Rubric', r.round3_rubric
      )
      ORDER BY r.rank
    ),
    '[]'::jsonb
  )
  INTO v_rows
  FROM ranked r;

  RETURN jsonb_build_object(
    'published', v_visible,
    'rows', v_rows
  );
END;
$$;

REVOKE ALL ON FUNCTION
  public.round2_enforce_single_attempt_immutability(),
  public.round2_get_team_state(TEXT, TEXT, BOOLEAN),
  public.round2_start_attempt(TEXT, TEXT),
  public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB),
  public.round2_submit_attempt(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, BOOLEAN),
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB),
  public.round2_get_combined_leaderboard(TEXT, BOOLEAN)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.round2_get_team_state(TEXT, TEXT, BOOLEAN),
  public.round2_start_attempt(TEXT, TEXT),
  public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB),
  public.round2_submit_attempt(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, BOOLEAN),
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB),
  public.round2_get_combined_leaderboard(TEXT, BOOLEAN)
TO service_role;
