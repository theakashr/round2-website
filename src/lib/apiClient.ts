import type {
  AdminControlAction,
  AdminSessionInfo,
  OptionKey,
  ParsedPreviewQuestion,
  ProctoringQueuedEvent,
  ProvisionedCredentialOnce,
  RegisteredTeamsSummary,
  Round2AdminStateResponse,
  Round2LeaderboardResponse,
  Round2SaveResponse,
  Round2StartResponse,
  Round2StateResponse,
  Round2SubmitResponse,
  TeamCredentialRow,
  TeamRegistrationConfirmation,
  TeamSessionInfo,
  UploadParseResponse,
} from '../types/round2';

const INLINE_UPLOAD_LIMIT_BYTES = 3 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? diffSec : 1;
  }
  return undefined;
}

export function computeRateLimitBackoffMs(
  retryAfterSec: number | undefined,
  consecutive429Count: number
): number {
  const safeAttempt = Math.max(1, Math.min(6, Math.floor(consecutive429Count || 1)));
  const expSec = Math.min(120, 5 * 2 ** (safeAttempt - 1));
  const serverSec =
    typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(180, Math.ceil(retryAfterSec))
      : 0;
  const baseMs = Math.max(serverSec, expSec) * 1000;
  const jitterMs = Math.floor(250 + Math.random() * 750);
  return Math.min(180_000, baseMs + jitterMs);
}

export class Round2ApiError extends Error {
  status: number;
  code?: string;
  retryAfter?: number;

  constructor(message: string, status = 500, code?: string, retryAfter?: number) {
    super(message);
    this.name = 'Round2ApiError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export async function requestWithRetry<T>(
  url: string,
  init: RequestInit = {},
  maxRetries = 2
): Promise<T> {
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body && typeof init.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        credentials: 'include',
        headers,
      });
      const text = await res.text();
      let data: Record<string, unknown> = {};
      if (text) {
        try {
          data = JSON.parse(text) as Record<string, unknown>;
        } catch {
          data = {};
        }
      }

      if (!res.ok) {
        const message = String(data.error || `Request failed (${res.status})`);
        const code = data.code ? String(data.code) : undefined;
        const headerRetryAfter = parseRetryAfterHeader(res.headers.get('Retry-After'));
        const bodyRetryAfter =
          typeof data.retryAfter === 'number' && Number.isFinite(data.retryAfter) && data.retryAfter > 0
            ? Math.ceil(data.retryAfter)
            : undefined;
        const retryAfter = headerRetryAfter ?? bodyRetryAfter;

        if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1) + Math.random() * 250));
          continue;
        }
        throw new Round2ApiError(
          message,
          res.status,
          res.status === 429 && !code ? 'RATE_LIMITED' : code,
          retryAfter
        );
      }

      return data as T;
    } catch (err) {
      lastError = err;
      if (err instanceof Round2ApiError) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1) + Math.random() * 250));
        continue;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Network request failed.');
}

// =====================================================================
// AUTHENTICATION API
// =====================================================================

export async function fetchSessionStatus(
  scope: 'team' | 'admin' | 'both' = 'both'
): Promise<{ team: TeamSessionInfo | null; admin: AdminSessionInfo | null }> {
  return requestWithRetry(`/api/round2/auth/session?scope=${scope}`, { method: 'GET' }, 1);
}

export async function registerTeamAccount(params: {
  teamName: string;
  leaderName: string;
  member2: string;
  member3?: string;
  member4?: string;
  password: string;
  confirmPassword: string;
  eventId?: string;
}): Promise<{ ok: boolean; registration: TeamRegistrationConfirmation }> {
  return requestWithRetry(
    '/api/round2/auth/register',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
    0
  );
}

export async function loginTeamWithPassword(params: {
  teamName: string;
  password: string;
  eventId?: string;
}): Promise<{ ok: boolean; team: TeamSessionInfo }> {
  return requestWithRetry(
    '/api/round2/auth/team-login',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
    0
  );
}

export async function loginAdminWithPassword(params: {
  email: string;
  password: string;
}): Promise<{ ok: boolean; admin: AdminSessionInfo }> {
  return requestWithRetry(
    '/api/round2/auth/admin-login',
    {
      method: 'POST',
      body: JSON.stringify(params),
    },
    1
  );
}

