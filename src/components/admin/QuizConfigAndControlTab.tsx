import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  RotateCcw,
  Save,
  Settings,
  Sliders,
  Square,
  TimerReset,
  Users,
} from 'lucide-react';
import type {
  AdminControlAction,
  MonitorCounts,
  QuizAdminConfigRow,
  QuizSetSummary,
} from '../../types/round2';
import {
  assignAdminBatches,
  controlAdminQuiz,
  saveAdminQuizConfig,
} from '../../lib/apiClient';
import {
  ROUND2_MAX_DISPLAY_MARKS,
  convertRawTo50,
  formatEquivalentStep,
  formatScoreOutOf50,
} from '../../lib/scoring';
import { ConfirmActionModal, type ConfirmSeverity } from './ConfirmActionModal';

interface QuizConfigAndControlTabProps {
  eventId: string;
  config: QuizAdminConfigRow;
  sets: QuizSetSummary[];
  counts: MonitorCounts;
  syncedNow: number;
  onRefresh: () => Promise<void>;
  onBanner: (type: 'success' | 'error' | 'info', message: string) => void;
}

interface ConfigDraft {
  activeSetId: string;
  questionCount: number;
  durationMinutes: number;
  marksCorrect: number;
  marksWrong: number;
  minScore: number;
  graceSeconds: number;
  totalMarks: number;
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  batchEnabled: boolean;
  activeBatch: number;
  batchSize: number;
  leaderboardVisible: boolean;
}

function configToDraft(c: QuizAdminConfigRow): ConfigDraft {
  return {
    activeSetId: c.active_set_id || '',
    questionCount: c.question_count || 30,
    durationMinutes: c.duration_minutes || 30,
    marksCorrect: Number(c.marks_correct ?? 4),
    marksWrong: Number(c.marks_wrong ?? 1),
    minScore: Number(c.min_score ?? 0),
    graceSeconds: Number(c.grace_seconds ?? 15),
    totalMarks: Number(c.total_marks ?? 120),
    shuffleQuestions: Boolean(c.shuffle_questions),
    shuffleOptions: Boolean(c.shuffle_options),
    batchEnabled: Boolean(c.batch_enabled),
    activeBatch: Number(c.active_batch ?? 1),
    batchSize: Number(c.batch_size ?? 25),
    leaderboardVisible: Boolean(c.leaderboard_visible),
  };
}

const PRESET_COUNTS = [25, 30, 40] as const;
const PRESET_DURATIONS = [30, 45, 60] as const;

