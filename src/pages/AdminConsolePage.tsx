import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Clock,
  FileText,
  KeyRound,
  LogOut,
  RefreshCw,
  Settings,
  ShieldCheck,
  Trophy,
  Users,
  X,
} from 'lucide-react';
import { useRound2Auth } from '../context/round2AuthStore';
import {
  computeRateLimitBackoffMs,
  fetchAdminConsoleState,
  Round2ApiError,
} from '../lib/apiClient';
import type {
  RegisteredTeamsSummary,
  Round2AdminStateResponse,
  TeamCredentialRow,
} from '../types/round2';
import { QuizConfigAndControlTab } from '../components/admin/QuizConfigAndControlTab';
import { QuestionManagerTab } from '../components/admin/QuestionManagerTab';
import {
  TeamCredentialsTab,
  type CachedCredentialsPayload,
} from '../components/admin/TeamCredentialsTab';
import { MonitorAndResultsTab } from '../components/admin/MonitorAndResultsTab';

type AdminTab = 'control' | 'questions' | 'credentials' | 'monitor' | 'logs';

const ADMIN_POLL_INTERVAL_MS = 12_000;
const MAX_RATE_LIMIT_AUTO_RETRIES = 4;

function formatClock(targetMs: number | null, mode: 'countdown' | 'elapsed', nowMs: number) {
  if (!targetMs || !Number.isFinite(targetMs)) return null;
  const diffSec =
    mode === 'countdown'
      ? Math.max(0, Math.floor((targetMs - nowMs) / 1000))
      : Math.max(0, Math.floor((nowMs - targetMs) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function AdminConsolePage() {
  const { loading: authLoading, admin, signOut } = useRound2Auth();
  const adminId = admin?.id || null;

  const [eventId, setEventId] = useState('evt-hackbiet');
  const [selectedSetId, setSelectedSetId] = useState('');
  const [activeTab, setActiveTab] = useState<AdminTab>('control');

  const [state, setState] = useState<Round2AdminStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [rateLimitNotice, setRateLimitNotice] = useState<{
    retryAtMs: number;
    secondsRemaining: number;
    attempt: number;
    exhausted: boolean;
    message: string;
  } | null>(null);
  const [credentialsCache, setCredentialsCache] = useState<
    Record<string, CachedCredentialsPayload>
  >({});
  const [banner, setBanner] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const [skewMs, setSkewMs] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const selectedSetRef = useRef('');
  const inFlightRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const requestSeqRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rateLimitUntilRef = useRef(0);
  const consecutive429Ref = useRef(0);
  const lastSuccessMsRef = useRef(0);
  const quizStateRef = useRef<string | undefined>(undefined);
  const adminIdRef = useRef<string | null>(adminId);
  const loadStateRef = useRef<(overrideSetId?: string, background?: boolean) => Promise<void>>(
    async () => {}
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    adminIdRef.current = adminId;
  }, [adminId]);

  const quizState = state?.config?.state;
  useEffect(() => {
    quizStateRef.current = quizState;
  }, [quizState]);

  const handleBanner = useCallback((type: 'success' | 'error' | 'info', message: string) => {
    setBanner({ type, message });
  }, []);

  const clearTimers = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const schedulePoll = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (!mountedRef.current || !adminIdRef.current) return;
    if (quizStateRef.current !== 'live' && quizStateRef.current !== 'paused') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    if (Date.now() < rateLimitUntilRef.current) return;

    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      if (!mountedRef.current || !adminIdRef.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (Date.now() < rateLimitUntilRef.current) return;
      void loadStateRef.current(undefined, true);
    }, ADMIN_POLL_INTERVAL_MS);
  }, []);

  const handleRateLimitError = useCallback(
    (err: Round2ApiError, sourceMessage?: string) => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }

      consecutive429Ref.current += 1;
      const attempt = consecutive429Ref.current;

      if (attempt > MAX_RATE_LIMIT_AUTO_RETRIES) {
        if (retryTimerRef.current) {
          clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        rateLimitUntilRef.current = Date.now() + 60_000;
        setRateLimitNotice({
          retryAtMs: rateLimitUntilRef.current,
          secondsRemaining: 60,
          attempt,
          exhausted: true,
          message:
            sourceMessage ||
            err.message ||
            'Rate limit persisted after automatic retries. Wait a moment and click Sync manually.',
        });
        return;
      }

      const delayMs = computeRateLimitBackoffMs(err.retryAfter, attempt);
      const retryAtMs = Date.now() + delayMs;
      rateLimitUntilRef.current = retryAtMs;

      setRateLimitNotice({
        retryAtMs,
        secondsRemaining: Math.max(1, Math.ceil(delayMs / 1000)),
        attempt,
        exhausted: false,
        message:
          sourceMessage ||
          err.message ||
          `Temporary rate limit reached. Retrying automatically in ${Math.max(1, Math.ceil(delayMs / 1000))}s.`,
      });

      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        if (!mountedRef.current || !adminIdRef.current) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        rateLimitUntilRef.current = 0;
        void loadStateRef.current(undefined, true);
      }, delayMs);
    },
    []
  );

  const loadState = useCallback(
    async (overrideSetId?: string, background = false) => {
      if (!adminId) return;
      const targetSetId = (overrideSetId ?? selectedSetRef.current) || undefined;
      const inflightKey = `${eventId}|${targetSetId || ''}`;

      if (inFlightRef.current && inFlightRef.current.key === inflightKey) {
        return inFlightRef.current.promise;
      }

      const seq = ++requestSeqRef.current;
      if (!background) setRefreshing(true);

      const work = (async () => {
        try {
          const res = await fetchAdminConsoleState(eventId, targetSetId);
          if (!mountedRef.current || seq !== requestSeqRef.current) return;

          const srv = Date.parse(res.serverNow);
          if (Number.isFinite(srv)) setSkewMs(srv - Date.now());

          consecutive429Ref.current = 0;
          rateLimitUntilRef.current = 0;
          if (retryTimerRef.current) {
            clearTimeout(retryTimerRef.current);
            retryTimerRef.current = null;
          }
          setRateLimitNotice(null);
          lastSuccessMsRef.current = Date.now();
          setLastSyncedAt(res.serverNow || new Date().toISOString());

          if (!res.config) {
            throw new Error(
              'Round 2 configuration row is missing for this event. Verify the event is initialized in Supabase.'
            );
          }

          setState(res);
          quizStateRef.current = res.config.state;
          setSelectedSetId(res.selectedSetId || '');
          selectedSetRef.current = res.selectedSetId || '';
          setLoadError(null);
        } catch (err) {
          if (!mountedRef.current || seq !== requestSeqRef.current) return;

          if (err instanceof Round2ApiError && (err.status === 401 || err.status === 403)) {
            clearTimers();
            await signOut('admin');
            return;
          }

          if (err instanceof Round2ApiError && err.status === 429) {
            handleRateLimitError(err);
            return;
          }

          if (!background) {
            setLoadError(err instanceof Error ? err.message : 'Failed to load admin console.');
          }
        } finally {
          if (inFlightRef.current?.key === inflightKey) {
            inFlightRef.current = null;
          }
          if (mountedRef.current) {
            setLoading(false);
            setRefreshing(false);
            schedulePoll();
          }
        }
      })();

      inFlightRef.current = { key: inflightKey, promise: work };
      return work;
    },
    [adminId, eventId, signOut, clearTimers, handleRateLimitError, schedulePoll]
  );

  useEffect(() => {
    loadStateRef.current = loadState;
  }, [loadState]);

  useEffect(() => {
    if (!adminId) return;
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      setLoading(true);
      await loadState(undefined, false);
    });
    return () => {
      cancelled = true;
    };
  }, [adminId, loadState]);

  useEffect(() => {
    if (!quizState) return;
    const active = quizState === 'live' || quizState === 'paused';
    if (!active) return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [quizState]);

  // Schedule/cancel live quiz polling on state transitions
  useEffect(() => {
    if (quizState === 'live' || quizState === 'paused') {
      schedulePoll();
    } else if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    return () => {
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [quizState, schedulePoll]);

  // Pause polling when hidden and refresh immediately when restored cleanly
  useEffect(() => {
    if (!adminId) return;
    const handleVisibility = () => {
      if (document.hidden) {
        if (pollTimerRef.current) {
          clearTimeout(pollTimerRef.current);
          pollTimerRef.current = null;
        }
        return;
      }

      const now = Date.now();
      if (rateLimitUntilRef.current > 0) {
        if (now < rateLimitUntilRef.current) {
          setRateLimitNotice((prev) =>
            prev
              ? {
                  ...prev,
                  secondsRemaining: Math.max(1, Math.ceil((prev.retryAtMs - now) / 1000)),
                }
              : prev
          );
          if (!retryTimerRef.current && consecutive429Ref.current <= MAX_RATE_LIMIT_AUTO_RETRIES) {
            const remainingMs = rateLimitUntilRef.current - now;
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null;
              if (!mountedRef.current || !adminIdRef.current || document.hidden) return;
              rateLimitUntilRef.current = 0;
              void loadStateRef.current(undefined, true);
            }, remainingMs);
          }
          return;
        }
        rateLimitUntilRef.current = 0;
        if (consecutive429Ref.current <= MAX_RATE_LIMIT_AUTO_RETRIES) {
          void loadStateRef.current(undefined, true);
        }
        return;
      }

      if (now - lastSuccessMsRef.current >= 2_500) {
        void loadStateRef.current(undefined, true);
      } else {
        schedulePoll();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [adminId, schedulePoll]);

  // Live 1s countdown ticker while rateLimitNotice banner is active
  const rateLimitRetryAt = rateLimitNotice?.retryAtMs ?? null;
  const rateLimitExhausted = rateLimitNotice?.exhausted ?? false;
  useEffect(() => {
    if (!rateLimitRetryAt || rateLimitExhausted) return;
    const t = setInterval(() => {
      const rem = Math.max(0, Math.ceil((rateLimitRetryAt - Date.now()) / 1000));
      setRateLimitNotice((prev) => (prev ? { ...prev, secondsRemaining: rem } : null));
    }, 1000);
    return () => clearInterval(t);
  }, [rateLimitRetryAt, rateLimitExhausted]);

  const syncedNow = nowTick + skewMs;
  const timerInfo = useMemo(() => {
    if (!state) return null;
    if (state.config.state === 'live') {
      if (state.config.ends_at) {
        const endMs = Date.parse(state.config.ends_at);
        if (Number.isFinite(endMs)) {
          return {
            label: 'Time Remaining',
            value: formatClock(endMs, 'countdown', syncedNow),
          };
        }
      }
      if (state.config.started_at) {
        return {
          label: 'Running',
          value: formatClock(Date.parse(state.config.started_at), 'elapsed', syncedNow),
        };
      }
    }
    return null;
  }, [state, syncedNow]);

  const handleCacheUpdate = useCallback(
    (payload: {
      teams: TeamCredentialRow[];
      summary: RegisteredTeamsSummary;
      fetchedAt: number;
    }) => {
      setCredentialsCache((prev) => ({
        ...prev,
        [eventId]: payload,
      }));
    },
    [eventId]
  );

  if (!authLoading && !admin) {
    return <Navigate to="/admin/login" replace />;
  }

  const activeSet = state?.sets.find((s) => s.id === state?.config?.active_set_id) || null;
  const cooldownActive =
    Boolean(rateLimitNotice && !rateLimitNotice.exhausted && rateLimitNotice.secondsRemaining > 0);

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100">
      {/* ADMIN HEADER */}
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-[#0B1120]/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-400">
              <ShieldCheck className="h-4.5 w-4.5" />
            </div>
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                Round 2 Command Console
              </p>
              <p className="text-xs text-slate-400">
                {admin?.name} ({admin?.role})
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {state && state.events.length > 0 && (
              <select
                aria-label="Select Event"
                value={eventId}
                onChange={(e) => {
                  setEventId(e.target.value);
                  setSelectedSetId('');
                  selectedSetRef.current = '';
                }}
                className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-100"
              >
                {state.events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.title} ({ev.id})
                  </option>
                ))}
              </select>
            )}

            {state?.config && (
              <span
                className={`rounded-full border px-3 py-1 font-mono text-xs font-bold uppercase ${
                  state.config.state === 'live'
                    ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                    : state.config.state === 'ended'
                      ? 'border-red-500/45 bg-red-500/15 text-red-300'
                      : state.config.state === 'paused'
                        ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                        : 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                }`}
              >
                {state.config.state === 'live'
                  ? 'RUNNING'
                  : state.config.state === 'ended'
                    ? 'ENDED'
                    : state.config.state === 'paused'
                      ? 'PAUSED'
                      : 'NOT STARTED'}
              </span>
            )}

            {timerInfo?.value && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1 font-mono text-xs font-bold text-emerald-300">
                <Clock className="h-3.5 w-3.5" />
                {timerInfo.label}: {timerInfo.value}
              </span>
            )}

            {lastSyncedAt && (
              <span
                className="hidden sm:inline-flex items-center gap-1 rounded-xl border border-slate-800 bg-[#060913] px-2.5 py-1.5 font-mono text-[11px] text-slate-400"
                title={`Last successful synchronization: ${new Date(lastSyncedAt).toLocaleString()}`}
              >
                <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                Synced {new Date(lastSyncedAt).toLocaleTimeString()}
              </span>
            )}

            <button
              type="button"
              disabled={refreshing || cooldownActive}
              onClick={() => {
                consecutive429Ref.current = 0;
                rateLimitUntilRef.current = 0;
                if (retryTimerRef.current) {
                  clearTimeout(retryTimerRef.current);
                  retryTimerRef.current = null;
                }
                void loadState(undefined, false);
              }}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-55"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              {cooldownActive ? `Wait ${rateLimitNotice?.secondsRemaining}s` : 'Sync'}
            </button>

            <Link
              to="/results"
              className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-sky-400"
            >
              <Trophy className="h-3.5 w-3.5 text-amber-400" />
              /results
            </Link>

            <button
              type="button"
              onClick={() => void signOut('admin')}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-red-500/50 hover:text-red-300"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign Out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 space-y-6 animate-panel-in">
        {rateLimitNotice && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/45 bg-amber-500/15 px-4 py-3 text-xs text-amber-100"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300 mt-0.5" />
              <div>
                <p className="font-semibold text-amber-200">
                  {rateLimitNotice.exhausted
                    ? 'Admin Sync Paused (Rate Limit Protection)'
                    : `Temporary Sync Cooldown — Auto-retrying in ${rateLimitNotice.secondsRemaining}s (Attempt ${rateLimitNotice.attempt}/${MAX_RATE_LIMIT_AUTO_RETRIES})`}
                </p>
                <p className="mt-0.5 text-amber-100/85">
                  {rateLimitNotice.message} Your admin session, live quiz controls, and last synced
                  dashboard data remain preserved. Team quiz operations are unaffected.
                </p>
              </div>
            </div>
            {rateLimitNotice.exhausted && (
              <button
                type="button"
                onClick={() => {
                  consecutive429Ref.current = 0;
                  rateLimitUntilRef.current = 0;
                  void loadState(undefined, false);
                }}
                className="rounded-lg border border-amber-400/50 bg-amber-400 px-3 py-1.5 text-[11px] font-bold text-slate-950 hover:bg-amber-300"
              >
                Retry Sync Now
              </button>
            )}
          </div>
        )}

        {loadError && state && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/45 bg-amber-500/15 px-4 py-3 text-xs text-amber-100"
          >
            <span className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-300" />
              <span>
                <strong>Sync warning:</strong> {loadError} Live controls remain available using last synced state.
              </span>
            </span>
            <button
              type="button"
              onClick={() => void loadState(undefined, false)}
              className="rounded-lg border border-amber-400/50 bg-amber-400 px-3 py-1 text-[11px] font-bold text-slate-950 hover:bg-amber-300"
            >
              Retry Sync
            </button>
          </div>
        )}

        {banner && (
          <div
            className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs ${
              banner.type === 'success'
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                : banner.type === 'error'
                  ? 'border-red-500/45 bg-red-500/15 text-red-200'
                  : 'border-sky-500/40 bg-sky-500/15 text-sky-200'
            }`}
          >
            <span className="flex items-center gap-2">
              {banner.type === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0" />
              )}
              {banner.message}
            </span>
            <button type="button" onClick={() => setBanner(null)} aria-label="Dismiss banner">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {loading && !state ? (
          <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-12 text-center text-sm text-slate-400">
            Loading Round 2 standalone console…
          </div>
        ) : loadError && !state ? (
          <div className="rounded-2xl border border-red-500/45 bg-red-500/10 p-6 text-center space-y-3">
            <p className="text-sm font-bold text-red-200">Unable to load Admin Console</p>
            <p className="text-xs text-red-300">{loadError}</p>
            <button
              type="button"
              onClick={() => void loadState(undefined, false)}
              className="rounded-xl bg-red-500 px-4 py-2 text-xs font-bold text-white"
            >
              Retry
            </button>
          </div>
        ) : rateLimitNotice && !state ? (
          <div className="rounded-2xl border border-amber-500/40 bg-[#0B1120] p-8 text-center space-y-3">
            <p className="text-sm font-bold text-amber-300">
              Admin Console Initializing Under Rate Limit Protection
            </p>
            <p className="text-xs text-slate-300">
              {rateLimitNotice.exhausted
                ? 'Click Sync above once the cooldown clears.'
                : `Automatically retrying in ${rateLimitNotice.secondsRemaining}s…`}
            </p>
          </div>
        ) : state ? (
          <>
            {/* KPI CARDS */}
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-4">
                <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <Users className="h-3.5 w-3.5 text-sky-400" />
                  Confirmed Teams
                </p>
                <p className="mt-1 font-mono text-2xl font-bold text-slate-100">
                  {state.monitor.counts.totalConfirmed}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {state.monitor.counts.loggedIn} logged in
                  {typeof state.registrationSummary?.totalParticipantsCount === 'number'
                    ? ` · ${state.registrationSummary.totalParticipantsCount} participants`
                    : ''}
                </p>
              </div>
              <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-4">
                <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <Activity className="h-3.5 w-3.5 text-emerald-400" />
                  Active Attempts
                </p>
                <p className="mt-1 font-mono text-2xl font-bold text-sky-300">
                  {state.monitor.counts.inProgress}
                </p>
                <p className="mt-0.5 text-[11px] text-emerald-300">
                  {state.monitor.counts.manualSubmitted ?? state.monitor.counts.submitted} submitted ·{' '}
                  {state.monitor.counts.autoSubmitted ?? 0} auto-submitted ·{' '}
                  {state.monitor.counts.notStarted} not started
                </p>
              </div>
              <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-4">
                <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <FileText className="h-3.5 w-3.5 text-sky-400" />
                  Active Question Set
                </p>
                <p className="mt-1 truncate text-sm font-bold text-slate-100">
                  {activeSet ? activeSet.name : 'Not Selected'}
                </p>
                <p className="mt-1 text-[11px] text-slate-400">
                  {activeSet
                    ? `${activeSet.total_questions} Qs / ${state.config.question_count} configured`
                    : `${state.config.question_count} questions configured`}
                </p>
              </div>
              <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-4">
                <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <Trophy className="h-3.5 w-3.5 text-amber-400" />
                  Public Leaderboard
                </p>
                <p className="mt-1 text-xl font-bold text-slate-100">
                  {state.config.leaderboard_visible ? 'Published' : 'Unpublished'}
                </p>
                <p className="mt-0.5 text-[11px] text-slate-400">
                  {state.config.duration_minutes}m + {state.config.extra_minutes}m · {state.config.total_marks} pts
                </p>
              </div>
            </div>

            {/* ADMIN TABS */}
            <nav className="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
              {(
                [
                  { id: 'control', label: 'Config & Quiz Controls', icon: Settings },
                  { id: 'questions', label: `PDF & Question Bank (${state.sets.length})`, icon: FileText },
                  {
                    id: 'credentials',
                    label: `Registered Teams (${state.registrationSummary?.totalRegistered ?? state.monitor.counts.totalConfirmed})`,
                    icon: KeyRound,
                  },
                  { id: 'monitor', label: `Monitor & Results (${state.monitor.counts.totalConfirmed})`, icon: Activity },
                  { id: 'logs', label: `Audit Logs (${state.adminLogs.length})`, icon: ClipboardList },
                ] as const
              ).map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition-colors ${
                      active
                        ? 'border-sky-400 bg-sky-500/15 text-sky-300'
                        : 'border-slate-800 bg-[#0B1120] text-slate-400 hover:border-slate-600 hover:text-slate-100'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {tab.label}
                  </button>
                );
              })}
            </nav>

            {activeTab === 'control' && (
              <QuizConfigAndControlTab
                eventId={eventId}
                config={state.config}
                sets={state.sets}
                counts={state.monitor.counts}
                syncedNow={syncedNow}
                onRefresh={() => loadState(undefined, false)}
                onBanner={handleBanner}
              />
            )}

            {activeTab === 'questions' && (
              <QuestionManagerTab
                eventId={eventId}
                sets={state.sets}
                selectedSetId={selectedSetId}
                setAttemptCounts={state.setAttemptCounts || {}}
                questions={state.questions}
                imports={state.imports}
                onSelectSet={(setId) => {
                  setSelectedSetId(setId);
                  selectedSetRef.current = setId;
                  void loadState(setId, false);
                }}
                onRefresh={async (overrideId) => {
                  await loadState(overrideId, false);
                }}
                onBanner={handleBanner}
              />
            )}

            {activeTab === 'credentials' && (
              <TeamCredentialsTab
                key={eventId}
                eventId={eventId}
                onBanner={handleBanner}
                cachedData={credentialsCache[eventId] || null}
                onCacheUpdate={handleCacheUpdate}
                onRateLimit={(err) =>
                  handleRateLimitError(
                    err,
                    'Registered Teams directory hit rate limit. Preserving last loaded list.'
                  )
                }
                onTeamsMutated={() => loadState(undefined, true)}
              />
            )}

            {activeTab === 'monitor' && (
              <MonitorAndResultsTab
                eventId={eventId}
                selectedSetId={selectedSetId}
                leaderboardVisible={state.config.leaderboard_visible}
                counts={state.monitor.counts}
                teams={state.monitor.teams}
                leaderboard={state.leaderboard}
                onRefresh={() => loadState(undefined, false)}
                onBanner={handleBanner}
              />
            )}

            {activeTab === 'logs' && (
              <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-3">
                <h3 className="text-sm font-bold text-slate-100">
                  Admin &amp; Credential Audit Logs ({state.adminLogs.length})
                </h3>
                {state.adminLogs.length === 0 ? (
                  <p className="py-6 text-center text-xs text-slate-400">No actions recorded yet.</p>
                ) : (
                  <div className="overflow-x-auto max-h-[480px] overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                          <th className="py-2 pr-3">Timestamp</th>
                          <th className="py-2 pr-3">Actor</th>
                          <th className="py-2 pr-3">Action</th>
                          <th className="py-2 pr-3">Target</th>
                          <th className="py-2">Details</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {state.adminLogs.map((log) => (
                          <tr key={log.id}>
                            <td className="py-2 pr-3 whitespace-nowrap font-mono text-[11px] text-slate-400">
                              {new Date(log.created_at).toLocaleString()}
                            </td>
                            <td className="py-2 pr-3 text-slate-200">
                              {log.actor_name}{' '}
                              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] uppercase text-sky-300">
                                {log.actor_role}
                              </span>
                            </td>
                            <td className="py-2 pr-3 font-mono text-[11px] font-bold text-emerald-300">
                              {log.action}
                            </td>
                            <td className="py-2 pr-3 font-mono text-[11px] text-slate-400">
                              {log.target_type}
                              {log.target_id ? `:${log.target_id}` : ''}
                            </td>
                            <td className="py-2 font-mono text-[11px] text-slate-400 break-all">
                              {JSON.stringify(log.details || {})}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        ) : null}
      </main>
    </div>
  );
}
