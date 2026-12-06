-- ====================================================================
-- Migration 008: Phase 8 Round 2 C Programming Quiz Schema & Indexes
-- Strictly additive: adds new tables + 1 nullable column on submissions
-- ====================================================================

-- 1. QUESTION SETS (e.g., Main quiz, Practice quiz)
CREATE TABLE IF NOT EXISTS public.quiz_sets (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  total_questions INT NOT NULL DEFAULT 0,
  total_marks INT NOT NULL DEFAULT 0,
  created_by TEXT,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, name)
);

-- 2. QUESTIONS (correct_answer is strictly protected by RLS & REVOKE)
CREATE TABLE IF NOT EXISTS public.quiz_questions (
  id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL REFERENCES public.quiz_sets(id) ON DELETE CASCADE,
  question_number INT NOT NULL CHECK (question_number > 0),
  question_text TEXT NOT NULL,
  code_block TEXT,
  option_a TEXT NOT NULL,
  option_b TEXT NOT NULL,
  option_c TEXT NOT NULL,
  option_d TEXT NOT NULL,
  correct_answer TEXT NOT NULL CHECK (correct_answer IN ('A', 'B', 'C', 'D')),
  marks INT NOT NULL DEFAULT 4 CHECK (marks > 0),
  difficulty TEXT NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. QUIZ CONFIGURATION & LIVE CONTROL STATE (per event)
CREATE TABLE IF NOT EXISTS public.quiz_config (
  event_id TEXT PRIMARY KEY REFERENCES public.events(id) ON DELETE CASCADE,
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'ready', 'live', 'paused', 'ended')),
  active_set_id TEXT REFERENCES public.quiz_sets(id) ON DELETE SET NULL,
  round3_round_id TEXT NOT NULL DEFAULT 'r-hb-3',
  question_count INT NOT NULL DEFAULT 25 CHECK (question_count > 0),
  total_marks INT NOT NULL DEFAULT 100 CHECK (total_marks > 0),
  duration_minutes INT NOT NULL DEFAULT 30 CHECK (duration_minutes > 0),
  marks_correct INT NOT NULL DEFAULT 4 CHECK (marks_correct >= 0),
  marks_wrong INT NOT NULL DEFAULT 1 CHECK (marks_wrong >= 0),
  marks_unanswered INT NOT NULL DEFAULT 0,
  min_score INT NOT NULL DEFAULT 0,
  grace_seconds INT NOT NULL DEFAULT 30 CHECK (grace_seconds >= 0),
  shuffle_questions BOOLEAN NOT NULL DEFAULT TRUE,
  shuffle_options BOOLEAN NOT NULL DEFAULT TRUE,
  scheduled_start_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  paused_at TIMESTAMPTZ,
  total_paused_seconds INT NOT NULL DEFAULT 0,
  extra_minutes INT NOT NULL DEFAULT 0,
  ended_at TIMESTAMPTZ,
  batch_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  active_batch INT NOT NULL DEFAULT 1 CHECK (active_batch > 0),
  batch_size INT NOT NULL DEFAULT 25 CHECK (batch_size > 0),
  leaderboard_visible BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. UPLOAD & PARSE AUDIT RECORDS (files stored in private quiz-uploads bucket)
CREATE TABLE IF NOT EXISTS public.quiz_imports (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  set_id TEXT REFERENCES public.quiz_sets(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL CHECK (source_type IN ('file', 'paste', 'manual')),
  file_name TEXT,
  file_size BIGINT,
  mime_type TEXT,
  storage_path TEXT,
  detected_count INT NOT NULL DEFAULT 0,
  warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
  preview_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'approved', 'discarded')),
  uploaded_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ
);

