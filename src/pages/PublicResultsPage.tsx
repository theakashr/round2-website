import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, Download, Lock, RefreshCw, Terminal, Trophy } from 'lucide-react';
import { fetchPublicLeaderboard, triggerBlobDownload } from '../lib/apiClient';
import { ROUND2_MAX_DISPLAY_MARKS, formatScoreOutOf50 } from '../lib/scoring';
import { useRound2Auth } from '../context/round2AuthStore';
import type { Round2LeaderboardResponse } from '../types/round2';

function formatSeconds(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export function PublicResultsPage() {
  const { team, admin } = useRound2Auth();
  const eventId = team?.eventId || 'evt-hackbiet';

  const [data, setData] = useState<Round2LeaderboardResponse>({ published: false, rows: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadLeaderboard = useCallback(async () => {
    try {
      const res = await fetchPublicLeaderboard(eventId);
      setData({
        published: Boolean(res.published),
        rows: res.published && Array.isArray(res.rows) ? res.rows : [],
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch standings.');
      setData({ published: false, rows: [] });
    } finally {
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      await loadLeaderboard();
    });
    const timer = setInterval(() => {
      if (!document.hidden) void loadLeaderboard();
    }, 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [loadLeaderboard]);

  async function handleExportPublicCsv() {
    const res = await fetch(`/api/round2/leaderboard?eventId=${encodeURIComponent(eventId)}&format=csv`, {
      method: 'GET',
      credentials: 'include',
    });
    if (!res.ok) return;
    const blob = await res.blob();
    triggerBlobDownload(blob, `Round2_Official_Standings_${eventId}.csv`);
  }

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100">
      <header className="border-b border-slate-800 bg-[#0B1120]/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-sky-500/40 bg-sky-500/15 text-sky-400">
              <Terminal className="h-4 w-4" />
            </div>
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-sky-400">
                INCEPTA • Official Standings
              </p>
              <p className="text-sm font-semibold text-slate-100">Round 2 Leaderboard</p>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            <Link
              to={team ? '/lobby' : '/login'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-sky-500/50"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {team ? 'Team Lobby' : 'Team Login'}
            </Link>
            {admin && (
              <Link
                to="/admin"
                className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-1.5 text-xs font-semibold text-sky-300"
              >
                Admin Console
              </Link>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-8 sm:px-6 space-y-6 animate-panel-in">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-5">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold text-slate-100 flex items-center gap-2.5">
              <Trophy className="h-6 w-6 text-amber-400" />
              Official Standings
            </h1>
            <p className="mt-1 text-xs text-slate-400">
              Published rankings calculated on PostgreSQL — Round 2 normalized to{' '}
              {ROUND2_MAX_DISPLAY_MARKS} marks ((raw / 120) × {ROUND2_MAX_DISPLAY_MARKS}),
              rounded to 2 decimal places.
            </p>
          </div>
          <div className="flex items-center gap-2.5">
            {data.published && data.rows.length > 0 && (
              <button
                type="button"
                onClick={() => void handleExportPublicCsv()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400"
              >
                <Download className="h-3.5 w-3.5" />
                Download CSV
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadLeaderboard()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 hover:border-slate-500"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
            {error}
          </div>
        )}

        {loading ? (
          <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-12 text-center text-sm text-slate-400">
            Checking leaderboard release status…
          </div>
        ) : !data.published ? (
          <div className="rounded-2xl border border-dashed border-slate-700 bg-[#0B1120] p-12 text-center space-y-3">
            <Lock className="mx-auto h-10 w-10 text-amber-400" />
            <h2 className="text-xl font-bold text-slate-100">Results Pending Official Release</h2>
            <p className="mx-auto max-w-md text-xs leading-relaxed text-slate-400">
              Participant scores and team rankings remain locked until the Round 2 Administrator
              explicitly publishes official results.
            </p>
          </div>
        ) : data.rows.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-700 bg-[#0B1120] p-12 text-center space-y-2">
            <Trophy className="mx-auto h-10 w-10 text-slate-500" />
            <h2 className="text-lg font-bold text-slate-200">Evaluations In Progress</h2>
            <p className="text-xs text-slate-400">No scored team entries have been finalized yet.</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border border-slate-800 bg-[#0B1120]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 bg-slate-950/60 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">Rank</th>
                  <th className="px-4 py-3">Team</th>
                  <th className="px-4 py-3 text-right">Round 2 (/50)</th>
                  <th className="px-4 py-3 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {data.rows.map((row) => (
                  <tr key={row.ticketId} className="hover:bg-slate-900/50">
                    <td className="px-4 py-3 font-mono font-bold text-amber-300">#{row.rank}</td>
                    <td className="px-4 py-3">
                      <p className="font-semibold text-slate-100">{row.teamName}</p>
                      <p className="font-mono text-[11px] text-slate-400">{row.teamCode}</p>
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-sm font-bold text-emerald-300">
                      {formatScoreOutOf50(row.round2Points)} / {ROUND2_MAX_DISPLAY_MARKS}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-slate-400">
                      {formatSeconds(row.timeTakenSeconds)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
}
