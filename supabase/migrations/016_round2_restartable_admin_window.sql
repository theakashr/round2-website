-- ====================================================================
-- Migration 016: Restartable Admin Quiz Window with Permanent
-- Per-Team Single-Attempt Enforcement
--
-- Forward-only update to public.round2_admin_control (preserves all
-- tables, indexes, triggers, and RPCs from Migrations 008-015):
--   1. Allows start_now ONLY from whitelisted states ('draft', 'ready',
--      'ended') so the administrator can run the quiz at any time and
--      more than once (e.g., demo/re-open windows for unattempted teams).
--   2. Rejects start_now while 'live' (QUIZ_ALREADY_RUNNING), 'paused'
--      (QUIZ_PAUSED), or any non-whitelisted state (INVALID_QUIZ_STATE).
--   3. Acquires quiz_config FOR UPDATE before expiry finalization,
--      refreshes post-lock clock_timestamp(), and enforces zero unfinished
--      ('in_progress') attempts remain (UNFINISHED_ATTEMPTS_EXIST).
--   4. Creates a fresh global timer window (started_at, ends_at,
--      scheduled_duration_seconds) and resets lifecycle fields
--      (ended_at, paused_at, extra_minutes, extended_seconds,
--      total_paused_seconds) WITHOUT deleting or modifying any
--      existing quiz_attempts, answers, or scores.
--   5. Validates published question paper integrity (count, unique
--      contiguous 1..N numbering, non-blank text/options, A-D key,
--      positive marks) before opening any run.
--   6. Hardens SECURITY DEFINER with SET search_path = '' and fully
--      qualified public.* / pg_catalog.* references.
-- DO NOT EXECUTE WITHOUT EXPLICIT REVIEW APPROVAL.
-- ====================================================================

