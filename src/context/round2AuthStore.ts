import { createContext, useContext } from 'react';
import type { AdminSessionInfo, TeamSessionInfo } from '../types/round2';

export interface Round2AuthContextValue {
  loading: boolean;
  team: TeamSessionInfo | null;
  admin: AdminSessionInfo | null;
  refreshSession: (scope?: 'team' | 'admin' | 'both') => Promise<void>;
  signInTeam: (params: {
    teamName: string;
    password: string;
    eventId?: string;
  }) => Promise<TeamSessionInfo>;
  signInAdmin: (params: { email: string; password: string }) => Promise<AdminSessionInfo>;
  signOut: (scope: 'team' | 'admin' | 'all') => Promise<void>;
}

export const Round2AuthContext = createContext<Round2AuthContextValue | null>(null);

export function useRound2Auth(): Round2AuthContextValue {
  const ctx = useContext(Round2AuthContext);
  if (!ctx) {
    throw new Error('useRound2Auth must be used inside Round2AuthProvider');
  }
  return ctx;
}
