import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { CheckCircle2, Clock, LogOut, ShieldCheck, Trophy } from 'lucide-react';
import { useRound2Auth } from '../context/round2AuthStore';
import { fetchTeamQuizState } from '../lib/apiClient';
import { ROUND2_MAX_DISPLAY_MARKS, convertRawTo50, formatScoreOutOf50, resolveMaxRawMarks } from '../lib/scoring';
import type { Round2StateResponse } from '../types/round2';

export function SubmissionReceiptPage() {
  const { loading: authLoading, team, signOut } = useRound2Auth();
  const location = useLocation();
  const state = (location.state || {}) as {
    attempt?: {
      status?: string;
      submittedAt?: string | null;
      rawScore?: number | null;
      round2Points?: number | null;
    } | null;
    receipt?: {
      status?: string;
      submittedAt?: string | null;
      rawScore?: number | null;
      round2Points?: number | null;
    } | null;
    endedByAdmin?: boolean;
  };
  const [liveState, setLiveState] = useState<Round2StateResponse | null>(null);

  useEffect(() => {
    if (!team) return;
    let active = true;
    void fetchTeamQuizState(team.eventId || 'evt-hackbiet', { light: true })
      .then((res) => {
        if (active) setLiveState(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [team]);

  if (!authLoading && !team) {
    return <Navigate to="/login" replace />;
  }

  const routeInfo = state.receipt || state.attempt || null;
  const info = liveState?.attempt || routeInfo || { status: 'submitted', submittedAt: null };
  const isAuto = info.status === 'auto_submitted';
  const endedByAdmin = Boolean(state.endedByAdmin || liveState?.config?.state === 'ended');
  const resultsPublished = Boolean(liveState?.config?.leaderboardVisible);
  const maxRaw = liveState?.config ? resolveMaxRawMarks(liveState.config) : 120;
  const displayScore =
    resultsPublished && info.round2Points != null
      ? info.round2Points
      : resultsPublished && info.rawScore != null
        ? convertRawTo50(info.rawScore, maxRaw)
        : null;

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-lg animate-panel-in rounded-2xl border border-slate-800 bg-[#0B1120] p-8 text-center space-y-6 shadow-2xl">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-400">
          <CheckCircle2 className="h-7 w-7" />
        </div>

        <div className="space-y-2">
          <span className="inline-block rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-0.5 font-mono text-[11px] font-bold uppercase tracking-wider text-emerald-300">
            {isAuto ? 'Auto-Submitted' : 'Submission Confirmed'}
          </span>
          <h1 className="text-2xl font-bold text-slate-100">
            {endedByAdmin && isAuto
              ? 'Quiz Ended by Administrator'
              : 'Round 2 Attempt Recorded'}
          </h1>
          <p className="text-xs leading-relaxed text-slate-400">
            {endedByAdmin && isAuto ? (
              <>
                The administrator ended Round 2. Your team{' '}
                <span className="font-semibold text-slate-200">{team?.teamName}</span> (
                <span className="font-mono text-sky-300">{team?.ticketCode}</span>) had its
                saved answers automatically submitted and scored on PostgreSQL.
              </>
            ) : (
              <>
                Team <span className="font-semibold text-slate-200">{team?.teamName}</span> (
                <span className="font-mono text-sky-300">{team?.ticketCode}</span>) has locked its
                Round 2 answers securely in PostgreSQL.
              </>
            )}
          </p>
        </div>

        <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-2 text-left text-xs">
          <div className="flex items-center justify-between text-slate-300">
            <span className="flex items-center gap-1.5 text-slate-400">
              <Clock className="h-3.5 w-3.5" /> Submitted Time
            </span>
            <span className="font-mono font-semibold">
              {info.submittedAt ? new Date(info.submittedAt).toLocaleString() : 'Recorded on server'}
            </span>
          </div>
          <div className="flex items-center justify-between text-slate-300">
            <span className="flex items-center gap-1.5 text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5" /> Final Score
            </span>
            {displayScore !== null ? (
              <span className="font-mono font-bold text-emerald-300">
                {formatScoreOutOf50(displayScore)} / {ROUND2_MAX_DISPLAY_MARKS}
                {info.rawScore != null ? ` (Raw: ${info.rawScore} / ${maxRaw})` : ''}
              </span>
            ) : (
              <span className="text-amber-300 font-medium">
                Withheld until Admin publishes results
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-3">
          <Link
            to="/results"
            className="inline-flex items-center gap-2 rounded-xl bg-sky-500 px-5 py-2.5 text-xs font-bold text-slate-950 hover:bg-sky-400"
          >
            <Trophy className="h-4 w-4" />
            Check Official Leaderboard
          </Link>
          <button
            type="button"
            onClick={() => void signOut('team')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-300 hover:border-red-500/50 hover:text-red-300"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}
