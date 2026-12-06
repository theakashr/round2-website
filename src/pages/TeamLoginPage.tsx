import { useMemo, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  HelpCircle,
  KeyRound,
  LogIn,
  ShieldCheck,
  Terminal,
  Trophy,
  UserPlus,
  Users,
} from 'lucide-react';
import { useRound2Auth } from '../context/round2AuthStore';
import { registerTeamAccount, Round2ApiError } from '../lib/apiClient';
import type { TeamRegistrationConfirmation } from '../types/round2';

type AuthMode = 'signin' | 'signup';

function collapseSpaces(val: string): string {
  return val.trim().replace(/\s+/g, ' ');
}

function validateSignupClient(fields: {
  teamName: string;
  leaderName: string;
  member2: string;
  member3: string;
  member4: string;
  password: string;
  confirmPassword: string;
}): string | null {
  const team = collapseSpaces(fields.teamName);
  const leader = collapseSpaces(fields.leaderName);
  const m2 = collapseSpaces(fields.member2);
  const m3 = collapseSpaces(fields.member3);
  const m4 = collapseSpaces(fields.member4);

  if (team.length < 2 || team.length > 80) {
    return 'Team Name is required (2–80 characters).';
  }
  if (leader.length < 2 || leader.length > 80) {
    return 'Team Leader Name is required (2–80 characters).';
  }
  if (!m2) {
    return 'Member 2 Name is required (teams must have 2 to 4 members).';
  }

  const members = [leader, m2, m3, m4].filter(Boolean);
  if (members.length < 2 || members.length > 4) {
    return 'Teams must have between 2 and 4 total members.';
  }
  for (const name of members) {
    if (name.length < 2 || name.length > 80) {
      return `Member name "${name}" must be between 2 and 80 characters.`;
    }
  }
  const seen = new Set<string>();
  for (const name of members) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      return `Duplicate member name "${name}". List each member once.`;
    }
    seen.add(key);
  }

  if (fields.password.length < 8 || fields.password.length > 128) {
    return 'Team Password must be between 8 and 128 characters.';
  }
  if (!/[A-Za-z]/.test(fields.password) || !/[0-9]/.test(fields.password)) {
    return 'Team Password must contain at least one letter and one number.';
  }
  if (fields.password !== fields.confirmPassword) {
    return 'Team Password and Confirm Password do not match.';
  }
  return null;
}

