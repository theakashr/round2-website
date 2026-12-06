-- ====================================================================
-- Migration 011: Phase 11 Persistent Round 2 Admin & Judge Audit Logs
-- Records every admin configuration, quiz control, question approval,
-- upload, batch, and Round 3 grading action even with 0 active attempts.
-- ====================================================================

CREATE TABLE IF NOT EXISTS public.quiz_admin_logs (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE RESTRICT,
  actor_user_id TEXT,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quiz_admin_logs_event_created
  ON public.quiz_admin_logs(event_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quiz_admin_logs_action
  ON public.quiz_admin_logs(action, created_at DESC);

ALTER TABLE public.quiz_admin_logs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.quiz_admin_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.quiz_admin_logs TO service_role;

DROP POLICY IF EXISTS quiz_admin_logs_service_all ON public.quiz_admin_logs;
CREATE POLICY quiz_admin_logs_service_all ON public.quiz_admin_logs
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.round2_log_admin_action(
  p_event_id TEXT,
  p_actor_user_id TEXT,
  p_actor_name TEXT,
  p_actor_role TEXT,
  p_action TEXT,
  p_target_type TEXT,
  p_target_id TEXT DEFAULT NULL,
  p_details JSONB DEFAULT '{}'::jsonb
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id TEXT := 'qadm-' || replace(gen_random_uuid()::TEXT, '-', '');
BEGIN
  INSERT INTO public.quiz_admin_logs (
    id, event_id, actor_user_id, actor_name, actor_role, action, target_type, target_id, details, created_at
  ) VALUES (
    v_id,
    p_event_id,
    p_actor_user_id,
    COALESCE(NULLIF(TRIM(p_actor_name), ''), 'System'),
    COALESCE(NULLIF(TRIM(p_actor_role), ''), 'admin'),
    p_action,
    p_target_type,
    p_target_id,
    COALESCE(p_details, '{}'::jsonb),
    NOW()
  );
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.round2_log_admin_action(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.round2_log_admin_action(
  TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB
) TO service_role;
