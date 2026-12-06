-- ====================================================================
-- Migration 012: Phase 3.1 Security Guards for round2_admin_control
-- Hardens set_ready (and schedule) state transitions, active-attempt
-- locks, approved active_set_id validation, and required question count
-- verification without modifying prior migrations (001-011).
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
  v_required_questions INT := 1;
  v_actual_questions INT := 0;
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
        AND status = 'in_progress'
        AND NOT is_deleted
    ) THEN
      RETURN jsonb_build_object(
        'ok', FALSE,
        'error', 'Cannot move to Ready while attempts are in progress.'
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

REVOKE ALL ON FUNCTION
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.round2_admin_control(TEXT, TEXT, TEXT, JSONB)
TO service_role;