function formatCountdownSeconds(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function QuizConfigAndControlTab({
  eventId,
  config,
  sets,
  counts,
  syncedNow,
  onRefresh,
  onBanner,
}: QuizConfigAndControlTabProps) {
  const [draft, setDraft] = useState<ConfigDraft>(() => configToDraft(config));
  const [prevSig, setPrevSig] = useState(
    `${config.updated_at || ''}|${config.active_set_id || ''}|${config.state}`
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [extendMinutes, setExtendMinutes] = useState(5);
  const [assigningBatches, setAssigningBatches] = useState(false);

  const [pendingAction, setPendingAction] = useState<{
    action: AdminControlAction;
    title: string;
    description: string;
    details?: string[];
    confirmLabel: string;
    severity: ConfirmSeverity;
    payload?: Record<string, unknown>;
    saveBefore?: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const sig = `${config.updated_at || ''}|${config.active_set_id || ''}|${config.state}`;
  if (sig !== prevSig && !dirty) {
    setPrevSig(sig);
    setDraft(configToDraft(config));
  }

  function updateField<K extends keyof ConfigDraft>(key: K, value: ConfigDraft[K]) {
    setDirty(true);
    setDraft((prev) => {
      const next = { ...prev, [key]: value };
      if (key === 'questionCount' || key === 'marksCorrect') {
        const q = Math.max(1, Number(next.questionCount) || 1);
        const m = Math.max(0, Number(next.marksCorrect) || 0);
        next.totalMarks = Math.max(1, q * (m || 1));
      }
      return next;
    });
  }

  const activeSet = sets.find((s) => s.id === draft.activeSetId) || null;
  const requiredCount = Math.max(1, Number(draft.questionCount) || 1);
  const issues: string[] = [];
  if (!activeSet) {
    issues.push('No active question set is selected.');
  } else {
    if (activeSet.status !== 'approved') {
      issues.push(`Set "${activeSet.name}" is still "${activeSet.status}" and must be approved first.`);
    }
    if (activeSet.total_questions < requiredCount) {
      issues.push(
        `Set "${activeSet.name}" contains ${activeSet.total_questions} question(s), but ${requiredCount} are configured.`
      );
    }
  }
  const readyToActivate = issues.length === 0;
  const totalAttemptsRecorded = counts.inProgress + counts.submitted;
  const lockedStateForReady =
    ['live', 'paused', 'ended'].includes(config.state) || totalAttemptsRecorded > 0;
  const structureLocked = totalAttemptsRecorded > 0 || config.state === 'ended';

  async function saveConfig(silent = false): Promise<boolean> {
    setSaving(true);
    try {
      await saveAdminQuizConfig(eventId, {
        activeSetId: draft.activeSetId || null,
        questionCount: Math.max(1, Number(draft.questionCount) || 30),
        totalMarks: Math.max(1, Number(draft.totalMarks) || 30),
        durationMinutes: Math.max(1, Number(draft.durationMinutes) || 30),
        marksCorrect: Math.max(0, Number(draft.marksCorrect)),
        marksWrong: Math.max(0, Number(draft.marksWrong)),
        minScore: Number(draft.minScore) || 0,
        graceSeconds: Math.max(0, Number(draft.graceSeconds)),
        shuffleQuestions: false,
        shuffleOptions: false,
        batchEnabled: draft.batchEnabled,
        activeBatch: Math.max(1, Number(draft.activeBatch) || 1),
        batchSize: Math.max(1, Number(draft.batchSize) || 25),
        leaderboardVisible: draft.leaderboardVisible,
      });
      setDirty(false);
      if (!silent) onBanner('success', 'Round 2 quiz configuration saved.');
      await onRefresh();
      return true;
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to save configuration.');
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function runConfirmedControl() {
    if (!pendingAction) return;
    setBusy(true);
    try {
      if (pendingAction.saveBefore && dirty) {
        const ok = await saveConfig(true);
        if (!ok) {
          setBusy(false);
          return;
        }
      }
      const res = await controlAdminQuiz(eventId, pendingAction.action, pendingAction.payload || {});
      if (pendingAction.action === 'end_quiz') {
        const autoCnt = Number(res.autoSubmittedCount ?? 0);
        onBanner(
          'success',
          `Quiz ended. Automatically submitted ${autoCnt} in-progress team attempt(s).`
        );
      } else if (pendingAction.action === 'start_now') {
        onBanner(
          'success',
          res.restarted
            ? 'New Round 2 window is now RUNNING. Unattempted verified teams can join; previously completed attempts remain locked.'
            : 'Quiz is now RUNNING. Teams waiting in the lobby can immediately begin their attempts.'
        );
      } else {
        onBanner('success', `Executed "${pendingAction.action.replace('_', ' ')}".`);
      }
      setPendingAction(null);
      await onRefresh();
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Control action failed.');
    } finally {
      setBusy(false);
    }
  }

  function requestExtend(mins: number) {
    const cleanMins = Math.max(1, Math.min(180, Math.round(mins)));
    const curEndMs = config.ends_at ? Date.parse(config.ends_at) : NaN;
    const prevDeadlineText = Number.isFinite(curEndMs)
      ? new Date(curEndMs).toLocaleTimeString()
      : 'Not started yet';
    const nextDeadlineText = Number.isFinite(curEndMs)
      ? new Date(curEndMs + cleanMins * 60_000).toLocaleTimeString()
      : `+${cleanMins}m added to base duration`;

    setPendingAction({
      action: 'extend_time',
      title: `Extend Quiz Time by +${cleanMins} Min?`,
      description: `Atomically shifts the centralized official deadline for all ${counts.inProgress} active team(s) without restarting or resetting clocks.`,
      details: [
        `Current Official Deadline: ${prevDeadlineText}`,
        `New Official Deadline: ${nextDeadlineText}`,
      ],
      confirmLabel: `Extend +${cleanMins}m`,
      severity: 'warning',
      payload: {
        extraMinutes: cleanMins,
        expectedEndsAt: config.ends_at || null,
      },
    });
  }

  const adminPhaseLabel =
    config.state === 'live'
      ? 'RUNNING'
      : config.state === 'paused'
        ? 'PAUSED'
        : config.state === 'ended'
          ? 'ENDED'
          : 'NOT STARTED';

  const adminPhaseBadgeCls =
    config.state === 'live'
      ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
      : config.state === 'paused'
        ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
        : config.state === 'ended'
          ? 'border-red-500/45 bg-red-500/15 text-red-300'
          : 'border-sky-500/40 bg-sky-500/15 text-sky-300';

  const manualSubmittedCount = counts.manualSubmitted ?? counts.submitted;
  const autoSubmittedCount = counts.autoSubmitted ?? 0;
  const totalExtendedSeconds = Number(
    config.extended_seconds ?? (config.extra_minutes || 0) * 60
  );
  const totalExtendedMinutes = Math.round(totalExtendedSeconds / 60);
  const endsAtMs = config.ends_at ? Date.parse(config.ends_at) : NaN;
  const remainingSec =
    config.state === 'live' && Number.isFinite(endsAtMs)
      ? Math.max(0, Math.floor((endsAtMs - syncedNow) / 1000))
      : null;

  return (
    <div className="space-y-6">
      {/* LIVE QUIZ CONTROLS */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Sliders className="h-4 w-4 text-sky-400" />
              Manual Quiz Start &amp; End Controls
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Start or end Round 2 manually at any time — enforced atomically on the backend &amp; PostgreSQL.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-slate-700 bg-[#060913] px-3 py-1 font-mono text-[11px] text-slate-300">
              In Progress: <strong className="text-sky-300">{counts.inProgress}</strong> · Submitted:{' '}
              <strong className="text-emerald-300">{manualSubmittedCount}</strong> · Auto-Submitted:{' '}
              <strong className="text-amber-300">{autoSubmittedCount}</strong>
            </span>
            <span
              className={`rounded-full border px-3 py-1 font-mono text-xs font-bold uppercase ${adminPhaseBadgeCls}`}
            >
              {adminPhaseLabel}
            </span>
          </div>
        </div>

        {config.state === 'ended' && (
          <div className="space-y-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3.5 text-xs text-red-200">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span>
                <strong>Quiz Ended:</strong> Round 2 was finalized
                {config.ended_at ? ` at ${new Date(config.ended_at).toLocaleString()}` : ''}. All active attempts were automatically submitted and existing attempts/scores are permanently locked. You can click <strong>Restart Quiz</strong> to open a fresh timer window for verified teams that have not attempted yet (use a separate event ID for demo dry-runs).
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <div className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">Registered</p>
                <p className="font-mono text-sm font-bold text-slate-100">{counts.totalConfirmed}</p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">Started</p>
                <p className="font-mono text-sm font-bold text-slate-100">{totalAttemptsRecorded}</p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">Manual Submits</p>
                <p className="font-mono text-sm font-bold text-emerald-300">{manualSubmittedCount}</p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">Auto-Submitted</p>
                <p className="font-mono text-sm font-bold text-amber-300">{autoSubmittedCount}</p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">Finalized</p>
                <p className="font-mono text-sm font-bold text-sky-300">{counts.submitted}</p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">Failed / Pending</p>
                <p className={`font-mono text-sm font-bold ${counts.inProgress > 0 ? 'text-red-400' : 'text-emerald-300'}`}>
                  {counts.inProgress}
                </p>
              </div>
            </div>
          </div>
        )}

        {(config.state === 'live' || config.state === 'paused') && (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 rounded-xl border border-emerald-500/30 bg-[#060913] p-3.5 text-xs">
            <div>
              <p className="text-[10px] uppercase tracking-wider text-slate-400">Official Start</p>
              <p className="mt-0.5 font-mono font-semibold text-slate-200">
                {config.started_at ? new Date(config.started_at).toLocaleTimeString() : '—'}
              </p>
            </div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-slate-400">Official Deadline</p>
              <p className="mt-0.5 font-mono font-semibold text-sky-300">
                {config.ends_at ? new Date(config.ends_at).toLocaleTimeString() : '—'}
              </p>
            </div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-slate-400">Central Remaining</p>
              <p className="mt-0.5 font-mono text-base font-bold text-emerald-300">
                {remainingSec !== null ? formatCountdownSeconds(remainingSec) : config.state === 'paused' ? 'PAUSED' : '—'}
              </p>
            </div>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-slate-400">Total Extended</p>
              <p className="mt-0.5 font-mono font-semibold text-amber-300">
                {totalExtendedSeconds > 0 ? `+${totalExtendedMinutes}m (${totalExtendedSeconds}s)` : '0m'}
              </p>
            </div>
          </div>
        )}

        {readyToActivate ? (
          <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs text-emerald-200">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            <span>
              <strong>Readiness Verified:</strong> Set "{activeSet?.name}" has {activeSet?.total_questions}{' '}
              approved questions for a {draft.questionCount}-question attempt.
            </span>
          </div>
        ) : (
          <div className="flex items-start gap-2.5 rounded-xl border border-red-500/45 bg-red-500/10 p-3 text-xs text-red-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div className="space-y-1">
              <p className="font-bold">Quiz Activation Blocked:</p>
              {issues.map((i) => (
                <p key={i}>• {i}</p>
              ))}
            </div>
          </div>
        )}

        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
          <button
            type="button"
            disabled={!readyToActivate || lockedStateForReady || counts.inProgress > 0}
            onClick={() =>
              setPendingAction({
                action: 'set_ready',
                title: 'Mark Quiz Ready?',
                description: 'Opens pre-start lobby for verified teams without allowing attempt start yet.',
                details: [`Active Set: ${activeSet?.name}`, `Questions: ${draft.questionCount}`],
                confirmLabel: 'Mark Ready',
                severity: 'default',
                saveBefore: true,
              })
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2.5 text-xs font-bold text-sky-300 hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CheckCircle2 className="h-4 w-4" />
            Mark Ready
          </button>

          <button
            type="button"
            disabled={!readyToActivate || ['live', 'paused'].includes(config.state) || counts.inProgress > 0}
            onClick={() =>
              setPendingAction({
                action: 'start_now',
                title:
                  config.state === 'ended'
                    ? 'Restart Quiz Window (New Admin Run)?'
                    : 'Start Round 2 Quiz Now?',
                description:
                  config.state === 'ended'
                    ? 'Opens a fresh central timer window for verified teams that have NOT attempted yet. Existing team attempts and scores remain permanently preserved and locked.'
                    : 'Immediately opens the quiz window so logged-in teams can start attempts.',
                details: [
                  `Event: ${eventId} · Questions: ${draft.questionCount} · Duration: ${draft.durationMinutes}m`,
                  `Scoring: +${draft.marksCorrect} / -${draft.marksWrong} raw (Max ${ROUND2_MAX_DISPLAY_MARKS}.00 · Min ${formatScoreOutOf50(convertRawTo50(draft.minScore, Math.max(1, draft.totalMarks)))} / ${ROUND2_MAX_DISPLAY_MARKS})`,
                  ...(config.state === 'ended'
                    ? ['Demo safeguard: Use a separate event ID for dry-runs so production team attempts stay untouched.']
                    : []),
                ],
                confirmLabel: config.state === 'ended' ? 'Restart Quiz Window' : 'Start Quiz Now',
                severity: 'warning',
                saveBefore: true,
              })
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-3 py-2.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Play className="h-4 w-4" />
            {config.state === 'ended' ? 'Restart Quiz' : 'Start Quiz'}
          </button>

          <button
            type="button"
            disabled={config.state !== 'live'}
            onClick={() =>
              setPendingAction({
                action: 'pause',
                title: 'Pause Live Quiz?',
                description: `Freezes timers and blocks submissions across all ${counts.inProgress} active attempt(s).`,
                confirmLabel: 'Pause Quiz',
                severity: 'warning',
              })
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-500/45 bg-amber-500/15 px-3 py-2.5 text-xs font-bold text-amber-300 hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Pause className="h-4 w-4" />
            Pause Quiz
          </button>

          <button
            type="button"
            disabled={config.state !== 'paused'}
            onClick={() =>
              setPendingAction({
                action: 'resume',
                title: 'Resume Paused Quiz?',
                description: 'Re-opens quiz and shifts deadlines forward by elapsed pause duration.',
                confirmLabel: 'Resume Quiz',
                severity: 'default',
              })
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-500/45 bg-emerald-500/15 px-3 py-2.5 text-xs font-bold text-emerald-300 hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw className="h-4 w-4" />
            Resume Quiz
          </button>

          <button
            type="button"
            disabled={!['live', 'paused'].includes(config.state)}
            onClick={() =>
              setPendingAction({
                action: 'end_quiz',
                title: 'End Quiz & Auto-Submit Active Attempts?',
                description: 'Closes the quiz window permanently and scores every in-progress team on PostgreSQL.',
                details: [`${counts.inProgress} in-progress attempt(s) will be auto-submitted.`],
                confirmLabel: 'End Quiz Now',
                severity: 'danger',
              })
            }
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-red-600 px-3 py-2.5 text-xs font-bold text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Square className="h-4 w-4" />
            End Quiz
          </button>
        </div>

        <div className="grid gap-4 border-t border-slate-800 pt-4 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-800 bg-[#060913] p-3.5 space-y-2">
            <label className="text-[11px] font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <TimerReset className="h-3.5 w-3.5 text-sky-400" />
              Extend Time
            </label>
            <div className="flex flex-wrap items-center gap-1.5">
              {[5, 10, 15].map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={config.state === 'ended'}
                  onClick={() => requestExtend(m)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono text-xs font-semibold text-sky-300 hover:border-sky-400 disabled:opacity-40"
                >
                  +{m}m
                </button>
              ))}
              <input
                type="number"
                min={1}
                max={180}
                value={extendMinutes}
                onChange={(e) => setExtendMinutes(Number(e.target.value) || 1)}
                className="w-16 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100"
              />
              <button
                type="button"
                disabled={config.state === 'ended'}
                onClick={() => requestExtend(extendMinutes)}
                className="rounded-lg bg-sky-500 px-2.5 py-1 text-xs font-bold text-slate-950 hover:bg-sky-400 disabled:opacity-40"
              >
                Add
              </button>
            </div>
            <p className="text-[11px] text-slate-400">
              Total extended time: +{totalExtendedMinutes}m ({totalExtendedSeconds}s)
              {config.ends_at ? ` · Deadline: ${new Date(config.ends_at).toLocaleTimeString()}` : ''}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800 bg-[#060913] p-3.5 flex flex-col justify-between">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <Clock className="h-3.5 w-3.5 text-slate-400" />
                Return to Draft
              </p>
              <p className="mt-1 text-[11px] text-slate-400">
                Allowed only before any team attempt exists or quiz ends.
              </p>
            </div>
            <button
              type="button"
              disabled={config.state === 'draft' || structureLocked}
              onClick={() =>
                setPendingAction({
                  action: 'set_draft',
                  title: 'Return Quiz to Draft?',
                  description: 'Clears ready lobby status back to setup mode.',
                  confirmLabel: 'Move to Draft',
                  severity: 'warning',
                })
              }
              className="mt-2 self-start rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-300 hover:border-slate-500 disabled:opacity-40"
            >
              Move to Draft
            </button>
          </div>
        </div>
      </div>

      {/* CONFIGURATION SETTINGS */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Settings className="h-4 w-4 text-sky-400" />
              Quiz Parameters, Question Count &amp; Scoring
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              Select 30, 40, or a custom question count and configure scoring rules.
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => void saveConfig(false)}
            className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold transition-colors ${
              dirty ? 'bg-amber-400 text-slate-950 hover:bg-amber-300' : 'bg-sky-500 text-slate-950 hover:bg-sky-400'
            } disabled:opacity-50`}
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? 'Saving…' : dirty ? 'Save Unsaved Changes' : 'Save Configuration'}
          </button>
        </div>

        {structureLocked && (
          <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>
              <strong>Single-Attempt Integrity Lock:</strong> Active question set, question count,
              base duration, and scoring rules are locked once team attempts begin or
              conclude ({totalAttemptsRecorded} recorded attempt(s)). Extend Time, leaderboard visibility, and
              batch routing remain configurable.
            </span>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-2.5">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-300">
              Question Count (30 / 40 / Custom)
            </label>
            <div className="flex flex-wrap items-center gap-2">
              {PRESET_COUNTS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={structureLocked}
                  onClick={() => updateField('questionCount', preset)}
                  className={`rounded-xl border px-3.5 py-2 font-mono text-xs font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    draft.questionCount === preset
                      ? 'border-sky-400 bg-sky-500 text-slate-950'
                      : 'border-slate-700 bg-slate-900 text-slate-200 hover:border-slate-500'
                  }`}
                >
                  {preset} Questions
                </button>
              ))}
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-slate-400">Custom:</span>
                <input
                  type="number"
                  min={1}
                  max={500}
                  disabled={structureLocked}
                  value={draft.questionCount}
                  onChange={(e) =>
                    updateField('questionCount', Math.max(1, Number(e.target.value) || 1))
                  }
                  aria-label="Custom question count"
                  className="w-20 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs font-bold text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-2.5">
            <label
              htmlFor="standalone-active-set"
              className="block text-[11px] font-bold uppercase tracking-wider text-slate-300"
            >
              Active Approved Question Set
            </label>
            <select
              id="standalone-active-set"
              disabled={structureLocked}
              value={draft.activeSetId}
              onChange={(e) => updateField('activeSetId', e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-sky-400 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
            >
              <option value="">-- Select Question Set --</option>
              {sets.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.total_questions} Qs · {s.status.toUpperCase()})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div>
            <label className="mb-1 block text-[11px] text-slate-400">Duration (30m / 45m / 60m / Custom)</label>
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              {PRESET_DURATIONS.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  disabled={structureLocked}
                  onClick={() => updateField('durationMinutes', mins)}
                  className={`rounded-lg border px-2 py-0.5 font-mono text-[11px] font-bold transition-colors disabled:opacity-50 ${
                    draft.durationMinutes === mins
                      ? 'border-sky-400 bg-sky-500 text-slate-950'
                      : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                  }`}
                >
                  {mins}m
                </button>
              ))}
            </div>
            <input
              type="number"
              min={1}
              disabled={structureLocked}
              value={draft.durationMinutes}
              onChange={(e) => updateField('durationMinutes', Math.max(1, Number(e.target.value) || 1))}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-slate-400">Positive Marks (+)</label>
            <input
              type="number"
              step="0.5"
              min={0}
              disabled={structureLocked}
              value={draft.marksCorrect}
              onChange={(e) => updateField('marksCorrect', Math.max(0, Number(e.target.value)))}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-slate-400">Negative Marks (-)</label>
            <input
              type="number"
              step="0.25"
              min={0}
              disabled={structureLocked}
              value={draft.marksWrong}
              onChange={(e) => updateField('marksWrong', Math.max(0, Number(e.target.value)))}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-slate-400">Qualifying Floor (Raw)</label>
            <input
              type="number"
              step="0.5"
              disabled={config.state === 'ended'}
              value={draft.minScore}
              onChange={(e) => updateField('minScore', Number(e.target.value) || 0)}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <p className="mt-1 text-[10px] text-slate-500">
              → {formatScoreOutOf50(convertRawTo50(draft.minScore, Math.max(1, draft.totalMarks)))} /{' '}
              {ROUND2_MAX_DISPLAY_MARKS}
            </p>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-slate-400">Raw Total Marks</label>
            <input
              type="number"
              min={1}
              disabled={structureLocked}
              value={draft.totalMarks}
              onChange={(e) => updateField('totalMarks', Math.max(1, Number(e.target.value) || 1))}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            />
            <p className="mt-1 text-[10px] text-sky-400/90">
              Displayed: {ROUND2_MAX_DISPLAY_MARKS}.00 ({formatEquivalentStep(draft.marksCorrect, Math.max(1, draft.totalMarks), true)} /{' '}
              {draft.marksWrong > 0 ? formatEquivalentStep(-draft.marksWrong, Math.max(1, draft.totalMarks), true) : '0'})
            </p>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-slate-400">Grace Sec</label>
            <input
              type="number"
              min={0}
              disabled={config.state === 'ended'}
              value={draft.graceSeconds}
              onChange={(e) => updateField('graceSeconds', Math.max(0, Number(e.target.value)))}
              className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
            />
          </div>
        </div>

        <div className="grid gap-4 border-t border-slate-800 pt-4 lg:grid-cols-2">
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-200">
            <span className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-[11px] font-semibold text-emerald-200">
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              Common Question Paper · Fixed Question &amp; A–D Order (Identical for all teams)
            </span>
            <label className="inline-flex items-center gap-2">
              <input
                type="checkbox"
                checked={draft.leaderboardVisible}
                onChange={(e) => updateField('leaderboardVisible', e.target.checked)}
                className="h-4 w-4 accent-emerald-400"
              />
              Public `/results` Visible
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-800 bg-[#060913] px-3.5 py-2.5 text-xs">
            <label className="inline-flex items-center gap-2 text-slate-200">
              <input
                type="checkbox"
                checked={draft.batchEnabled}
                onChange={(e) => updateField('batchEnabled', e.target.checked)}
                className="h-4 w-4 accent-sky-500"
              />
              Batch Mode
            </label>
            <label className="text-[11px] text-slate-400">
              Active Batch:{' '}
              <input
                type="number"
                min={1}
                value={draft.activeBatch}
                onChange={(e) => updateField('activeBatch', Math.max(1, Number(e.target.value) || 1))}
                className="ml-1 w-14 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
              />
            </label>
            <label className="text-[11px] text-slate-400">
              Size:{' '}
              <input
                type="number"
                min={1}
                value={draft.batchSize}
                onChange={(e) => updateField('batchSize', Math.max(1, Number(e.target.value) || 25))}
                className="ml-1 w-14 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
              />
            </label>
            <button
              type="button"
              disabled={assigningBatches}
              onClick={() => {
                setAssigningBatches(true);
                void assignAdminBatches(eventId, { batchSize: draft.batchSize })
                  .then((r) => {
                    onBanner('success', `Assigned ${r.assignedCount ?? 0} team(s) into batches.`);
                    return onRefresh();
                  })
                  .catch((err) => onBanner('error', err instanceof Error ? err.message : 'Batch error'))
                  .finally(() => setAssigningBatches(false));
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-sky-300 hover:border-sky-400"
            >
              <Users className="h-3 w-3" />
              {assigningBatches ? 'Assigning…' : 'Assign Batches'}
            </button>
          </div>
        </div>
      </div>

      <ConfirmActionModal
        open={pendingAction !== null}
        title={pendingAction?.title || ''}
        description={pendingAction?.description || ''}
        details={pendingAction?.details}
        confirmLabel={pendingAction?.confirmLabel || 'Confirm'}
        severity={pendingAction?.severity || 'default'}
        busy={busy}
        onCancel={() => setPendingAction(null)}
        onConfirm={runConfirmedControl}
      />
    </div>
  );
}