export async function logoutScope(scope: 'team' | 'admin' | 'all'): Promise<{ ok: boolean }> {
  return requestWithRetry(
    '/api/round2/auth/session',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'logout', scope }),
    },
    0
  );
}

// =====================================================================
// TEAM QUIZ ENGINE API
// =====================================================================

export async function fetchTeamQuizState(
  eventId: string,
  { light = false }: { light?: boolean } = {}
): Promise<Round2StateResponse> {
  const qs = new URLSearchParams({ eventId });
  if (light) qs.set('light', '1');
  return requestWithRetry<Round2StateResponse>(`/api/round2/state?${qs.toString()}`, {
    method: 'GET',
  });
}

export async function startTeamQuiz(eventId: string): Promise<Round2StartResponse> {
  return requestWithRetry<Round2StartResponse>(
    '/api/round2/start',
    {
      method: 'POST',
      body: JSON.stringify({ eventId }),
    },
    1
  );
}

export async function saveTeamQuizProgress(payload: {
  eventId: string;
  attemptId: string;
  answers: Record<string, OptionKey | ''>;
  skippedQuestions: string[];
  markedForReview: string[];
  tabSwitchCount: number;
  fullscreenExitCount: number;
  saveSeq: number;
  deltaMode?: boolean;
  events: ProctoringQueuedEvent[];
}): Promise<Round2SaveResponse> {
  return requestWithRetry<Round2SaveResponse>(
    '/api/round2/save',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    2
  );
}

export async function submitTeamQuiz(payload: {
  eventId: string;
  attemptId: string;
  answers: Record<string, OptionKey>;
  skippedQuestions: string[];
  markedForReview: string[];
  tabSwitchCount: number;
  fullscreenExitCount: number;
  auto?: boolean;
}): Promise<Round2SubmitResponse> {
  return requestWithRetry<Round2SubmitResponse>(
    '/api/round2/submit',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    1
  );
}

export async function fetchPublicLeaderboard(
  eventId = 'evt-hackbiet'
): Promise<Round2LeaderboardResponse> {
  return requestWithRetry<Round2LeaderboardResponse>(
    `/api/round2/leaderboard?eventId=${encodeURIComponent(eventId)}`,
    { method: 'GET' },
    1
  );
}

// =====================================================================
// ADMIN MANAGEMENT, UPLOAD & CREDENTIAL PROVISIONING API
// =====================================================================

export interface QuizConfigPatch {
  activeSetId?: string | null;
  round3RoundId?: string;
  questionCount?: number;
  totalMarks?: number;
  durationMinutes?: number;
  marksCorrect?: number;
  marksWrong?: number;
  marksUnanswered?: number;
  minScore?: number;
  graceSeconds?: number;
  shuffleQuestions?: boolean;
  shuffleOptions?: boolean;
  batchEnabled?: boolean;
  activeBatch?: number;
  batchSize?: number;
  leaderboardVisible?: boolean;
}

export async function fetchAdminConsoleState(
  eventId = 'evt-hackbiet',
  setId?: string
): Promise<Round2AdminStateResponse> {
  const qs = new URLSearchParams({ eventId });
  if (setId) qs.set('setId', setId);
  return requestWithRetry<Round2AdminStateResponse>(`/api/round2/admin?${qs.toString()}`, {
    method: 'GET',
  });
}

export async function saveAdminQuizConfig(
  eventId: string,
  patch: QuizConfigPatch
): Promise<{ ok: boolean; config: Round2AdminStateResponse['config'] }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'update_config', ...patch }),
  });
}

export async function controlAdminQuiz(
  eventId: string,
  controlAction: AdminControlAction,
  payload: Record<string, unknown> = {}
): Promise<{
  ok: boolean;
  restarted?: boolean;
  previousState?: string;
  state?: string;
  endedAt?: string;
  startedAt?: string;
  scheduledDurationSeconds?: number;
  endsAt?: string | null;
  previousEndsAt?: string | null;
  newEndsAt?: string | null;
  extendedSeconds?: number;
  extraMinutes?: number;
  affectedAttempts?: number;
  autoSubmittedCount?: number;
  serverNow?: string;
  [key: string]: unknown;
}> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'control', controlAction, payload }),
  });
}

