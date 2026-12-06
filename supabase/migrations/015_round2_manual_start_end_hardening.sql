-- ====================================================================
-- Migration 015: Phase 4.5 Centralized Timer, Extension, Common Paper
-- & 90-Team Event Readiness
--
-- Additive schema + RPC refinements:
--   1. Adds centralized timer columns on public.quiz_config:
--        - scheduled_duration_seconds INT NOT NULL DEFAULT 1800
--        - ends_at TIMESTAMPTZ
--        - extended_seconds INT NOT NULL DEFAULT 0
--      and partial index idx_quiz_attempts_event_status_active for 90-team scans.
--   2. Replaces fixed-time auto-start with central deadline expiry finalization:
--        - round2_finalize_expired_quiz_internal(p_event_id) atomically ends an
--          expired live quiz and auto-submits every remaining in-progress attempt
--          using server-saved answers even if team browsers are closed.
--        - round2_sync_scheduled_state(p_event_id) invokes central deadline expiry.
--   3. Enforces common fixed-order question paper (zero random shuffle of
--      questions or A-D options) across all teams.
--   4. Enforces single shared official deadline (ends_at) across all teams
--      (late joiners inherit remaining time, never a fresh duration).
--   5. Hardens round2_admin_control:
--        - Disables fixed start scheduling (SCHEDULING_DISABLED)
--        - Validates start_now / end_quiz transitions cleanly (QUIZ_ALREADY_RUNNING,
--          QUIZ_ALREADY_ENDED, QUIZ_NOT_RUNNING)
--        - extend_time updates shared ends_at & extended_seconds atomically across
--          quiz_config + all active quiz_attempts, logging previous/new deadlines.
--   6. Supports efficient delta autosave merging (p_delta_mode) and consistent
--      lock ordering (quiz_config -> quiz_attempts) to prevent deadlocks under
--      90-team concurrency.
--   7. Exposes published common paper metadata before start (without questions)
--      and finalized scores strictly when leaderboard_visible = TRUE.
-- Preserves all historical attempts, scores, and tables 008-014 intact.
-- DO NOT EXECUTE WITHOUT EXPLICIT REVIEW APPROVAL.
-- ====================================================================

ALTER TABLE public.quiz_config
  ADD COLUMN IF NOT EXISTS scheduled_duration_seconds INT NOT NULL DEFAULT 1800,
  ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS extended_seconds INT NOT NULL DEFAULT 0;

UPDATE public.quiz_config
SET
  scheduled_duration_seconds = GREATEST(60, COALESCE(duration_minutes, 30) * 60),
  extended_seconds = GREATEST(0, COALESCE(extra_minutes, 0) * 60),
  ends_at = COALESCE(
    ends_at,
    CASE
      WHEN state IN ('live', 'paused') AND started_at IS NOT NULL
        THEN started_at + make_interval(secs => GREATEST(60, COALESCE(duration_minutes, 30) * 60) + GREATEST(0, COALESCE(extra_minutes, 0) * 60) + COALESCE(total_paused_seconds, 0))
      ELSE NULL
    END
  ),
  shuffle_questions = FALSE,
  shuffle_options = FALSE
WHERE scheduled_duration_seconds IS DISTINCT FROM GREATEST(60, COALESCE(duration_minutes, 30) * 60)
   OR (state IN ('live', 'paused') AND started_at IS NOT NULL AND ends_at IS NULL)
   OR shuffle_questions = TRUE
   OR shuffle_options = TRUE;

CREATE INDEX IF NOT EXISTS idx_quiz_attempts_event_status_active
  ON public.quiz_attempts(event_id, status)
  WHERE NOT is_deleted;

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

  -- Idempotency guard: never re-score or overwrite a finalized attempt
  IF v_att.status <> 'in_progress' THEN
    RETURN v_att;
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
  v_points := ROUND((v_raw::NUMERIC / GREATEST(COALESCE(v_cfg.total_marks, 120), 1)::NUMERIC) * 50.0, 2);

  v_total_allowed := GREATEST(
    60,
    COALESCE(
      v_cfg.scheduled_duration_seconds + v_cfg.extended_seconds,
      v_att.allowed_seconds,
      (COALESCE(v_cfg.duration_minutes, 30) + COALESCE(v_cfg.extra_minutes, 0)) * 60
    )
  );
  IF v_cfg.state = 'paused' AND v_cfg.paused_at IS NOT NULL THEN
    v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_cfg.ends_at, v_att.deadline_at) - LEAST(v_now, v_cfg.paused_at))))::INT);
  ELSE
    v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_cfg.ends_at, v_att.deadline_at) - v_now)))::INT);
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
    AND status = 'in_progress'
  RETURNING * INTO v_att;

  RETURN v_att;
