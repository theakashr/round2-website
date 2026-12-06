import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Ban,
  Copy,
  Download,
  Eye,
  KeyRound,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import type {
  ProvisionedCredentialOnce,
  RegisteredTeamsSummary,
  TeamCredentialRow,
} from '../../types/round2';
import {
  bulkProvisionCredentials,
  deleteRegisteredTeamAccount,
  downloadAdminProtectedFile,
  fetchTeamCredentialsList,
  Round2ApiError,
  setSingleTeamCredential,
  setTeamCredentialActive,
  triggerBlobDownload,
} from '../../lib/apiClient';
import { ROUND2_MAX_DISPLAY_MARKS, convertRawTo50, formatScoreOutOf50 } from '../../lib/scoring';
import { ConfirmActionModal } from './ConfirmActionModal';

export interface CachedCredentialsPayload {
  teams: TeamCredentialRow[];
  summary: RegisteredTeamsSummary;
  fetchedAt: number;
}

interface TeamCredentialsTabProps {
  eventId: string;
  onBanner: (type: 'success' | 'error' | 'info', message: string) => void;
  cachedData?: CachedCredentialsPayload | null;
  onCacheUpdate?: (payload: CachedCredentialsPayload) => void;
  onRateLimit?: (err: Round2ApiError) => void;
  onTeamsMutated?: () => void | Promise<void>;
}

const EMPTY_SUMMARY: RegisteredTeamsSummary = {
  totalRegistered: 0,
  totalParticipantsCount: 0,
  pendingCount: 0,
  approvedCount: 0,
  rejectedCount: 0,
  activeQuizParticipants: 0,
  submittedCount: 0,
};

