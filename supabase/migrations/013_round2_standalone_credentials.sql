-- ====================================================================
-- Migration 013: Standalone Round 2 Team Credentials & Self-Registration
-- Strictly additive migration for independent Team Self-Registration +
-- Team Name / Password authentication.
-- Preserves all existing tables, Vyoma user password_hash values,
-- Round 1/2/3 submissions, and historical attempt protections.
-- DO NOT EXECUTE WITHOUT EXPLICIT REVIEW APPROVAL.
-- ====================================================================

CREATE TABLE IF NOT EXISTS public.quiz_team_credentials (
  ticket_id TEXT PRIMARY KEY REFERENCES public.tickets(id) ON DELETE RESTRICT,
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE RESTRICT,
  leader_user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  team_name_display TEXT NOT NULL,
  team_name_normalized TEXT NOT NULL,
  leader_name TEXT NOT NULL DEFAULT '',
  member_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  password_hash TEXT NOT NULL,
  registration_source TEXT NOT NULL DEFAULT 'admin_provisioned'
    CHECK (registration_source IN ('admin_provisioned', 'self_registered')),
  approval_status TEXT NOT NULL DEFAULT 'approved'
    CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  token_version INT NOT NULL DEFAULT 1 CHECK (token_version > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  rejection_reason TEXT,
  provisioned_by TEXT,
  provisioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, team_name_normalized)
);

ALTER TABLE public.quiz_team_credentials
  ADD COLUMN IF NOT EXISTS leader_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS member_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS registration_source TEXT NOT NULL DEFAULT 'admin_provisioned',
  ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS reviewed_by TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_quiz_team_credentials_event_active
  ON public.quiz_team_credentials(event_id, is_active);

CREATE INDEX IF NOT EXISTS idx_quiz_team_credentials_event_status
  ON public.quiz_team_credentials(event_id, approval_status, is_active);

CREATE INDEX IF NOT EXISTS idx_quiz_team_credentials_leader_user
  ON public.quiz_team_credentials(leader_user_id);

-- Strict RLS Lockdown: only service_role backend functions may access credential hashes.
ALTER TABLE public.quiz_team_credentials ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.quiz_team_credentials FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.quiz_team_credentials TO service_role;

DROP POLICY IF EXISTS quiz_team_credentials_service_all ON public.quiz_team_credentials;
CREATE POLICY quiz_team_credentials_service_all ON public.quiz_team_credentials
  FOR ALL TO service_role USING (true) WITH CHECK (true);