export async function createAdminQuestionSet(
  eventId: string,
  name: string,
  description = ''
): Promise<{ ok: boolean; set: Round2AdminStateResponse['sets'][number] }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'create_set', name, description }),
  });
}

export async function publishAdminQuestionSet(
  eventId: string,
  setId: string
): Promise<{ ok: boolean; setId: string; status: string; totalQuestions: number; totalMarks: number }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'publish_set', setId }),
  });
}

export async function deleteAdminQuestionSet(
  eventId: string,
  setId: string
): Promise<{ ok: boolean }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'delete_set', setId }),
  });
}

export async function approveAdminQuestions(params: {
  eventId: string;
  setId: string;
  mode: 'replace' | 'append';
  questions: ParsedPreviewQuestion[];
  importId?: string;
}): Promise<{ ok: boolean; totalQuestions: number; totalMarks: number }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({
      eventId: params.eventId,
      action: 'approve_questions',
      setId: params.setId,
      mode: params.mode,
      questions: params.questions,
      importId: params.importId,
    }),
  });
}

export async function upsertAdminQuestion(params: {
  eventId: string;
  setId: string;
  question: Partial<ParsedPreviewQuestion> & { id?: string };
}): Promise<{ ok: boolean; totalQuestions: number; totalMarks: number }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({
      eventId: params.eventId,
      action: 'upsert_question',
      setId: params.setId,
      question: params.question,
    }),
  });
}

export async function deleteAdminQuestion(params: {
  eventId: string;
  setId: string;
  questionId: string;
}): Promise<{ ok: boolean; totalQuestions: number; totalMarks: number }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({
      eventId: params.eventId,
      action: 'delete_question',
      setId: params.setId,
      questionId: params.questionId,
    }),
  });
}

export async function assignAdminBatches(
  eventId: string,
  payload: { ticketId?: string; batchNumber?: number; batchSize?: number }
): Promise<{ ok: boolean; assignedCount?: number }> {
  return requestWithRetry('/api/round2/admin', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'assign_batches', ...payload }),
  });
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read selected file.'));
    reader.readAsDataURL(file);
  });
}

export async function uploadAdminQuestionFile(params: {
  eventId: string;
  setId: string;
  file: File;
}): Promise<UploadParseResponse> {
  const { eventId, setId, file } = params;
  if (file.size <= 0 || file.size > MAX_UPLOAD_BYTES) {
    throw new Round2ApiError('File size must be between 1 byte and 10 MB.', 413, 'FILE_TOO_LARGE');
  }

  const mimeType = file.type || 'application/octet-stream';

  if (file.size <= INLINE_UPLOAD_LIMIT_BYTES) {
    const base64Data = await readFileAsBase64(file);
    return requestWithRetry<UploadParseResponse>(
      '/api/round2/upload',
      {
        method: 'POST',
        body: JSON.stringify({
          eventId,
          setId,
          sourceType: 'file',
          fileName: file.name,
          mimeType,
          base64Data,
        }),
      },
      1
    );
  }

  const signed = await requestWithRetry<{
    ok: boolean;
    storagePath: string;
    signedUrl: string;
  }>('/api/round2/upload', {
    method: 'POST',
    body: JSON.stringify({
      eventId,
      setId,
      action: 'sign_upload',
      fileName: file.name,
      fileSize: file.size,
    }),
  });

  const buffer = await file.arrayBuffer();
  const putRes = await fetch(signed.signedUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': mimeType,
      'Cache-Control': 'max-age=3600',
      'x-upsert': 'false',
    },
    body: buffer,
  });
  if (!putRes.ok) {
    throw new Round2ApiError(
      `Failed to upload file to private storage (${putRes.status}).`,
      putRes.status
    );
  }

  return requestWithRetry<UploadParseResponse>(
    '/api/round2/upload',
    {
      method: 'POST',
      body: JSON.stringify({
        eventId,
        setId,
        action: 'parse_stored',
        storagePath: signed.storagePath,
        fileName: file.name,
        mimeType,
      }),
    },
    1
  );
}

