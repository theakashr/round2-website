import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  AlertTriangle,
  Award,
  CheckCircle2,
  Clock,
  HelpCircle,
  Layers,
  Lock,
  LogOut,
  MinusCircle,
  PauseCircle,
  Play,
  PlusCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Timer,
  Trophy,
  Users,
  Wifi,
  WifiOff,
  XCircle,
} from 'lucide-react';
import { useRound2Auth } from '../context/round2AuthStore';
import {
  computeRateLimitBackoffMs,
  fetchTeamQuizState,
  Round2ApiError,
  startTeamQuiz,
} from '../lib/apiClient';
import { StartAssessmentModal } from '../components/team/StartAssessmentModal';
import {
  ROUND2_MAX_DISPLAY_MARKS,
  convertRawTo50,
  formatEquivalentStep,
  formatScoreOutOf50,
  resolveMaxRawMarks,
} from '../lib/scoring';
import type { Round2StateResponse } from '../types/round2';

type LobbyLifecycleStatus = 'draft' | 'ready' | 'live' | 'paused' | 'ended';

const POLL_INTERVAL_MS = 10_000;
const RETRY_ERROR_MS = 12_000;
const MAX_CONSECUTIVE_429 = 4;

function formatDurationClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatReadableTime(iso: string | null): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function TeamLobbyPage() {
  const { loading: authLoading, team, refreshSession, signOut } = useRound2Auth();
  const navigate = useNavigate();

  const [stateData, setStateData] = useState<Round2StateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [rateLimitNotice, setRateLimitNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  const [starting, setStarting] = useState(false);
  const [confirmModalOpen, setConfirmModalOpen] = useState(false);
  const [startModalError, setStartModalError] = useState<string | null>(null);

  const [skewMs, setSkewMs] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [extensionNotice, setExtensionNotice] = useState<string | null>(null);

  const eventId = team?.eventId || 'evt-hackbiet';

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const requestSeqRef = useRef(0);
  const startingRef = useRef(false);
  const consecutive429Ref = useRef(0);
  const cooldownUntilRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const hasLoadedOnceRef = useRef(false);
  const prevExtendedSecRef = useRef<number | null>(null);

  const clearScheduledPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const loadState = useCallback(
    async (opts: { manual?: boolean; bypassCooldown?: boolean } = {}): Promise<number> => {
      if (!team) return POLL_INTERVAL_MS;
      const now = Date.now();
      if (!opts.bypassCooldown && cooldownUntilRef.current > now) {
        return Math.max(2_000, cooldownUntilRef.current - now);
      }
      if (inFlightRef.current) {
        return POLL_INTERVAL_MS + Math.floor(Math.random() * 2_000);
      }

      inFlightRef.current = true;
      const seq = ++requestSeqRef.current;

      if (opts.manual || hasLoadedOnceRef.current) {
        setSyncing(true);
      }

      try {
        const res = await fetchTeamQuizState(eventId, { light: true });
        if (!mountedRef.current || seq !== requestSeqRef.current) {
          return POLL_INTERVAL_MS + Math.floor(Math.random() * 2_000);
        }

        consecutive429Ref.current = 0;
        cooldownUntilRef.current = 0;
        hasLoadedOnceRef.current = true;

        setConnectionError(null);
        setRateLimitNotice(null);
        setStateData(res);

        const nextExtSec = Number(
          res.config?.extendedSeconds ?? (res.config?.extraMinutes || 0) * 60
        );
        if (prevExtendedSecRef.current !== null && nextExtSec > prevExtendedSecRef.current) {
          const addedMins = Math.max(1, Math.round((nextExtSec - prevExtendedSecRef.current) / 60));
          setExtensionNotice(`Quiz time has been extended by ${addedMins} minute${addedMins === 1 ? '' : 's'}.`);
        }
        prevExtendedSecRef.current = nextExtSec;

        if (res.serverNow) {
          setSkewMs(new Date(res.serverNow).getTime() - Date.now());
          setLastSyncedAt(res.serverNow);
        } else {
          setLastSyncedAt(new Date().toISOString());
        }

        if (
          res.attempt?.status === 'submitted' ||
          res.attempt?.status === 'auto_submitted'
        ) {
          navigate('/submitted', {
            state: {
              attempt: res.attempt,
              endedByAdmin:
                res.config?.state === 'ended' && res.attempt.status === 'auto_submitted',
            },
            replace: true,
          });
        }

        return POLL_INTERVAL_MS + Math.floor(Math.random() * 2_000);
      } catch (err) {
        if (!mountedRef.current || seq !== requestSeqRef.current) {
          return POLL_INTERVAL_MS + Math.floor(Math.random() * 2_000);
        }

        if (err instanceof Round2ApiError && err.status === 401) {
          await refreshSession('team');
          return POLL_INTERVAL_MS + Math.floor(Math.random() * 2_000);
        }

        if (err instanceof Round2ApiError && err.status === 429) {
          consecutive429Ref.current = Math.min(
            MAX_CONSECUTIVE_429 + 1,
            consecutive429Ref.current + 1
          );
          const backoffMs = computeRateLimitBackoffMs(
            err.retryAfter,
            consecutive429Ref.current
          );
          cooldownUntilRef.current = Date.now() + backoffMs;
          const waitSec = Math.ceil(backoffMs / 1000);
          setRateLimitNotice(
            `High server traffic detected — preserving your session and automatically retrying in ${waitSec}s.`
          );
          return backoffMs;
        }

        const message =
          err instanceof Error
            ? err.message
            : 'Unable to reach assessment server right now.';
        setConnectionError(message);
        return RETRY_ERROR_MS;
      } finally {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setSyncing(false);
        }
      }
    },
    [team, eventId, navigate, refreshSession]
  );

  // Lifecycle polling with single-flight guard, visibility pause, and recursive setTimeout
  useEffect(() => {
    mountedRef.current = true;
    if (!team) {
      return () => {
        mountedRef.current = false;
        clearScheduledPoll();
      };
    }

    const scheduleNext = (delayMs: number) => {
      clearScheduledPoll();
      if (!mountedRef.current || document.hidden) return;
      pollTimerRef.current = window.setTimeout(() => {
        void runCycle();
      }, delayMs);
    };

    const runCycle = async (opts: { bypassCooldown?: boolean } = {}) => {
      if (!mountedRef.current || document.hidden) return;
      const nextDelay = await loadState(opts);
      scheduleNext(nextDelay);
    };

    void Promise.resolve().then(() => runCycle({ bypassCooldown: true }));

    const handleVisibility = () => {
      if (document.hidden) {
        clearScheduledPoll();
      } else if (mountedRef.current) {
        void runCycle();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      mountedRef.current = false;
      clearScheduledPoll();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [team, loadState, clearScheduledPoll]);

  // Smooth 1s client tick using server clock offset (skewMs)
  useEffect(() => {
    const interval = window.setInterval(() => {
      setNowTick(Date.now());
    }, 1_000);
    return () => window.clearInterval(interval);
  }, []);

  const cfg = stateData?.config ?? null;
  const ticket = stateData?.ticket ?? null;
  const attempt = stateData?.attempt ?? null;

  const serverNowMs = nowTick + skewMs;

  const lifecycleStatus: LobbyLifecycleStatus = useMemo(() => {
    if (!cfg) return 'draft';
    if (cfg.state === 'ended') return 'ended';
    if (cfg.state === 'paused') return 'paused';
    if (cfg.state === 'live') return 'live';
    if (cfg.state === 'ready') return 'ready';
    return 'draft';
  }, [cfg]);

  const effectiveDurationMinutes = cfg
    ? cfg.durationMinutes + (cfg.extraMinutes || 0)
    : 0;

  const liveWindowRemainingSec = useMemo(() => {
    if (lifecycleStatus !== 'live' || !cfg) return null;
    if (cfg.endsAt) {
      const centralEndMs = Date.parse(cfg.endsAt);
      if (Number.isFinite(centralEndMs)) {
        return Math.max(0, Math.floor((centralEndMs - serverNowMs) / 1000));
      }
    }
    if (attempt?.status === 'in_progress') {
      const deadlineMs = Date.parse(attempt.deadlineAt);
      if (Number.isFinite(deadlineMs)) {
        return Math.max(0, Math.floor((deadlineMs - serverNowMs) / 1000));
      }
      return Math.max(0, attempt.remainingSeconds);
    }
    if (cfg.startedAt) {
      const windowEndMs =
        Date.parse(cfg.startedAt) + effectiveDurationMinutes * 60_000;
      if (Number.isFinite(windowEndMs)) {
        return Math.max(0, Math.floor((windowEndMs - serverNowMs) / 1000));
      }
    }
    return null;
  }, [lifecycleStatus, cfg, attempt, serverNowMs, effectiveDurationMinutes]);

  // Team roster normalization (preserving leader identity distinctly without sensitive info)
  const rosterInfo = useMemo(() => {
    const rawMembers = Array.isArray(team?.memberNames)
      ? team.memberNames.map((n) => n.trim()).filter(Boolean)
      : [];
    const leaderName = (team?.leaderName || rawMembers[0] || '').trim() || null;
    const seen = new Set<string>();
    const otherMembers: string[] = [];

    if (leaderName) {
      seen.add(leaderName.toLowerCase());
    }
    for (const member of rawMembers) {
      const key = member.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        otherMembers.push(member);
      }
    }

    const rosterKnownCount = (leaderName ? 1 : 0) + otherMembers.length;
    const totalCount = Math.max(
      rosterKnownCount,
      ticket?.members_count ?? 0,
      team?.membersCount ?? 0,
      1
    );

    return {
      leaderName,
      otherMembers,
      totalCount,
      hasRosterDetails: rosterKnownCount > 0 || (ticket?.members_count ?? 0) > 0,
    };
  }, [team, ticket]);

  const eligible = Boolean(ticket?.found && ticket?.confirmed && ticket?.payment_verified);
  const teamBatch = ticket?.batch_number ?? team?.batchNumber ?? 1;
  const batchLocked = Boolean(
    cfg?.batchEnabled && teamBatch !== cfg.activeBatch
  );
  const attemptDeadlineMs = attempt?.deadlineAt ? Date.parse(attempt.deadlineAt) : NaN;
  const attemptExpired = Boolean(
    attempt?.status === 'in_progress' &&
      cfg &&
      cfg.state !== 'paused' &&
      Number.isFinite(attemptDeadlineMs) &&
      serverNowMs > attemptDeadlineMs + (cfg.graceSeconds ?? 15) * 1000
  );
  const hasActiveAttempt = attempt?.status === 'in_progress' && !attemptExpired;
  const canEnterQuiz = Boolean(
    eligible &&
      !batchLocked &&
      cfg?.state === 'live' &&
      !attemptExpired &&
      attempt?.status !== 'submitted' &&
      attempt?.status !== 'auto_submitted'
  );

  const readinessItems = useMemo(() => {
    const serverReachable = Boolean(stateData) && !connectionError && !rateLimitNotice;
    return [
      {
        id: 'registration',
        label: 'Team registration verified',
        ok: Boolean(ticket?.found && ticket?.confirmed),
        detail: ticket?.found
          ? ticket.confirmed
            ? 'Confirmed in Round 2 registry'
            : 'Pending registration confirmation'
          : 'Awaiting registration sync',
      },
      {
        id: 'eligibility',
        label: 'Team eligibility confirmed',
        ok: eligible && !batchLocked,
        detail: batchLocked
          ? `Batch #${cfg?.activeBatch} active (your team is Batch #${teamBatch})`
          : eligible
            ? 'Approved & cleared for assessment entry'
            : 'Pending organizer verification',
      },
      {
        id: 'roster',
        label: 'Team roster available',
        ok: rosterInfo.hasRosterDetails,
        detail: rosterInfo.leaderName
          ? `${rosterInfo.totalCount} member${rosterInfo.totalCount === 1 ? '' : 's'} (Leader: ${rosterInfo.leaderName})`
          : `${rosterInfo.totalCount} registered member${rosterInfo.totalCount === 1 ? '' : 's'}`,
      },
      {
        id: 'attempt',
        label: 'Official attempt available',
        ok:
          hasActiveAttempt ||
          Boolean(!attempt && eligible && !batchLocked && lifecycleStatus !== 'ended'),
        detail: hasActiveAttempt
          ? 'In-progress attempt ready to resume'
          : attemptExpired
            ? 'Attempt time expired & locked (no retake)'
            : attempt?.status === 'submitted' || attempt?.status === 'auto_submitted'
              ? 'Official attempt already submitted'
              : lifecycleStatus === 'ended'
                ? 'Assessment window ended'
                : eligible && !batchLocked
                  ? '1 official attempt unused & available'
                  : 'Blocked until eligibility passes',
      },
      {
        id: 'server',
        label: 'Assessment server reachable',
        ok: serverReachable,
        detail: serverReachable
          ? `Last synced at ${formatReadableTime(lastSyncedAt)}`
          : rateLimitNotice
            ? 'Rate-limit retry scheduled'
            : connectionError
              ? 'Reconnecting to server…'
              : 'Checking connection…',
      },
    ];
  }, [
    stateData,
    connectionError,
    rateLimitNotice,
    ticket,
    eligible,
    batchLocked,
    cfg?.activeBatch,
    teamBatch,
    rosterInfo,
    attempt,
    attemptExpired,
    hasActiveAttempt,
    lifecycleStatus,
    lastSyncedAt,
  ]);

  const executeStartOrResume = useCallback(async () => {
    if (startingRef.current || !canEnterQuiz) return;
    startingRef.current = true;
    setStarting(true);
    setActionError(null);
    setStartModalError(null);

    try {
      const res = await startTeamQuiz(eventId);
      if (
        res.attempt?.status === 'submitted' ||
        res.attempt?.status === 'auto_submitted'
      ) {
        navigate('/submitted', { state: { attempt: res.attempt }, replace: true });
        return;
      }
      setConfirmModalOpen(false);
      navigate('/quiz', { replace: true });
    } catch (err) {
      if (
        err instanceof Round2ApiError &&
        (err.code === 'ALREADY_SUBMITTED' || err.code === 'ATTEMPT_EXPIRED')
      ) {
        setConfirmModalOpen(false);
        await loadState({ manual: true, bypassCooldown: true });
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : 'Unable to start assessment right now. Please try again.';
      setActionError(message);
      setStartModalError(message);
      // Sync state cleanly without erasing existing local lobby view
      void loadState({ manual: true });
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [canEnterQuiz, eventId, navigate, loadState]);

  const handlePrimaryActionClick = () => {
    setActionError(null);
    setStartModalError(null);
    if (!canEnterQuiz || startingRef.current) return;
    if (hasActiveAttempt) {
      void executeStartOrResume();
      return;
    }
    setConfirmModalOpen(true);
  };

  if (!authLoading && !team) {
    return <Navigate to="/login" replace />;
  }

  const teamDisplayName = ticket?.team_name || team?.teamName || 'Registered Team';
  const teamCode = ticket?.ticket_code || team?.ticketCode || '—';

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-[#060913]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-sky-500/35 bg-sky-500/10 text-sky-400">
              <Terminal className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <p className="truncate font-mono text-xs font-bold tracking-wider text-sky-400">
                INCEPTA • ROUND 2
              </p>
              <p className="truncate text-[11px] text-slate-400">
                Technical Assessment Lobby
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void loadState({ manual: true, bypassCooldown: true })}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-900/90 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-slate-600 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin text-sky-400' : ''}`} />
              <span className="hidden sm:inline">{syncing ? 'Syncing…' : 'Sync'}</span>
            </button>
            <button
              type="button"
              onClick={() => void signOut('team')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-900/90 px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-200"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
        {loading ? (
          <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-12 text-center shadow-lg">
            <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
            <p className="mt-3 text-sm font-medium text-slate-300">
              Synchronizing team eligibility & assessment schedule…
            </p>
          </div>
        ) : (
          <>
            {/* Transient Connectivity / Rate-Limit / Action Error Banners (non-destructive) */}
            {(rateLimitNotice || connectionError || actionError) && (
              <div className="space-y-2.5">
                {rateLimitNotice && (
                  <div
                    role="status"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
                  >
                    <div className="flex items-center gap-2.5">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                      <span>{rateLimitNotice}</span>
                    </div>
                  </div>
                )}
                {connectionError && !rateLimitNotice && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
                  >
                    <div className="flex items-center gap-2.5">
                      <WifiOff className="h-4 w-4 shrink-0 text-amber-400" />
                      <span>
                        Sync notice: {connectionError} Last verified snapshot remains active.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void loadState({ manual: true, bypassCooldown: true })}
                      className="rounded-lg border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/25"
                    >
                      Retry Sync
                    </button>
                  </div>
                )}
                {actionError && !confirmModalOpen && (
                  <div
                    role="alert"
                    className="flex items-center gap-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
                  >
                    <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
                    <span>{actionError}</span>
                  </div>
                )}
              </div>
            )}

            {/* 1. Team Identity Card */}
            <section
              aria-labelledby="team-identity-heading"
              className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 shadow-lg"
            >
              <div className="flex flex-col gap-4 border-b border-slate-800/80 pb-5 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-md border border-sky-500/35 bg-sky-500/10 px-2.5 py-0.5 font-mono text-xs font-bold tracking-wider text-sky-300">
                      {teamCode}
                    </span>

                    {eligible && !batchLocked ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        Verified & Eligible
                      </span>
                    ) : batchLocked ? (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                        <Lock className="h-3.5 w-3.5" />
                        Batch #{cfg?.activeBatch} Active (Your Batch: #{teamBatch})
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-semibold text-amber-300">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        Pending Verification
                      </span>
                    )}

                    {cfg?.batchEnabled && (
                      <span className="inline-flex items-center rounded-full border border-slate-700 bg-slate-900 px-2.5 py-0.5 font-mono text-[11px] font-medium text-slate-300">
                        Batch #{teamBatch}
                      </span>
                    )}
                  </div>

                  <h1
                    id="team-identity-heading"
                    className="truncate text-2xl font-bold tracking-tight text-slate-100 sm:text-3xl"
                  >
                    {teamDisplayName}
                  </h1>
                </div>

                <div className="flex shrink-0 flex-col items-start gap-1 text-xs text-slate-400 sm:items-end">
                  <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
                    <Users className="h-3.5 w-3.5 text-sky-400" />
                    {rosterInfo.totalCount} Registered Member
                    {rosterInfo.totalCount === 1 ? '' : 's'}
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-400">
                    <Clock className="h-3.5 w-3.5 text-slate-500" />
                    Last synced: {formatReadableTime(lastSyncedAt)}
                  </span>
                </div>
              </div>

              {/* Roster Row: Team Leader with distinct badge + other members */}
              <div className="pt-4">
                <p className="mb-2.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Team Roster
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {rosterInfo.leaderName ? (
                    <span className="inline-flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-slate-100">
                      <span>{rosterInfo.leaderName}</span>
                      <span className="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-sky-300">
                        Leader
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-2 rounded-lg border border-slate-800 bg-[#060913] px-3 py-1.5 text-xs text-slate-300">
                      Verified Team Representative ({rosterInfo.totalCount} members)
                    </span>
                  )}

                  {rosterInfo.otherMembers.map((memberName, idx) => (
                    <span
                      key={`${memberName}-${idx}`}
                      className="inline-flex items-center rounded-lg border border-slate-800 bg-[#060913] px-3 py-1.5 text-xs font-medium text-slate-300"
                    >
                      {memberName}
                    </span>
                  ))}
                </div>
              </div>
            </section>

            {/* 2. Dynamic Assessment Status + Primary Action Panel */}
            <section
              aria-labelledby="assessment-status-heading"
              className={`rounded-2xl border p-5 sm:p-6 shadow-lg transition-colors ${
                lifecycleStatus === 'live'
                  ? 'border-emerald-500/35 bg-[#0B1120]'
                  : lifecycleStatus === 'paused'
                    ? 'border-amber-500/35 bg-[#0B1120]'
                    : lifecycleStatus === 'ended'
                      ? 'border-rose-500/35 bg-[#0B1120]'
                      : 'border-slate-800 bg-[#0B1120]'
              }`}
            >
              <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
                <div className="space-y-2.5 lg:max-w-2xl">
                  <div className="flex flex-wrap items-center gap-2.5">
                    {lifecycleStatus === 'live' && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/45 bg-emerald-500/15 px-3 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                        <span className="h-2 w-2 rounded-full bg-emerald-400" />
                        LIVE
                      </span>
                    )}
                    {lifecycleStatus === 'ready' && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/40 bg-sky-500/10 px-3 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-sky-300">
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        READY — STANDING BY
                      </span>
                    )}
                    {lifecycleStatus === 'draft' && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-900 px-3 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-slate-300">
                        <Sparkles className="h-3.5 w-3.5 text-slate-400" />
                        WAITING FOR ADMIN START
                      </span>
                    )}
                    {lifecycleStatus === 'paused' && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/45 bg-amber-500/15 px-3 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-amber-300">
                        <PauseCircle className="h-3.5 w-3.5" />
                        PAUSED
                      </span>
                    )}
                    {lifecycleStatus === 'ended' && (
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/45 bg-rose-500/15 px-3 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-rose-300">
                        <XCircle className="h-3.5 w-3.5" />
                        ENDED
                      </span>
                    )}

                    <span className="text-xs font-medium text-slate-400">
                      Assessment Status
                    </span>
                  </div>

                  <h2
                    id="assessment-status-heading"
                    className="text-xl font-bold text-slate-100 sm:text-2xl"
                  >
                    {lifecycleStatus === 'live' &&
                      (attemptExpired
                        ? 'Your Official Attempt Window Expired'
                        : hasActiveAttempt
                          ? 'Your Official Attempt Is Active'
                          : 'Assessment Window Is Live')}
                    {lifecycleStatus === 'ready' && 'Waiting for Administrator to Start Quiz'}
                    {lifecycleStatus === 'draft' && 'Waiting for Administrator to Start Quiz'}
                    {lifecycleStatus === 'paused' && 'Assessment Temporarily Paused'}
                    {lifecycleStatus === 'ended' && 'Administrator Ended the Assessment'}
                  </h2>

                  <p className="text-sm leading-relaxed text-slate-300">
                    {lifecycleStatus === 'live' &&
                      (attemptExpired
                        ? 'Your official attempt timer has expired. Saved answers are locked on the server; only one attempt is allowed per team.'
                        : hasActiveAttempt
                          ? 'Your answers remain saved on the server. Resume now to continue inside your active attempt window.'
                          : batchLocked
                            ? `Batch #${cfg?.activeBatch} is currently active. Entry for Batch #${teamBatch} will unlock when the organizer activates your batch.`
                            : !eligible
                              ? 'Your team is waiting for organizer approval before starting this assessment.'
                              : `Centralized ${effectiveDurationMinutes}-minute quiz timer is active — joining shares the official live deadline${cfg?.endsAt ? ` (${new Date(cfg.endsAt).toLocaleTimeString()})` : ''}.`)}
                    {lifecycleStatus === 'ready' &&
                      `Published paper${cfg?.publishedPaperName ? ` ("${cfg.publishedPaperName}")` : ''} and scoring rules are locked in. Stay on this page — your Start Assessment button unlocks automatically once the administrator starts the quiz.`}
                    {lifecycleStatus === 'draft' &&
                      'Organizers are preparing Round 2. Stay in the lobby — assessment entry unlocks automatically once the administrator clicks Start Quiz.'}
                    {lifecycleStatus === 'paused' &&
                      'The organizer has temporarily paused Round 2. Starting and resuming are locked until the session resumes.'}
                    {lifecycleStatus === 'ended' &&
                      'The administrator has ended the Round 2 quiz. New attempts and answer modifications are now closed.'}
                  </p>
                  {extensionNotice && (
                    <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-200">
                      {extensionNotice}
                    </div>
                  )}
                  {cfg?.publishedPaperName && (
                    <p className="text-xs text-slate-400">
                      Published Paper: <strong className="text-slate-200">{cfg.publishedPaperName}</strong> · Common fixed question order for all teams
                    </p>
                  )}
                </div>

                {/* Right Column: Live Countdown / Timer Display + Action Button */}
                <div className="flex flex-col gap-3 sm:flex-row lg:flex-col lg:items-end">

                  {lifecycleStatus === 'live' && liveWindowRemainingSec !== null && (
                    <div className="rounded-xl border border-emerald-500/35 bg-[#060913] px-4 py-3 text-left lg:text-right">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
                        {hasActiveAttempt
                          ? 'Attempt Time Remaining'
                          : 'Session Window Remaining'}
                      </p>
                      <p className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-100">
                        {formatDurationClock(liveWindowRemainingSec)}
                      </p>
                    </div>
                  )}

                  {lifecycleStatus === 'ended' ? (
                    <Link
                      to="/results"
                      className="inline-flex items-center justify-center gap-2 rounded-xl border border-sky-500/40 bg-sky-500/15 px-5 py-3 text-sm font-semibold text-sky-200 transition-colors hover:bg-sky-500/25"
                    >
                      <Trophy className="h-4 w-4 text-sky-400" />
                      <span>View Results</span>
                    </Link>
                  ) : (
                    <button
                      type="button"
                      disabled={!canEnterQuiz || starting}
                      onClick={handlePrimaryActionClick}
                      className={`inline-flex items-center justify-center gap-2 rounded-xl px-6 py-3.5 text-sm font-bold transition-colors ${
                        canEnterQuiz
                          ? 'bg-sky-500 text-slate-950 shadow-sm hover:bg-sky-400 disabled:opacity-60'
                          : 'cursor-not-allowed border border-slate-700 bg-slate-900 text-slate-400'
                      }`}
                    >
                      <Play className="h-4 w-4 fill-current" />
                      <span>
                        {starting
                          ? 'Connecting…'
                          : attemptExpired
                            ? 'Attempt Expired — Locked'
                            : hasActiveAttempt && cfg?.state === 'live'
                              ? 'Resume Assessment'
                              : cfg?.state === 'live'
                                ? 'Start Assessment'
                              : lifecycleStatus === 'paused'
                                ? 'Paused by Organizer'
                                : 'Waiting for Admin Start'}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </section>

            {/* 3. Assessment Configuration (7 Separate Metrics Cards) */}
            <section aria-labelledby="assessment-config-heading" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2
                  id="assessment-config-heading"
                  className="text-sm font-bold uppercase tracking-wider text-slate-300"
                >
                  Assessment Configuration
                </h2>
                <span className="text-xs text-slate-400">
                  Normalized to 50 marks (max raw: {cfg ? resolveMaxRawMarks(cfg) : 120})
                </span>
              </div>

              {(() => {
                const maxRawMarks = resolveMaxRawMarks(cfg);
                const minOutOf50 = cfg ? convertRawTo50(cfg.minScore, maxRawMarks) : 0;
                return (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Total Questions</span>
                        <Layers className="h-4 w-4 text-sky-400" />
                      </div>
                      <p className="mt-2 font-mono text-2xl font-bold text-slate-100">
                        {cfg?.questionCount ?? '—'}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-400">Questions</p>
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Duration</span>
                        <Timer className="h-4 w-4 text-sky-400" />
                      </div>
                      <p className="mt-2 font-mono text-2xl font-bold text-slate-100">
                        {cfg ? `${effectiveDurationMinutes} min` : '—'}
                      </p>
                      {cfg && cfg.extraMinutes > 0 && (
                        <p className="mt-1 text-[11px] text-emerald-300">
                          Includes +{cfg.extraMinutes} min extension
                        </p>
                      )}
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Marks for Correct Answer</span>
                        <PlusCircle className="h-4 w-4 text-emerald-400" />
                      </div>
                      <p className="mt-2 font-mono text-2xl font-bold text-emerald-400">
                        {cfg ? formatEquivalentStep(cfg.marksCorrect, maxRawMarks, true) : '—'}
                      </p>
                      {cfg && (
                        <p className="mt-1 text-[11px] text-slate-400">
                          equivalent (Raw: +{cfg.marksCorrect})
                        </p>
                      )}
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Penalty for Incorrect Answer</span>
                        <MinusCircle className="h-4 w-4 text-rose-400" />
                      </div>
                      <p
                        className={`mt-2 font-mono text-2xl font-bold ${
                          cfg && cfg.marksWrong > 0 ? 'text-rose-400' : 'text-slate-200'
                        }`}
                      >
                        {cfg
                          ? cfg.marksWrong > 0
                            ? formatEquivalentStep(-cfg.marksWrong, maxRawMarks, true)
                            : '0 (None)'
                          : '—'}
                      </p>
                      {cfg && cfg.marksWrong > 0 && (
                        <p className="mt-1 text-[11px] text-slate-400">
                          equivalent (Raw: -{cfg.marksWrong})
                        </p>
                      )}
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Marks for Unanswered Questions</span>
                        <HelpCircle className="h-4 w-4 text-slate-400" />
                      </div>
                      <p className="mt-2 font-mono text-2xl font-bold text-slate-200">
                        {cfg ? formatEquivalentStep(cfg.marksUnanswered, maxRawMarks, true) : '—'}
                      </p>
                      {cfg && (
                        <p className="mt-1 text-[11px] text-slate-400">No deduction or gain</p>
                      )}
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Minimum Qualifying Score</span>
                        <Award className="h-4 w-4 text-amber-400" />
                      </div>
                      <p className="mt-2 font-mono text-2xl font-bold text-amber-300">
                        {cfg
                          ? cfg.minScore === 0
                            ? '0'
                            : `${formatScoreOutOf50(minOutOf50)} / ${ROUND2_MAX_DISPLAY_MARKS}`
                          : '—'}
                      </p>
                      {cfg && cfg.minScore !== 0 && (
                        <p className="mt-1 text-[11px] text-slate-400">
                          Raw threshold: {cfg.minScore} / {maxRawMarks}
                        </p>
                      )}
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-[#0B1120] p-4 sm:col-span-2 lg:col-span-2">
                      <div className="flex items-center justify-between text-xs text-slate-400">
                        <span>Maximum Marks</span>
                        <Trophy className="h-4 w-4 text-sky-400" />
                      </div>
                      <p className="mt-2 font-mono text-2xl font-bold text-sky-300">
                        {cfg ? String(ROUND2_MAX_DISPLAY_MARKS) : '—'}
                      </p>
                      {cfg && (
                        <p className="mt-1 text-[11px] text-slate-400">
                          Converted from {maxRawMarks} raw marks ((rawScore / {maxRawMarks}) ×{' '}
                          {ROUND2_MAX_DISPLAY_MARKS})
                        </p>
                      )}
                    </div>
                  </div>
                );
              })()}
            </section>

            {/* 4. Readiness Checklist + Assessment Guidelines */}
            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
              <section
                aria-labelledby="readiness-checklist-heading"
                className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 lg:col-span-6"
              >
                <div className="mb-4 flex items-center justify-between gap-2">
                  <h2
                    id="readiness-checklist-heading"
                    className="flex items-center gap-2 text-sm font-bold uppercase tracking-wider text-slate-200"
                  >
                    <Wifi className="h-4 w-4 text-sky-400" />
                    Readiness Checklist
                  </h2>
                  <span className="font-mono text-[11px] text-slate-400">
                    {readinessItems.filter((item) => item.ok).length}/{readinessItems.length}{' '}
                    Passed
                  </span>
                </div>

                <ul className="space-y-3">
                  {readinessItems.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-start gap-3 rounded-xl border border-slate-800/90 bg-[#060913] px-3.5 py-2.5"
                    >
                      {item.ok ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                      ) : (
                        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                      )}
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-slate-100">
                          {item.label}
                        </p>
                        <p className="mt-0.5 text-[11px] text-slate-400">
                          {item.detail}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>

              <section
                aria-labelledby="assessment-guidelines-heading"
                className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 lg:col-span-6"
              >
                <h2
                  id="assessment-guidelines-heading"
                  className="mb-4 text-sm font-bold uppercase tracking-wider text-slate-200"
                >
                  Assessment Guidelines
                </h2>

                <ol className="space-y-3 text-xs leading-relaxed text-slate-300">
                  <li className="flex gap-3 rounded-xl border border-slate-800/90 bg-[#060913] px-3.5 py-2.5">
                    <span className="font-mono font-bold text-sky-400">01</span>
                    <div>
                      <p className="font-semibold text-slate-100">One Official Attempt</p>
                      <p className="mt-0.5 text-slate-400">
                        Your team receives one attempt. Responses auto-save continuously, and refreshing or switching devices resumes your active timer.
                      </p>
                    </div>
                  </li>
                  <li className="flex gap-3 rounded-xl border border-slate-800/90 bg-[#060913] px-3.5 py-2.5">
                    <span className="font-mono font-bold text-sky-400">02</span>
                    <div>
                      <p className="font-semibold text-slate-100">
                        Navigation & Focus Integrity
                      </p>
                      <p className="mt-0.5 text-slate-400">
                        Keep the assessment tab focused. Tab switches and full-screen exits are recorded in your submission telemetry.
                      </p>
                    </div>
                  </li>
                  <li className="flex gap-3 rounded-xl border border-slate-800/90 bg-[#060913] px-3.5 py-2.5">
                    <span className="font-mono font-bold text-sky-400">03</span>
                    <div>
                      <p className="font-semibold text-slate-100">
                        Server-Enforced Countdown
                      </p>
                      <p className="mt-0.5 text-slate-400">
                        Your countdown is enforced strictly by the server clock
                        {cfg && cfg.graceSeconds > 0
                          ? ` with a ${cfg.graceSeconds}s network grace buffer`
                          : ''}
                        . Reaching zero triggers automatic server submission.
                      </p>
                    </div>
                  </li>
                  <li className="flex gap-3 rounded-xl border border-slate-800/90 bg-[#060913] px-3.5 py-2.5">
                    <span className="font-mono font-bold text-sky-400">04</span>
                    <div>
                      <p className="font-semibold text-slate-100">Final Submission</p>
                      <p className="mt-0.5 text-slate-400">
                        Review skipped and marked items before confirming submit. Submitted answers lock immediately and cannot be edited.
                      </p>
                    </div>
                  </li>
                </ol>
              </section>
            </div>
          </>
        )}
      </main>

      <StartAssessmentModal
        open={confirmModalOpen}
        teamName={teamDisplayName}
        ticketCode={teamCode}
        questionCount={cfg?.questionCount ?? 0}
        durationMinutes={effectiveDurationMinutes}
        starting={starting}
        error={startModalError}
        onConfirm={executeStartOrResume}
        onCancel={() => {
          if (!starting) {
            setConfirmModalOpen(false);
            setStartModalError(null);
          }
        }}
      />
    </div>
  );
}