export function TeamLoginPage() {
  const { loading, team, signInTeam } = useRound2Auth();
  const navigate = useNavigate();

  const [mode, setMode] = useState<AuthMode>('signin');

  // Sign In state
  const [teamName, setTeamName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [loginError, setLoginError] = useState<{ message: string; code?: string } | null>(null);
  const [showForgotHelp, setShowForgotHelp] = useState(false);

  // Create Account state
  const [regTeamName, setRegTeamName] = useState('');
  const [regLeaderName, setRegLeaderName] = useState('');
  const [regMember2, setRegMember2] = useState('');
  const [regMember3, setRegMember3] = useState('');
  const [regMember4, setRegMember4] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regConfirmPassword, setRegConfirmPassword] = useState('');
  const [showRegPwd, setShowRegPwd] = useState(false);
  const [showRegConfirmPwd, setShowRegConfirmPwd] = useState(false);
  const [regBusy, setRegBusy] = useState(false);
  const [regError, setRegError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<TeamRegistrationConfirmation | null>(null);

  const pwdChecks = useMemo(
    () => ({
      lenOk: regPassword.length >= 8 && regPassword.length <= 128,
      letterOk: /[A-Za-z]/.test(regPassword),
      numberOk: /[0-9]/.test(regPassword),
      matchOk: Boolean(regPassword) && regPassword === regConfirmPassword,
    }),
    [regPassword, regConfirmPassword]
  );

  const memberCount = useMemo(
    () =>
      [regLeaderName, regMember2, regMember3, regMember4]
        .map(collapseSpaces)
        .filter(Boolean).length,
    [regLeaderName, regMember2, regMember3, regMember4]
  );

  if (!loading && team) {
    return <Navigate to="/lobby" replace />;
  }

  function switchMode(nextMode: AuthMode) {
    setMode(nextMode);
    setLoginError(null);
    setRegError(null);
    if (nextMode === 'signin') {
      setShowForgotHelp(false);
    }
  }

  async function handleSignInSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = teamName.trim();
    if (!cleanName || !password) {
      setLoginError({ message: 'Enter both your Registered Team Name and Team Password.' });
      return;
    }
    setLoginError(null);
    setSubmitting(true);
    try {
      await signInTeam({ teamName: cleanName, password });
      navigate('/lobby', { replace: true });
    } catch (err) {
      if (err instanceof Round2ApiError) {
        setLoginError({ message: err.message, code: err.code });
      } else {
        setLoginError({ message: 'Unable to sign in right now. Please retry.' });
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignupSubmit(e: React.FormEvent) {
    e.preventDefault();
    const validationErr = validateSignupClient({
      teamName: regTeamName,
      leaderName: regLeaderName,
      member2: regMember2,
      member3: regMember3,
      member4: regMember4,
      password: regPassword,
      confirmPassword: regConfirmPassword,
    });
    if (validationErr) {
      setRegError(validationErr);
      return;
    }

    setRegError(null);
    setRegBusy(true);
    try {
      const res = await registerTeamAccount({
        teamName: regTeamName,
        leaderName: regLeaderName,
        member2: regMember2,
        member3: regMember3,
        member4: regMember4,
        password: regPassword,
        confirmPassword: regConfirmPassword,
      });
      setConfirmation(res.registration);
      setRegPassword('');
      setRegConfirmPassword('');
    } catch (err) {
      setRegError(
        err instanceof Round2ApiError
          ? err.message
          : 'Unable to complete team registration right now. Please retry.'
      );
    } finally {
      setRegBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex flex-col">
      <header className="border-b border-slate-800/80 bg-[#0B1120]/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sky-500/40 bg-sky-500/15 text-sky-400">
              <Terminal className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0">
              <p className="text-xs font-bold tracking-wider uppercase text-sky-400">
                INCEPTA • Round 2
              </p>
              <p className="truncate text-sm font-semibold text-slate-100">
                Technical MCQ Assessment Platform
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <Link
              to="/results"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-sky-500/50 hover:text-sky-300"
            >
              <Trophy className="h-3.5 w-3.5 text-amber-400" />
              <span className="hidden xs:inline sm:inline">Results</span>
            </Link>
            <Link
              to="/admin/login"
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 sm:px-3 py-1.5 text-xs font-medium text-slate-400 hover:border-slate-600 hover:text-slate-200"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Admin Portal</span>
              <span className="sm:hidden">Admin</span>
            </Link>
          </div>
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-4 py-8 sm:py-12">
        <div
          className={`w-full animate-panel-in space-y-5 transition-all ${
            mode === 'signup' ? 'max-w-xl' : 'max-w-md'
          }`}
        >
          <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-6 sm:p-8 shadow-2xl space-y-6">
            {/* MODE SWITCHER: SIGN IN vs CREATE ACCOUNT */}
            <div
              role="tablist"
              aria-label="Team Authentication Mode"
              className="grid grid-cols-2 gap-1.5 rounded-xl border border-slate-800 bg-[#060913] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signin'}
                onClick={() => switchMode('signin')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition-colors ${
                  mode === 'signin'
                    ? 'bg-sky-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'signup'}
                onClick={() => switchMode('signup')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition-colors ${
                  mode === 'signup'
                    ? 'bg-sky-500 text-slate-950 shadow'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <UserPlus className="h-3.5 w-3.5" />
                Create Account
              </button>
            </div>

            {mode === 'signin' ? (
              <>
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 font-mono text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    <Users className="h-3 w-3" />
                    Candidate Team Sign In
                  </span>
                  <h1 className="mt-3 text-2xl font-bold tracking-tight text-slate-100">
                    Enter Round 2 Quiz
                  </h1>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                    Sign in with your <span className="text-slate-200 font-medium">Registered Team Name</span> and
                    team password to enter the assessment lobby.
                  </p>
                </div>

                {loginError && (
                  <div
                    role="alert"
                    className={`rounded-xl border px-3.5 py-3 text-xs flex items-start gap-2.5 ${
                      loginError.code === 'REGISTRATION_PENDING'
                        ? 'border-amber-500/45 bg-amber-500/10 text-amber-200'
                        : 'border-red-500/40 bg-red-500/10 text-red-200'
                    }`}
                  >
                    {loginError.code === 'REGISTRATION_PENDING' ? (
                      <Clock className="h-4 w-4 shrink-0 text-amber-300 mt-0.5" />
                    ) : (
                      <AlertCircle className="h-4 w-4 shrink-0 text-red-300 mt-0.5" />
                    )}
                    <div>
                      <p className="font-semibold">
                        {loginError.code === 'REGISTRATION_PENDING'
                          ? 'Awaiting Administrator Approval'
                          : loginError.code === 'REGISTRATION_REJECTED'
                            ? 'Registration Rejected'
                            : 'Sign In Blocked'}
                      </p>
                      <p className="mt-0.5 leading-relaxed opacity-90">{loginError.message}</p>
                    </div>
                  </div>
                )}

                <form onSubmit={handleSignInSubmit} className="space-y-4">
                  <div>
                    <label
                      htmlFor="team-name-input"
                      className="mb-1.5 block text-xs font-semibold text-slate-300"
                    >
                      Registered Team Name
                    </label>
                    <div className="relative">
                      <Users className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                      <input
                        id="team-name-input"
                        type="text"
                        required
                        autoComplete="username"
                        value={teamName}
                        onChange={(e) => setTeamName(e.target.value)}
                        placeholder="e.g. Kernel Panic"
                        className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-9 pr-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                      />
                    </div>
                    <p className="mt-1 text-[11px] text-slate-500">
                      Uppercase, lowercase, and extra spaces are normalized automatically.
                    </p>
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <label
                        htmlFor="team-password-input"
                        className="text-xs font-semibold text-slate-300"
                      >
                        Team Password
                      </label>
                      <button
                        type="button"
                        onClick={() => setShowForgotHelp((prev) => !prev)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-400 hover:text-sky-300"
                      >
                        <HelpCircle className="h-3 w-3" />
                        Forgot Password?
                      </button>
                    </div>
                    <div className="relative">
                      <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                      <input
                        id="team-password-input"
                        type={showPassword ? 'text' : 'password'}
                        required
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="Enter team password"
                        className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-9 pr-10 py-2.5 font-mono text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((prev) => !prev)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className="absolute right-2.5 top-2 rounded p-1 text-slate-400 hover:text-slate-200"
                      >
                        {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                  </div>

                  {showForgotHelp && (
                    <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-[11px] leading-relaxed text-sky-100">
                      <strong className="text-sky-300">Password Recovery Guidance:</strong> Team
                      passwords cannot be self-reset during the event window. Please contact the
                      INCEPTA Round 2 administrator or lab coordinator with your Registered Team Name
                      and Team Leader ID to issue a password reset.
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full rounded-xl bg-sky-500 px-4 py-3 text-sm font-bold text-slate-950 transition-colors hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {submitting ? 'Verifying Credentials…' : 'Enter Assessment Lobby'}
                  </button>
                </form>

                <div className="border-t border-slate-800/80 pt-4 text-center text-xs text-slate-400">
                  New to INCEPTA Round 2?{' '}
                  <button
                    type="button"
                    onClick={() => switchMode('signup')}
                    className="font-semibold text-sky-400 hover:text-sky-300"
                  >
                    Create Team Account →
                  </button>
                </div>
              </>
            ) : confirmation ? (
              <div className="space-y-5" data-testid="registration-confirmation">
                <div className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-5 space-y-3">
                  <div className="flex items-start gap-3">
                    <CheckCircle2 className="h-6 w-6 shrink-0 text-emerald-400 mt-0.5" />
                    <div>
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" />
                        Status: Account Active
                      </span>
                      <h1 className="mt-2 text-xl font-bold text-slate-100">
                        Team Account Created
                      </h1>
                      <p className="mt-1 text-xs leading-relaxed text-slate-300">
                        Your team account is active and ready. Sign in right away with your team name and password to enter the Round 2 assessment lobby.
                      </p>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                    <span className="text-slate-400">Team Code</span>
                    <span className="font-mono font-bold text-sky-300">{confirmation.ticketCode}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                    <span className="text-slate-400">Team Name</span>
                    <span className="font-semibold text-slate-100">{confirmation.teamName}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                    <span className="text-slate-400">Team Leader</span>
                    <span className="text-slate-200">{confirmation.leaderName}</span>
                  </div>
                  <div className="pt-1">
                    <p className="text-slate-400 mb-1.5">
                      Registered Members ({confirmation.membersCount}):
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {confirmation.memberNames.map((m, idx) => (
                        <span
                          key={m}
                          className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200"
                        >
                          {idx === 0 ? `1. ${m} (Leader)` : `${idx + 1}. ${m}`}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row gap-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setTeamName(confirmation.teamName);
                      setPassword('');
                      switchMode('signin');
                    }}
                    className="flex-1 rounded-xl bg-sky-500 px-4 py-2.5 text-xs font-bold text-slate-950 hover:bg-sky-400"
                  >
                    Sign In to Lobby
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmation(null);
                      setRegTeamName('');
                      setRegLeaderName('');
                      setRegMember2('');
                      setRegMember3('');
                      setRegMember4('');
                      setRegError(null);
                    }}
                    className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-300 hover:border-slate-500"
                  >
                    Register Another Team
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-3 py-1 font-mono text-[11px] font-semibold uppercase tracking-wider text-sky-300">
                    <UserPlus className="h-3 w-3" />
                    Team Self-Registration
                  </span>
                  <h1 className="mt-3 text-2xl font-bold tracking-tight text-slate-100">
                    Create Team Account
                  </h1>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                    Register a team of <span className="text-slate-200 font-medium">2–4 members</span>.
                    Your team account becomes active immediately so you can sign in and enter the Round 2 lobby.
                  </p>
                </div>

                {regError && (
                  <div
                    role="alert"
                    className="rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200 flex items-start gap-2"
                  >
                    <AlertCircle className="h-4 w-4 shrink-0 text-red-300 mt-0.5" />
                    <span>{regError}</span>
                  </div>
                )}

                <form onSubmit={handleSignupSubmit} className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="reg-team-name"
                        className="mb-1.5 block text-xs font-semibold text-slate-300"
                      >
                        Team Name <span className="text-sky-400">*</span>
                      </label>
                      <input
                        id="reg-team-name"
                        type="text"
                        required
                        maxLength={80}
                        value={regTeamName}
                        onChange={(e) => setRegTeamName(e.target.value)}
                        placeholder="e.g. Null Pointers"
                        className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="reg-leader-name"
                        className="mb-1.5 block text-xs font-semibold text-slate-300"
                      >
                        Team Leader Name <span className="text-sky-400">*</span>
                      </label>
                      <input
                        id="reg-leader-name"
                        type="text"
                        required
                        maxLength={80}
                        value={regLeaderName}
                        onChange={(e) => setRegLeaderName(e.target.value)}
                        placeholder="Member 1 (Leader)"
                        className="w-full rounded-xl border border-slate-700 bg-[#060913] px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* TEAM MEMBERS (2-4 MEMBERS) */}
                  <div className="rounded-xl border border-slate-800 bg-[#060913] p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-slate-200">
                        Team Members (2–4 members including Leader)
                      </p>
                      <span className="rounded-full border border-sky-500/35 bg-sky-500/10 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-sky-300">
                        {memberCount} / 4 Entered
                      </span>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-3">
                      <div>
                        <label
                          htmlFor="reg-member-2"
                          className="mb-1 block text-[11px] font-medium text-slate-300"
                        >
                          Member 2 Name <span className="text-sky-400">*</span>
                        </label>
                        <input
                          id="reg-member-2"
                          type="text"
                          required
                          maxLength={80}
                          value={regMember2}
                          onChange={(e) => setRegMember2(e.target.value)}
                          placeholder="Required"
                          className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="reg-member-3"
                          className="mb-1 block text-[11px] font-medium text-slate-300"
                        >
                          Member 3 Name <span className="text-slate-500">(optional)</span>
                        </label>
                        <input
                          id="reg-member-3"
                          type="text"
                          maxLength={80}
                          value={regMember3}
                          onChange={(e) => setRegMember3(e.target.value)}
                          placeholder="Optional"
                          className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="reg-member-4"
                          className="mb-1 block text-[11px] font-medium text-slate-300"
                        >
                          Member 4 Name <span className="text-slate-500">(optional)</span>
                        </label>
                        <input
                          id="reg-member-4"
                          type="text"
                          maxLength={80}
                          value={regMember4}
                          onChange={(e) => setRegMember4(e.target.value)}
                          placeholder="Optional"
                          className="w-full rounded-lg border border-slate-700 bg-[#0B1120] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                        />
                      </div>
                    </div>
                  </div>

                  {/* PASSWORDS & STRENGTH */}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="reg-password"
                        className="mb-1.5 block text-xs font-semibold text-slate-300"
                      >
                        Team Password <span className="text-sky-400">*</span>
                      </label>
                      <div className="relative">
                        <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                        <input
                          id="reg-password"
                          type={showRegPwd ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          value={regPassword}
                          onChange={(e) => setRegPassword(e.target.value)}
                          placeholder="Min 8 chars, letter + number"
                          className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-9 pr-10 py-2.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setShowRegPwd((p) => !p)}
                          aria-label={showRegPwd ? 'Hide registration password' : 'Show registration password'}
                          className="absolute right-2.5 top-2 rounded p-1 text-slate-400 hover:text-slate-200"
                        >
                          {showRegPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                        </button>
                      </div>
                    </div>

                    <div>
                      <label
                        htmlFor="reg-confirm-password"
                        className="mb-1.5 block text-xs font-semibold text-slate-300"
                      >
                        Confirm Password <span className="text-sky-400">*</span>
                      </label>
                      <div className="relative">
                        <KeyRound className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                        <input
                          id="reg-confirm-password"
                          type={showRegConfirmPwd ? 'text' : 'password'}
                          required
                          autoComplete="new-password"
                          value={regConfirmPassword}
                          onChange={(e) => setRegConfirmPassword(e.target.value)}
                          placeholder="Re-enter password"
                          className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-9 pr-10 py-2.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-400 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setShowRegConfirmPwd((p) => !p)}
                          aria-label={showRegConfirmPwd ? 'Hide confirm password' : 'Show confirm password'}
                          className="absolute right-2.5 top-2 rounded p-1 text-slate-400 hover:text-slate-200"
                        >
                          {showRegConfirmPwd ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* LIVE PASSWORD POLICY CHECKLIST */}
                  <div className="flex flex-wrap gap-2 text-[11px]">
                    <span
                      className={`rounded-md border px-2 py-0.5 ${
                        pwdChecks.lenOk
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          : 'border-slate-700 bg-slate-900 text-slate-400'
                      }`}
                    >
                      8+ chars
                    </span>
                    <span
                      className={`rounded-md border px-2 py-0.5 ${
                        pwdChecks.letterOk
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          : 'border-slate-700 bg-slate-900 text-slate-400'
                      }`}
                    >
                      Letter (A–Z)
                    </span>
                    <span
                      className={`rounded-md border px-2 py-0.5 ${
                        pwdChecks.numberOk
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          : 'border-slate-700 bg-slate-900 text-slate-400'
                      }`}
                    >
                      Number (0–9)
                    </span>
                    <span
                      className={`rounded-md border px-2 py-0.5 ${
                        pwdChecks.matchOk
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          : 'border-slate-700 bg-slate-900 text-slate-400'
                      }`}
                    >
                      Passwords match
                    </span>
                  </div>

                  <button
                    type="submit"
                    disabled={regBusy}
                    className="w-full rounded-xl bg-sky-500 px-4 py-3 text-sm font-bold text-slate-950 transition-colors hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {regBusy ? 'Submitting Registration…' : 'Create Team Account'}
                  </button>
                </form>

                <div className="border-t border-slate-800/80 pt-4 text-center text-xs text-slate-400">
                  Already created your team account?{' '}
                  <button
                    type="button"
                    onClick={() => switchMode('signin')}
                    className="font-semibold text-sky-400 hover:text-sky-300"
                  >
                    ← Back to Sign In
                  </button>
                </div>
              </>
            )}
          </div>

          <p className="text-center text-[11px] text-slate-500">
            Session protected by HTTP-only signed tokens &amp; verified team rosters.
          </p>
        </div>
      </main>
    </div>
  );
}