CREATE OR REPLACE FUNCTION public.round2_admin_control(
  p_event_id TEXT,
  p_action TEXT,
  p_admin_name TEXT,
  p_payload JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now TIMESTAMPTZ;
  v_cfg public.quiz_config%ROWTYPE;
  v_set public.quiz_sets%ROWTYPE;
  v_att RECORD;
  v_scored public.quiz_attempts%ROWTYPE;
  v_auto_count INT := 0;
  v_pause_delta INT := 0;
  v_extra_mins INT := 0;
  v_ext_secs INT := 0;
  v_duration_secs INT := 1800;
  v_prev_state TEXT;
  v_prev_started_at TIMESTAMPTZ;
  v_prev_ends_at TIMESTAMPTZ;
  v_prev_ended_at TIMESTAMPTZ;
  v_new_ends_at TIMESTAMPTZ;
  v_required_questions INT := 1;
  v_actual_questions INT := 0;
  v_distinct_numbers INT := 0;
  v_min_q_num INT := 0;
  v_max_q_num INT := 0;
  v_has_invalid_question BOOLEAN := FALSE;
  v_unfinished_count INT := 0;
  v_extend_affected INT := 0;
  v_audit_details JSONB := '{}'::jsonb;
  v_result JSONB := '{}'::jsonb;
BEGIN
  INSERT INTO public.quiz_config (event_id)
  VALUES (p_event_id)
  ON CONFLICT (event_id) DO NOTHING;

  -- Safe lock order: acquire quiz_config FOR UPDATE before expiry check/finalization
  -- so manual end, expiry finalization, restart, and team attempts cannot interleave.
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR UPDATE;

  BEGIN
    PERFORM public.round2_finalize_expired_quiz_internal(p_event_id);
  EXCEPTION WHEN OTHERS THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'EXPIRY_FINALIZATION_FAILED',
      'error', format('Failed to finalize expired quiz attempts: %s', SQLERRM)
    );
  END;

  -- Refresh v_cfg and capture post-lock wall-clock timestamp so timer windows
  -- are never shortened by lock wait time.
  SELECT * INTO v_cfg FROM public.quiz_config WHERE event_id = p_event_id FOR UPDATE;
  v_now := pg_catalog.clock_timestamp();
  v_prev_state := v_cfg.state;
  v_prev_started_at := v_cfg.started_at;
  v_prev_ends_at := v_cfg.ends_at;
  v_prev_ended_at := v_cfg.ended_at;

  IF p_action = 'schedule' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'SCHEDULING_DISABLED',
      'error', 'Fixed start scheduling is disabled. Use manual Start Quiz and End Quiz controls.'
    );

  ELSIF p_action = 'start_now' THEN
    IF v_cfg.state = 'live' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_ALREADY_RUNNING', 'error', 'Quiz is already running.');
    END IF;
    IF v_cfg.state = 'paused' THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'QUIZ_PAUSED', 'error', 'Quiz is currently paused. Use Resume Quiz instead.');
    END IF;
    IF v_cfg.state NOT IN ('draft', 'ready', 'ended') THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'INVALID_QUIZ_STATE',
        'state', v_cfg.state,
        'error', format('Quiz cannot be started from state "%s".', COALESCE(v_cfg.state, 'unknown'))
      );
    END IF;

    SELECT COUNT(*)::INT
    INTO v_unfinished_count
    FROM public.quiz_attempts
    WHERE event_id = p_event_id
      AND status = 'in_progress'
      AND NOT is_deleted;

    IF v_unfinished_count > 0 THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'UNFINISHED_ATTEMPTS_EXIST',
        'unfinishedCount', v_unfinished_count,
        'error', format('Cannot start a new run while %s team attempt(s) remain in progress.', v_unfinished_count)
      );
    END IF;

    IF v_cfg.active_set_id IS NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Select and publish a question paper before starting.');
    END IF;
    SELECT * INTO v_set FROM public.quiz_sets WHERE id = v_cfg.active_set_id AND event_id = p_event_id;
    IF NOT FOUND OR v_set.status <> 'approved' OR v_set.total_questions <= 0 THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', 'Active question paper must be published with questions before starting.');
    END IF;

    v_required_questions := GREATEST(1, COALESCE(v_cfg.question_count, 1));
    SELECT
      COUNT(*)::INT,
      COUNT(DISTINCT question_number)::INT,
      COALESCE(MIN(question_number), 0)::INT,
      COALESCE(MAX(question_number), 0)::INT,
      COALESCE(
        BOOL_OR(
          NULLIF(TRIM(question_text), '') IS NULL
          OR NULLIF(TRIM(option_a), '') IS NULL
          OR NULLIF(TRIM(option_b), '') IS NULL
          OR NULLIF(TRIM(option_c), '') IS NULL
          OR NULLIF(TRIM(option_d), '') IS NULL
          OR correct_answer NOT IN ('A', 'B', 'C', 'D')
          OR marks <= 0
        ),
        FALSE
      )
    INTO
      v_actual_questions,
      v_distinct_numbers,
      v_min_q_num,
      v_max_q_num,
      v_has_invalid_question
    FROM public.quiz_questions
    WHERE set_id = v_cfg.active_set_id;

    IF COALESCE(v_set.total_questions, 0) < v_required_questions OR v_actual_questions < v_required_questions THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'INVALID_QUESTION_SET',
        'error', format('Published question set has %s questions, but %s are required before starting.', LEAST(COALESCE(v_set.total_questions, 0), v_actual_questions), v_required_questions)
      );
    END IF;
    IF v_distinct_numbers <> v_actual_questions OR v_min_q_num <> 1 OR v_max_q_num <> v_actual_questions THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'INVALID_QUESTION_SET',
        'error', 'Published question set must have unique, contiguous question numbers starting at 1.'
      );
    END IF;
    IF v_has_invalid_question THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'code', 'INVALID_QUESTION_SET',
        'error', 'Published question set contains blank question text, blank options, invalid answer key, or non-positive marks.'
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
      total_paused_seconds = 0,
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
      'previousState', v_prev_state,
      'restartedFromEnded', (v_prev_state = 'ended'),
      'previousStartedAt', v_prev_started_at,
      'previousEndsAt', v_prev_ends_at,
      'previousEndedAt', v_prev_ended_at,
      'state', v_cfg.state,
      'startedAt', v_cfg.started_at,
      'endsAt', v_cfg.ends_at,
      'scheduledDurationSeconds', v_cfg.scheduled_duration_seconds,
      'activeSetId', v_cfg.active_set_id
    );
    v_result := jsonb_build_object(
      'ok', TRUE,
      'restarted', (v_prev_state = 'ended'),
      'previousState', v_prev_state,
      'previousEndsAt', v_prev_ends_at,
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
        'qev-' || replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''),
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
      'previousEndsAt', v_prev_ends_at,
      'newEndsAt', v_cfg.ends_at,
      'endsAt', v_cfg.ends_at,
      'pauseDeltaSeconds', v_pause_delta
    );
    v_result := jsonb_build_object(
      'ok', TRUE,
      'state', v_cfg.state,
      'previousEndsAt', v_prev_ends_at,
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
        'qev-' || replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''),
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

    v_audit_details := jsonb_build_object(
      'state', v_cfg.state,
      'pausedAt', v_cfg.paused_at,
      'previousEndsAt', v_prev_ends_at,
      'affectedAttempts', v_extend_affected
    );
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
        'qev-' || replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''),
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
          'qev-' || replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''),
          v_att.id,
          v_att.ticket_id,
          'admin_end',
          jsonb_build_object('by', p_admin_name, 'endedAt', v_now),
          v_now
        ),
        (
          'qev-' || replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''),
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
      'previousState', v_prev_state,
      'state', 'ended',
      'startedAt', v_cfg.started_at,
      'previousEndsAt', v_prev_ends_at,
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

  IF pg_catalog.to_regclass('public.quiz_admin_logs') IS NOT NULL THEN
    INSERT INTO public.quiz_admin_logs (
      id, event_id, actor_user_id, actor_name, actor_role, action, target_type, target_id, details, created_at
    ) VALUES (
      'qadm-' || replace(pg_catalog.gen_random_uuid()::TEXT, '-', ''),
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
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB)
TO service_role;
