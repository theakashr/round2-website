import { useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { Eye, EyeOff, Lock, Mail, ShieldCheck } from 'lucide-react';
import { useRound2Auth } from '../context/round2AuthStore';
import { Round2ApiError } from '../lib/apiClient';

export function AdminLoginPage() {
  const { loading, admin, signInAdmin } = useRound2Auth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!loading && admin) {
    return <Navigate to="/admin" replace />;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError('Administrator email and password are required.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signInAdmin({ email: email.trim(), password });
      navigate('/admin', { replace: true });
    } catch (err) {
      setError(err instanceof Round2ApiError ? err.message : 'Unable to verify administrator credentials.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex flex-col justify-center px-4 py-12">
      <div className="mx-auto w-full max-w-md space-y-6 animate-panel-in">
        <div className="flex items-center justify-between text-xs text-slate-400">
          <Link to="/login" className="hover:text-sky-300">
            ← Candidate Team Login
          </Link>
          <Link to="/results" className="hover:text-sky-300">
            Official Results →
          </Link>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-[#0B1120] p-7 sm:p-8 shadow-2xl space-y-6">
          <div>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1 font-mono text-[11px] font-bold uppercase tracking-wider text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              Restricted Operator Portal
            </span>
            <h1 className="mt-3 text-2xl font-bold text-slate-100">Round 2 Admin Sign In</h1>
            <p className="mt-1 text-xs text-slate-400">
              Protected console for PDF question management, live quiz controls, and team credentials.
            </p>
          </div>

          {error && (
            <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="admin-email-input" className="mb-1.5 block text-xs font-semibold text-slate-300">
                Administrator Email
              </label>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                <input
                  id="admin-email-input"
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="admin@institution.edu"
                  className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-9 pr-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-emerald-400 focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label htmlFor="admin-password-input" className="mb-1.5 block text-xs font-semibold text-slate-300">
                Administrator Password
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                <input
                  id="admin-password-input"
                  type={showPwd ? 'text' : 'password'}
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  className="w-full rounded-xl border border-slate-700 bg-[#060913] pl-9 pr-10 py-2.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-emerald-400 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setShowPwd((p) => !p)}
                  aria-label="Toggle password visibility"
                  className="absolute right-2.5 top-2 rounded p-1 text-slate-400 hover:text-slate-200"
                >
                  {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-emerald-500 px-4 py-3 text-sm font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-60"
            >
              {busy ? 'Authenticating…' : 'Open Admin Command Center'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