export async function parseAdminPastedText(params: {
  eventId: string;
  setId: string;
  rawText: string;
}): Promise<UploadParseResponse> {
  return requestWithRetry<UploadParseResponse>(
    '/api/round2/upload',
    {
      method: 'POST',
      body: JSON.stringify({
        eventId: params.eventId,
        setId: params.setId,
        sourceType: 'paste',
        rawText: params.rawText,
      }),
    },
    1
  );
}

export async function fetchAdminUploadLayout(): Promise<string> {
  const res = await requestWithRetry<{ ok: boolean; layout: string }>(
    '/api/round2/upload?template=layout',
    { method: 'GET' }
  );
  return res.layout;
}

export async function downloadAdminProtectedFile(
  urlPath: string,
  fallbackFilename: string
): Promise<void> {
  const res = await fetch(urlPath, {
    method: 'GET',
    credentials: 'include',
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string; retryAfter?: number };
    const retryAfter =
      parseRetryAfterHeader(res.headers.get('Retry-After')) ??
      (typeof data.retryAfter === 'number' ? Math.ceil(data.retryAfter) : undefined);
    throw new Round2ApiError(
      data.error || `Download failed (${res.status})`,
      res.status,
      data.code || (res.status === 429 ? 'RATE_LIMITED' : undefined),
      retryAfter
    );
  }
  const blob = await res.blob();
  const dispo = res.headers.get('Content-Disposition') || '';
  const match = dispo.match(/filename="([^"]+)"/i);
  const filename = match?.[1] || fallbackFilename;

  triggerBlobDownload(blob, filename);
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const objUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objUrl);
}

export async function fetchTeamCredentialsList(
  eventId = 'evt-hackbiet'
): Promise<{
  ok: boolean;
  eventId: string;
  teams: TeamCredentialRow[];
  summary: RegisteredTeamsSummary;
}> {
  return requestWithRetry(`/api/round2/credentials?eventId=${encodeURIComponent(eventId)}`, {
    method: 'GET',
  });
}

export async function reviewRegisteredTeam(params: {
  eventId: string;
  ticketId: string;
  decision: 'approve' | 'reject';
  rejectionReason?: string;
}): Promise<{
  ok: boolean;
  ticketId: string;
  teamName: string;
  approvalStatus: 'approved' | 'rejected';
  isActive: boolean;
}> {
  return requestWithRetry('/api/round2/credentials', {
    method: 'POST',
    body: JSON.stringify({
      eventId: params.eventId,
      ticketId: params.ticketId,
      action: params.decision,
      rejectionReason: params.rejectionReason || '',
    }),
  });
}

export async function bulkProvisionCredentials(eventId: string): Promise<{
  ok: boolean;
  provisioned: ProvisionedCredentialOnce[];
  conflicts: Array<{ ticketId: string; ticketCode: string; teamName: string; reason: string }>;
}> {
  return requestWithRetry('/api/round2/credentials', {
    method: 'POST',
    body: JSON.stringify({ eventId, action: 'bulk_provision' }),
  });
}

export async function setSingleTeamCredential(params: {
  eventId: string;
  ticketId: string;
  customPassword?: string;
  teamAlias?: string;
}): Promise<{
  ok: boolean;
  credential: TeamCredentialRow;
  temporaryPassword?: string;
}> {
  return requestWithRetry('/api/round2/credentials', {
    method: 'POST',
    body: JSON.stringify({ ...params, action: 'set_single' }),
  });
}

export async function setTeamCredentialActive(params: {
  eventId: string;
  ticketId: string;
  isActive: boolean;
}): Promise<{ ok: boolean; ticketId: string; isActive: boolean; tokenVersion: number }> {
  return requestWithRetry('/api/round2/credentials', {
    method: 'POST',
    body: JSON.stringify({ ...params, action: 'set_active' }),
  });
}

export async function deleteRegisteredTeamAccount(params: {
  eventId: string;
  ticketId: string;
}): Promise<{
  ok: boolean;
  deletedTicketId: string;
  teamName: string;
  ticketCode: string;
  fullCleanup: boolean;
}> {
  return requestWithRetry('/api/round2/credentials', {
    method: 'POST',
    body: JSON.stringify({
      eventId: params.eventId,
      ticketId: params.ticketId,
      action: 'delete_team',
    }),
  });
}
