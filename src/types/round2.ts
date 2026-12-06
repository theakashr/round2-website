export type QuizState = 'draft' | 'ready' | 'live' | 'paused' | 'ended';
export type AttemptStatus = 'in_progress' | 'submitted' | 'auto_submitted';
export type OptionKey = 'A' | 'B' | 'C' | 'D';
export type DifficultyLevel = 'easy' | 'medium' | 'hard';
export type RegistrationApprovalStatus = 'pending' | 'approved' | 'rejected';

export interface TeamSessionInfo {
  ticketId: string;
  ticketCode: string;
  teamName: string;
  eventId: string;
  leaderUserId: string;
  leaderName?: string;
  memberNames?: string[];
  batchNumber: number;
  membersCount: number;
}

export interface TeamRegistrationConfirmation {
  ticketId: string;
  ticketCode: string;
  eventId: string;
  teamName: string;
  leaderName: string;
  memberNames: string[];
  membersCount: number;
  approvalStatus: 'approved' | 'pending';
  registeredAt: string;
}

export interface AdminSessionInfo {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'superadmin';
}

export interface QuizConfigPublic {
  eventId: string;
  state: QuizState;
  activeSetId: string | null;
  questionCount: number;
  totalMarks: number;
  durationMinutes: number;
  marksCorrect: number;
  marksWrong: number;
  marksUnanswered: number;
  minScore: number;
  graceSeconds: number;
  scheduledStartAt: string | null;
  startedAt: string | null;
  pausedAt: string | null;
  extraMinutes: number;
  endedAt: string | null;
  scheduledDurationSeconds?: number;
  endsAt?: string | null;
  extendedSeconds?: number;
  publishedPaperName?: string | null;
  publishedTotalQuestions?: number | null;
  publishedTotalMarks?: number | null;
  batchEnabled: boolean;
  activeBatch: number;
  batchSize: number;
  leaderboardVisible: boolean;
}

export interface Round2TicketInfo {
  found: boolean;
  ticket_id?: string;
  ticket_code?: string;
  team_name?: string;
  status?: string;
  confirmed?: boolean;
  payment_verified?: boolean;
  batch_number?: number;
  members_count?: number;
  error?: string;
}

export interface QuizOptionPublic {
  key: OptionKey;
  text: string;
}

export interface QuizQuestionPublic {
  id: string;
  displayIndex: number;
  questionText: string;
  codeBlock?: string | null;
  marks: number;
  difficulty: DifficultyLevel;
  options: QuizOptionPublic[];
}

export interface QuizAttemptPublic {
  id: string;
  status: AttemptStatus;
  startedAt: string;
  deadlineAt: string;
  remainingSeconds: number;
  lastSavedAt: string;
  lastSaveSeq: number;
  submittedAt: string | null;
  tabSwitchCount: number;
  fullscreenExitCount: number;
  rawScore?: number | null;
  round2Points?: number | null;
  answers: Record<string, OptionKey>;
  skippedQuestions: string[];
  markedForReview: string[];
}

export interface Round2StateResponse {
  ok?: boolean;
  serverNow: string;
  config: QuizConfigPublic;
  ticket: Round2TicketInfo;
  attempt: QuizAttemptPublic | null;
  questions: QuizQuestionPublic[];
}

export interface Round2StartResponse {
  ok: boolean;
  resumed: boolean;
  serverNow: string;
  attempt: QuizAttemptPublic;
  questions: QuizQuestionPublic[];
  config?: QuizConfigPublic;
  error?: string;
  code?: string;
}

export interface Round2SaveResponse {
  ok: boolean;
  stale?: boolean;
  lastSaveSeq: number;
  lastSavedAt: string;
  remainingSeconds: number;
  serverNow: string;
  state: QuizState;
  error?: string;
  code?: string;
}

export interface Round2SubmitResponse {
  ok: boolean;
  alreadySubmitted?: boolean;
  status: AttemptStatus;
  submittedAt: string;
  message?: string;
  error?: string;
  code?: string;
}

export interface ProctoringQueuedEvent {
  type: 'tab_switch' | 'fullscreen_exit';
  at: string;
  metadata?: Record<string, unknown>;
}

export interface EventSummaryRow {
  id: string;
  title: string;
  status?: string;
}