function escapeCsv(val: string | number | null | undefined): string {
  const str = val === null || val === undefined ? '' : String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function quizStatusLabel(status: TeamCredentialRow['quizStatus']): { text: string; cls: string } {
  if (status === 'in_progress') {
    return { text: 'In Progress', cls: 'border-sky-500/40 bg-sky-500/15 text-sky-300' };
  }
  if (status === 'submitted' || status === 'auto_submitted') {
    return {
      text: status === 'auto_submitted' ? 'Auto Submitted' : 'Submitted',
      cls: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
    };
  }
  return { text: 'Not Started', cls: 'border-slate-700 bg-slate-900 text-slate-400' };
}

export function TeamCredentialsTab({
  eventId,
  onBanner,
  cachedData = null,
  onCacheUpdate,
  onRateLimit,
  onTeamsMutated,
}: TeamCredentialsTabProps) {
  const [teams, setTeams] = useState<TeamCredentialRow[]>(() => cachedData?.teams || []);
  const [summary, setSummary] = useState<RegisteredTeamsSummary>(
    () => cachedData?.summary || EMPTY_SUMMARY
  );
  const [loading, setLoading] = useState(() => !cachedData);
  const [refreshingTeams, setRefreshingTeams] = useState(false);
  const inFlightTeamsRef = useRef<{ eventId: string; promise: Promise<void> } | null>(null);
  const onCacheUpdateRef = useRef(onCacheUpdate);
  const onRateLimitRef = useRef(onRateLimit);

  useEffect(() => {
    onCacheUpdateRef.current = onCacheUpdate;
    onRateLimitRef.current = onRateLimit;
  }, [onCacheUpdate, onRateLimit]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [oneTimeReveal, setOneTimeReveal] = useState<ProvisionedCredentialOnce[]>([]);
  const [conflicts, setConflicts] = useState<
    Array<{ ticketId: string; ticketCode: string; teamName: string; reason: string }>
  >([]);

  // Search & filter controls
  const [searchQuery, setSearchQuery] = useState('');
  const [quizFilter, setQuizFilter] = useState<'all' | 'not_started' | 'in_progress' | 'submitted'>('all');
  const [accountFilter, setAccountFilter] = useState<
    'all' | 'self_registered' | 'admin_provisioned' | 'deactivated'
  >('all');

  // Team details modal
  const [detailTeam, setDetailTeam] = useState<TeamCredentialRow | null>(null);

  // Delete unregistered / unattempted team confirmation dialog
  const [deleteTarget, setDeleteTarget] = useState<TeamCredentialRow | null>(null);
  const [deletingTeam, setDeletingTeam] = useState(false);

  // Single credential reset / provision modal
  const [editingTeam, setEditingTeam] = useState<TeamCredentialRow | null>(null);
  const [customPassword, setCustomPassword] = useState('');
  const [teamAlias, setTeamAlias] = useState('');
  const [savingSingle, setSavingSingle] = useState(false);

  // Activate / Deactivate modal
  const [toggleTarget, setToggleTarget] = useState<TeamCredentialRow | null>(null);
  const [toggling, setToggling] = useState(false);

  const loadTeams = useCallback(
    async (force = false) => {
      if (!force && inFlightTeamsRef.current?.eventId === eventId) {
        return inFlightTeamsRef.current.promise;
      }
      setRefreshingTeams(true);
      const work = (async () => {
        try {
          const res = await fetchTeamCredentialsList(eventId);
          const nextTeams = res.teams || [];
          const nextSummary = res.summary || EMPTY_SUMMARY;
          setTeams(nextTeams);
          setSummary(nextSummary);
          onCacheUpdateRef.current?.({
            teams: nextTeams,
            summary: nextSummary,
            fetchedAt: Date.now(),
          });
        } catch (err) {
          if (err instanceof Round2ApiError && err.status === 429) {
            onRateLimitRef.current?.(err);
            onBanner('info', err.message || 'Rate limit reached. Preserving loaded team directory.');
            return;
          }
          onBanner('error', err instanceof Error ? err.message : 'Failed to load registered teams.');
        } finally {
          if (inFlightTeamsRef.current?.eventId === eventId) {
            inFlightTeamsRef.current = null;
          }
          setLoading(false);
          setRefreshingTeams(false);
        }
      })();
      inFlightTeamsRef.current = { eventId, promise: work };
      return work;
    },
    [eventId, onBanner]
  );

  useEffect(() => {
    const isFresh =
      cachedData !== null && Date.now() - cachedData.fetchedAt < 15_000;
    if (isFresh) return;
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      await loadTeams(false);
    });
    return () => {
      cancelled = true;
    };
  }, [loadTeams, cachedData]);

  const filteredTeams = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return teams.filter((t) => {
      if (quizFilter === 'submitted') {
        if (t.quizStatus !== 'submitted' && t.quizStatus !== 'auto_submitted') return false;
      } else if (quizFilter !== 'all' && t.quizStatus !== quizFilter) {
        return false;
      }
      if (accountFilter === 'self_registered' && t.registrationSource !== 'self_registered') {
        return false;
      }
      if (accountFilter === 'admin_provisioned' && t.registrationSource !== 'admin_provisioned') {
        return false;
      }
      if (accountFilter === 'deactivated' && !(t.provisioned && !t.isActive)) {
        return false;
      }
      if (q) {
        const hay = [
          t.teamName,
          t.ticketCode,
          t.leaderName,
          ...(t.memberNames || []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [teams, searchQuery, quizFilter, accountFilter]);

  async function syncAllViews() {
    await loadTeams(true);
    if (onTeamsMutated) {
      await onTeamsMutated();
    }
  }

  async function handleBulkProvision() {
    setBulkBusy(true);
    try {
      const res = await bulkProvisionCredentials(eventId);
      setOneTimeReveal(res.provisioned || []);
      setConflicts(res.conflicts || []);
      if ((res.provisioned || []).length === 0 && (res.conflicts || []).length === 0) {
        onBanner('info', 'All confirmed pre-registered teams already have credentials provisioned.');
      } else {
        onBanner(
          'success',
          `Generated ${res.provisioned.length} team password(s). Download the CSV before leaving this view.`
        );
      }
      await syncAllViews();
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Bulk provisioning failed.');
    } finally {
      setBulkBusy(false);
    }
  }

  function downloadOneTimeCsv() {
    if (oneTimeReveal.length === 0) return;
    const headers = ['Ticket Code', 'Team Name', 'Temporary Password', 'Leader Name', 'Leader Email'];
    const lines = [
      headers.join(','),
      ...oneTimeReveal.map((r) =>
        [r.ticketCode, r.teamName, r.temporaryPassword, r.leaderName, r.leaderEmail]
          .map(escapeCsv)
          .join(',')
      ),
    ].join('\r\n');
    const blob = new Blob([lines], { type: 'text/csv;charset=utf-8' });
    triggerBlobDownload(
      blob,
      `Round2_Team_Passwords_${eventId}_${new Date().toISOString().slice(0, 10)}.csv`
    );
  }

  async function handleExportTeamsCsv() {
    try {
      const params = new URLSearchParams({ eventId, format: 'csv' });
      if (quizFilter !== 'all' && quizFilter !== 'submitted') params.set('quizStatus', quizFilter);
      await downloadAdminProtectedFile(
        `/api/round2/credentials?${params.toString()}`,
        `Round2_Registered_Teams_${eventId}_${new Date().toISOString().slice(0, 10)}.csv`
      );
      onBanner('success', 'Exported registered teams CSV (credentials & hashes excluded).');
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'CSV export failed.');
    }
  }

  async function confirmDeleteTeam() {
    if (!deleteTarget) return;
    setDeletingTeam(true);
    try {
      const res = await deleteRegisteredTeamAccount({
        eventId,
        ticketId: deleteTarget.ticketId,
      });
      onBanner(
        'success',
        `Deleted team "${res.teamName}" (${res.ticketCode}) and released its team name.`
      );
      setDeleteTarget(null);
      setDetailTeam(null);
      await syncAllViews();
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to delete registered team.');
    } finally {
      setDeletingTeam(false);
    }
  }

  async function handleSaveSingle(e: React.FormEvent) {
    e.preventDefault();
    if (!editingTeam) return;
    setSavingSingle(true);
    try {
      const res = await setSingleTeamCredential({
        eventId,
        ticketId: editingTeam.ticketId,
        customPassword: customPassword.trim(),
        teamAlias: teamAlias.trim(),
      });
      if (res.temporaryPassword) {
        setOneTimeReveal((prev) => [
          {
            ticketId: res.credential.ticketId,
            ticketCode: res.credential.ticketCode,
            teamName: res.credential.teamName,
            leaderName: res.credential.leaderName,
            leaderEmail: res.credential.leaderEmail,
            temporaryPassword: res.temporaryPassword!,
          },
          ...prev.filter((p) => p.ticketId !== res.credential.ticketId),
        ]);
      }
      onBanner(
        'success',
        `Updated password for "${res.credential.teamName}" (token v${res.credential.tokenVersion}). Prior team sessions immediately invalidated.`
      );
      setEditingTeam(null);
      setCustomPassword('');
      setTeamAlias('');
      await syncAllViews();
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to update team password.');
    } finally {
      setSavingSingle(false);
    }
  }

  async function confirmToggleActive() {
    if (!toggleTarget) return;
    setToggling(true);
    try {
      const nextActive = !toggleTarget.isActive;
      await setTeamCredentialActive({
        eventId,
        ticketId: toggleTarget.ticketId,
        isActive: nextActive,
      });
      onBanner(
        'success',
        nextActive
          ? `Activated team "${toggleTarget.teamName}".`
          : `Deactivated "${toggleTarget.teamName}" and terminated active sessions.`
      );
      setToggleTarget(null);
      setDetailTeam(null);
      await syncAllViews();
    } catch (err) {
      onBanner('error', err instanceof Error ? err.message : 'Failed to update team activation.');
    } finally {
      setToggling(false);
    }
  }

  const unprovisionedLegacy = teams.filter(
    (t) => !t.provisioned && t.paymentVerified
  ).length;

  const totalParticipants =
    summary.totalParticipantsCount ??
    teams.reduce((sum, t) => sum + (t.membersCount || 0), 0);

  return (
    <div className="space-y-6">
      {/* SUMMARY STATS BAR */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-4">
          <p className="text-[11px] text-slate-400 flex items-center gap-1.5">
            <Users className="h-3.5 w-3.5 text-sky-400" />
            Total Registered Teams
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-slate-100">
            {summary.totalRegistered}
          </p>
        </div>

        <div className="rounded-2xl border border-emerald-500/35 bg-[#0B1120] p-4">
          <p className="text-[11px] text-emerald-300 flex items-center gap-1.5">
            <Users className="h-3.5 w-3.5" />
            Total Participants
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-emerald-300">
            {totalParticipants}
          </p>
          <p className="mt-0.5 text-[10px] text-slate-400">
            Across {summary.totalRegistered} team(s)
          </p>
        </div>

        <div className="rounded-2xl border border-sky-500/35 bg-[#0B1120] p-4">
          <p className="text-[11px] text-sky-300 flex items-center gap-1.5">
            <Activity className="h-3.5 w-3.5" />
            Active Quiz Participants
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-sky-300">
            {summary.activeQuizParticipants}
          </p>
        </div>

        <div className="rounded-2xl border border-slate-700 bg-[#0B1120] p-4">
          <p className="text-[11px] text-slate-300 flex items-center gap-1.5">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            Submitted Attempts
          </p>
          <p className="mt-1 font-mono text-2xl font-bold text-slate-100">
            {summary.submittedCount}
          </p>
        </div>
      </div>

      {/* HEADER ACTIONS + FILTERS */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6 space-y-4">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-sky-400" />
              Registered Teams &amp; Participation
            </h3>
            <p className="mt-1 text-xs text-slate-400">
              View team names, leaders, and team member counts. Teams can sign in immediately after
              creating an account; delete unregistered team accounts that have not started Round 2.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={refreshingTeams}
              onClick={() => void loadTeams(true)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200 hover:border-slate-500 disabled:opacity-55"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingTeams ? 'animate-spin' : ''}`} />
              {refreshingTeams ? 'Refreshing…' : 'Refresh'}
            </button>
            {unprovisionedLegacy > 0 && (
              <button
                type="button"
                disabled={bulkBusy}
                onClick={() => void handleBulkProvision()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-500/15 px-3.5 py-2 text-xs font-bold text-sky-300 hover:bg-sky-500/25 disabled:opacity-45"
              >
                <Sparkles className="h-3.5 w-3.5" />
                {bulkBusy ? 'Generating…' : `Provision Pre-Registered (${unprovisionedLegacy})`}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleExportTeamsCsv()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400"
            >
              <Download className="h-3.5 w-3.5" />
              Export Team List CSV
            </button>
          </div>
        </div>

        {/* SEARCH & FILTER BAR */}
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3 pt-2 border-t border-slate-800/80">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              aria-label="Search registered teams"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search team, leader, member, code…"
              className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-8 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
            />
          </div>

          <select
            aria-label="Filter by quiz participation status"
            value={quizFilter}
            onChange={(e) =>
              setQuizFilter(e.target.value as 'all' | 'not_started' | 'in_progress' | 'submitted')
            }
            className="rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 text-xs text-slate-100 focus:border-sky-400 focus:outline-none"
          >
            <option value="all">All Quiz Participation</option>
            <option value="not_started">Not Started</option>
            <option value="in_progress">In Progress ({summary.activeQuizParticipants})</option>
            <option value="submitted">Submitted ({summary.submittedCount})</option>
          </select>

          <select
            aria-label="Filter by team account source"
            value={accountFilter}
            onChange={(e) =>
              setAccountFilter(
                e.target.value as 'all' | 'self_registered' | 'admin_provisioned' | 'deactivated'
              )
            }
            className="rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 text-xs text-slate-100 focus:border-sky-400 focus:outline-none"
          >
            <option value="all">All Sources &amp; States</option>
            <option value="self_registered">Self-Registered Teams</option>
            <option value="admin_provisioned">Pre-Registered / Provisioned</option>
            <option value="deactivated">Deactivated Accounts</option>
          </select>
        </div>
      </div>

      {/* ONE-TIME ADMIN PASSWORD RESET / PROVISION REVEAL BOX */}
      {oneTimeReveal.length > 0 && (
        <div className="rounded-2xl border border-emerald-500/45 bg-emerald-500/10 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h4 className="text-sm font-bold text-emerald-300 flex items-center gap-2">
                <ShieldCheck className="h-4 w-4" />
                One-Time Temporary Passwords ({oneTimeReveal.length})
              </h4>
              <p className="mt-0.5 text-xs text-emerald-200/80">
                Shown once for distribution. Stored hashed via `scrypt`; never re-shown later.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={downloadOneTimeCsv}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-400 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-300"
              >
                <Download className="h-3.5 w-3.5" />
                Download One-Time CSV
              </button>
              <button
                type="button"
                onClick={() => setOneTimeReveal([])}
                className="rounded-xl border border-emerald-500/40 px-3 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20"
              >
                Clear View
              </button>
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-emerald-500/30 bg-[#060913]">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] uppercase text-slate-400">
                  <th className="px-3.5 py-2">Code</th>
                  <th className="px-3.5 py-2">Team Name</th>
                  <th className="px-3.5 py-2">Temporary Password</th>
                  <th className="px-3.5 py-2">Leader</th>
                  <th className="px-3.5 py-2 text-right">Copy</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {oneTimeReveal.map((row) => (
                  <tr key={row.ticketId}>
                    <td className="px-3.5 py-2 font-mono text-sky-300">{row.ticketCode}</td>
                    <td className="px-3.5 py-2 font-semibold text-slate-100">{row.teamName}</td>
                    <td className="px-3.5 py-2 font-mono font-bold text-emerald-300">
                      {row.temporaryPassword}
                    </td>
                    <td className="px-3.5 py-2 text-slate-400">{row.leaderName}</td>
                    <td className="px-3.5 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(
                            `Team: ${row.teamName}\nPassword: ${row.temporaryPassword}`
                          );
                          onBanner('info', `Copied password for ${row.teamName}`);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:border-sky-400"
                      >
                        <Copy className="h-3 w-3" /> Copy
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* COLLISION WARNINGS */}
      {conflicts.length > 0 && (
        <div className="rounded-xl border border-amber-500/45 bg-amber-500/10 p-4 text-xs text-amber-200 space-y-1.5">
          <p className="font-bold flex items-center gap-1.5 text-amber-300">
            <AlertTriangle className="h-4 w-4" />
            Skipped Team-Name Collisions ({conflicts.length}) — Provision Manually with Alias:
          </p>
          {conflicts.map((c) => (
            <p key={c.ticketId}>
              • <span className="font-mono">{c.ticketCode}</span> ({c.teamName}): {c.reason}
            </p>
          ))}
        </div>
      )}

      {/* REGISTERED TEAMS TABLE */}
      <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-5 sm:p-6">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-bold text-slate-100">
            Registered Teams ({filteredTeams.length}
            {filteredTeams.length !== teams.length ? ` of ${teams.length}` : ''})
          </h4>
        </div>

        {loading ? (
          <p className="py-10 text-center text-xs text-slate-400">Loading registered teams…</p>
        ) : filteredTeams.length === 0 ? (
          <p className="py-10 text-center text-xs text-slate-400">
            No registered teams match the selected search/filters.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] uppercase tracking-wider text-slate-400">
                  <th className="py-2.5 pr-3">Team Name</th>
                  <th className="py-2.5 pr-3">Leader Name</th>
                  <th className="py-2.5 pr-3">Team Count &amp; Members</th>
                  <th className="py-2.5 pr-3">Registered</th>
                  <th className="py-2.5 pr-3">Quiz Status</th>
                  <th className="py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {filteredTeams.map((t) => {
                  const qStatus = quizStatusLabel(t.quizStatus);
                  const canDelete = t.quizStatus === 'not_started';
                  return (
                    <tr key={t.ticketId} className="hover:bg-slate-900/50 align-top">
                      <td className="py-3 pr-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-slate-100">{t.teamName}</span>
                          {t.nameCollision && (
                            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-300">
                              Collision
                            </span>
                          )}
                          {t.provisioned && !t.isActive && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-red-500/40 bg-red-500/10 px-2 py-0.5 text-[10px] font-semibold text-red-300">
                              <Ban className="h-3 w-3" /> Deactivated
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] text-sky-400">{t.ticketCode}</span>
                          <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-slate-300">
                            {t.registrationSource === 'self_registered' ? 'Self-Reg' : 'Vyoma'}
                          </span>
                          {!t.provisioned && (
                            <span className="text-[10px] text-amber-300">Needs Password</span>
                          )}
                        </div>
                      </td>

                      <td className="py-3 pr-3 text-slate-200 font-medium">{t.leaderName}</td>

                      <td className="py-3 pr-3">
                        <div className="flex flex-col items-start gap-1.5 max-w-xs">
                          <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 font-mono text-[10px] font-bold text-sky-300">
                            {t.membersCount} {t.membersCount === 1 ? 'Member' : 'Members'}
                          </span>
                          <div className="flex flex-wrap gap-1">
                            {(t.memberNames || []).map((member, idx) => (
                              <span
                                key={`${t.ticketId}-m-${idx}`}
                                className="rounded border border-slate-800 bg-[#060913] px-2 py-0.5 text-[11px] text-slate-300"
                              >
                                {member}
                              </span>
                            ))}
                          </div>
                        </div>
                      </td>

                      <td className="py-3 pr-3 whitespace-nowrap font-mono text-[11px] text-slate-400">
                        {t.registeredAt ? new Date(t.registeredAt).toLocaleString() : '—'}
                      </td>

                      <td className="py-3 pr-3">
                        <div className="flex flex-col items-start gap-1">
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold uppercase ${qStatus.cls}`}
                          >
                            {qStatus.text}
                          </span>
                          {t.rawScore !== null && (
                            <div className="font-mono text-[11px] text-slate-300">
                              <span className="font-semibold text-sky-300">
                                {formatScoreOutOf50(
                                  t.round2Points ?? convertRawTo50(t.rawScore, t.maxRawScore ?? 120)
                                )}{' '}
                                / {ROUND2_MAX_DISPLAY_MARKS}
                              </span>
                              <p className="text-[10px] text-slate-500">
                                Raw: {t.rawScore} / {t.maxRawScore ?? 120}
                              </p>
                            </div>
                          )}
                        </div>
                      </td>

                      <td className="py-3 text-right">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDetailTeam(t)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:border-sky-400"
                          >
                            <Eye className="h-3 w-3" />
                            Details
                          </button>

                          <button
                            type="button"
                            disabled={!t.provisioned && !t.paymentVerified}
                            onClick={() => {
                              setEditingTeam(t);
                              setCustomPassword('');
                              setTeamAlias(
                                t.nameCollision ? `${t.teamName} (${t.ticketCode})` : t.teamName
                              );
                            }}
                            className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-sky-300 hover:border-sky-400 disabled:opacity-40"
                          >
                            {t.provisioned ? 'Reset Password' : 'Provision'}
                          </button>

                          {t.provisioned && (
                            <button
                              type="button"
                              onClick={() => setToggleTarget(t)}
                              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold ${
                                t.isActive
                                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                                  : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                              }`}
                            >
                              {t.isActive ? 'Deactivate' : 'Activate'}
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={!canDelete}
                            title={
                              canDelete
                                ? 'Delete unregistered or unused team account'
                                : 'Cannot delete a team that has already started or submitted Round 2'
                            }
                            onClick={() => setDeleteTarget(t)}
                            className="inline-flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 px-2.5 py-1 text-[11px] font-semibold text-red-300 hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-3 w-3" />
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* VIEW TEAM DETAILS MODAL */}
      {detailTeam && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-labelledby="team-details-title"
        >
          <div className="w-full max-w-lg rounded-2xl border border-slate-700 bg-[#0B1120] p-6 space-y-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-bold text-sky-400">
                    {detailTeam.ticketCode}
                  </span>
                  <span className="rounded-full border border-slate-700 bg-slate-900 px-2.5 py-0.5 font-mono text-[10px] font-bold text-slate-200">
                    {detailTeam.membersCount}{' '}
                    {detailTeam.membersCount === 1 ? 'Member' : 'Members'}
                  </span>
                  {detailTeam.provisioned && !detailTeam.isActive && (
                    <span className="rounded-full border border-red-500/40 bg-red-500/15 px-2 py-0.5 text-[10px] font-bold uppercase text-red-300">
                      Deactivated
                    </span>
                  )}
                </div>
                <h4 id="team-details-title" className="mt-2 text-lg font-bold text-slate-100">
                  {detailTeam.teamName}
                </h4>
                <p className="text-[11px] text-slate-400">
                  Normalized key: <span className="font-mono">{detailTeam.normalizedTeamName}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setDetailTeam(null)}
                aria-label="Close team details"
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-2.5 text-xs">
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Team Leader</span>
                <span className="font-semibold text-slate-100">{detailTeam.leaderName}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Registration Source</span>
                <span className="text-slate-200">
                  {detailTeam.registrationSource === 'self_registered'
                    ? 'Self-Registered Team Portal'
                    : 'Pre-Registered Vyoma Pass'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Registered At</span>
                <span className="font-mono text-slate-200">
                  {detailTeam.registeredAt
                    ? new Date(detailTeam.registeredAt).toLocaleString()
                    : '—'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Last Login</span>
                <span className="font-mono text-slate-200">
                  {detailTeam.lastLoginAt
                    ? new Date(detailTeam.lastLoginAt).toLocaleString()
                    : 'Never'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Quiz Status</span>
                <span className="text-slate-200">
                  {quizStatusLabel(detailTeam.quizStatus).text}
                  {detailTeam.rawScore !== null
                    ? ` · ${formatScoreOutOf50(
                        detailTeam.round2Points ??
                          convertRawTo50(detailTeam.rawScore, detailTeam.maxRawScore ?? 120)
                      )} / ${ROUND2_MAX_DISPLAY_MARKS} (Raw: ${detailTeam.rawScore} / ${detailTeam.maxRawScore ?? 120})`
                    : ''}
                </span>
              </div>
              {detailTeam.reviewedBy && (
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Reviewed By</span>
                  <span className="text-slate-200">
                    {detailTeam.reviewedBy}{' '}
                    {detailTeam.reviewedAt
                      ? `(${new Date(detailTeam.reviewedAt).toLocaleString()})`
                      : ''}
                  </span>
                </div>
              )}
              {detailTeam.rejectionReason && (
                <div className="rounded-lg border border-red-500/35 bg-red-500/10 p-2.5 text-red-200">
                  Rejection Reason: {detailTeam.rejectionReason}
                </div>
              )}
            </div>

            <div>
              <p className="mb-2 text-xs font-semibold text-slate-300">
                All Team Members ({detailTeam.membersCount})
              </p>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {(detailTeam.memberNames || []).map((m, idx) => (
                  <div
                    key={`${detailTeam.ticketId}-detail-m-${idx}`}
                    className="rounded-lg border border-slate-800 bg-[#060913] px-3 py-2 text-xs text-slate-200"
                  >
                    <span className="font-mono text-[10px] text-sky-400 mr-1.5">#{idx + 1}</span>
                    {m}
                    {idx === 0 && (
                      <span className="ml-1.5 text-[10px] text-emerald-400">(Leader)</span>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap justify-end gap-2 border-t border-slate-800 pt-3">
              {detailTeam.quizStatus === 'not_started' && (
                <button
                  type="button"
                  onClick={() => setDeleteTarget(detailTeam)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-red-500/45 bg-red-500/15 px-3.5 py-2 text-xs font-bold text-red-300 hover:bg-red-500/25"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete Team Account
                </button>
              )}
              <button
                type="button"
                onClick={() => setDetailTeam(null)}
                className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-200"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SINGLE TEAM PASSWORD RESET / PROVISION MODAL */}
      {editingTeam && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
        >
          <form
            onSubmit={handleSaveSingle}
            className="w-full max-w-md rounded-2xl border border-slate-700 bg-[#0B1120] p-6 space-y-4 shadow-2xl"
          >
            <div>
              <h4 className="text-base font-bold text-slate-100">
                {editingTeam.provisioned ? 'Reset Team Password' : 'Provision Team Credential'}
              </h4>
              <p className="mt-1 text-xs text-slate-400">
                {editingTeam.ticketCode} · Leader: {editingTeam.leaderName}
              </p>
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                Login Team Name (unique per event)
              </label>
              <input
                type="text"
                required
                value={teamAlias}
                onChange={(e) => setTeamAlias(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 text-xs text-slate-100 focus:border-sky-400 focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-slate-300">
                New Custom Password (optional; leave blank to auto-generate)
              </label>
              <input
                type="text"
                value={customPassword}
                onChange={(e) => setCustomPassword(e.target.value)}
                placeholder="Min 8 chars (letter + number) or leave blank"
                className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3 py-2 font-mono text-xs text-slate-100 focus:border-sky-400 focus:outline-none"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={savingSingle}
                onClick={() => setEditingTeam(null)}
                className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingSingle}
                className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-sky-400"
              >
                <UserCheck className="h-3.5 w-3.5" />
                {savingSingle ? 'Saving…' : 'Reset & Revoke Old Sessions'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* DELETE TEAM ACCOUNT CONFIRMATION DIALOG */}
      <ConfirmActionModal
        open={deleteTarget !== null}
        title={`Delete Team "${deleteTarget?.teamName}"?`}
        description="Removes this unregistered or unused team account, revokes any credentials, and frees its team name so a valid team can register. Deletion is blocked automatically if any Round 2 quiz attempt exists."
        details={
          deleteTarget
            ? [
                `Team Code: ${deleteTarget.ticketCode}`,
                `Leader: ${deleteTarget.leaderName}`,
                `Members (${deleteTarget.membersCount}): ${deleteTarget.memberNames.join(', ')}`,
              ]
            : undefined
        }
        confirmLabel="Delete Team Account"
        severity="danger"
        busy={deletingTeam}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDeleteTeam}
      />

      {/* ACTIVATE / DEACTIVATE CONFIRMATION DIALOG */}
      <ConfirmActionModal
        open={toggleTarget !== null}
        title={
          toggleTarget?.isActive
            ? `Deactivate Team "${toggleTarget.teamName}"?`
            : `Activate Team "${toggleTarget?.teamName}"?`
        }
        description={
          toggleTarget?.isActive
            ? 'Deactivating immediately invalidates active team sessions and blocks login & quiz access until reactivated.'
            : 'Activating restores sign-in access for this approved team using its existing team password.'
        }
        confirmLabel={toggleTarget?.isActive ? 'Deactivate Team' : 'Activate Team'}
        severity={toggleTarget?.isActive ? 'warning' : 'default'}
        busy={toggling}
        onCancel={() => setToggleTarget(null)}
        onConfirm={confirmToggleActive}
      />
    </div>
  );
}
