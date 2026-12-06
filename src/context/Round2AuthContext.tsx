import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { AdminSessionInfo, TeamSessionInfo } from '../types/round2';
import {
  fetchSessionStatus,
  loginAdminWithPassword,
  loginTeamWithPassword,
  logoutScope,
} from '../lib/apiClient';
import { Round2AuthContext } from './round2AuthStore';

export function Round2AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [team, setTeam] = useState<TeamSessionInfo | null>(null);
  const [admin, setAdmin] = useState<AdminSessionInfo | null>(null);

  const refreshSession = useCallback(async (scope: 'team' | 'admin' | 'both' = 'both') => {
    try {
      const res = await fetchSessionStatus(scope);
      if (scope === 'team' || scope === 'both') {
        setTeam(res.team || null);
      }
      if (scope === 'admin' || scope === 'both') {
        setAdmin(res.admin || null);
      }
    } catch {
      if (scope === 'team' || scope === 'both') setTeam(null);
      if (scope === 'admin' || scope === 'both') setAdmin(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      await refreshSession('both');
    });
    return () => {
      cancelled = true;
    };
  }, [refreshSession]);

  const signInTeam = useCallback(
    async (params: { teamName: string; password: string; eventId?: string }) => {
      const res = await loginTeamWithPassword(params);
      setTeam(res.team);
      return res.team;
    },
    []
  );

  const signInAdmin = useCallback(async (params: { email: string; password: string }) => {
    const res = await loginAdminWithPassword(params);
    setAdmin(res.admin);
    return res.admin;
  }, []);

  const signOut = useCallback(async (scope: 'team' | 'admin' | 'all') => {
    try {
      await logoutScope(scope);
    } finally {
      if (scope === 'team' || scope === 'all') setTeam(null);
      if (scope === 'admin' || scope === 'all') setAdmin(null);
    }
  }, []);

  return (
    <Round2AuthContext.Provider
      value={{
        loading,
        team,
        admin,
        refreshSession,
        signInTeam,
        signInAdmin,
        signOut,
      }}
    >
      {children}
    </Round2AuthContext.Provider>
  );
}
