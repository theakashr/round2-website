import { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Eye,
  EyeOff,
  Search,
  ShieldAlert,
  Trophy,
  Users,
} from 'lucide-react';
import type { MonitorCounts, MonitorTeamRow, Round2LeaderboardResponse } from '../../types/round2';
import { downloadAdminProtectedFile, saveAdminQuizConfig } from '../../lib/apiClient';
import { ROUND2_MAX_DISPLAY_MARKS, convertRawTo50, formatScoreOutOf50 } from '../../lib/scoring';
import { ConfirmActionModal } from './ConfirmActionModal';

interface MonitorAndResultsTabProps {
  eventId: string;
  selectedSetId: string;
  leaderboardVisible: boolean;
  counts: MonitorCounts;
  teams: MonitorTeamRow[];
  leaderboard: Round2LeaderboardResponse;
  onRefresh: () => Promise<void>;
  onBanner: (type: 'success' | 'error' | 'info', message: string) => void;
}

type FilterStatus = 'all' | 'in_progress' | 'submitted' | 'not_started';

function formatSeconds(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export function MonitorAndResultsTab({
  eventId,
  selectedSetId,
  leaderboardVisible,
  counts,
  teams,
  leaderboard,
  onRefresh,
  onBanner,
}: MonitorAndResultsTabProps) {
  const [filter, setFilter] = useState<FilterStatus>('all');
  const [search, setSearch] = useState('');
  const [confirmLbModal, setConfirmLbModal] = useState(false);
  const [togglingLb, setTogglingLb] = useState(false);

  const filteredTeams = useMemo(() => {
    const q = search.trim().toLowerCase();
    return teams.filter((t) => {
      if (filter === 'in_progress' && t.status !== 'in_progress') return false;
      if (filter === 'submitted' && t.status !== 'submitted' && t.status !== 'auto_submitted') return false;
      if (filter === 'not_started' && t.status !== 'not_started') return false;
      if (!q) return true;
      return (
        t.teamCode.toLowerCase().includes(q) ||
        t.teamName.toLowerCase().includes(q) ||
        t.leaderName.toLowerCase().includes(q)
      );
    });
  }, [teams, filter, search]);

  async function togglePublishLeaderboard() {
    setTogglingLb(true);
    const nextVisible = !leaderboardVisible;
    try {
      await saveAdminQuizConfig(eventId, { leaderboardVisible: nextVisible });
      onBanner(
        'success',
        nextVisible ? 'Public /results leaderboard published.' : 'Public /results leaderboard hidden.'
      );
      setConfirmLbModal(false);
      await onRefresh();
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to update visibility.');
    } finally {
      setTogglingLb(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
            <Trophy className="h-4 w-4 text-amber-400" />
            Monitoring, Standings &amp; Exports
          </h3>
          <p className="mt-0.5 text-xs text-slate-400">
            Scores stay strictly hidden from participants on `/results` until published.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setConfirmLbModal(true)}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-bold ${
              leaderboardVisible
                ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                : 'border-amber-500/45 bg-amber-500/15 text-amber-300'
            }`}
          >
            {leaderboardVisible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            {leaderboardVisible ? 'Published on /results (Hide)' : 'Hidden (Publish to /results)'}
          </button>

          <button
            type="button"
            onClick={() =>
              void downloadAdminProtectedFile(
                `/api/round2/admin?eventId=${encodeURIComponent(eventId)}&export=results`,
                `Round2_Results_${eventId}.csv`
              ).catch((err) => onBanner('error', err instanceof Error ? err.message : 'Export failed'))
            }
            className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400"
          >
            <Download className="h-3.5 w-3.5" />
            Export Results CSV
          </button>

          {selectedSetId && (
            <button
              type="button"
              onClick={() =>
                void downloadAdminProtectedFile(
                  `/api/round2/admin?eventId=${encodeURIComponent(eventId)}&setId=${encodeURIComponent(selectedSetId)}&export=questions`,
                  `Round2_Questions_${selectedSetId}.csv`
                ).catch((err) => onBanner('error', err instanceof Error ? err.message : 'Export failed'))
              }
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200"
            >
              <Download className="h-3.5 w-3.5" />
              Questions CSV
            </button>
          )}
        </div>
      </div>

      {/* LIVE TEAM MONITORING */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <Users className="h-4 w-4 text-sky-400" />
            <h4 className="text-sm font-bold text-slate-100">Team Attempt Monitor ({teams.length})</h4>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              {(
                [
                  ['all', `All (${counts.totalConfirmed})`],
                  ['in_progress', `In Progress (${counts.inProgress})`],
                  [
                    'submitted',
                    `Submitted (${counts.manualSubmitted ?? counts.submitted} manual · ${counts.autoSubmitted ?? 0} auto)`,
                  ],
                  ['not_started', `Not Started (${counts.notStarted})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilter(key)}
                  className={`rounded-full border px-2.5 py-0.5 font-semibold ${
                    filter === key
                      ? 'border-sky-400 bg-sky-500/20 text-sky-300'
                      : 'border-slate-700 bg-slate-900 text-slate-400'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search team or code…"
              className="w-52 rounded-xl border border-slate-700 bg-[#060913] pl-8 pr-3 py-1.5 text-xs text-slate-100"
            />
          </div>
        </div>

        {filteredTeams.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-400">No teams match this filter.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                  <th className="py-2 pr-3">Team</th>
                  <th className="py-2 pr-3">Leader / Batch</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Last Save / Time</th>
                  <th className="py-2 pr-3">Proctoring</th>
                  <th className="py-2 text-right">R2 Score (/50)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredTeams.map((t) => {
                  const flagged = t.tabSwitchCount > 0 || t.fullscreenExitCount > 0;
                  const maxRaw = t.maxRawScore ?? 120;
                  const normScore =
                    t.rawScore !== null
                      ? t.round2Points ?? convertRawTo50(t.rawScore, maxRaw)
                      : null;
                  return (
                    <tr key={t.ticketId} className="hover:bg-slate-900/50">
                      <td className="py-2.5 pr-3">
                        <p className="font-semibold text-slate-100">{t.teamName}</p>
                        <p className="font-mono text-[11px] text-sky-400">{t.teamCode}</p>
                      </td>
                      <td className="py-2.5 pr-3 text-slate-300">
                        <p>{t.leaderName}</p>
                        <p className="text-[11px] text-slate-500">Batch #{t.batchNumber}</p>
                      </td>
                      <td className="py-2.5 pr-3">
                        <span
                          className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase ${
                            t.status === 'submitted' || t.status === 'auto_submitted'
                              ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                              : t.status === 'in_progress'
                                ? 'border-sky-500/35 bg-sky-500/15 text-sky-300'
                                : 'border-slate-700 bg-slate-900 text-slate-400'
                          }`}
                        >
                          {t.status.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="py-2.5 pr-3 text-slate-300">
                        <p>{t.lastSavedAt ? new Date(t.lastSavedAt).toLocaleTimeString() : '—'}</p>
                        <p className="text-[11px] text-slate-500">{formatSeconds(t.timeTakenSeconds)}</p>
                      </td>
                      <td className="py-2.5 pr-3">
                        {flagged ? (
                          <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-200">
                            <ShieldAlert className="h-3 w-3" />
                            Tab: {t.tabSwitchCount} · FS: {t.fullscreenExitCount}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" /> Clean
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 text-right font-mono">
                        {normScore !== null ? (
                          <div>
                            <span className="font-bold text-amber-300">
                              {formatScoreOutOf50(normScore)} / {ROUND2_MAX_DISPLAY_MARKS}
                            </span>
                            <p className="text-[10px] text-slate-500">
                              Raw: {t.rawScore} / {maxRaw}
                            </p>
                          </div>
                        ) : (
                          <span className="text-slate-600">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* AUTHORIZED LEADERBOARD PREVIEW */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-bold text-slate-100">
            Authorized Leaderboard Preview ({leaderboard.rows.length})
          </h4>
          {!leaderboardVisible && (
            <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-0.5 text-[11px] font-semibold text-amber-300">
              Unpublished on /results
            </span>
          )}
        </div>

        {leaderboard.rows.length === 0 ? (
          <p className="py-6 text-center text-xs text-slate-400">No submitted or scored teams yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                  <th className="py-2 pr-3">Rank</th>
                  <th className="py-2 pr-3">Team</th>
                  <th className="py-2 pr-3 text-right">Round 2 (/50)</th>
                  <th className="py-2 text-right">Time</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {leaderboard.rows.map((r) => (
                  <tr key={r.ticketId}>
                    <td className="py-2 pr-3 font-mono font-bold text-amber-300">#{r.rank}</td>
                    <td className="py-2 pr-3">
                      <p className="font-semibold text-slate-100">{r.teamName}</p>
                      <p className="font-mono text-[11px] text-slate-500">{r.teamCode}</p>
                    </td>
                    <td className="py-2 pr-3 text-right font-mono">
                      <span className="font-semibold text-emerald-300">
                        {formatScoreOutOf50(r.round2Points)} / {ROUND2_MAX_DISPLAY_MARKS}
                      </span>
                      <p className="text-[10px] text-slate-500">
                        Raw: {r.round2RawScore} / {r.maxRawScore ?? 120}
                      </p>
                    </td>
                    <td className="py-2 text-right font-mono text-slate-400">{formatSeconds(r.timeTakenSeconds)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmActionModal
        open={confirmLbModal}
        title={leaderboardVisible ? 'Hide Public Leaderboard?' : 'Publish Official Results?'}
        description={
          leaderboardVisible
            ? 'Immediately hides rankings on /results from teams and visitors.'
            : 'Makes computed Round 2 standings visible to everyone on /results.'
        }
        confirmLabel={leaderboardVisible ? 'Hide Results' : 'Publish Results'}
        severity={leaderboardVisible ? 'warning' : 'default'}
        busy={togglingLb}
        onCancel={() => setConfirmLbModal(false)}
        onConfirm={togglePublishLeaderboard}
      />
    </div>
  );
}