-- 5. OPTIONAL BATCH SLOT ASSIGNMENTS PER TEAM
CREATE TABLE IF NOT EXISTS public.quiz_batch_assignments (
  ticket_id TEXT PRIMARY KEY REFERENCES public.tickets(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  batch_number INT NOT NULL DEFAULT 1 CHECK (batch_number > 0),
  assigned_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. TEAM QUIZ ATTEMPTS (one active attempt per ticket per quiz set; RESTRICT preserves results)
CREATE TABLE IF NOT EXISTS public.quiz_attempts (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES public.events(id) ON DELETE RESTRICT,
  set_id TEXT NOT NULL REFERENCES public.quiz_sets(id) ON DELETE RESTRICT,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  team_name TEXT NOT NULL,
  batch_number INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'submitted', 'auto_submitted')),
  question_order JSONB NOT NULL DEFAULT '[]'::jsonb,
  option_orders JSONB NOT NULL DEFAULT '{}'::jsonb,
  answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  skipped_questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  marked_for_review JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deadline_at TIMESTAMPTZ NOT NULL,
  allowed_seconds INT NOT NULL DEFAULT 1800,
  paused_seconds INT NOT NULL DEFAULT 0,
  last_saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_save_seq INT NOT NULL DEFAULT 0,
  submitted_at TIMESTAMPTZ,
  time_taken_seconds INT,
  tab_switch_count INT NOT NULL DEFAULT 0,
  fullscreen_exit_count INT NOT NULL DEFAULT 0,
  raw_score INT,
  correct_count INT,
  wrong_count INT,
  unanswered_count INT,
  round2_points NUMERIC(6, 2),
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  deleted_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. PROCTORING & LIFECYCLE AUDIT EVENTS (never logs routine autosave syncs; RESTRICT preserves logs)
CREATE TABLE IF NOT EXISTS public.quiz_attempt_events (
  id TEXT PRIMARY KEY,
  attempt_id TEXT NOT NULL REFERENCES public.quiz_attempts(id) ON DELETE RESTRICT,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE RESTRICT,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'start',
      'submit',
      'auto_submit',
      'tab_switch',
      'fullscreen_exit',
      'admin_extend',
      'admin_pause',
      'admin_resume',
      'admin_end'
    )
  ),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. POSTGRES-BACKED PER-TEAM RATE LIMITING (exempt from shared campus IP limits)
CREATE TABLE IF NOT EXISTS public.quiz_rate_limits (
  rate_key TEXT PRIMARY KEY,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_count INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. ADDITIVE LINK ON SUBMISSIONS FOR SINGLE-SOURCE-OF-TRUTH ROUND 3 SCORING
ALTER TABLE public.submissions
  ADD COLUMN IF NOT EXISTS ticket_id TEXT REFERENCES public.tickets(id) ON DELETE SET NULL;

-- 10. SEED DEFAULT QUIZ CONFIG FOR FLAGSHIP EVENT (IF PRESENT)
INSERT INTO public.quiz_config (event_id)
SELECT id FROM public.events WHERE id = 'evt-hackbiet'
ON CONFLICT (event_id) DO NOTHING;

-- 11. B-TREE INDEXES FOR 100+ CONCURRENT TEAMS
CREATE INDEX IF NOT EXISTS idx_quiz_sets_event_status
  ON public.quiz_sets(event_id, status);

CREATE INDEX IF NOT EXISTS idx_quiz_questions_set_num
  ON public.quiz_questions(set_id, question_number);

CREATE INDEX IF NOT EXISTS idx_quiz_imports_event_set
  ON public.quiz_imports(event_id, set_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quiz_batch_event_batch
  ON public.quiz_batch_assignments(event_id, batch_number);

CREATE UNIQUE INDEX IF NOT EXISTS uq_quiz_attempts_active_set_ticket
  ON public.quiz_attempts(set_id, ticket_id)
  WHERE NOT is_deleted;

CREATE INDEX IF NOT EXISTS idx_quiz_attempts_set_status
  ON public.quiz_attempts(set_id, status)
  WHERE NOT is_deleted;

CREATE INDEX IF NOT EXISTS idx_quiz_attempts_event_status
  ON public.quiz_attempts(event_id, status)
  WHERE NOT is_deleted;

CREATE INDEX IF NOT EXISTS idx_quiz_attempts_ticket
  ON public.quiz_attempts(ticket_id);

CREATE INDEX IF NOT EXISTS idx_quiz_attempts_user
  ON public.quiz_attempts(user_id);

CREATE INDEX IF NOT EXISTS idx_quiz_attempt_events_attempt
  ON public.quiz_attempt_events(attempt_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quiz_rate_limits_updated
  ON public.quiz_rate_limits(updated_at);

CREATE INDEX IF NOT EXISTS idx_submissions_ticket_id
  ON public.submissions(ticket_id);
