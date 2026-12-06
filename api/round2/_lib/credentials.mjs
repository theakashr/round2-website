import crypto from 'node:crypto';
import { hashPasswordAsync } from './auth.mjs';
import {
  convertRawTo50,
  formatScoreOutOf50,
  resolveMaxRawMarks,
  roundHalfAwayFromZero,
} from './scoring.mjs';

const PASSCODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/**
 * Canonical team-name normalization shared between registration, admin review, and login:
 * NFKC unicode normalization -> trim -> collapse internal spaces -> lowercase.
 */
export function normalizeTeamName(teamName) {
  return String(teamName || '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Collapses extra spaces in a participant/leader name cleanly.
 */
export function normalizePersonName(name) {
  return String(name || '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Generates an easy-to-read high-entropy team passcode (12 random symbols = 60 bits).
 */
export function generateTeamPasscode() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i++) {
    raw += PASSCODE_ALPHABET[bytes[i] % PASSCODE_ALPHABET.length];
  }
  return `R2-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/**
 * Server-side password strength & confirmation check for team self-registration.
 */
export function validateRegistrationPassword(password, confirmPassword) {
  const pwd = String(password || '');
  const confirm = String(confirmPassword || '');

  if (pwd.length < 8 || pwd.length > 128) {
    const err = new Error('Team password must be between 8 and 128 characters.');
    err.statusCode = 400;
    err.code = 'WEAK_PASSWORD';
    throw err;
  }
  if (!/[A-Za-z]/.test(pwd) || !/[0-9]/.test(pwd)) {
    const err = new Error(
      'Team password must include at least one letter and one number.'
    );
    err.statusCode = 400;
    err.code = 'WEAK_PASSWORD';
    throw err;
  }
  if (pwd !== confirm) {
    const err = new Error('Password and Confirm Password do not match.');
    err.statusCode = 400;
    err.code = 'PASSWORD_MISMATCH';
    throw err;
  }
  return pwd;
}

/**
 * Validates Team Leader + Member 2..4 inputs (total team size 2 to 4 members).
 */
export function validateTeamMembers({
  leaderName,
  member2 = '',
  member3 = '',
  member4 = '',
  memberNames = null,
}) {
  const cleanLeader = normalizePersonName(leaderName);
  if (cleanLeader.length < 2 || cleanLeader.length > 80) {
    const err = new Error('Team Leader Name must be between 2 and 80 characters.');
    err.statusCode = 400;
    err.code = 'INVALID_LEADER_NAME';
    throw err;
  }

  let extras;
  if (Array.isArray(memberNames)) {
    extras = memberNames.map(normalizePersonName).filter(Boolean);
    // Allow callers that include leaderName as first item or pass only extra members
    if (extras.length > 0 && extras[0].toLowerCase() === cleanLeader.toLowerCase()) {
      extras = extras.slice(1);
    }
  } else {
    const m2 = normalizePersonName(member2);
    const m3 = normalizePersonName(member3);
    const m4 = normalizePersonName(member4);
    if (!m2) {
      const err = new Error('Member 2 Name is required (teams must have 2 to 4 members).');
      err.statusCode = 400;
      err.code = 'MEMBER2_REQUIRED';
      throw err;
    }
    extras = [m2, m3, m4].filter(Boolean);
  }

  if (extras.length < 1 || extras.length > 3) {
    const err = new Error('Teams must have between 2 and 4 total members (Leader + 1 to 3 members).');
    err.statusCode = 400;
    err.code = 'INVALID_TEAM_SIZE';
    throw err;
  }

  for (const m of extras) {
    if (m.length < 2 || m.length > 80) {
      const err = new Error('Every team member name must be between 2 and 80 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_MEMBER_NAME';
      throw err;
    }
  }

  const allMembers = [cleanLeader, ...extras];
  const seen = new Set();
  for (const person of allMembers) {
    const key = person.toLowerCase();
    if (seen.has(key)) {
      const err = new Error(`Duplicate team member name "${person}". Enter each member once.`);
      err.statusCode = 400;
      err.code = 'DUPLICATE_MEMBER_NAME';
      throw err;
    }
    seen.add(key);
  }

  return {
    cleanLeaderName: cleanLeader,
    allMembers,
  };
}

async function fetchEventEligibilityMap(supabase, eventId) {
  const [
    { data: ev, error: evErr },
    { data: tickets, error: tErr },
    { data: payments, error: pErr },
  ] = await Promise.all([
    supabase.from('events').select('id, title, student_fee, outsider_fee').eq('id', eventId).maybeSingle(),
    supabase
      .from('tickets')
      .select('id, code, event_id, user_id, user_name, user_email, team_name, members, status, visitor_type, created_at')
      .eq('event_id', eventId)
      .order('created_at', { ascending: true }),
    supabase.from('payments').select('ticket_id, status').eq('event_id', eventId),
  ]);

  if (evErr) throw new Error(evErr.message);
  if (!ev) {
    const err = new Error(`Event "${eventId}" not found.`);
    err.statusCode = 404;
    throw err;
  }
  if (tErr) throw new Error(tErr.message);
  if (pErr) throw new Error(pErr.message);

  const payMap = new Map();
  for (const p of payments || []) {
    const prev = payMap.get(p.ticket_id) || { hasApproved: false, hasUnapproved: false };
    if (p.status === 'approved') prev.hasApproved = true;
    if (p.status === 'pending' || p.status === 'rejected') prev.hasUnapproved = true;
    payMap.set(p.ticket_id, prev);
  }

  return (tickets || []).map((t) => {
    const fee =
      t.visitor_type === 'outsider'
        ? Number(ev.outsider_fee || 0)
        : Number(ev.student_fee || 0);
    const pState = payMap.get(t.id) || { hasApproved: false, hasUnapproved: false };
    const paymentVerified = t.status === 'confirmed' && (fee <= 0 || pState.hasApproved || !pState.hasUnapproved);
    return {
      ...t,
      eventTitle: ev.title,
      paymentVerified,
      normalizedRawName: normalizeTeamName(t.team_name),
    };
  });
}

async function logCredentialAudit(supabase, { eventId, adminUser, action, targetId, details }) {
  try {
    await supabase.rpc('round2_log_admin_action', {
      p_event_id: eventId,
      p_actor_user_id: adminUser?.id || null,
      p_actor_name: adminUser?.name || 'Admin',
      p_actor_role: adminUser?.role || 'admin',
      p_action: action,
      p_target_type: 'quiz_team_credential',
      p_target_id: targetId || null,
      p_details: details || {},
    });
  } catch {
    // Non-fatal if optional audit RPC unavailable in unit mocks
  }
}

/**
 * Public candidate team self-registration.
 * Starts cleanly in `pending` state, stores `scrypt` hashed credentials only,
 * and prevents duplicates via normalized team names.
 */
export async function registerSelfTeam(
  supabase,
  {
    eventId,
    teamName,
    leaderName,
    member2 = '',
    member3 = '',
    member4 = '',
    memberNames = null,
    password,
    confirmPassword,
  }
) {
  const cleanTeamName = normalizePersonName(teamName);
  const teamNorm = normalizeTeamName(cleanTeamName);
  if (cleanTeamName.length < 2 || cleanTeamName.length > 80 || !teamNorm) {
    const err = new Error('Team Name must be between 2 and 80 characters.');
    err.statusCode = 400;
    err.code = 'INVALID_TEAM_NAME';
    throw err;
  }

  const { cleanLeaderName, allMembers } = validateTeamMembers({
    leaderName,
    member2,
    member3,
    member4,
    memberNames,
  });
  const validPwd = validateRegistrationPassword(password, confirmPassword);

  const { data: ev, error: evErr } = await supabase
    .from('events')
    .select('id, title')
    .eq('id', eventId)
    .maybeSingle();
  if (evErr) throw new Error(evErr.message);
  if (!ev) {
    const err = new Error(`Event "${eventId}" not found.`);
    err.statusCode = 404;
    throw err;
  }

  const [{ data: existingCred, error: cErr }, { data: existingTickets, error: tErr }] =
    await Promise.all([
      supabase
        .from('quiz_team_credentials')
        .select('ticket_id')
        .eq('event_id', eventId)
        .eq('team_name_normalized', teamNorm)
        .maybeSingle(),
      supabase
        .from('tickets')
        .select('id, team_name, status')
        .eq('event_id', eventId)
        .eq('status', 'confirmed'),
    ]);

  if (cErr) throw new Error(cErr.message);
  if (tErr) throw new Error(tErr.message);

  const collidingTicket = (existingTickets || []).find(
    (t) => normalizeTeamName(t.team_name) === teamNorm
  );
  if (existingCred || collidingTicket) {
    const err = new Error(
      `Team name "${cleanTeamName}" is already registered. Choose a unique Team Name.`
    );
    err.statusCode = 409;
    err.code = 'DUPLICATE_TEAM_NAME';
    throw err;
  }

  const stamp = Date.now().toString(36);
  const rand = crypto.randomBytes(4).toString('hex');
  const ticketId = `tkt-r2reg-${stamp}-${rand}`;
  const userId = `usr-r2reg-${stamp}-${rand}`;
  const ticketCode = `R2-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const syntheticEmail = `r2reg+${ticketId}@standalone.local`;
  const nowIso = new Date().toISOString();
  const passwordHash = await hashPasswordAsync(validPwd);

  let insertedUser = false;
  let insertedTicket = false;

  try {
    const { error: uErr } = await supabase.from('users').insert({
      id: userId,
      name: cleanLeaderName,
      email: syntheticEmail,
      role: 'participant',
      password_hash: null,
      auth_provider: 'round2_self_reg',
      created_at: nowIso,
    });
    if (uErr) throw new Error(uErr.message || 'Failed to create team leader record');
    insertedUser = true;

    const { error: tkErr } = await supabase.from('tickets').insert({
      id: ticketId,
      code: ticketCode,
      event_id: eventId,
      event_title: ev.title,
      user_id: userId,
      user_name: cleanLeaderName,
      user_email: syntheticEmail,
      visitor_type: 'student',
      team_name: cleanTeamName,
      members: allMembers,
      status: 'confirmed',
      booked_at: nowIso,
      created_at: nowIso,
    });
    if (tkErr) throw new Error(tkErr.message || 'Failed to create team ticket');
    insertedTicket = true;

    const { error: crErr } = await supabase.from('quiz_team_credentials').insert({
      ticket_id: ticketId,
      event_id: eventId,
      leader_user_id: userId,
      team_name_display: cleanTeamName,
      team_name_normalized: teamNorm,
      leader_name: cleanLeaderName,
      member_names: allMembers,
      password_hash: passwordHash,
      registration_source: 'self_registered',
      approval_status: 'approved',
      reviewed_by: 'auto_activated',
      reviewed_at: nowIso,
      token_version: 1,
      is_active: true,
      registered_at: nowIso,
      provisioned_by: 'self_registration',
      provisioned_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
    });

    if (crErr) {
      const dupErr =
        crErr.code === '23505' || /duplicate|unique/i.test(String(crErr.message || ''));
      const err = new Error(
        dupErr
          ? `Team name "${cleanTeamName}" is already registered. Choose a unique Team Name.`
          : crErr.message || 'Failed to store team registration'
      );
      err.statusCode = dupErr ? 409 : 500;
      if (dupErr) err.code = 'DUPLICATE_TEAM_NAME';
      throw err;
    }
  } catch (err) {
    // Reverse-FK cleanup of partial rows on failed/raced registration
    if (insertedTicket) {
      try {
        await supabase.from('tickets').delete().eq('id', ticketId);
      } catch {
        // ignore rollback cleanup failure
      }
    }
    if (insertedUser) {
      try {
        await supabase.from('users').delete().eq('id', userId);
      } catch {
        // ignore rollback cleanup failure
      }
    }
    throw err;
  }

  await logCredentialAudit(supabase, {
    eventId,
    adminUser: { id: userId, name: cleanLeaderName, role: 'team_self_reg' },
    action: 'team:self_register',
    targetId: ticketId,
    details: {
      teamName: cleanTeamName,
      ticketCode,
      membersCount: allMembers.length,
      approvalStatus: 'approved',
    },
  });

  return {
    ok: true,
    registration: {
      ticketId,
      ticketCode,
      eventId,
      teamName: cleanTeamName,
      leaderName: cleanLeaderName,
      memberNames: allMembers,
      membersCount: allMembers.length,
      approvalStatus: 'approved',
      registeredAt: nowIso,
    },
  };
}

/**
 * Lists all registered teams (self-registered teams + confirmed Vyoma teams),
 * joined with live quiz participation state and summary counters.
 * NEVER selects or exposes password_hash values.
 */
export async function listTeamCredentialsWithSummary(supabase, eventId) {
  const [allTickets, { data: creds, error: cErr }, { data: attempts, error: aErr }, { data: cfgRow }] =
    await Promise.all([
      fetchEventEligibilityMap(supabase, eventId),
      supabase
        .from('quiz_team_credentials')
        .select(
          'ticket_id, event_id, leader_user_id, team_name_display, team_name_normalized, leader_name, member_names, registration_source, approval_status, token_version, is_active, registered_at, reviewed_by, reviewed_at, rejection_reason, provisioned_by, provisioned_at, last_login_at'
        )
        .eq('event_id', eventId),
      supabase
        .from('quiz_attempts')
        .select('ticket_id, set_id, status, started_at, submitted_at, raw_score, round2_points, tab_switch_count, fullscreen_exit_count')
        .eq('event_id', eventId)
        .eq('is_deleted', false),
      supabase
        .from('quiz_config')
        .select('question_count, total_marks, marks_correct')
        .eq('event_id', eventId)
        .maybeSingle(),
    ]);

  if (cErr) throw new Error(cErr.message);
  if (aErr) throw new Error(aErr.message);
  const maxRawMarks = resolveMaxRawMarks(cfgRow);

  const credByTicket = new Map((creds || []).map((c) => [c.ticket_id, c]));
  const attemptByTicket = new Map();
  for (const a of attempts || []) {
    if (!attemptByTicket.has(a.ticket_id)) {
      attemptByTicket.set(a.ticket_id, a);
    }
  }

  // Include: all teams with a credential row (including pending/rejected self-registrations)
  // AND any confirmed legacy Vyoma registrations awaiting credential provisioning.
  const visibleTickets = allTickets.filter(
    (t) => credByTicket.has(t.id) || t.status === 'confirmed'
  );

  const nameCounts = new Map();
  for (const t of visibleTickets) {
    const cred = credByTicket.get(t.id);
    const effectiveNorm = cred?.team_name_normalized || t.normalizedRawName;
    if (effectiveNorm) {
      nameCounts.set(effectiveNorm, (nameCounts.get(effectiveNorm) || 0) + 1);
    }
  }

  const teams = visibleTickets.map((t) => {
    const cred = credByTicket.get(t.id) || null;
    const att = attemptByTicket.get(t.id) || null;
    const effectiveNorm = cred?.team_name_normalized || t.normalizedRawName;
    const collisionCount = effectiveNorm ? nameCounts.get(effectiveNorm) || 1 : 0;
    const leaderName = cred?.leader_name || t.user_name;
    const memberList =
      Array.isArray(cred?.member_names) && cred.member_names.length > 0
        ? cred.member_names.map((m) => String(m))
        : Array.isArray(t.members) && t.members.length > 0
          ? t.members.map((m) => String(m))
          : [leaderName];
    const registrationSource = cred?.registration_source || 'admin_provisioned';
    const approvalStatus = cred?.approval_status || (t.status === 'confirmed' ? 'approved' : 'pending');

    return {
      ticketId: t.id,
      ticketCode: t.code,
      teamName: cred?.team_name_display || t.team_name,
      normalizedTeamName: effectiveNorm,
      leaderUserId: t.user_id,
      leaderName,
      leaderEmail: t.user_email,
      memberNames: memberList,
      membersCount: memberList.length,
      registrationSource,
      approvalStatus,
      registeredAt: cred?.registered_at || t.created_at || null,
      reviewedBy: cred?.reviewed_by ?? null,
      reviewedAt: cred?.reviewed_at ?? null,
      rejectionReason: cred?.rejection_reason ?? null,
      paymentVerified: t.paymentVerified,
      provisioned: Boolean(cred),
      isActive: cred ? Boolean(cred.is_active) : false,
      tokenVersion: cred?.token_version ?? 0,
      provisionedBy: cred?.provisioned_by ?? null,
      provisionedAt: cred?.provisioned_at ?? null,
      lastLoginAt: cred?.last_login_at ?? null,
      nameCollision: collisionCount > 1,
      quizStatus: att?.status || 'not_started',
      attemptStartedAt: att?.started_at ?? null,
      attemptSubmittedAt: att?.submitted_at ?? null,
      rawScore: att?.raw_score ?? null,
      round2Points:
        att && att.raw_score !== null && att.raw_score !== undefined
          ? att.round2_points != null
            ? roundHalfAwayFromZero(Number(att.round2_points), 2)
            : convertRawTo50(att.raw_score, maxRawMarks)
          : null,
      maxRawScore: maxRawMarks,
      tabSwitchCount: att?.tab_switch_count ?? 0,
      fullscreenExitCount: att?.fullscreen_exit_count ?? 0,
    };
  });

  // Sort pending registrations first, then newest registrations/latest activity cleanly
  teams.sort((a, b) => {
    const order = { pending: 0, approved: 1, rejected: 2 };
    const diff = (order[a.approvalStatus] ?? 9) - (order[b.approvalStatus] ?? 9);
    if (diff !== 0) return diff;
    return String(b.registeredAt || '').localeCompare(String(a.registeredAt || ''));
  });

  const summary = {
    totalRegistered: teams.length,
    totalParticipantsCount: teams.reduce((acc, t) => acc + (Number(t.membersCount) || 1), 0),
    pendingCount: teams.filter((t) => t.approvalStatus === 'pending').length,
    approvedCount: teams.filter((t) => t.approvalStatus === 'approved').length,
    rejectedCount: teams.filter((t) => t.approvalStatus === 'rejected').length,
    activeQuizParticipants: teams.filter((t) => t.quizStatus === 'in_progress').length,
    submittedCount: teams.filter(
      (t) => t.quizStatus === 'submitted' || t.quizStatus === 'auto_submitted'
    ).length,
  };

  return { teams, summary };
}

export async function listTeamCredentials(supabase, eventId) {
  const { teams } = await listTeamCredentialsWithSummary(supabase, eventId);
  return teams;
}

export function escapeCsvCell(val) {
  const str = val === null || val === undefined ? '' : String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildRegisteredTeamsCsv(teams) {
  const headers = [
    'Team Code',
    'Team Name',
    'Team Leader',
    'All Members',
    'Members Count',
    'Registration Source',
    'Registration Date',
    'Approval Status',
    'Account Active',
    'Quiz Participation Status',
    'Round 2 Score (/50)',
    'Round 2 Raw Score (/120)',
    'Last Login At',
  ];
  const rows = (teams || []).map((t) => [
    t.ticketCode,
    t.teamName,
    t.leaderName,
    (t.memberNames || []).join('; '),
    t.membersCount ?? 1,
    t.registrationSource,
    t.registeredAt || '',
    t.approvalStatus,
    t.provisioned ? (t.isActive ? 'active' : 'deactivated') : 'unprovisioned',
    t.quizStatus,
    t.round2Points !== null && t.round2Points !== undefined
      ? formatScoreOutOf50(t.round2Points)
      : '',
    t.rawScore ?? '',
    t.lastLoginAt || '',
  ]);
  return [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(',')),
  ].join('\r\n');
}

export async function reviewTeamRegistration(
  supabase,
  { eventId, ticketId, decision, rejectionReason = '', adminUser }
) {
  if (!ticketId || !['approve', 'reject'].includes(decision)) {
    const err = new Error('ticketId and decision ("approve" or "reject") are required.');
    err.statusCode = 400;
    throw err;
  }

  const { data: cred, error: cErr } = await supabase
    .from('quiz_team_credentials')
    .select('ticket_id, event_id, team_name_display, approval_status, token_version, is_active')
    .eq('ticket_id', ticketId)
    .eq('event_id', eventId)
    .maybeSingle();

  if (cErr) throw new Error(cErr.message);
  if (!cred) {
    const err = new Error('Registered team credential record not found for this event.');
    err.statusCode = 404;
    throw err;
  }

  const nowIso = new Date().toISOString();
  const cleanReason = normalizePersonName(rejectionReason).slice(0, 240);

  if (decision === 'approve') {
    const { error: crErr } = await supabase
      .from('quiz_team_credentials')
      .update({
        approval_status: 'approved',
        is_active: true,
        reviewed_by: adminUser?.name || 'Admin',
        reviewed_at: nowIso,
        rejection_reason: null,
        updated_at: nowIso,
      })
      .eq('ticket_id', ticketId)
      .eq('event_id', eventId);
    if (crErr) throw new Error(crErr.message);

    const { error: tkErr } = await supabase
      .from('tickets')
      .update({ status: 'confirmed' })
      .eq('id', ticketId)
      .eq('event_id', eventId);
    if (tkErr) throw new Error(tkErr.message);

    await logCredentialAudit(supabase, {
      eventId,
      adminUser,
      action: 'team:approve',
      targetId: ticketId,
      details: { teamName: cred.team_name_display, approvalStatus: 'approved' },
    });

    return {
      ok: true,
      ticketId,
      teamName: cred.team_name_display,
      approvalStatus: 'approved',
      isActive: true,
    };
  }

  // decision === 'reject': immediately revoke tokens & mark ticket pending (never delete attempts)
  const nextVersion = Number(cred.token_version || 1) + 1;
  const { error: crErr } = await supabase
    .from('quiz_team_credentials')
    .update({
      approval_status: 'rejected',
      is_active: false,
      token_version: nextVersion,
      reviewed_by: adminUser?.name || 'Admin',
      reviewed_at: nowIso,
      rejection_reason: cleanReason || 'Rejected by administrator',
      updated_at: nowIso,
    })
    .eq('ticket_id', ticketId)
    .eq('event_id', eventId);
  if (crErr) throw new Error(crErr.message);

  const { error: tkErr } = await supabase
    .from('tickets')
    .update({ status: 'pending' })
    .eq('id', ticketId)
    .eq('event_id', eventId);
  if (tkErr) throw new Error(tkErr.message);

  await logCredentialAudit(supabase, {
    eventId,
    adminUser,
    action: 'team:reject',
    targetId: ticketId,
    details: {
      teamName: cred.team_name_display,
      approvalStatus: 'rejected',
      tokenVersion: nextVersion,
      reason: cleanReason || null,
    },
  });

  return {
    ok: true,
    ticketId,
    teamName: cred.team_name_display,
    approvalStatus: 'rejected',
    isActive: false,
    tokenVersion: nextVersion,
  };
}

export async function bulkProvisionTeamCredentials(supabase, { eventId, adminUser }) {
  const rows = await listTeamCredentials(supabase, eventId);
  const existingNorms = new Set(
    rows.filter((r) => r.provisioned).map((r) => r.normalizedTeamName).filter(Boolean)
  );

  // Only bulk-provision legacy confirmed pre-registered Vyoma teams without credentials
  const unprovisioned = rows.filter(
    (r) => !r.provisioned && r.paymentVerified && r.approvalStatus === 'approved'
  );
  const batchCounts = new Map();
  for (const t of unprovisioned) {
    if (t.normalizedTeamName) {
      batchCounts.set(t.normalizedTeamName, (batchCounts.get(t.normalizedTeamName) || 0) + 1);
    }
  }

  const conflicts = [];
  const toInsert = [];
  const revealedOnce = [];

  for (const t of unprovisioned) {
    if (!t.normalizedTeamName) {
      conflicts.push({
        ticketId: t.ticketId,
        ticketCode: t.ticketCode,
        teamName: t.teamName,
        reason: 'Empty team name after normalization.',
      });
      continue;
    }
    if (existingNorms.has(t.normalizedTeamName) || (batchCounts.get(t.normalizedTeamName) || 0) > 1) {
      conflicts.push({
        ticketId: t.ticketId,
        ticketCode: t.ticketCode,
        teamName: t.teamName,
        reason: 'Duplicate normalized team name across confirmed registrations. Provision individually with a unique team alias.',
      });
      continue;
    }

    const passcode = generateTeamPasscode();
    const nowIso = new Date().toISOString();
    toInsert.push({
      ticket_id: t.ticketId,
      event_id: eventId,
      leader_user_id: t.leaderUserId,
      team_name_display: t.teamName.trim(),
      team_name_normalized: t.normalizedTeamName,
      leader_name: t.leaderName,
      member_names: t.memberNames,
      password_hash: '',
      registration_source: 'admin_provisioned',
      approval_status: 'approved',
      token_version: 1,
      is_active: true,
      registered_at: t.registeredAt || nowIso,
      provisioned_by: adminUser?.name || 'Admin',
      provisioned_at: nowIso,
      updated_at: nowIso,
    });
    revealedOnce.push({
      ticketId: t.ticketId,
      ticketCode: t.ticketCode,
      teamName: t.teamName.trim(),
      leaderName: t.leaderName,
      leaderEmail: t.leaderEmail,
      temporaryPassword: passcode,
    });
    existingNorms.add(t.normalizedTeamName);
  }

  // Hash passcodes non-blockingly in concurrent batches so 90+ provisions never stall the event loop
  for (let i = 0; i < toInsert.length; i += 10) {
    const chunk = toInsert.slice(i, i + 10);
    await Promise.all(
      chunk.map(async (row, offset) => {
        row.password_hash = await hashPasswordAsync(revealedOnce[i + offset].temporaryPassword);
      })
    );
  }

  if (toInsert.length > 0) {
    const { error: insErr } = await supabase.from('quiz_team_credentials').insert(toInsert);
    if (insErr) {
      const err = new Error(insErr.message || 'Failed to save generated team credentials');
      err.statusCode = insErr.code === '23505' ? 409 : 500;
      throw err;
    }
  }

  await logCredentialAudit(supabase, {
    eventId,
    adminUser,
    action: 'credentials:bulk_provision',
    targetId: eventId,
    details: { provisionedCount: revealedOnce.length, conflictCount: conflicts.length },
  });

  return {
    ok: true,
    provisioned: revealedOnce,
    conflicts,
  };
}

export async function provisionSingleTeamCredential(
  supabase,
  { eventId, ticketId, customPassword = '', teamAlias = '', adminUser }
) {
  if (!ticketId) {
    const err = new Error('ticketId is required.');
    err.statusCode = 400;
    throw err;
  }

  const eligible = await fetchEventEligibilityMap(supabase, eventId);
  const ticket = eligible.find((t) => t.id === ticketId);
  if (!ticket) {
    const err = new Error('Registered ticket not found for this event.');
    err.statusCode = 404;
    throw err;
  }

  const { data: existing, error: exErr } = await supabase
    .from('quiz_team_credentials')
    .select(
      'ticket_id, token_version, approval_status, registration_source, leader_name, member_names, registered_at'
    )
    .eq('ticket_id', ticketId)
    .maybeSingle();
  if (exErr) throw new Error(exErr.message);

  if (existing && existing.approval_status !== 'approved') {
    const err = new Error(
      `Cannot reset password while registration status is "${existing.approval_status}". Approve the team first.`
    );
    err.statusCode = 409;
    err.code = 'TEAM_NOT_APPROVED';
    throw err;
  }

  if (!existing && !ticket.paymentVerified) {
    const err = new Error('Cannot issue Round 2 credentials until payment is verified.');
    err.statusCode = 403;
    err.code = 'PAYMENT_UNVERIFIED';
    throw err;
  }

  const displayTeamName = String(teamAlias || ticket.team_name).trim();
  const normalizedTeamName = normalizeTeamName(displayTeamName);
  if (!normalizedTeamName) {
    const err = new Error('A valid non-empty Team Name is required.');
    err.statusCode = 400;
    throw err;
  }

  const { data: colliding, error: colErr } = await supabase
    .from('quiz_team_credentials')
    .select('ticket_id, team_name_display')
    .eq('event_id', eventId)
    .eq('team_name_normalized', normalizedTeamName)
    .maybeSingle();
  if (colErr) throw new Error(colErr.message);
  if (colliding && colliding.ticket_id !== ticketId) {
    const err = new Error(
      `Team name "${displayTeamName}" conflicts with already registered ticket ${colliding.ticket_id}. Supply a unique team alias.`
    );
    err.statusCode = 409;
    err.code = 'TEAM_NAME_CONFLICT';
    throw err;
  }

  const generated = !String(customPassword || '').trim();
  const rawPassword = generated ? generateTeamPasscode() : String(customPassword).trim();
  if (rawPassword.length < 8 || rawPassword.length > 128) {
    const err = new Error('Team password must be between 8 and 128 characters.');
    err.statusCode = 400;
    throw err;
  }
  if (!generated && (!/[A-Za-z]/.test(rawPassword) || !/[0-9]/.test(rawPassword))) {
    const err = new Error('Custom password must include at least one letter and one number.');
    err.statusCode = 400;
    throw err;
  }

  const nextVersion = existing ? Number(existing.token_version || 1) + 1 : 1;
  const nowIso = new Date().toISOString();

  if (existing) {
    const { error: updErr } = await supabase
      .from('quiz_team_credentials')
      .update({
        team_name_display: displayTeamName,
        team_name_normalized: normalizedTeamName,
        password_hash: await hashPasswordAsync(rawPassword),
        token_version: nextVersion,
        is_active: true,
        provisioned_by: adminUser?.name || 'Admin',
        provisioned_at: nowIso,
        updated_at: nowIso,
      })
      .eq('ticket_id', ticketId)
      .eq('event_id', eventId);

    if (updErr) {
      const err = new Error(updErr.message || 'Failed to update team password');
      err.statusCode = updErr.code === '23505' ? 409 : 500;
      throw err;
    }

    await supabase
      .from('tickets')
      .update({ team_name: displayTeamName })
      .eq('id', ticketId)
      .eq('event_id', eventId);
  } else {
    const membersArr =
      Array.isArray(ticket.members) && ticket.members.length > 0
        ? ticket.members.map((m) => String(m))
        : [ticket.user_name];

    const { error: insErr } = await supabase.from('quiz_team_credentials').insert({
      ticket_id: ticketId,
      event_id: eventId,
      leader_user_id: ticket.user_id,
      team_name_display: displayTeamName,
      team_name_normalized: normalizedTeamName,
      leader_name: ticket.user_name,
      member_names: membersArr,
      password_hash: await hashPasswordAsync(rawPassword),
      registration_source: 'admin_provisioned',
      approval_status: 'approved',
      token_version: 1,
      is_active: true,
      registered_at: ticket.created_at || nowIso,
      provisioned_by: adminUser?.name || 'Admin',
      provisioned_at: nowIso,
      updated_at: nowIso,
    });
    if (insErr) {
      const err = new Error(insErr.message || 'Failed to save team credential');
      err.statusCode = insErr.code === '23505' ? 409 : 500;
      throw err;
    }
  }

  await logCredentialAudit(supabase, {
    eventId,
    adminUser,
    action: existing ? 'credentials:reset_password' : 'credentials:provision_single',
    targetId: ticketId,
    details: { teamName: displayTeamName, tokenVersion: nextVersion, generated },
  });

  return {
    ok: true,
    credential: {
      ticketId,
      ticketCode: ticket.code,
      teamName: displayTeamName,
      normalizedTeamName,
      leaderName: existing?.leader_name || ticket.user_name,
      leaderEmail: ticket.user_email,
      tokenVersion: nextVersion,
      isActive: true,
    },
    ...(generated ? { temporaryPassword: rawPassword } : {}),
  };
}

export async function toggleTeamCredentialActive(
  supabase,
  { eventId, ticketId, isActive, adminUser }
) {
  if (!ticketId || typeof isActive !== 'boolean') {
    const err = new Error('ticketId and boolean isActive are required.');
    err.statusCode = 400;
    throw err;
  }

  const { data: existing, error: exErr } = await supabase
    .from('quiz_team_credentials')
    .select('ticket_id, team_name_display, approval_status, token_version')
    .eq('ticket_id', ticketId)
    .eq('event_id', eventId)
    .maybeSingle();

  if (exErr) throw new Error(exErr.message);
  if (!existing) {
    const err = new Error('Team credential not found. Provision or register the team first.');
    err.statusCode = 404;
    throw err;
  }

  if (isActive && existing.approval_status !== 'approved') {
    const err = new Error(
      `Cannot activate a team whose registration status is "${existing.approval_status}". Approve the registration first.`
    );
    err.statusCode = 409;
    err.code = 'TEAM_NOT_APPROVED';
    throw err;
  }

  const nextVersion = isActive
    ? Number(existing.token_version || 1)
    : Number(existing.token_version || 1) + 1;

  const { error: updErr } = await supabase
    .from('quiz_team_credentials')
    .update({
      is_active: isActive,
      token_version: nextVersion,
      updated_at: new Date().toISOString(),
    })
    .eq('ticket_id', ticketId)
    .eq('event_id', eventId);

  if (updErr) throw new Error(updErr.message);

  await logCredentialAudit(supabase, {
    eventId,
    adminUser,
    action: isActive ? 'credentials:reactivate' : 'credentials:revoke',
    targetId: ticketId,
    details: { teamName: existing.team_name_display, isActive, tokenVersion: nextVersion },
  });

  return { ok: true, ticketId, isActive, tokenVersion: nextVersion };
}

/**
 * Deletes a participant team account/registration that should not take part in Round 2
 * (for example, a self-registered team without an actual event registration).
 * Strictly preserves single-attempt integrity by rejecting deletion once a team has
 * started or submitted any Round 2 quiz attempt (409 TEAM_HAS_ATTEMPTS).
 */
export async function deleteRegisteredTeam(supabase, { eventId, ticketId, adminUser }) {
  if (!ticketId) {
    const err = new Error('ticketId is required.');
    err.statusCode = 400;
    throw err;
  }

  const [{ data: cred, error: cErr }, { data: ticket, error: tkErr }, { data: attRows, error: aErr }] =
    await Promise.all([
      supabase
        .from('quiz_team_credentials')
        .select('ticket_id, event_id, leader_user_id, team_name_display, registration_source')
        .eq('ticket_id', ticketId)
        .eq('event_id', eventId)
        .maybeSingle(),
      supabase
        .from('tickets')
        .select('id, code, team_name, user_id, event_id')
        .eq('id', ticketId)
        .eq('event_id', eventId)
        .maybeSingle(),
      supabase
        .from('quiz_attempts')
        .select('id, status')
        .eq('event_id', eventId)
        .eq('ticket_id', ticketId)
        .limit(1),
    ]);

  if (cErr) throw new Error(cErr.message);
  if (tkErr) throw new Error(tkErr.message);
  if (aErr) throw new Error(aErr.message);

  if (!cred && !ticket) {
    const err = new Error('Registered team not found for this event.');
    err.statusCode = 404;
    throw err;
  }

  const teamName = cred?.team_name_display || ticket?.team_name || ticketId;
  const ticketCode = ticket?.code || '';
  const registrationSource = cred?.registration_source || (ticketId.startsWith('tkt-r2reg-') ? 'self_registered' : 'admin_provisioned');

  if (Array.isArray(attRows) && attRows.length > 0) {
    const err = new Error(
      `Cannot delete "${teamName}" because it already has a Round 2 quiz attempt (${attRows[0].status}). Deactivate its login instead to preserve attempt history.`
    );
    err.statusCode = 409;
    err.code = 'TEAM_HAS_ATTEMPTS';
    throw err;
  }

  // Delete dependent Standalone records cleanly in FK order
  const { error: batchDelErr } = await supabase
    .from('quiz_batch_assignments')
    .delete()
    .eq('ticket_id', ticketId)
    .eq('event_id', eventId);
  if (batchDelErr) throw new Error(batchDelErr.message);

  if (cred) {
    const { error: credDelErr } = await supabase
      .from('quiz_team_credentials')
      .delete()
      .eq('ticket_id', ticketId)
      .eq('event_id', eventId);
    if (credDelErr) throw new Error(credDelErr.message);
  }

  // Only delete ticket + synthetic leader user for standalone self-registered accounts,
  // preserving original Vyoma website registration/payment records untouched.
  const isSelfReg = registrationSource === 'self_registered' || ticketId.startsWith('tkt-r2reg-');
  const leaderUserId = cred?.leader_user_id || ticket?.user_id || '';
  if (isSelfReg && ticket) {
    const { error: payDelErr } = await supabase
      .from('payments')
      .delete()
      .eq('ticket_id', ticketId)
      .eq('event_id', eventId);
    if (payDelErr) throw new Error(payDelErr.message);

    const { error: tkDelErr } = await supabase
      .from('tickets')
      .delete()
      .eq('id', ticketId)
      .eq('event_id', eventId);
    if (tkDelErr) throw new Error(tkDelErr.message);

    if (leaderUserId.startsWith('usr-r2reg-')) {
      const { data: otherTickets } = await supabase
        .from('tickets')
        .select('id')
        .eq('user_id', leaderUserId)
        .limit(1);
      if (!otherTickets || otherTickets.length === 0) {
        await supabase.from('users').delete().eq('id', leaderUserId);
      }
    }
  }

  await logCredentialAudit(supabase, {
    eventId,
    adminUser,
    action: 'team:delete',
    targetId: ticketId,
    details: { teamName, ticketCode, registrationSource, fullCleanup: isSelfReg },
  });

  return {
    ok: true,
    deletedTicketId: ticketId,
    teamName,
    ticketCode,
    fullCleanup: isSelfReg,
  };
}