END;
$$;

CREATE OR REPLACE FUNCTION public.round2_finalize_expired_quiz_internal(p_event_id TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_cfg public.quiz_config%ROWTYPE;
  v_att RECORD;
  v_scored public.quiz_attempts%ROWTYPE;
  v_auto_count INT := 0;
BEGIN
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_cfg.state <> 'live' OR v_cfg.ends_at IS NULL THEN
    RETURN;
  END IF;

  IF v_now <= (v_cfg.ends_at + make_interval(secs => COALESCE(v_cfg.grace_seconds, 15))) THEN
    RETURN;
  END IF;

  -- Serialize expiry transition atomically under quiz_config row lock
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR UPDATE;
  IF v_cfg.state <> 'live' OR v_cfg.ends_at IS NULL THEN
    RETURN;
  END IF;
  IF v_now <= (v_cfg.ends_at + make_interval(secs => COALESCE(v_cfg.grace_seconds, 15))) THEN
    RETURN;
  END IF;

  UPDATE public.quiz_config
  SET
    state = 'ended',
    ended_at = v_now,
    paused_at = NULL,
    updated_by = 'System Deadline Timer',
    updated_at = v_now
  WHERE event_id = p_event_id
    AND state = 'live';

  FOR v_att IN
    SELECT id, ticket_id
    FROM public.quiz_attempts
    WHERE event_id = p_event_id
      AND status = 'in_progress'
      AND NOT is_deleted
    FOR UPDATE
  LOOP
    v_scored := public.round2_score_attempt_internal(v_att.id, 'auto_submitted');
    INSERT INTO public.quiz_attempt_events (id, attempt_id, ticket_id, event_type, metadata, created_at)
    VALUES (
      'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
      v_att.id,
      v_att.ticket_id,
      'auto_submit',
      jsonb_build_object(
        'reason', 'central_deadline_expired',
        'endsAt', v_cfg.ends_at,
        'rawScore', v_scored.raw_score,
        'round2Points', v_scored.round2_points,
        'timeTakenSeconds', v_scored.time_taken_seconds
      ),
      v_now
    );
    v_auto_count := v_auto_count + 1;
  END LOOP;

  IF to_regclass('public.quiz_admin_logs') IS NOT NULL THEN
    INSERT INTO public.quiz_admin_logs (
      id, event_id, actor_user_id, actor_name, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
      'qadm-' || replace(gen_random_uuid()::TEXT, '-', ''),
      p_event_id,
      NULL,
      'System Deadline Timer',
      'system',
      'system:auto_end',
      'quiz_config',
      p_event_id,
      jsonb_build_object(
        'endsAt', v_cfg.ends_at,
        'endedAt', v_now,
        'autoSubmittedCount', v_auto_count
      ),
      v_now
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.round2_sync_scheduled_state(p_event_id TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Fixed-time auto-start is disabled; synchronize centralized deadline expiry cleanly.
  PERFORM public.round2_finalize_expired_quiz_internal(p_event_id);
END;
$$;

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
  v_set public.quiz_sets%ROWTYPE;
  v_has_published_set BOOLEAN := FALSE;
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
  v_show_score BOOLEAN := FALSE;
  v_shared_deadline TIMESTAMPTZ;
BEGIN
  INSERT INTO public.quiz_config (event_id)
  VALUES (p_event_id)
  ON CONFLICT (event_id) DO NOTHING;

  PERFORM public.round2_finalize_expired_quiz_internal(p_event_id);

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id;
  IF v_cfg.active_set_id IS NOT NULL THEN
    SELECT * INTO v_set
    FROM public.quiz_sets
    WHERE id = v_cfg.active_set_id
      AND event_id = p_event_id;
    IF FOUND AND v_set.status = 'approved' THEN
      v_has_published_set := TRUE;
    END IF;
  END IF;

  v_shared_deadline := v_cfg.ends_at;
  IF v_shared_deadline IS NULL AND v_cfg.started_at IS NOT NULL THEN
    v_shared_deadline := v_cfg.started_at + make_interval(
      secs => GREATEST(60, COALESCE(v_cfg.scheduled_duration_seconds, COALESCE(v_cfg.duration_minutes, 30) * 60))
        + GREATEST(0, COALESCE(v_cfg.extended_seconds, COALESCE(v_cfg.extra_minutes, 0) * 60))
    );
  END IF;

  v_ticket := public.round2_resolve_leader_ticket(p_event_id, p_user_id);

  IF COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE) THEN
    v_ticket_id := v_ticket ->> 'ticket_id';
    SELECT * INTO v_att
    FROM public.quiz_attempts a
    WHERE a.event_id = p_event_id
      AND a.ticket_id = v_ticket_id
      AND NOT a.is_deleted
    LIMIT 1;

    IF FOUND THEN
      v_has_attempt := TRUE;
      IF v_att.status = 'in_progress' THEN
        IF v_cfg.state = 'paused' AND v_cfg.paused_at IS NOT NULL THEN
          v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_shared_deadline, v_att.deadline_at) - LEAST(v_now, v_cfg.paused_at))))::INT);
        ELSE
          v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_shared_deadline, v_att.deadline_at) - v_now)))::INT);
        END IF;
      END IF;

      -- Only release question paper while attempt is active during RUNNING/PAUSED state
      IF p_include_questions AND v_att.status = 'in_progress' AND v_cfg.state IN ('live', 'paused') THEN
        FOR v_qid IN SELECT jsonb_array_elements_text(v_att.question_order)
        LOOP
          SELECT * INTO v_q FROM public.quiz_questions WHERE id = v_qid;
          IF NOT FOUND THEN
            CONTINUE;
          END IF;
          v_idx := v_idx + 1;
          -- Common paper: fixed A-D ordering across all teams
          v_opt_order := '["A","B","C","D"]'::jsonb;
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

  v_show_score := v_has_attempt
    AND COALESCE(v_cfg.leaderboard_visible, FALSE)
    AND v_att.status IN ('submitted', 'auto_submitted');

  RETURN jsonb_build_object(
    'serverNow', v_now,
    'config', jsonb_build_object(
      'eventId', v_cfg.event_id,
      'state', v_cfg.state,
      'activeSetId', v_cfg.active_set_id,
      'publishedPaperName', CASE WHEN v_has_published_set THEN v_set.name ELSE NULL END,
      'publishedTotalQuestions', CASE WHEN v_has_published_set THEN v_set.total_questions ELSE NULL END,
      'publishedTotalMarks', CASE WHEN v_has_published_set THEN v_set.total_marks ELSE NULL END,
      'questionCount', v_cfg.question_count,
      'totalMarks', v_cfg.total_marks,
      'durationMinutes', v_cfg.duration_minutes,
      'scheduledDurationSeconds', COALESCE(v_cfg.scheduled_duration_seconds, COALESCE(v_cfg.duration_minutes, 30) * 60),
      'marksCorrect', v_cfg.marks_correct,
      'marksWrong', v_cfg.marks_wrong,
      'marksUnanswered', v_cfg.marks_unanswered,
      'minScore', v_cfg.min_score,
      'graceSeconds', v_cfg.grace_seconds,
      'scheduledStartAt', NULL,
      'startedAt', v_cfg.started_at,
      'endsAt', v_shared_deadline,
      'pausedAt', v_cfg.paused_at,
      'extraMinutes', v_cfg.extra_minutes,
      'extendedSeconds', COALESCE(v_cfg.extended_seconds, COALESCE(v_cfg.extra_minutes, 0) * 60),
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
        'deadlineAt', COALESCE(v_shared_deadline, v_att.deadline_at),
        'remainingSeconds', v_remaining,
        'lastSavedAt', v_att.last_saved_at,
        'lastSaveSeq', v_att.last_save_seq,
        'submittedAt', v_att.submitted_at,
        'tabSwitchCount', v_att.tab_switch_count,
        'fullscreenExitCount', v_att.fullscreen_exit_count,
        'rawScore', CASE WHEN v_show_score THEN v_att.raw_score ELSE NULL END,
        'round2Points', CASE WHEN v_show_score THEN v_att.round2_points ELSE NULL END,
        'answers', CASE WHEN v_att.status = 'in_progress' THEN v_att.answers ELSE '{}'::jsonb END,
        'skippedQuestions', CASE WHEN v_att.status = 'in_progress' THEN v_att.skipped_questions ELSE '[]'::jsonb END,
        'markedForReview', CASE WHEN v_att.status = 'in_progress' THEN v_att.marked_for_review ELSE '[]'::jsonb END
      )
    END,
    'questions', v_questions
  );
