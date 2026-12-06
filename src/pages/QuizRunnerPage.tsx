import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Clock,
  CloudCheck,
  Eraser,
  Flag,
  LayoutGrid,
  Maximize2,
  PauseCircle,
  Send,
  ShieldAlert,
} from 'lucide-react';
import { useRound2Auth } from '../context/round2AuthStore';
import {
  fetchTeamQuizState,
  Round2ApiError,
  saveTeamQuizProgress,
  startTeamQuiz,
  submitTeamQuiz,
} from '../lib/apiClient';
import type {
  OptionKey,
  ProctoringQueuedEvent,
  QuizAttemptPublic,
  QuizConfigPublic,
  QuizQuestionPublic,
} from '../types/round2';
import { QuizQuestionPalette } from '../components/team/QuizQuestionPalette';
import { QuizReviewModal } from '../components/team/QuizReviewModal';

function formatTimer(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const DRAFT_KEY_PREFIX = 'r2_standalone_draft:';

export function QuizRunnerPage() {
  const { loading: authLoading, team, signOut } = useRound2Auth();
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [config, setConfig] = useState<QuizConfigPublic | null>(null);
  const [attempt, setAttempt] = useState<QuizAttemptPublic | null>(null);
  const [questions, setQuestions] = useState<QuizQuestionPublic[]>([]);
  const [currentIdx, setCurrentIdx] = useState(0);

  const [answers, setAnswers] = useState<Record<string, OptionKey>>({});
  const [markedForReview, setMarkedForReview] = useState<string[]>([]);
  const [skippedQuestions, setSkippedQuestions] = useState<string[]>([]);
  const [tabSwitchCount, setTabSwitchCount] = useState(0);
  const [fullscreenExitCount, setFullscreenExitCount] = useState(0);

  const [saving, setSaving] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [mobilePaletteOpen, setMobilePaletteOpen] = useState(false);

  const [skewMs, setSkewMs] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [extensionNotice, setExtensionNotice] = useState<string | null>(null);

  const saveSeqRef = useRef(0);
  const eventQueueRef = useRef<ProctoringQueuedEvent[]>([]);
  const dirtyRef = useRef(false);
  const changedIdsRef = useRef<Set<string>>(new Set());
  const prevExtendedSecRef = useRef<number | null>(null);
  const autoSubmitTriggeredRef = useRef(false);
  const submittingRef = useRef(false);

  const stateLatestRef = useRef({
    answers,
    markedForReview,
    skippedQuestions,
    tabSwitchCount,
    fullscreenExitCount,
    attemptId: attempt?.id || '',
    eventId: team?.eventId || 'evt-hackbiet',
  });
  useEffect(() => {
    stateLatestRef.current = {
      answers,
      markedForReview,
      skippedQuestions,
      tabSwitchCount,
      fullscreenExitCount,
      attemptId: attempt?.id || '',
      eventId: team?.eventId || 'evt-hackbiet',
    };
  }, [answers, markedForReview, skippedQuestions, tabSwitchCount, fullscreenExitCount, attempt, team]);

  // Initial hydrate (or resume on refresh)
  const hydrate = useCallback(async () => {
    if (!team) return;
    try {
      let state = await fetchTeamQuizState(team.eventId, { light: false });
      const srvMs = Date.parse(state.serverNow);
      if (Number.isFinite(srvMs)) {
        setSkewMs(srvMs - Date.now());
      }

      if (!state.attempt && state.config.state === 'live') {
        const started = await startTeamQuiz(team.eventId);
        state = {
          serverNow: started.serverNow,
          config: started.config || state.config,
          ticket: state.ticket,
          attempt: started.attempt,
          questions: started.questions,
        };
      }

      if (!state.attempt) {
        navigate('/lobby', { replace: true });
        return;
      }

      if (state.attempt.status === 'submitted' || state.attempt.status === 'auto_submitted') {
        localStorage.removeItem(`${DRAFT_KEY_PREFIX}${state.attempt.id}`);
        navigate('/submitted', { replace: true, state: { attempt: state.attempt } });
        return;
      }

      const effectiveNowMs = Number.isFinite(srvMs) ? srvMs : Date.now();
      const attemptDeadlineMs = Date.parse(state.attempt.deadlineAt);
      const graceMs = Math.max(0, Number(state.config.graceSeconds ?? 15)) * 1000;
      if (
        state.attempt.status === 'in_progress' &&
        state.config.state !== 'paused' &&
        Number.isFinite(attemptDeadlineMs) &&
        effectiveNowMs > attemptDeadlineMs + graceMs
      ) {
        await startTeamQuiz(team.eventId);
      }

      // Check local draft recovery buffer ONLY if server saveSeq matches older crash
      let mergedAnswers = { ...(state.attempt.answers || {}) };
      try {
        const rawDraft = localStorage.getItem(`${DRAFT_KEY_PREFIX}${state.attempt.id}`);
        if (rawDraft) {
          const parsed = JSON.parse(rawDraft) as {
            saveSeq?: number;
            answers?: Record<string, OptionKey>;
          };
          if (
            parsed.answers &&
            (parsed.saveSeq || 0) >= (state.attempt.lastSaveSeq || 0) &&
            Object.keys(parsed.answers).length > Object.keys(mergedAnswers).length
          ) {
            mergedAnswers = { ...mergedAnswers, ...parsed.answers };
            dirtyRef.current = true;
          }
        }
      } catch {
        // Ignore corrupt local buffer
      }

      saveSeqRef.current = state.attempt.lastSaveSeq || 0;
      prevExtendedSecRef.current = Number(
        state.config.extendedSeconds ?? (state.config.extraMinutes || 0) * 60
      );
      setConfig(state.config);
      setAttempt(state.attempt);
      setQuestions(state.questions || []);
      setAnswers(mergedAnswers);
      setMarkedForReview(state.attempt.markedForReview || []);
      setSkippedQuestions(state.attempt.skippedQuestions || []);
      setTabSwitchCount(state.attempt.tabSwitchCount || 0);
      setFullscreenExitCount(state.attempt.fullscreenExitCount || 0);
      setLastSyncedAt(state.attempt.lastSavedAt || null);
      setLoadError(null);
    } catch (err) {
      if (err instanceof Round2ApiError && err.status === 401) {
        await signOut('team');
        return;
      }
      if (
        err instanceof Round2ApiError &&
        (err.code === 'ALREADY_SUBMITTED' || err.code === 'ATTEMPT_EXPIRED')
      ) {
        navigate('/submitted', { replace: true });
        return;
      }
      setLoadError(err instanceof Error ? err.message : 'Unable to load quiz runner.');
    } finally {
      setLoading(false);
    }
  }, [team, navigate, signOut]);

  useEffect(() => {
    if (!team) return;
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      await hydrate();
    });
    return () => {
      cancelled = true;
    };
  }, [team, hydrate]);

  const flushSave = useCallback(async () => {
    const cur = stateLatestRef.current;
    if (!cur.attemptId || !dirtyRef.current) return;
    saveSeqRef.current += 1;
    const seq = saveSeqRef.current;
    const queued = eventQueueRef.current.splice(0, 20);
    const snapshotIds = Array.from(changedIdsRef.current);
    const deltaAnswers: Record<string, OptionKey | ''> = {};
    for (const qId of snapshotIds) {
      deltaAnswers[qId] = cur.answers[qId] || '';
    }
    setSaving(true);
    try {
      const res = await saveTeamQuizProgress({
        eventId: cur.eventId,
        attemptId: cur.attemptId,
        answers: deltaAnswers,
        skippedQuestions: cur.skippedQuestions,
        markedForReview: cur.markedForReview,
        tabSwitchCount: cur.tabSwitchCount,
        fullscreenExitCount: cur.fullscreenExitCount,
        saveSeq: seq,
        deltaMode: true,
        events: queued,
      });
      for (const qId of snapshotIds) {
        if ((stateLatestRef.current.answers[qId] || '') === deltaAnswers[qId]) {
          changedIdsRef.current.delete(qId);
        }
      }
      dirtyRef.current = changedIdsRef.current.size > 0;
      setSyncError(null);
      setLastSyncedAt(res.lastSavedAt);
      setConfig((prev) => (prev ? { ...prev, state: res.state } : prev));
    } catch (err) {
      if (queued.length > 0) {
        eventQueueRef.current.unshift(...queued);
      }
      if (err instanceof Round2ApiError && (err.code === 'ALREADY_SUBMITTED' || err.code === 'QUIZ_ENDED')) {
        localStorage.removeItem(`${DRAFT_KEY_PREFIX}${cur.attemptId}`);
        let latestAttempt: QuizAttemptPublic | null = null;
        try {
          const latestState = await fetchTeamQuizState(cur.eventId, { light: true });
          latestAttempt = latestState.attempt;
        } catch {
          // Best-effort refresh; proceed straight to receipt
        }
        navigate('/submitted', {
          replace: true,
          state: {
            attempt: latestAttempt,
            endedByAdmin: err.code === 'QUIZ_ENDED',
          },
        });
        return;
      }
      if (err instanceof Round2ApiError && err.code === 'QUIZ_PAUSED') {
        setConfig((prev) => (prev ? { ...prev, state: 'paused' } : prev));
        return;
      }
      setSyncError(err instanceof Error ? err.message : 'Autosave temporarily interrupted.');
    } finally {
      setSaving(false);
    }
  }, [navigate]);

  // Debounced autosave when answers/flags change
  useEffect(() => {
    if (!attempt?.id || !dirtyRef.current || config?.state === 'paused') return;
    try {
      localStorage.setItem(
        `${DRAFT_KEY_PREFIX}${attempt.id}`,
        JSON.stringify({ saveSeq: saveSeqRef.current, answers })
      );
    } catch {
      // Ignore quota
    }
    const timer = setTimeout(() => {
      void flushSave();
    }, 900);
    return () => clearTimeout(timer);
  }, [answers, markedForReview, skippedQuestions, attempt?.id, config?.state, flushSave]);

  // Automatically flush locally preserved answers once connectivity resumes
  useEffect(() => {
    const handleOnline = () => {
      if (dirtyRef.current && config?.state === 'live') {
        void flushSave();
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [config?.state, flushSave]);

  // Jittered light poll (~9–11.5s) to detect Admin pause/resume/extend/end_quiz (single-flight guarded)
  const pollInFlightRef = useRef(false);
  const pollCooldownUntilRef = useRef(0);
  const teamIdForPoll = team?.ticketId || null;
  const teamEventForPoll = team?.eventId || null;
  const attemptIdForPoll = attempt?.id || null;
  useEffect(() => {
    if (!teamIdForPoll || !teamEventForPoll || !attemptIdForPoll) return;
    let active = true;
    let timerId: number | null = null;

    const scheduleNext = (baseMs = 9_000) => {
      if (!active) return;
      const jitter = Math.floor(Math.random() * 2_500);
      timerId = window.setTimeout(() => {
        void runPoll();
      }, baseMs + jitter);
    };

    const runPoll = async () => {
      if (!active) return;
      if (document.hidden || pollInFlightRef.current || Date.now() < pollCooldownUntilRef.current) {
        scheduleNext();
        return;
      }
      pollInFlightRef.current = true;
      try {
        const res = await fetchTeamQuizState(teamEventForPoll, { light: true });
        if (!active) return;
        const srvMs = Date.parse(res.serverNow);
        if (Number.isFinite(srvMs)) setSkewMs(srvMs - Date.now());

        const nextExtSec = Number(
          res.config?.extendedSeconds ?? (res.config?.extraMinutes || 0) * 60
        );
        if (prevExtendedSecRef.current !== null && nextExtSec > prevExtendedSecRef.current) {
          const addedMins = Math.max(1, Math.round((nextExtSec - prevExtendedSecRef.current) / 60));
          setExtensionNotice(`Quiz time has been extended by ${addedMins} minute${addedMins === 1 ? '' : 's'}.`);
        }
        prevExtendedSecRef.current = nextExtSec;

        setConfig(res.config);
        if (res.attempt) {
          setAttempt(res.attempt);
          if (
            res.attempt.status === 'submitted' ||
            res.attempt.status === 'auto_submitted' ||
            res.config?.state === 'ended'
          ) {
            localStorage.removeItem(`${DRAFT_KEY_PREFIX}${res.attempt.id}`);
            navigate('/submitted', {
              replace: true,
              state: {
                attempt: res.attempt,
                endedByAdmin: res.config?.state === 'ended',
              },
            });
            return;
          }
          if (res.attempt.lastSaveSeq > saveSeqRef.current) {
            saveSeqRef.current = res.attempt.lastSaveSeq;
            setLastSyncedAt(res.attempt.lastSavedAt || null);
            if (!dirtyRef.current) {
              setAnswers(res.attempt.answers || {});
              setMarkedForReview(res.attempt.markedForReview || []);
              setSkippedQuestions(res.attempt.skippedQuestions || []);
            }
          }
        } else if (res.config?.state === 'ended') {
          navigate('/submitted', {
            replace: true,
            state: { endedByAdmin: true },
          });
          return;
        }
      } catch (err) {
        if (err instanceof Round2ApiError && err.status === 429) {
          const waitSec = err.retryAfter || 15;
          pollCooldownUntilRef.current = Date.now() + waitSec * 1000;
        }
      } finally {
        pollInFlightRef.current = false;
        scheduleNext();
      }
    };

    scheduleNext();
    return () => {
      active = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [teamIdForPoll, teamEventForPoll, attemptIdForPoll, navigate]);

  // Proctoring visibility + fullscreen tracking
  useEffect(() => {
    if (!attempt || attempt.status !== 'in_progress') return;
    const handleVisibility = () => {
      if (document.hidden && config?.state === 'live') {
        setTabSwitchCount((c) => c + 1);
        eventQueueRef.current.push({
          type: 'tab_switch',
          at: new Date().toISOString(),
        });
        dirtyRef.current = true;
      }
    };
    const handleFullscreen = () => {
      if (!document.fullscreenElement && config?.state === 'live') {
        setFullscreenExitCount((c) => c + 1);
        eventQueueRef.current.push({
          type: 'fullscreen_exit',
          at: new Date().toISOString(),
        });
        dirtyRef.current = true;
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    document.addEventListener('fullscreenchange', handleFullscreen);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      document.removeEventListener('fullscreenchange', handleFullscreen);
    };
  }, [attempt, config?.state]);

  // 1s live timer tick
  useEffect(() => {
    if (!attempt || attempt.status !== 'in_progress' || config?.state === 'paused') return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [attempt, config?.state]);

  const handleFinalSubmit = useCallback(
    async (isAuto = false) => {
      if (submittingRef.current) return;
      if (dirtyRef.current) {
        await flushSave();
      }
      const cur = stateLatestRef.current;
      if (!cur.attemptId || submittingRef.current) return;
      submittingRef.current = true;
      setSubmitting(true);
      setSyncError(null);
      try {
        const res = await submitTeamQuiz({
          eventId: cur.eventId,
          attemptId: cur.attemptId,
          answers: cur.answers,
          skippedQuestions: cur.skippedQuestions,
          markedForReview: cur.markedForReview,
          tabSwitchCount: cur.tabSwitchCount,
          fullscreenExitCount: cur.fullscreenExitCount,
          auto: isAuto,
        });
        localStorage.removeItem(`${DRAFT_KEY_PREFIX}${cur.attemptId}`);
        navigate('/submitted', {
          replace: true,
          state: { receipt: { status: res.status, submittedAt: res.submittedAt } },
        });
      } catch (err) {
        if (
          err instanceof Round2ApiError &&
          (err.code === 'ALREADY_SUBMITTED' || err.code === 'ATTEMPT_EXPIRED')
        ) {
          localStorage.removeItem(`${DRAFT_KEY_PREFIX}${cur.attemptId}`);
          navigate('/submitted', { replace: true });
          return;
        }
        if (
          err instanceof Round2ApiError &&
          (err.code === 'TIME_EXPIRED' || err.code === 'QUIZ_ENDED')
        ) {
          try {
            const latestState = await fetchTeamQuizState(cur.eventId, { light: true });
            if (
              latestState.attempt?.status === 'submitted' ||
              latestState.attempt?.status === 'auto_submitted'
            ) {
              localStorage.removeItem(`${DRAFT_KEY_PREFIX}${cur.attemptId}`);
              navigate('/submitted', {
                replace: true,
                state: { attempt: latestState.attempt },
              });
              return;
            }
            if (err.code === 'TIME_EXPIRED' && latestState.attempt?.status === 'in_progress') {
              await startTeamQuiz(cur.eventId);
            }
          } catch (syncErr) {
            if (
              syncErr instanceof Round2ApiError &&
              (syncErr.code === 'ATTEMPT_EXPIRED' || syncErr.code === 'ALREADY_SUBMITTED')
            ) {
              localStorage.removeItem(`${DRAFT_KEY_PREFIX}${cur.attemptId}`);
              navigate('/submitted', { replace: true });
              return;
            }
            // Preserve local answers cleanly on sync interruption
          }
        }
        setSyncError(
          err instanceof Error
            ? `${err.message} Your selected answers remain preserved locally — keep this tab open to retry.`
            : 'Submission interrupted by network failure. Your answers remain preserved locally; retry once reconnected.'
        );
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [navigate, flushSave]
  );

  const remainingSeconds = useMemo(() => {
    if (!attempt) return 0;
    if (config?.state === 'paused') return attempt.remainingSeconds;
    const targetIso = config?.endsAt || attempt.deadlineAt;
    const deadlineMs = Date.parse(targetIso);
    if (!Number.isFinite(deadlineMs)) return attempt.remainingSeconds;
    return Math.max(0, Math.floor((deadlineMs - (nowTick + skewMs)) / 1000));
  }, [attempt, config?.state, config?.endsAt, nowTick, skewMs]);

  // Auto-submit once server-synced remainingSeconds hits 0 during active quiz
  useEffect(() => {
    if (
      attempt?.status === 'in_progress' &&
      config?.state === 'live' &&
      remainingSeconds === 0 &&
      !autoSubmitTriggeredRef.current
    ) {
      autoSubmitTriggeredRef.current = true;
      void handleFinalSubmit(true);
    }
  }, [attempt?.status, config?.state, remainingSeconds, handleFinalSubmit]);

  if (!authLoading && !team) {
    return <Navigate to="/login" replace />;
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#060913] flex items-center justify-center p-6 text-sm text-slate-400">
        Loading your Round 2 question paper…
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-[#060913] flex items-center justify-center p-6">
        <div className="max-w-md rounded-2xl border border-red-500/40 bg-[#0B1120] p-6 text-center space-y-4">
          <AlertTriangle className="mx-auto h-8 w-8 text-red-400" />
          <p className="text-sm font-semibold text-red-200">{loadError}</p>
          <button
            type="button"
            onClick={() => navigate('/lobby')}
            className="rounded-xl bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950"
          >
            Back to Lobby
          </button>
        </div>
      </div>
    );
  }

  const currentQuestion = questions[currentIdx] || null;
  const isPaused = config?.state === 'paused';
  const isMarkedCurrent = currentQuestion ? markedForReview.includes(currentQuestion.id) : false;

  function selectOption(qId: string, optionKey: OptionKey) {
    if (isPaused) return;
    setAnswers((prev) => ({ ...prev, [qId]: optionKey }));
    setSkippedQuestions((prev) => prev.filter((id) => id !== qId));
    changedIdsRef.current.add(qId);
    dirtyRef.current = true;
  }

  function clearOption(qId: string) {
    if (isPaused) return;
    setAnswers((prev) => {
      const next = { ...prev };
      delete next[qId];
      return next;
    });
    changedIdsRef.current.add(qId);
    dirtyRef.current = true;
  }

  function toggleReview(qId: string) {
    if (isPaused) return;
    setMarkedForReview((prev) =>
      prev.includes(qId) ? prev.filter((id) => id !== qId) : [...prev, qId]
    );
    dirtyRef.current = true;
  }

  function requestFullscreen() {
    void document.documentElement.requestFullscreen?.().catch(() => {});
  }

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex flex-col">
      {/* FIXED RUNNER TOP BAR */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-[#0B1120]/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <span className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 font-mono text-xs font-bold text-sky-300">
              {team?.ticketCode}
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold text-slate-100">{team?.teamName}</p>
              <p className="flex items-center gap-1.5 text-[11px] text-slate-400">
                <CloudCheck className={`h-3.5 w-3.5 ${saving ? 'text-sky-400 animate-pulse' : 'text-emerald-400'}`} />
                {saving
                  ? 'Saving…'
                  : lastSyncedAt
                    ? `Saved ${new Date(lastSyncedAt).toLocaleTimeString()}`
                    : 'Autosave ready'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div
              className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-1.5 font-mono text-sm font-bold ${
                isPaused
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                  : remainingSeconds <= 60
                    ? 'border-red-500/60 bg-red-500/20 text-red-300 animate-pulse'
                    : remainingSeconds <= 300
                      ? 'border-amber-500/50 bg-amber-500/15 text-amber-300'
                      : 'border-slate-700 bg-slate-900 text-sky-300'
              }`}
            >
              <Clock className="h-4 w-4" />
              {isPaused ? 'PAUSED' : formatTimer(remainingSeconds)}
            </div>

            <button
              type="button"
              onClick={requestFullscreen}
              title="Enter fullscreen focus mode"
              className="hidden sm:inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 hover:border-slate-500"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setMobilePaletteOpen((prev) => !prev)}
              className="lg:hidden inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              Grid
            </button>

            <button
              type="button"
              disabled={isPaused || submitting}
              onClick={() => setReviewOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              Finish &amp; Submit
            </button>
          </div>
        </div>
      </header>

      {extensionNotice && (
        <div className="flex items-center justify-center gap-3 border-b border-emerald-500/40 bg-emerald-500/15 px-4 py-2.5 text-center text-xs font-semibold text-emerald-200">
          <span>{extensionNotice}</span>
          <button
            type="button"
            onClick={() => setExtensionNotice(null)}
            className="rounded border border-emerald-400/40 px-2 py-0.5 text-[11px] hover:bg-emerald-500/20"
          >
            Dismiss
          </button>
        </div>
      )}

      {syncError && (
        <div className="border-b border-red-500/40 bg-red-500/15 px-4 py-2 text-center text-xs text-red-200">
          {syncError}
        </div>
      )}

      {isPaused && (
        <div className="border-b border-amber-500/40 bg-amber-500/15 px-4 py-3 text-center text-xs font-semibold text-amber-200 flex items-center justify-center gap-2">
          <PauseCircle className="h-4 w-4 text-amber-300" />
          Quiz paused by administrator. Question editing and submissions are temporarily locked until resumed.
        </div>
      )}

      <div className="mx-auto w-full max-w-7xl flex-1 grid gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[1fr_290px]">
        {/* MAIN QUESTION CARD */}
        <section className="space-y-4">
          {mobilePaletteOpen && (
            <div className="lg:hidden">
              <QuizQuestionPalette
                questions={questions}
                currentIndex={currentIdx}
                answers={answers}
                markedForReview={markedForReview}
                skippedQuestions={skippedQuestions}
                onSelect={(idx) => {
                  setCurrentIdx(idx);
                  setMobilePaletteOpen(false);
                }}
              />
            </div>
          )}

          {currentQuestion ? (
            <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-6 sm:p-8 space-y-6 shadow-xl">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-4">
                <div className="flex items-center gap-2">
                  <span className="rounded-lg bg-sky-500/15 border border-sky-500/30 px-3 py-1 font-mono text-xs font-bold text-sky-300">
                    Question {currentQuestion.displayIndex} of {questions.length}
                  </span>
                  <span className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-300">
                    +{currentQuestion.marks} marks · {currentQuestion.difficulty}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={isPaused}
                  onClick={() => toggleReview(currentQuestion.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                    isMarkedCurrent
                      ? 'border-amber-400/60 bg-amber-500/20 text-amber-200'
                      : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-amber-400/50'
                  }`}
                >
                  <Flag className="h-3.5 w-3.5" />
                  {isMarkedCurrent ? 'Marked for Review' : 'Mark for Review'}
                </button>
              </div>

              <div className="space-y-4">
                <h2 className="text-base sm:text-lg font-medium leading-relaxed text-slate-100 whitespace-pre-wrap">
                  {currentQuestion.questionText}
                </h2>

                {currentQuestion.codeBlock && (
                  <pre className="overflow-x-auto rounded-xl border border-slate-700 bg-[#060913] p-4 font-mono text-xs leading-relaxed text-sky-200">
                    {currentQuestion.codeBlock}
                  </pre>
                )}
              </div>

              <div className="space-y-2.5">
                {currentQuestion.options.map((opt) => {
                  const selected = answers[currentQuestion.id] === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      disabled={isPaused}
                      onClick={() => selectOption(currentQuestion.id, opt.key)}
                      className={`flex w-full items-start gap-3.5 rounded-xl border p-4 text-left transition-all ${
                        selected
                          ? 'border-sky-400 bg-sky-500/15 text-slate-100 ring-1 ring-sky-400/40'
                          : 'border-slate-800 bg-[#060913] text-slate-300 hover:border-slate-600 hover:text-slate-100'
                      } disabled:cursor-not-allowed disabled:opacity-55`}
                    >
                      <span
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md font-mono text-xs font-bold ${
                          selected
                            ? 'bg-sky-400 text-slate-950'
                            : 'border border-slate-700 bg-slate-900 text-slate-400'
                        }`}
                      >
                        {opt.key}
                      </span>
                      <span className="text-sm leading-relaxed">{opt.text}</span>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-5">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={currentIdx === 0}
                    onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-40"
                  >
                    <ChevronLeft className="h-4 w-4" />
                    Previous
                  </button>
                  {answers[currentQuestion.id] && (
                    <button
                      type="button"
                      disabled={isPaused}
                      onClick={() => clearOption(currentQuestion.id)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2.5 text-xs text-slate-300 hover:border-red-400/50 hover:text-red-300"
                    >
                      <Eraser className="h-3.5 w-3.5" />
                      Clear
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {currentIdx < questions.length - 1 ? (
                    <button
                      type="button"
                      onClick={() => {
                        if (!answers[currentQuestion.id]) {
                          setSkippedQuestions((prev) =>
                            prev.includes(currentQuestion.id) ? prev : [...prev, currentQuestion.id]
                          );
                          dirtyRef.current = true;
                        }
                        setCurrentIdx((i) => Math.min(questions.length - 1, i + 1));
                      }}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-5 py-2.5 text-xs font-bold text-slate-950 hover:bg-sky-400"
                    >
                      Save &amp; Next
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isPaused}
                      onClick={() => setReviewOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-5 py-2.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
                    >
                      <Send className="h-3.5 w-3.5" />
                      Review &amp; Submit
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-12 text-center text-sm text-slate-400">
              No questions found in this attempt.
            </div>
          )}

          {(tabSwitchCount > 0 || fullscreenExitCount > 0) && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber-300" />
              Proctoring telemetry recorded: Tab Switches ({tabSwitchCount}), Fullscreen Exits (
              {fullscreenExitCount}).
            </div>
          )}
        </section>

        {/* DESKTOP SIDEBAR NAVIGATOR */}
        <aside className="hidden lg:block space-y-4">
          <QuizQuestionPalette
            questions={questions}
            currentIndex={currentIdx}
            answers={answers}
            markedForReview={markedForReview}
            skippedQuestions={skippedQuestions}
            onSelect={setCurrentIdx}
          />
        </aside>
      </div>

      <QuizReviewModal
        open={reviewOpen}
        questions={questions}
        answers={answers}
        markedForReview={markedForReview}
        submitting={submitting}
        onCancel={() => setReviewOpen(false)}
        onJumpToQuestion={(idx) => {
          setCurrentIdx(idx);
          setReviewOpen(false);
        }}
        onConfirmSubmit={() => void handleFinalSubmit(false)}
      />
    </div>
  );
}