export interface QuizSetSummary {
  id: string;
  event_id: string;
  name: string;
  description: string;
  status: 'draft' | 'approved';
  total_questions: number;
  total_marks: number;
  created_by?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface AdminQuestionRow {
  id: string;
  set_id: string;
  question_number: number;
  question_text: string;
  code_block: string | null;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_answer: OptionKey;
  marks: number;
  difficulty: DifficultyLevel;
}

export type QuestionValidationWarning =
  | 'missing_question_text'
  | 'fewer_than_4_options'
  | 'more_than_4_options'
  | 'missing_options'
  | 'missing_answer'
  | 'invalid_answer'
  | 'duplicate_question'
  | string;

export interface ParsedPreviewQuestion {
  questionNumber: number;
  questionText: string;
  codeBlock: string | null;
  optionA: string;
  optionB: string;
  optionC: string;
  optionD: string;
  correctAnswer: string;
  marks: number;
  difficulty: DifficultyLevel;
  warnings: QuestionValidationWarning[];
}

export interface UploadParseSummary {
  totalDetected: number;
  validCount: number;
  warningCount: number;
  totalMarks: number;
}

export interface UploadParseResponse {
  ok: boolean;
  importId?: string;
  storagePath?: string;
  questions: ParsedPreviewQuestion[];
  fileWarnings: string[];
  scannedPdfSuspected: boolean;
  summary: UploadParseSummary;
}

export interface QuizAdminConfigRow {
  event_id: string;
  state: QuizState;
  active_set_id: string | null;
  round3_round_id: string;
  question_count: number;
  total_marks: number;
  duration_minutes: number;
  marks_correct: number;
  marks_wrong: number;
  marks_unanswered: number;
  min_score: number;
  grace_seconds: number;
  shuffle_questions: boolean;
  shuffle_options: boolean;
  scheduled_start_at: string | null;
  started_at: string | null;
  paused_at: string | null;
  total_paused_seconds: number;
  extra_minutes: number;
  ended_at: string | null;
  scheduled_duration_seconds?: number;
  ends_at?: string | null;
  extended_seconds?: number;
  batch_enabled: boolean;
  active_batch: number;
  batch_size: number;
  leaderboard_visible: boolean;
  updated_by?: string | null;
  updated_at?: string;
}

export interface QuizImportRecord {
  id: string;
  set_id: string | null;
  source_type: 'file' | 'paste' | 'manual';
  file_name: string | null;
  file_size: number | null;
  storage_path: string | null;
  detected_count: number;
  warnings: string[];
  status: 'preview' | 'approved' | 'discarded';
  uploaded_by: string | null;
  created_at: string;
  approved_at: string | null;
}

export interface MonitorCounts {
  totalConfirmed: number;
  loggedIn: number;
  inProgress: number;
  manualSubmitted?: number;
  autoSubmitted?: number;
  submitted: number;
  notStarted: number;
}

export interface MonitorTeamRow {
  ticketId: string;
  teamCode: string;
  teamName: string;
  leaderName: string;
  batchNumber: number;
  loggedIn: boolean;
  lastLoginAt: string | null;
  status: AttemptStatus | 'not_started';
  startedAt: string | null;
  lastSavedAt: string | null;
  submittedAt: string | null;
  timeTakenSeconds: number | null;
  tabSwitchCount: number;
  fullscreenExitCount: number;
  rawScore: number | null;
  round2Points: number | null;
  round2ScoreOutOf50?: number | null;
  maxRawScore?: number;
}

export interface Round2LeaderboardRow {
  rank: number;
  ticketId: string;
  teamCode: string;
  teamName: string;
  round2RawScore: number;
  round2Points: number;
  round2ScoreOutOf50?: number;
  maxRawScore?: number;
  timeTakenSeconds: number | null;
  round2Status: AttemptStatus | 'not_started';
}

export interface Round2LeaderboardResponse {
  ok?: boolean;
  published: boolean;
  scoreScale?: {
    maxRawScore: number;
    maxDisplayedScore: number;
    minQualifyingRaw: number;
    minQualifyingOutOf50: number;
  };
  rows: Round2LeaderboardRow[];
}

export interface AdminAuditLogRow {
  id: string;
  actor_user_id: string | null;
  actor_name: string;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

export interface RegisteredTeamsSummary {
  totalRegistered: number;
  totalParticipantsCount?: number;
  pendingCount: number;
  approvedCount: number;
  rejectedCount: number;
  activeQuizParticipants: number;
  submittedCount: number;
}

export interface Round2AdminStateResponse {
  ok: boolean;
  serverNow: string;
  events: EventSummaryRow[];
  config: QuizAdminConfigRow;
  sets: QuizSetSummary[];
  selectedSetId: string;
  setAttemptCounts?: Record<string, number>;
  questions: AdminQuestionRow[];
  imports: QuizImportRecord[];
  adminLogs: AdminAuditLogRow[];
  registrationSummary?: RegisteredTeamsSummary;
  monitor: {
    counts: MonitorCounts;
    teams: MonitorTeamRow[];
  };
  leaderboard: Round2LeaderboardResponse;
}

export interface TeamCredentialRow {
  ticketId: string;
  ticketCode: string;
  teamName: string;
  normalizedTeamName: string;
  leaderUserId: string;
  leaderName: string;
  leaderEmail: string;
  memberNames: string[];
  membersCount: number;
  registrationSource: 'self_registered' | 'admin_provisioned';
  approvalStatus: RegistrationApprovalStatus;
  registeredAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  paymentVerified: boolean;
  provisioned: boolean;
  isActive: boolean;
  tokenVersion: number;
  provisionedBy: string | null;
  provisionedAt: string | null;
  lastLoginAt: string | null;
  nameCollision: boolean;
  quizStatus: AttemptStatus | 'not_started';
  attemptStartedAt: string | null;
  attemptSubmittedAt: string | null;
  rawScore: number | null;
  round2Points: number | null;
  maxRawScore?: number;
  tabSwitchCount: number;
  fullscreenExitCount: number;
}

export interface ProvisionedCredentialOnce {
  ticketId: string;
  ticketCode: string;
  teamName: string;
  leaderName: string;
  leaderEmail: string;
  temporaryPassword: string;
}

export type AdminControlAction =
  | 'set_draft'
  | 'set_ready'
  | 'schedule'
  | 'start_now'
  | 'pause'
  | 'resume'
  | 'extend_time'
  | 'end_quiz';