END;
$$;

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
  v_opts TEXT[] := ARRAY['A','B','C','D'];
  v_att_id TEXT;
  v_total_secs INT;
  v_deadline TIMESTAMPTZ;
  v_grace INT;
BEGIN
  PERFORM public.round2_finalize_expired_quiz_internal(p_event_id);

  v_ticket := public.round2_resolve_leader_ticket(p_event_id, p_user_id);
  IF NOT COALESCE((v_ticket ->> 'found')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_TICKET', 'error', COALESCE(v_ticket ->> 'error', 'Team registration required.'));
  END IF;
  IF NOT COALESCE((v_ticket ->> 'confirmed')::BOOLEAN, FALSE)
     OR NOT COALESCE((v_ticket ->> 'payment_verified')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'PAYMENT_UNVERIFIED', 'error', 'Only payment-verified confirmed teams can start Round 2.');
  END IF;

  v_ticket_id := v_ticket ->> 'ticket_id';
  v_team_batch := COALESCE((v_ticket ->> 'batch_number')::INT, 1);

  -- Advisory lock serializes concurrent/multi-device starts per team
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

    v_deadline := COALESCE(v_cfg.ends_at, v_existing.deadline_at);
    IF v_cfg.state = 'ended'
       OR (v_cfg.state <> 'paused' AND v_now > (LEAST(v_existing.deadline_at, v_deadline) + make_interval(secs => v_grace))) THEN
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
          WHEN 'ready' THEN 'Waiting for administrator to start the quiz.'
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
        WHEN 'draft' THEN 'Waiting for administrator to start the quiz.'
        WHEN 'ready' THEN 'Waiting for administrator to start the quiz.'
        WHEN 'paused' THEN 'Quiz is currently paused by the organizers.'
        ELSE 'Quiz has ended. New attempts are closed.'
      END
    );
  END IF;

  IF v_cfg.active_set_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_ACTIVE_SET', 'error', 'No active question set selected by admin.');
  END IF;

  SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id AND event_id = p_event_id;
  IF NOT FOUND OR v_set.status <> 'approved' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'SET_NOT_APPROVED', 'error', 'Question paper is not published yet.');
  END IF;

  IF v_cfg.batch_enabled AND v_team_batch <> v_cfg.active_batch THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'BATCH_LOCKED',
      'error', format('Your team is assigned to Batch %s. Currently Batch %s is active.', v_team_batch, v_cfg.active_batch)
    );
  END IF;

  -- Common question paper: fixed ascending question_number and fixed A-D options for ALL teams
  SELECT ARRAY(
    SELECT id
    FROM public.quiz_questions
    WHERE set_id = v_cfg.active_set_id
    ORDER BY question_number ASC
    LIMIT v_cfg.question_count
  ) INTO v_q_ids;

  IF v_q_ids IS NULL OR array_length(v_q_ids, 1) IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NO_QUESTIONS', 'error', 'No questions available in active quiz set.');
  END IF;

  FOREACH v_qid IN ARRAY v_q_ids
  LOOP
    v_opt_orders := v_opt_orders || jsonb_build_object(v_qid, to_jsonb(v_opts));
  END LOOP;

  -- Centralized shared official deadline (never reset per team on late join)
  v_total_secs := GREATEST(
    60,
    COALESCE(v_cfg.scheduled_duration_seconds, COALESCE(v_cfg.duration_minutes, 30) * 60)
      + COALESCE(v_cfg.extended_seconds, COALESCE(v_cfg.extra_minutes, 0) * 60)
  );
  v_deadline := COALESCE(
    v_cfg.ends_at,
    COALESCE(v_cfg.started_at, v_now) + make_interval(secs => v_total_secs)
  );

  IF v_now > (v_deadline + make_interval(secs => v_grace)) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'QUIZ_ENDED',
      'state', 'ended',
      'error', 'Quiz time window has expired and new attempts are closed.'
    );
  END IF;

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
      jsonb_build_object('batch', v_team_batch, 'questionCount', array_length(v_q_ids, 1), 'sharedDeadlineAt', v_deadline),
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

DROP FUNCTION IF EXISTS public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB);

CREATE OR REPLACE FUNCTION public.round2_save_progress(
  p_attempt_id TEXT,
  p_user_id TEXT,
  p_answers JSONB,
  p_skipped JSONB,
  p_marked JSONB,
  p_tab_switches INT,
  p_fullscreen_exits INT,
  p_save_seq INT,
  p_events JSONB DEFAULT '[]'::jsonb,
  p_delta_mode BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_event_id TEXT;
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
  v_deadline TIMESTAMPTZ;
BEGIN
  SELECT event_id INTO v_event_id
  FROM public.quiz_attempts
  WHERE id = p_attempt_id AND NOT is_deleted;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Quiz attempt not found.');
  END IF;

  PERFORM public.round2_finalize_expired_quiz_internal(v_event_id);

  -- Consistent lock hierarchy (quiz_config BEFORE quiz_attempts) prevents deadlocks with admin controls
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = v_event_id FOR SHARE;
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

  IF v_cfg.state = 'ended' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ENDED', 'state', 'ended', 'error', 'Quiz has already ended.');
  END IF;

  IF v_att.status <> 'in_progress' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'ALREADY_SUBMITTED',
      'status', v_att.status,
      'error', 'Attempt has already been submitted.'
    );
  END IF;

  IF v_cfg.state = 'paused' THEN
    v_remaining := GREATEST(
      0,
      FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_cfg.ends_at, v_att.deadline_at) - LEAST(v_now, COALESCE(v_cfg.paused_at, v_now)))))::INT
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

  IF v_cfg.state <> 'live' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_NOT_LIVE', 'state', v_cfg.state, 'error', 'Quiz is not currently running.');
  END IF;

  v_deadline := LEAST(v_att.deadline_at, COALESCE(v_cfg.ends_at, v_att.deadline_at));
  IF v_now > (v_deadline + make_interval(secs => COALESCE(v_cfg.grace_seconds, 15))) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'TIME_EXPIRED',
      'serverNow', v_now,
      'error', 'Save rejected: quiz deadline plus grace period has expired.'
    );
  END IF;

  IF COALESCE(p_save_seq, 0) < v_att.last_save_seq THEN
    v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_deadline - v_now)))::INT);
    UPDATE public.quiz_attempts
    SET
      tab_switch_count = GREATEST(tab_switch_count, COALESCE(p_tab_switches, 0)),
      fullscreen_exit_count = GREATEST(fullscreen_exit_count, COALESCE(p_fullscreen_exits, 0))
    WHERE id = p_attempt_id
    RETURNING * INTO v_att;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'stale', TRUE,
      'serverNow', v_now,
      'lastSavedAt', v_att.last_saved_at,
      'lastSaveSeq', v_att.last_save_seq,
      'remainingSeconds', v_remaining,
      'state', v_cfg.state
    );
  END IF;

  SELECT ARRAY(SELECT jsonb_array_elements_text(v_att.question_order)) INTO v_valid_qids;

  IF p_answers IS NOT NULL AND jsonb_typeof(p_answers) = 'object' THEN
    IF COALESCE(p_delta_mode, FALSE) THEN
      v_clean_answers := COALESCE(v_att.answers, '{}'::jsonb);
      FOR v_k, v_v IN SELECT key, value FROM jsonb_each_text(p_answers)
      LOOP
        IF v_k = ANY(v_valid_qids) THEN
          IF v_v IS NULL OR TRIM(v_v) = '' THEN
            v_clean_answers := v_clean_answers - v_k;
          ELSIF UPPER(TRIM(v_v)) IN ('A', 'B', 'C', 'D') THEN
            v_clean_answers := v_clean_answers || jsonb_build_object(v_k, UPPER(TRIM(v_v)));
          END IF;
        END IF;
      END LOOP;
    ELSE
      FOR v_k, v_v IN SELECT key, value FROM jsonb_each_text(p_answers)
      LOOP
        IF v_k = ANY(v_valid_qids) AND UPPER(TRIM(v_v)) IN ('A', 'B', 'C', 'D') THEN
          v_clean_answers := v_clean_answers || jsonb_build_object(v_k, UPPER(TRIM(v_v)));
        END IF;
      END LOOP;
    END IF;
  ELSE
    v_clean_answers := v_att.answers;
  END IF;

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

  v_remaining := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_cfg.ends_at, v_att.deadline_at) - v_now)))::INT);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'stale', FALSE,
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
  v_event_id TEXT;
  v_att public.quiz_attempts%ROWTYPE;
  v_cfg public.quiz_config%ROWTYPE;
  v_ticket JSONB;
  v_valid_qids TEXT[];
  v_clean_answers JSONB := '{}'::jsonb;
  v_k TEXT;
  v_v TEXT;
  v_final_status TEXT;
  v_remaining INT := 0;
  v_deadline TIMESTAMPTZ;
BEGIN
  SELECT event_id INTO v_event_id
  FROM public.quiz_attempts
  WHERE id = p_attempt_id AND NOT is_deleted;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'NOT_FOUND', 'error', 'Quiz attempt not found.');
  END IF;

  PERFORM public.round2_finalize_expired_quiz_internal(v_event_id);

  -- Consistent lock hierarchy guarantees atomic interaction with end_quiz
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = v_event_id FOR SHARE;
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

  IF v_cfg.state = 'paused' THEN
    v_remaining := GREATEST(
      0,
      FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_cfg.ends_at, v_att.deadline_at) - LEAST(v_now, COALESCE(v_cfg.paused_at, v_now)))))::INT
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

  v_deadline := LEAST(v_att.deadline_at, COALESCE(v_cfg.ends_at, v_att.deadline_at));
  IF v_now > (v_deadline + make_interval(secs => COALESCE(v_cfg.grace_seconds, 15))) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'TIME_EXPIRED',
      'error', 'Submission rejected: quiz deadline plus grace period has expired.'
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
  v_att RECORD;
  v_scored public.quiz_attempts%ROWTYPE;
  v_auto_count INT := 0;
  v_pause_delta INT := 0;
  v_extra_mins INT := 0;
  v_ext_secs INT := 0;
  v_duration_secs INT := 1800;
  v_prev_ends_at TIMESTAMPTZ;
  v_new_ends_at TIMESTAMPTZ;
  v_required_questions INT := 1;
  v_actual_questions INT := 0;
  v_extend_affected INT := 0;
  v_audit_details JSONB := '{}'::jsonb;
  v_result JSONB := '{}'::jsonb;
BEGIN
  INSERT INTO public.quiz_config (event_id)
  VALUES (p_event_id)
  ON CONFLICT (event_id) DO NOTHING;

  PERFORM public.round2_finalize_expired_quiz_internal(p_event_id);

  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR UPDATE;

  IF p_action = 'schedule' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'SCHEDULING_DISABLED',
      'error', 'Fixed start scheduling is disabled. Use manual Start Quiz and End Quiz controls.'
    );

  ELSIF p_action = 'start_now' THEN
    IF v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ALREADY_ENDED', 'error', 'Quiz has already ended and cannot be restarted.');
    END IF;
    IF v_cfg.state = 'live' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ALREADY_RUNNING', 'error', 'Quiz is already running.');
    END IF;
    IF v_cfg.state = 'paused' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_PAUSED', 'error', 'Quiz is currently paused. Use Resume Quiz instead.');
    END IF;
    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Select and publish a question paper before starting.');
    END IF;
    SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id AND event_id = p_event_id;
    IF NOT FOUND OR v_set.status <> 'approved' OR v_set.total_questions <= 0 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Active question paper must be published with questions before starting.');
    END IF;

    v_required_questions := GREATEST(1, COALESCE(v_cfg.question_count, 1));
    v_actual_questions := (SELECT COUNT(*)::INT FROM public.quiz_questions WHERE set_id = v_cfg.active_set_id);
    IF COALESCE(v_set.total_questions, 0) < v_required_questions OR v_actual_questions < v_required_questions THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', format('Published question set has %s questions, but %s are required before starting.', LEAST(COALESCE(v_set.total_questions, 0), v_actual_questions), v_required_questions)
      );
    END IF;

    v_duration_secs := GREATEST(60, COALESCE(v_cfg.duration_minutes, 30) * 60);
    v_new_ends_at := v_now + make_interval(secs => v_duration_secs);

    UPDATE public.quiz_config
    SET
      state = 'live',
      started_at = v_now,
      scheduled_duration_seconds = v_duration_secs,
      extended_seconds = 0,
      extra_minutes = 0,
      ends_at = v_new_ends_at,
      scheduled_start_at = NULL,
      paused_at = NULL,
      ended_at = NULL,
      shuffle_questions = FALSE,
      shuffle_options = FALSE,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    v_audit_details := jsonb_build_object(
      'state', v_cfg.state,
      'startedAt', v_cfg.started_at,
      'endsAt', v_cfg.ends_at,
      'scheduledDurationSeconds', v_cfg.scheduled_duration_seconds,
      'activeSetId', v_cfg.active_set_id
    );
    v_result := jsonb_build_object(
      'ok', TRUE,
      'state', v_cfg.state,
      'startedAt', v_cfg.started_at,
      'endsAt', v_cfg.ends_at,
      'scheduledDurationSeconds', v_cfg.scheduled_duration_seconds,
      'serverNow', v_now
    );

  ELSIF p_action = 'resume' THEN
    IF v_cfg.state <> 'paused' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_NOT_PAUSED', 'error', 'Only a Paused quiz can be resumed.');
    END IF;

    IF v_cfg.paused_at IS NOT NULL THEN
      v_pause_delta := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (v_now - v_cfg.paused_at)))::INT);
    END IF;
    v_new_ends_at := COALESCE(v_cfg.ends_at, v_now) + make_interval(secs => v_pause_delta);

    FOR v_att IN
      WITH upd AS (
        UPDATE public.quiz_attempts
        SET
          deadline_at = v_new_ends_at,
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
        jsonb_build_object('by', p_admin_name, 'pauseDeltaSeconds', v_pause_delta, 'newDeadlineAt', v_new_ends_at),
        v_now
      );
    END LOOP;

    UPDATE public.quiz_config
    SET
      state = 'live',
      ends_at = v_new_ends_at,
      paused_at = NULL,
      total_paused_seconds = total_paused_seconds + v_pause_delta,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    v_audit_details := jsonb_build_object(
      'state', v_cfg.state,
      'endsAt', v_cfg.ends_at,
      'pauseDeltaSeconds', v_pause_delta
    );
    v_result := jsonb_build_object(
      'ok', TRUE,
      'state', v_cfg.state,
      'endsAt', v_cfg.ends_at,
      'pauseDeltaSeconds', v_pause_delta,
      'serverNow', v_now
    );

  ELSIF p_action = 'set_ready' THEN
    IF v_cfg.state IN ('live', 'paused', 'ended') THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', format('Cannot move to Ready from %s state.', v_cfg.state));
    END IF;
    IF EXISTS (SELECT 1 FROM public.quiz_attempts WHERE event_id = p_event_id AND NOT is_deleted) THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'ATTEMPTS_ALREADY_EXIST', 'error', 'Cannot move to Ready once team attempts have been recorded.');
    END IF;
    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Select and publish a question paper before marking Ready.');
    END IF;
    SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id AND event_id = p_event_id;
    IF NOT FOUND OR v_set.status <> 'approved' OR v_set.total_questions <= 0 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Active question paper must be published with questions before marking Ready.');
    END IF;

    v_required_questions := GREATEST(1, COALESCE(v_cfg.question_count, 1));
    v_actual_questions := (SELECT COUNT(*)::INT FROM public.quiz_questions WHERE set_id = v_cfg.active_set_id);
    IF COALESCE(v_set.total_questions, 0) < v_required_questions OR v_actual_questions < v_required_questions THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', format('Active question set has %s questions, but %s are required before marking Ready.', LEAST(COALESCE(v_set.total_questions, 0), v_actual_questions), v_required_questions)
      );
    END IF;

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

  ELSIF p_action = 'set_draft' THEN
    IF v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ALREADY_ENDED', 'error', 'Cannot return an ended quiz to Draft.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.quiz_attempts WHERE event_id = p_event_id AND NOT is_deleted) THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'ATTEMPTS_ALREADY_EXIST', 'error', 'Cannot move to Draft after teams have started or submitted attempts.');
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
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Only a Running quiz can be paused.');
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
          'remainingSecondsAtPause', GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (COALESCE(v_cfg.ends_at, v_att.deadline_at) - v_now)))::INT)
        ),
        v_now
      );
      v_extend_affected := v_extend_affected + 1;
    END LOOP;

    v_audit_details := jsonb_build_object('state', v_cfg.state, 'pausedAt', v_cfg.paused_at, 'affectedAttempts', v_extend_affected);
    v_result := jsonb_build_object('ok', TRUE, 'state', v_cfg.state, 'pausedAt', v_cfg.paused_at, 'serverNow', v_now);

  ELSIF p_action = 'extend_time' THEN
    IF v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ALREADY_ENDED', 'error', 'Cannot extend time after the quiz has ended.');
    END IF;
    IF v_cfg.state NOT IN ('live', 'paused') THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_NOT_RUNNING', 'error', 'Start the quiz first before extending time.');
    END IF;

    v_extra_mins := COALESCE((p_payload ->> 'extraMinutes')::INT, 0);
    IF v_extra_mins <= 0 OR v_extra_mins > 180 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Extension minutes must be between 1 and 180.');
    END IF;
    v_ext_secs := v_extra_mins * 60;
    v_prev_ends_at := COALESCE(
      v_cfg.ends_at,
      COALESCE(v_cfg.started_at, v_now) + make_interval(secs => COALESCE(v_cfg.scheduled_duration_seconds, 1800) + COALESCE(v_cfg.extended_seconds, 0))
    );
    IF v_cfg.state = 'paused' THEN
      v_new_ends_at := v_prev_ends_at + make_interval(secs => v_ext_secs);
    ELSE
      v_new_ends_at := GREATEST(v_prev_ends_at, v_now) + make_interval(secs => v_ext_secs);
    END IF;

    UPDATE public.quiz_config
    SET
      extra_minutes = extra_minutes + v_extra_mins,
      extended_seconds = COALESCE(extended_seconds, 0) + v_ext_secs,
      ends_at = v_new_ends_at,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

    FOR v_att IN
      WITH upd AS (
        UPDATE public.quiz_attempts
        SET
          deadline_at = v_new_ends_at,
          allowed_seconds = COALESCE(v_cfg.scheduled_duration_seconds, 1800) + COALESCE(v_cfg.extended_seconds, 0)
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
        jsonb_build_object(
          'by', p_admin_name,
          'extraMinutes', v_extra_mins,
          'extraSeconds', v_ext_secs,
          'previousDeadlineAt', v_prev_ends_at,
          'newDeadlineAt', v_new_ends_at
        ),
        v_now
      );
      v_extend_affected := v_extend_affected + 1;
    END LOOP;

    v_audit_details := jsonb_build_object(
      'extraMinutesAdded', v_extra_mins,
      'extraSecondsAdded', v_ext_secs,
      'totalExtraMinutes', v_cfg.extra_minutes,
      'totalExtendedSeconds', v_cfg.extended_seconds,
      'previousEndsAt', v_prev_ends_at,
      'newEndsAt', v_cfg.ends_at,
      'affectedAttempts', v_extend_affected
    );
    v_result := jsonb_build_object(
      'ok', TRUE,
      'extraMinutes', v_cfg.extra_minutes,
      'extendedSeconds', v_cfg.extended_seconds,
      'previousEndsAt', v_prev_ends_at,
      'endsAt', v_cfg.ends_at,
      'affectedAttempts', v_extend_affected,
      'serverNow', v_now
    );

  ELSIF p_action = 'end_quiz' THEN
    IF v_cfg.state = 'ended' THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'QUIZ_ALREADY_ENDED',
        'state', 'ended',
        'endedAt', v_cfg.ended_at,
        'error', 'Quiz has already ended.'
      );
    END IF;
    IF v_cfg.state NOT IN ('live', 'paused') THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'QUIZ_NOT_RUNNING',
        'state', v_cfg.state,
        'error', 'Quiz is not currently running and must be started before it can be ended.'
      );
    END IF;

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
      scheduled_start_at = NULL,
      paused_at = NULL,
      total_paused_seconds = total_paused_seconds + v_pause_delta,
      updated_by = p_admin_name,
      updated_at = v_now
    WHERE event_id = p_event_id
    RETURNING * INTO v_cfg;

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
          jsonb_build_object('by', p_admin_name, 'endedAt', v_now),
          v_now
        ),
        (
          'qev-' || replace(gen_random_uuid()::TEXT, '-', ''),
          v_att.id,
          v_att.ticket_id,
          'auto_submit',
          jsonb_build_object(
            'reason', 'admin_ended_quiz',
            'by', p_admin_name,
            'rawScore', v_scored.raw_score,
            'round2Points', v_scored.round2_points,
            'timeTakenSeconds', v_scored.time_taken_seconds
          ),
          v_now
        );
      v_auto_count := v_auto_count + 1;
    END LOOP;

    v_audit_details := jsonb_build_object(
      'state', 'ended',
      'endedAt', v_cfg.ended_at,
      'autoSubmittedCount', v_auto_count
    );
    v_result := jsonb_build_object(
      'ok', TRUE,
      'state', 'ended',
      'endedAt', v_cfg.ended_at,
      'autoSubmittedCount', v_auto_count,
      'serverNow', v_now
    );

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

REVOKE ALL ON FUNCTION
  public.round2_finalize_expired_quiz_internal(TEXT),
  public.round2_sync_scheduled_state(TEXT),
  public.round2_score_attempt_internal(TEXT, TEXT),
  public.round2_get_team_state(TEXT, TEXT, BOOLEAN),
  public.round2_start_attempt(TEXT, TEXT),
  public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB, BOOLEAN),
  public.round2_submit_attempt(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, BOOLEAN),
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.round2_sync_scheduled_state(TEXT),
  public.round2_get_team_state(TEXT, TEXT, BOOLEAN),
  public.round2_start_attempt(TEXT, TEXT),
  public.round2_save_progress(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, INT, JSONB, BOOLEAN),
  public.round2_submit_attempt(TEXT, TEXT, JSONB, JSONB, JSONB, INT, INT, BOOLEAN),
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB)
TO service_role;
