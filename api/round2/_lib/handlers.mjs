import crypto from 'node:crypto';
import { getSupabaseAdmin, callRpc, getDefaultEventId } from './supabase.mjs';
import {
  TEAM_COOKIE_NAME,
  ADMIN_COOKIE_NAME,
  assertSafeMutationOrigin,
  buildClearCookieHeader,
  buildSetCookieHeader,
  enforceRateLimit,
  extractScopeToken,
  getQueryParams,
  handleApiError,
  handleCorsPreflight,
  logFailedAuth,
  readJsonBody,
  requireAdminSession,
  requireTeamSession,
  resolveAllowedOrigin,
  runDummyPasswordCheckAsync,
  safeClientIp,
  sendJson,
  signSessionToken,
  verifyPasswordAsync,
  verifySessionToken,
} from './auth.mjs';
import { getCached, setCached, invalidateCachePrefix } from './cache.mjs';
import {
  ROUND2_MAX_DISPLAY_MARKS,
  convertRawTo50,
  formatScoreOutOf50,
  resolveMaxRawMarks,
  roundHalfAwayFromZero,
} from './scoring.mjs';
import {
  MAX_UPLOAD_BYTES,
  LAYOUT_DOCUMENTATION,
  getFileExtension,
  validateFileBuffer,
  buildCsvTemplate,
  buildXlsxTemplate,
  exportQuestionsToCsv,
  parseQuestionSource,
  validateParsedQuestions,
} from './parser.mjs';
import {
  normalizeTeamName,
  registerSelfTeam,
  listTeamCredentialsWithSummary,
  reviewTeamRegistration,
  buildRegisteredTeamsCsv,
  bulkProvisionTeamCredentials,
  provisionSingleTeamCredential,
  toggleTeamCredentialActive,
  deleteRegisteredTeam,
} from './credentials.mjs';

const activeExtendLocks = new Set();

function makeId(prefix) {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function escapeCsvCell(val) {
  const str = val === null || val === undefined ? '' : String(val);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvText(headers, rows) {
  return [
    headers.map(escapeCsvCell).join(','),
    ...rows.map((r) => r.map(escapeCsvCell).join(',')),
  ].join('\r\n');
}

function sendDownload(req, res, filename, contentType, body) {
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Origin', resolveAllowedOrigin(req));
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.end(body);
}

async function touchLastLoginIfStale(supabase, userId) {
  try {
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    await supabase
      .from('users')
      .update({ last_login_at: new Date().toISOString() })
      .eq('id', userId)
      .or(`last_login_at.is.null,last_login_at.lt.${fiveMinAgo}`);
  } catch {
    // Telemetry only
  }
}

async function logAdminAudit(
  supabase,
  { eventId, user, action, targetType, targetId = null, details = {} }
) {
  try {
    await supabase.rpc('round2_log_admin_action', {
      p_event_id: eventId,
      p_actor_user_id: user?.id || null,
      p_actor_name: user?.name || 'Admin',
      p_actor_role: user?.role || 'admin',
      p_action: action,
      p_target_type: targetType,
      p_target_id: targetId,
      p_details: details,
    });
  } catch {
    // Graceful fallback only in offline unit mocks without audit RPC
  }
}

async function ensureSetUnattempted(supabase, setId, actionVerb = 'modify questions in') {
  const [{ data: attemptRows, error }, { data: activeCfgs, error: cfgErr }] = await Promise.all([
    supabase.from('quiz_attempts').select('id').eq('set_id', setId).limit(1),
    supabase
      .from('quiz_config')
      .select('event_id, state, active_set_id')
      .eq('active_set_id', setId),
  ]);
  if (error || cfgErr) {
    const err = new Error(error?.message || cfgErr?.message || 'Failed to verify lock state for question set');
    err.statusCode = 500;
    throw err;
  }
  const lockedCfg = (activeCfgs || []).find((c) => ['live', 'paused', 'ended'].includes(c.state));
  if (lockedCfg) {
    return {
      blocked: true,
      response: {
        ok: false,
        code: 'QUIZ_RUNNING_OR_ENDED',
        error: `Cannot ${actionVerb} the active question paper while the quiz is "${lockedCfg.state}".`,
      },
    };
  }
  if (Array.isArray(attemptRows) && attemptRows.length > 0) {
    return {
      blocked: true,
      response: {
        ok: false,
        code: 'SET_HAS_ATTEMPTS',
        error: `Cannot ${actionVerb} a question set that already has team quiz attempts. Create a new question set instead.`,
      },
    };
  }
  return { blocked: false };
}

function matchRound3Submission(submissions, ticket, round3RoundId) {
  const candidates = (submissions || []).filter((s) => {
    const isRound3 = s.round_id === round3RoundId || s.rubric?.source === 'round3_rubric';
    if (!isRound3) return false;
    return (
      s.ticket_id === ticket.id ||
      (!s.ticket_id &&
        (s.user_id === ticket.user_id ||
          s.team_name?.toLowerCase() === ticket.team_name?.toLowerCase()))
    );
  });

  candidates.sort((a, b) => {
    const scoreOf = (row) =>
      (row.ticket_id === ticket.id ? 4 : 0) + (row.round_id === round3RoundId ? 2 : 0);
    const diff = scoreOf(b) - scoreOf(a);
    if (diff !== 0) return diff;
    return String(b.evaluated_at || b.created_at || '').localeCompare(
      String(a.evaluated_at || a.created_at || '')
    );
  });

  return candidates[0] || null;
}

function mapAttemptWriteErrorStatus(code) {
  if (code === 'FORBIDDEN' || code === 'PAYMENT_UNVERIFIED') return 403;
  if (code === 'NOT_FOUND') return 404;
  if (
    code === 'TIME_EXPIRED' ||
    code === 'QUIZ_ENDED' ||
    code === 'QUIZ_PAUSED' ||
    code === 'ALREADY_SUBMITTED'
  ) {
    return 409;
  }
  return 400;
}

// =====================================================================
// AUTHENTICATION HANDLERS (SEPARATE TEAM & ADMIN PORTALS)
// =====================================================================

export async function handleTeamRegister(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const body = await readJsonBody(req, 64 * 1024);
    const eventId = String(body.eventId || getDefaultEventId()).trim();
    const teamName = String(body.teamName || '');
    const teamNorm = normalizeTeamName(teamName);

    await enforceRateLimit(supabase, `r2-treg-ip:${eventId}:${safeClientIp(req)}`, 200, 600);
    if (teamNorm) {
      await enforceRateLimit(supabase, `r2-treg-team:${eventId}:${teamNorm}`, 10, 600);
    }

    const result = await registerSelfTeam(supabase, {
      eventId,
      teamName,
      leaderName: body.leaderName,
      member2: body.member2,
      member3: body.member3,
      member4: body.member4,
      memberNames: body.memberNames,
      password: body.password,
      confirmPassword: body.confirmPassword,
    });

    return sendJson(req, res, 201, result);
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleTeamLogin(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const body = await readJsonBody(req, 64 * 1024);
    const eventId = String(body.eventId || getDefaultEventId()).trim();
    const rawTeamName = String(body.teamName || '');
    const password = String(body.password || '');
    const teamNorm = normalizeTeamName(rawTeamName);

    if (!teamNorm || !password) {
      return sendJson(req, res, 400, {
        ok: false,
        error: 'Registered Team Name and Team Password are required.',
      });
    }

    await enforceRateLimit(supabase, `r2-tlog:${eventId}:${teamNorm}`, 10, 300);
    await enforceRateLimit(supabase, `r2-tlog-ip:${eventId}:${safeClientIp(req)}`, 1200, 300);

    const { data: cred, error: cErr } = await supabase
      .from('quiz_team_credentials')
      .select('ticket_id, event_id, leader_user_id, team_name_display, team_name_normalized, leader_name, member_names, approval_status, password_hash, token_version, is_active')
      .eq('event_id', eventId)
      .eq('team_name_normalized', teamNorm)
      .maybeSingle();

    if (cErr) throw new Error(cErr.message);

    if (!cred) {
      await runDummyPasswordCheckAsync(password);
      logFailedAuth(req, {
        status: 401,
        code: 'INVALID_TEAM_CREDENTIALS',
        reason: 'Unknown normalized team name attempted login',
      });
      return sendJson(req, res, 401, {
        ok: false,
        code: 'INVALID_CREDENTIALS',
        error: 'Invalid team name or password.',
      });
    }

    const passwordOk = await verifyPasswordAsync(password, cred.password_hash);
    if (!passwordOk) {
      logFailedAuth(req, {
        status: 401,
        code: 'INVALID_TEAM_PASSWORD',
        userId: cred.leader_user_id,
        ticketId: cred.ticket_id,
        reason: 'Team password mismatch',
      });
      return sendJson(req, res, 401, {
        ok: false,
        code: 'INVALID_CREDENTIALS',
        error: 'Invalid team name or password.',
      });
    }

    const approvalStatus = cred.approval_status || 'approved';
    if (approvalStatus === 'pending') {
      logFailedAuth(req, {
        status: 403,
        code: 'REGISTRATION_PENDING',
        userId: cred.leader_user_id,
        ticketId: cred.ticket_id,
        reason: 'Pending registration attempted login before admin approval',
      });
      return sendJson(req, res, 403, {
        ok: false,
        code: 'REGISTRATION_PENDING',
        approvalStatus: 'pending',
        error: 'Your team registration is pending admin approval. Please wait until an organizer approves your team.',
      });
    }

    if (approvalStatus === 'rejected') {
      logFailedAuth(req, {
        status: 403,
        code: 'REGISTRATION_REJECTED',
        userId: cred.leader_user_id,
        ticketId: cred.ticket_id,
        reason: 'Rejected team attempted login',
      });
      return sendJson(req, res, 403, {
        ok: false,
        code: 'REGISTRATION_REJECTED',
        approvalStatus: 'rejected',
        error: 'Your team registration was rejected by the administrator. Contact the event organizer for details.',
      });
    }

    if (!cred.is_active) {
      logFailedAuth(req, {
        status: 403,
        code: 'TEAM_CREDENTIAL_REVOKED',
        userId: cred.leader_user_id,
        ticketId: cred.ticket_id,
        reason: 'Deactivated team credential attempted login',
      });
      return sendJson(req, res, 403, {
        ok: false,
        code: 'CREDENTIAL_REVOKED',
        error: 'This team login has been deactivated by an administrator.',
      });
    }

    const ticket = await callRpc(supabase, 'round2_resolve_leader_ticket', {
      p_event_id: eventId,
      p_user_id: cred.leader_user_id,
    });
    if (!ticket || !ticket.found || ticket.ticket_id !== cred.ticket_id) {
      logFailedAuth(req, {
        status: 403,
        code: 'NO_TICKET',
        userId: cred.leader_user_id,
        ticketId: cred.ticket_id,
        reason: 'Leader ticket missing for credential',
      });
      return sendJson(req, res, 403, {
        ok: false,
        code: 'NO_TICKET',
        error: 'No confirmed team leader registration matched these credentials.',
      });
    }
    if (!ticket.confirmed || !ticket.payment_verified) {
      logFailedAuth(req, {
        status: 403,
        code: 'PAYMENT_UNVERIFIED',
        userId: cred.leader_user_id,
        ticketId: cred.ticket_id,
        reason: `Ticket status "${ticket.status || 'unknown'}" not payment-verified`,
      });
      return sendJson(req, res, 403, {
        ok: false,
        code: 'PAYMENT_UNVERIFIED',
        error: 'Only teams with verified payment and confirmed registration can access Round 2.',
      });
    }

    const nowIso = new Date().toISOString();
    await supabase
      .from('quiz_team_credentials')
      .update({ last_login_at: nowIso, updated_at: nowIso })
      .eq('ticket_id', cred.ticket_id);
    await touchLastLoginIfStale(supabase, cred.leader_user_id);

    const token = signSessionToken(
      {
        uid: cred.leader_user_id,
        tid: cred.ticket_id,
        eid: eventId,
        tv: cred.token_version,
      },
      'team',
      8 * 3600
    );

    const cookieHeader = buildSetCookieHeader(req, TEAM_COOKIE_NAME, token, {
      maxAgeSeconds: 8 * 3600,
      strict: false,
    });

    return sendJson(
      req,
      res,
      200,
      {
        ok: true,
        team: {
          ticketId: cred.ticket_id,
          ticketCode: ticket.ticket_code,
          teamName: cred.team_name_display || ticket.team_name,
          eventId,
          leaderUserId: cred.leader_user_id,
          leaderName: cred.leader_name || '',
          memberNames: Array.isArray(cred.member_names) ? cred.member_names : [],
          batchNumber: ticket.batch_number ?? 1,
          membersCount: ticket.members_count ?? 1,
        },
      },
      { 'Set-Cookie': cookieHeader }
    );
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleAdminLogin(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const body = await readJsonBody(req, 64 * 1024);
    const emailNorm = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');

    if (!emailNorm || !password) {
      return sendJson(req, res, 400, {
        ok: false,
        error: 'Administrator email and password are required.',
      });
    }

    await enforceRateLimit(supabase, `r2-alog:${emailNorm}`, 8, 600);
    await enforceRateLimit(supabase, `r2-alog-ip:${safeClientIp(req)}`, 60, 600);

    // 1. Optional bootstrap admin (explicitly configured via environment variables)
    const bootEmail = String(process.env.ROUND2_BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
    const bootHash = String(process.env.ROUND2_BOOTSTRAP_ADMIN_PASSWORD_HASH || '').trim();
    if (bootEmail && bootHash && emailNorm === bootEmail) {
      if (!(await verifyPasswordAsync(password, bootHash))) {
        logFailedAuth(req, {
          status: 401,
          code: 'INVALID_BOOTSTRAP_ADMIN_PASSWORD',
          userId: 'bootstrap-admin',
          reason: 'Bootstrap admin password mismatch',
        });
        return sendJson(req, res, 401, {
          ok: false,
          error: 'Invalid administrator credentials.',
        });
      }
      const bootName = String(process.env.ROUND2_BOOTSTRAP_ADMIN_NAME || 'Round 2 Superadmin').trim();
      const adminToken = signSessionToken(
        { uid: 'bootstrap-admin', email: bootEmail, role: 'superadmin' },
        'admin',
        8 * 3600
      );
      const cookieHeader = buildSetCookieHeader(req, ADMIN_COOKIE_NAME, adminToken, {
        maxAgeSeconds: 8 * 3600,
        strict: true,
      });
      return sendJson(
        req,
        res,
        200,
        {
          ok: true,
          admin: { id: 'bootstrap-admin', name: bootName, email: bootEmail, role: 'superadmin' },
        },
        { 'Set-Cookie': cookieHeader }
      );
    }

    // 2. Live PostgreSQL users table (admin / superadmin only; exact match avoids ILIKE _/% wildcards)
    const { data: adminCandidates, error: uErr } = await supabase
      .from('users')
      .select('id, name, email, role, password_hash')
      .in('role', ['admin', 'superadmin']);

    if (uErr) throw new Error(uErr.message);

    const user = (adminCandidates || []).find(
      (u) => String(u.email || '').trim().toLowerCase() === emailNorm
    );

    if (!user || !user.password_hash) {
      await runDummyPasswordCheckAsync(password);
      logFailedAuth(req, {
        status: 401,
        code: user ? 'NON_ADMIN_OR_NO_PASSWORD' : 'ADMIN_NOT_FOUND',
        userId: user?.id || null,
        reason: 'Admin login denied',
      });
      return sendJson(req, res, 401, {
        ok: false,
        error: 'Invalid administrator credentials.',
      });
    }

    if (!(await verifyPasswordAsync(password, user.password_hash))) {
      logFailedAuth(req, {
        status: 401,
        code: 'INVALID_ADMIN_PASSWORD',
        userId: user.id,
        reason: 'Admin password mismatch',
      });
      return sendJson(req, res, 401, {
        ok: false,
        error: 'Invalid administrator credentials.',
      });
    }

    await touchLastLoginIfStale(supabase, user.id);

    const adminToken = signSessionToken(
      { uid: user.id, email: user.email, role: user.role },
      'admin',
      8 * 3600
    );
    const cookieHeader = buildSetCookieHeader(req, ADMIN_COOKIE_NAME, adminToken, {
      maxAgeSeconds: 8 * 3600,
      strict: true,
    });

    return sendJson(
      req,
      res,
      200,
      {
        ok: true,
        admin: { id: user.id, name: user.name, email: user.email, role: user.role },
      },
      { 'Set-Cookie': cookieHeader }
    );
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleSession(req, res) {
  if (handleCorsPreflight(req, res)) return;
  try {
    const supabase = getSupabaseAdmin();

    if (req.method === 'POST') {
      assertSafeMutationOrigin(req);
      const body = await readJsonBody(req, 16 * 1024);
      const action = String(body.action || 'logout');
      const scope = String(body.scope || 'all');
      if (action !== 'logout') {
        return sendJson(req, res, 400, { ok: false, error: 'Unsupported session action' });
      }
      const cookies = [];
      if (scope === 'team' || scope === 'all') {
        cookies.push(buildClearCookieHeader(req, TEAM_COOKIE_NAME, { strict: false }));
      }
      if (scope === 'admin' || scope === 'all') {
        cookies.push(buildClearCookieHeader(req, ADMIN_COOKIE_NAME, { strict: true }));
      }
      return sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': cookies });
    }

    if (req.method !== 'GET') {
      return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
    }

    const params = getQueryParams(req);
    const scope = String(params.get('scope') || 'both');
    let team = null;
    let admin = null;

    if (scope === 'team' || scope === 'both') {
      const teamToken = extractScopeToken(req, 'team');
      if (verifySessionToken(teamToken, 'team')) {
        try {
          const ctx = await requireTeamSession(req, supabase);
          team = {
            ticketId: ctx.ticketId,
            ticketCode: ctx.ticket.ticket_code,
            teamName: ctx.teamName,
            eventId: ctx.eventId,
            leaderUserId: ctx.userId,
            leaderName: ctx.leaderName || '',
            memberNames: Array.isArray(ctx.memberNames) ? ctx.memberNames : [],
            batchNumber: ctx.ticket.batch_number ?? 1,
            membersCount: ctx.ticket.members_count ?? 1,
          };
        } catch {
          team = null;
        }
      }
    }

    if (scope === 'admin' || scope === 'both') {
      const adminToken = extractScopeToken(req, 'admin');
      if (verifySessionToken(adminToken, 'admin')) {
        try {
          const usr = await requireAdminSession(req, supabase);
          admin = { id: usr.id, name: usr.name, email: usr.email, role: usr.role };
        } catch {
          admin = null;
        }
      }
    }

    return sendJson(req, res, 200, { ok: true, team, admin });
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

// =====================================================================
// TEAM CREDENTIALS PROVISIONING (ADMIN ONLY)
// =====================================================================

export async function handleCredentials(req, res) {
  if (handleCorsPreflight(req, res)) return;
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const adminUser = await requireAdminSession(req, supabase);

    if (req.method === 'GET') {
      await enforceRateLimit(supabase, `admin-creds-read:${adminUser.id}`, 120, 60);
      const params = getQueryParams(req);
      const eventId = String(params.get('eventId') || getDefaultEventId()).trim();
      const format = String(params.get('format') || 'json').toLowerCase();
      const { teams, summary } = await listTeamCredentialsWithSummary(supabase, eventId);
      if (format === 'csv') {
        const approvalFilter = String(params.get('approvalStatus') || '').toLowerCase();
        const quizFilter = String(params.get('quizStatus') || '').toLowerCase();
        const filtered = teams.filter((t) => {
          if (approvalFilter && approvalFilter !== 'all' && t.approvalStatus !== approvalFilter) {
            return false;
          }
          if (quizFilter && quizFilter !== 'all' && t.quizStatus !== quizFilter) {
            return false;
          }
          return true;
        });
        const csv = buildRegisteredTeamsCsv(filtered);
        return sendDownload(
          req,
          res,
          `Round2_Registered_Teams_${eventId}_${new Date().toISOString().slice(0, 10)}.csv`,
          'text/csv; charset=utf-8',
          csv
        );
      }
      return sendJson(req, res, 200, { ok: true, eventId, teams, summary });
    }

    if (req.method !== 'POST') {
      return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
    }

    await enforceRateLimit(supabase, `admin-creds-write:${adminUser.id}`, 120, 60);
    const body = await readJsonBody(req, 128 * 1024);
    const eventId = String(body.eventId || getDefaultEventId()).trim();
    const action = String(body.action || '').trim();

    if (action === 'approve' || action === 'reject') {
      const result = await reviewTeamRegistration(supabase, {
        eventId,
        ticketId: String(body.ticketId || '').trim(),
        decision: action,
        rejectionReason: String(body.rejectionReason || ''),
        adminUser,
      });
      return sendJson(req, res, 200, result);
    }

    if (action === 'bulk_provision') {
      const result = await bulkProvisionTeamCredentials(supabase, { eventId, adminUser });
      return sendJson(req, res, 200, result);
    }

    if (action === 'set_single') {
      const result = await provisionSingleTeamCredential(supabase, {
        eventId,
        ticketId: String(body.ticketId || '').trim(),
        customPassword: String(body.customPassword || ''),
        teamAlias: String(body.teamAlias || ''),
        adminUser,
      });
      return sendJson(req, res, 200, result);
    }

    if (action === 'set_active') {
      const result = await toggleTeamCredentialActive(supabase, {
        eventId,
        ticketId: String(body.ticketId || '').trim(),
        isActive: body.isActive,
        adminUser,
      });
      return sendJson(req, res, 200, result);
    }

    if (action === 'delete_team') {
      const result = await deleteRegisteredTeam(supabase, {
        eventId,
        ticketId: String(body.ticketId || '').trim(),
        adminUser,
      });
      return sendJson(req, res, 200, result);
    }

    return sendJson(req, res, 400, { ok: false, error: `Unknown credentials action "${action}"` });
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

// =====================================================================
// TEAM QUIZ ENGINE HANDLERS
// =====================================================================

export async function handleState(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'GET') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    const supabase = getSupabaseAdmin();
    const params = getQueryParams(req);
    const requestedEvent = params.get('eventId') ? String(params.get('eventId')).trim() : null;
    const teamCtx = await requireTeamSession(req, supabase, requestedEvent);
    const light = params.get('light') === '1';

    await enforceRateLimit(supabase, `state:${teamCtx.ticketId}`, 90, 60);

    const state = await callRpc(supabase, 'round2_get_team_state', {
      p_event_id: teamCtx.eventId,
      p_user_id: teamCtx.userId,
      p_include_questions: !light,
    });

    if (state?.attempt) {
      const showScore =
        Boolean(state?.config?.leaderboardVisible) &&
        ['submitted', 'auto_submitted'].includes(state.attempt.status);
      if (!showScore) {
        state.attempt.rawScore = null;
        state.attempt.round2Points = null;
      } else {
        const maxRaw = resolveMaxRawMarks(state.config);
        state.attempt.round2Points =
          state.attempt.round2Points != null
            ? roundHalfAwayFromZero(Number(state.attempt.round2Points), 2)
            : state.attempt.rawScore != null
              ? convertRawTo50(Number(state.attempt.rawScore), maxRaw)
              : null;
      }
    }

    return sendJson(req, res, 200, { ok: true, ...state });
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleStart(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const body = await readJsonBody(req);
    const requestedEvent = body.eventId ? String(body.eventId).trim() : null;
    const teamCtx = await requireTeamSession(req, supabase, requestedEvent);

    await enforceRateLimit(supabase, `start:${teamCtx.ticketId}`, 15, 60);

    const result = await callRpc(supabase, 'round2_start_attempt', {
      p_event_id: teamCtx.eventId,
      p_user_id: teamCtx.userId,
    });

    if (!result || result.ok === false) {
      const code = result?.code || 'START_BLOCKED';
      const status =
        code === 'PAYMENT_UNVERIFIED' || code === 'NO_TICKET' || code === 'BATCH_LOCKED'
          ? 403
          : code === 'ALREADY_SUBMITTED' ||
              code === 'ATTEMPT_EXPIRED' ||
              code === 'QUIZ_NOT_LIVE'
            ? 409
            : 400;
      return sendJson(req, res, status, result || { ok: false, error: 'Unable to start quiz' });
    }

    return sendJson(req, res, 200, result);
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleSave(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const body = await readJsonBody(req, 512 * 1024);
    const requestedEvent = body.eventId ? String(body.eventId).trim() : null;
    const teamCtx = await requireTeamSession(req, supabase, requestedEvent);
    const attemptId = String(body.attemptId || '').trim();

    if (!attemptId) {
      return sendJson(req, res, 400, { ok: false, error: 'attemptId is required' });
    }

    await enforceRateLimit(supabase, `save:${teamCtx.ticketId}`, 90, 60);

    const result = await callRpc(supabase, 'round2_save_progress', {
      p_attempt_id: attemptId,
      p_user_id: teamCtx.userId,
      p_answers: body.answers && typeof body.answers === 'object' ? body.answers : null,
      p_skipped: Array.isArray(body.skippedQuestions) ? body.skippedQuestions : null,
      p_marked: Array.isArray(body.markedForReview) ? body.markedForReview : null,
      p_tab_switches: Number.isFinite(Number(body.tabSwitchCount)) ? Number(body.tabSwitchCount) : 0,
      p_fullscreen_exits: Number.isFinite(Number(body.fullscreenExitCount))
        ? Number(body.fullscreenExitCount)
        : 0,
      p_save_seq: Number.isFinite(Number(body.saveSeq)) ? Number(body.saveSeq) : 0,
      p_events: Array.isArray(body.events) ? body.events : [],
      p_delta_mode: Boolean(body.deltaMode),
    });

    if (!result || result.ok === false) {
      const code = result?.code || 'SAVE_FAILED';
      return sendJson(req, res, mapAttemptWriteErrorStatus(code), result);
    }

    return sendJson(req, res, 200, result);
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleSubmit(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const body = await readJsonBody(req, 512 * 1024);
    const requestedEvent = body.eventId ? String(body.eventId).trim() : null;
    const teamCtx = await requireTeamSession(req, supabase, requestedEvent);
    const attemptId = String(body.attemptId || '').trim();

    if (!attemptId) {
      return sendJson(req, res, 400, { ok: false, error: 'attemptId is required' });
    }

    await enforceRateLimit(supabase, `submit:${teamCtx.ticketId}`, 15, 60);

    const result = await callRpc(supabase, 'round2_submit_attempt', {
      p_attempt_id: attemptId,
      p_user_id: teamCtx.userId,
      p_answers: body.answers && typeof body.answers === 'object' ? body.answers : null,
      p_skipped: Array.isArray(body.skippedQuestions) ? body.skippedQuestions : null,
      p_marked: Array.isArray(body.markedForReview) ? body.markedForReview : null,
      p_tab_switches: Number.isFinite(Number(body.tabSwitchCount)) ? Number(body.tabSwitchCount) : null,
      p_fullscreen_exits: Number.isFinite(Number(body.fullscreenExitCount))
        ? Number(body.fullscreenExitCount)
        : null,
      p_auto: Boolean(body.auto),
    });

    if (!result || result.ok === false) {
      const code = result?.code || 'SUBMIT_FAILED';
      return sendJson(req, res, mapAttemptWriteErrorStatus(code), result);
    }

    return sendJson(req, res, 200, result);
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

// =====================================================================
// LEADERBOARD HANDLER (PUBLIC GATE + ADMIN UNPUBLISHED ACCESS)
// =====================================================================

export async function handleLeaderboard(req, res) {
  if (handleCorsPreflight(req, res)) return;
  if (req.method !== 'GET') {
    return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  }
  try {
    const supabase = getSupabaseAdmin();
    const params = getQueryParams(req);
    const eventId = String(params.get('eventId') || getDefaultEventId()).trim();
    const includeUnpublished = params.get('includeUnpublished') === '1';
    const format = String(params.get('format') || 'json').toLowerCase();

    if (includeUnpublished) {
      const adminUser = await requireAdminSession(req, supabase);
      await enforceRateLimit(supabase, `lb-admin:${adminUser.id}`, 60, 60);
    }

    const cacheKey = `lb:${eventId}:${includeUnpublished ? 'all' : 'pub'}`;
    let data = getCached(cacheKey);
    if (!data) {
      await callRpc(supabase, 'round2_sync_scheduled_state', { p_event_id: eventId }).catch(() => null);
      const [lbData, { data: cfgRow }] = await Promise.all([
        callRpc(supabase, 'round2_get_combined_leaderboard', {
          p_event_id: eventId,
          p_include_unpublished: includeUnpublished,
        }),
        supabase
          .from('quiz_config')
          .select('question_count, total_marks, marks_correct, marks_wrong, marks_unanswered, min_score')
          .eq('event_id', eventId)
          .maybeSingle(),
      ]);
      const maxRawScore = resolveMaxRawMarks(cfgRow);
      const rawRows = Array.isArray(lbData?.rows) ? lbData.rows : [];
      const normalizedRows = rawRows
        .map((r) => {
          const rawR2 = Number(r.round2RawScore ?? 0);
          const ptsR2 =
            r.round2Points != null
              ? roundHalfAwayFromZero(Number(r.round2Points), 2)
              : convertRawTo50(rawR2, maxRawScore);
          return {
            rank: Number(r.rank ?? 0),
            ticketId: r.ticketId,
            teamCode: r.teamCode,
            teamName: r.teamName,
            round2RawScore: rawR2,
            round2Points: ptsR2,
            round2ScoreOutOf50: ptsR2,
            maxRawScore,
            timeTakenSeconds: r.timeTakenSeconds ?? null,
            round2Status: r.round2Status ?? 'not_started',
          };
        })
        .sort((a, b) => {
          if (b.round2Points !== a.round2Points) return b.round2Points - a.round2Points;
          if (b.round2RawScore !== a.round2RawScore) return b.round2RawScore - a.round2RawScore;
          const tA = a.timeTakenSeconds ?? Number.MAX_SAFE_INTEGER;
          const tB = b.timeTakenSeconds ?? Number.MAX_SAFE_INTEGER;
          return tA - tB;
        })
        .map((r, idx) => ({ ...r, rank: idx + 1 }));
      data = {
        published: Boolean(lbData?.published),
        scoreScale: {
          maxRawScore,
          maxDisplayedScore: ROUND2_MAX_DISPLAY_MARKS,
          minQualifyingRaw: Number(cfgRow?.min_score ?? 0),
          minQualifyingOutOf50: convertRawTo50(Number(cfgRow?.min_score ?? 0), maxRawScore),
        },
        rows: normalizedRows,
      };
      setCached(cacheKey, data, 5_000);
    }

    if (format === 'csv') {
      if (!data?.published && !includeUnpublished) {
        return sendJson(req, res, 403, { ok: false, error: 'Leaderboard is currently hidden' });
      }
      const headers = [
        'Rank',
        'Team Code',
        'Team Name',
        'Round 2 Score (/50)',
        `Round 2 Raw Score (/${data.scoreScale?.maxRawScore ?? 120})`,
        'Round 2 Time (sec)',
        'Round 2 Status',
      ];
      const rows = (data.rows || []).map((r) => [
        r.rank,
        r.teamCode,
        r.teamName,
        formatScoreOutOf50(r.round2Points),
        r.round2RawScore,
        r.timeTakenSeconds ?? '',
        r.round2Status,
      ]);
      const csv = toCsvText(headers, rows);
      return sendDownload(
        req,
        res,
        `Round2_Leaderboard_${new Date().toISOString().slice(0, 10)}.csv`,
        'text/csv; charset=utf-8',
        csv
      );
    }

    return sendJson(req, res, 200, { ok: true, ...data });
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

// =====================================================================
// FILE UPLOAD & PARSER HANDLER (ADMIN ONLY)
// =====================================================================

export async function handleUpload(req, res) {
  if (handleCorsPreflight(req, res)) return;
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const user = await requireAdminSession(req, supabase);
    await enforceRateLimit(supabase, `upload:${user.id}`, 40, 60);

    if (req.method === 'GET') {
      const params = getQueryParams(req);
      const tpl = String(params.get('template') || 'layout').toLowerCase();
      if (tpl === 'csv' || tpl === 'blank_csv') {
        const blank = tpl === 'blank_csv';
        return sendDownload(
          req,
          res,
          blank ? 'Round2_Questions_Blank.csv' : 'Round2_Questions_Sample.csv',
          'text/csv; charset=utf-8',
          buildCsvTemplate({ blank })
        );
      }
      if (tpl === 'xlsx' || tpl === 'blank_xlsx') {
        const blank = tpl === 'blank_xlsx';
        const buf = await buildXlsxTemplate({ blank });
        return sendDownload(
          req,
          res,
          blank ? 'Round2_Questions_Blank.xlsx' : 'Round2_Questions_Sample.xlsx',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          buf
        );
      }
      return sendJson(req, res, 200, { ok: true, layout: LAYOUT_DOCUMENTATION });
    }

    if (req.method !== 'POST') {
      return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
    }

    const body = await readJsonBody(req, 15 * 1024 * 1024);
    const eventId = String(body.eventId || getDefaultEventId()).trim();
    const setId = body.setId ? String(body.setId).trim() : null;
    const action = String(body.action || '').trim();

    if (action === 'sign_upload') {
      const fileName = String(body.fileName || '').trim();
      const fileSize = Number(body.fileSize) || 0;
      getFileExtension(fileName);
      if (fileSize <= 0 || fileSize > MAX_UPLOAD_BYTES) {
        return sendJson(req, res, 413, {
          ok: false,
          error: 'File must be between 1 byte and 10 MB.',
        });
      }

      const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const storagePath = `${eventId}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName}`;
      const { data: signed, error: signErr } = await supabase.storage
        .from('quiz-uploads')
        .createSignedUploadUrl(storagePath);

      if (signErr || !signed?.signedUrl) {
        return sendJson(req, res, 500, {
          ok: false,
          error: signErr?.message || 'Could not create private upload URL.',
        });
      }

      return sendJson(req, res, 200, {
        ok: true,
        storagePath,
        signedUrl: signed.signedUrl,
        token: signed.token,
      });
    }

    let existingQuestions = [];
    if (setId) {
      const { data: ex } = await supabase
        .from('quiz_questions')
        .select('question_text, code_block')
        .eq('set_id', setId);
      existingQuestions = ex || [];
    }

    if (body.sourceType === 'paste') {
      const rawText = String(body.rawText || '');
      const parseResult = await parseQuestionSource({
        sourceType: 'paste',
        rawText,
        existingQuestions,
      });

      const importId = makeId('imp');
      await supabase.from('quiz_imports').insert({
        id: importId,
        event_id: eventId,
        set_id: setId,
        source_type: 'paste',
        file_name: 'pasted-questions.txt',
        file_size: Buffer.byteLength(rawText, 'utf8'),
        detected_count: parseResult.summary.totalDetected,
        warnings: [...parseResult.fileWarnings],
        preview_questions: parseResult.questions,
        status: 'preview',
        uploaded_by: user.name,
      });

      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'upload:parse_paste',
        targetType: 'quiz_import',
        targetId: importId,
        details: {
          setId,
          detectedCount: parseResult.summary.totalDetected,
          warningCount: parseResult.summary.warningCount,
        },
      });

      return sendJson(req, res, 200, { ok: true, importId, ...parseResult });
    }

    if (action === 'parse_stored') {
      const storagePath = String(body.storagePath || '').trim();
      const fileName = String(body.fileName || '').trim();
      const mimeType = String(body.mimeType || 'application/octet-stream').trim();

      if (!storagePath || !fileName) {
        return sendJson(req, res, 400, {
          ok: false,
          error: 'storagePath and fileName are required.',
        });
      }

      const { data: blob, error: dlErr } = await supabase.storage
        .from('quiz-uploads')
        .download(storagePath);
      if (dlErr || !blob) {
        return sendJson(req, res, 404, {
          ok: false,
          error: dlErr?.message || 'Uploaded file not found in private storage.',
        });
      }

      const buffer = Buffer.from(await blob.arrayBuffer());
      validateFileBuffer(fileName, buffer);

      const parseResult = await parseQuestionSource({
        sourceType: 'file',
        fileName,
        buffer,
        existingQuestions,
      });

      const importId = makeId('imp');
      await supabase.from('quiz_imports').insert({
        id: importId,
        event_id: eventId,
        set_id: setId,
        source_type: 'file',
        file_name: fileName,
        file_size: buffer.length,
        mime_type: mimeType,
        storage_path: storagePath,
        detected_count: parseResult.summary.totalDetected,
        warnings: [...parseResult.fileWarnings],
        preview_questions: parseResult.questions,
        status: 'preview',
        uploaded_by: user.name,
      });

      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'upload:parse_stored',
        targetType: 'quiz_import',
        targetId: importId,
        details: {
          setId,
          fileName,
          detectedCount: parseResult.summary.totalDetected,
          warningCount: parseResult.summary.warningCount,
        },
      });

      return sendJson(req, res, 200, { ok: true, importId, storagePath, ...parseResult });
    }

    const fileName = String(body.fileName || '').trim();
    const mimeType = String(body.mimeType || 'application/octet-stream').trim();
    const base64Data = String(body.base64Data || '').replace(/^data:[^;]+;base64,/, '');

    if (!fileName || !base64Data) {
      return sendJson(req, res, 400, {
        ok: false,
        error: 'fileName and base64Data (or storagePath) are required.',
      });
    }

    const buffer = Buffer.from(base64Data, 'base64');
    validateFileBuffer(fileName, buffer);

    const safeName = fileName.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const storagePath = `${eventId}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${safeName}`;

    const { error: upErr } = await supabase.storage
      .from('quiz-uploads')
      .upload(storagePath, buffer, { contentType: mimeType, upsert: false });

    if (upErr) {
      return sendJson(req, res, 500, {
        ok: false,
        error: `Failed to store upload in private quiz-uploads bucket: ${upErr.message}`,
      });
    }

    const parseResult = await parseQuestionSource({
      sourceType: 'file',
      fileName,
      buffer,
      existingQuestions,
    });

    const importId = makeId('imp');
    await supabase.from('quiz_imports').insert({
      id: importId,
      event_id: eventId,
      set_id: setId,
      source_type: 'file',
      file_name: fileName,
      file_size: buffer.length,
      mime_type: mimeType,
      storage_path: storagePath,
      detected_count: parseResult.summary.totalDetected,
      warnings: [...parseResult.fileWarnings],
      preview_questions: parseResult.questions,
      status: 'preview',
      uploaded_by: user.name,
    });

    await logAdminAudit(supabase, {
      eventId,
      user,
      action: 'upload:parse_inline',
      targetType: 'quiz_import',
      targetId: importId,
      details: {
        setId,
        fileName,
        detectedCount: parseResult.summary.totalDetected,
        warningCount: parseResult.summary.warningCount,
      },
    });

    return sendJson(req, res, 200, {
      ok: true,
      importId,
      storagePath,
      ...parseResult,
    });
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

// =====================================================================
// ADMIN MANAGEMENT & LIVE QUIZ CONTROL HANDLER
// =====================================================================

export async function handleAdmin(req, res) {
  if (handleCorsPreflight(req, res)) return;
  try {
    assertSafeMutationOrigin(req);
    const supabase = getSupabaseAdmin();
    const user = await requireAdminSession(req, supabase);

    if (req.method === 'GET') {
      await enforceRateLimit(supabase, `admin-read:${user.id}`, 180, 60);
      const params = getQueryParams(req);
      const eventId = String(params.get('eventId') || getDefaultEventId()).trim();
      const exportType = String(params.get('export') || '').toLowerCase();

      await callRpc(supabase, 'round2_sync_scheduled_state', { p_event_id: eventId });
      const { error: cfgUpsertErr } = await supabase
        .from('quiz_config')
        .upsert({ event_id: eventId }, { onConflict: 'event_id', ignoreDuplicates: true });

      const [{ data: eventsList, error: eventsErr }, { data: cfg, error: cfgErr }, { data: setsRaw }] =
        await Promise.all([
          supabase.from('events').select('id, title, status').order('created_at', { ascending: true }),
          supabase.from('quiz_config').select('*').eq('event_id', eventId).maybeSingle(),
          supabase.from('quiz_sets').select('*').eq('event_id', eventId).order('created_at', { ascending: true }),
        ]);

      if (eventsErr) throw new Error(eventsErr.message);
      if (cfgErr) throw new Error(cfgErr.message);
      if (!cfg) {
        const isMissingEventFk = cfgUpsertErr?.code === '23503';
        return sendJson(req, res, 409, {
          ok: false,
          code: 'EVENT_NOT_INITIALIZED',
          events: eventsList || [],
          error: isMissingEventFk
            ? `Event "${eventId}" is not seeded in public.events yet. Seed the event record in Supabase before opening Round 2 Admin Controls.`
            : cfgUpsertErr?.message || `Round 2 configuration for event "${eventId}" is unavailable.`,
        });
      }

      const sets = setsRaw || [];
      const selectedSetId =
        String(params.get('setId') || '').trim() || cfg?.active_set_id || sets[0]?.id || '';

      if (exportType === 'questions') {
        if (!selectedSetId) {
          return sendJson(req, res, 400, { ok: false, error: 'No question set selected' });
        }
        const { data: qRows } = await supabase
          .from('quiz_questions')
          .select('*')
          .eq('set_id', selectedSetId)
          .order('question_number', { ascending: true });
        const csv = exportQuestionsToCsv(qRows || []);
        return sendDownload(
          req,
          res,
          `Round2_Questions_${selectedSetId}.csv`,
          'text/csv; charset=utf-8',
          csv
        );
      }

      const [
        { data: questions },
        { data: imports },
        { data: tickets },
        { data: attempts },
        { data: batches },
        { data: teamCredRows },
        leaderboard,
      ] = await Promise.all([
        selectedSetId
          ? supabase
              .from('quiz_questions')
              .select('*')
              .eq('set_id', selectedSetId)
              .order('question_number', { ascending: true })
          : Promise.resolve({ data: [] }),
        supabase
          .from('quiz_imports')
          .select('id, set_id, source_type, file_name, file_size, storage_path, detected_count, warnings, status, uploaded_by, created_at, approved_at')
          .eq('event_id', eventId)
          .order('created_at', { ascending: false })
          .limit(20),
        supabase
          .from('tickets')
          .select('id, code, team_name, user_id, user_name, user_email, status, visitor_type, members, created_at')
          .eq('event_id', eventId)
          .order('created_at', { ascending: true }),
        supabase
          .from('quiz_attempts')
          .select('id, set_id, ticket_id, user_id, team_name, batch_number, status, started_at, deadline_at, last_saved_at, submitted_at, time_taken_seconds, tab_switch_count, fullscreen_exit_count, raw_score, correct_count, wrong_count, unanswered_count, round2_points')
          .eq('event_id', eventId)
          .eq('is_deleted', false)
          .order('started_at', { ascending: false }),
        supabase
          .from('quiz_batch_assignments')
          .select('ticket_id, batch_number')
          .eq('event_id', eventId),
        supabase
          .from('quiz_team_credentials')
          .select('ticket_id, approval_status, is_active, member_names')
          .eq('event_id', eventId),
        callRpc(supabase, 'round2_get_combined_leaderboard', {
          p_event_id: eventId,
          p_include_unpublished: true,
        }),
      ]);

      const leaderIds = (tickets || []).map((t) => t.user_id).filter(Boolean);
      const { data: leaderUsers } =
        leaderIds.length > 0
          ? await supabase.from('users').select('id, last_login_at').in('id', leaderIds)
          : { data: [] };

      const loginMap = new Map((leaderUsers || []).map((u) => [u.id, u.last_login_at]));
      const batchMap = new Map((batches || []).map((b) => [b.ticket_id, b.batch_number]));
      const setAttemptCounts = {};
      for (const a of attempts || []) {
        if (a?.set_id) {
          setAttemptCounts[a.set_id] = (setAttemptCounts[a.set_id] || 0) + 1;
        }
      }
      const attemptByTicket = new Map();
      for (const a of attempts || []) {
        if (!attemptByTicket.has(a.ticket_id)) {
          attemptByTicket.set(a.ticket_id, a);
        }
      }

      const maxRawScore = resolveMaxRawMarks(cfg);
      if (exportType === 'results') {
        const lbByTicket = new Map((leaderboard?.rows || []).map((r) => [r.ticketId, r]));
        const headers = [
          'Rank',
          'Team Code',
          'Team Name',
          'Batch',
          'Round 2 Status',
          'Correct',
          'Wrong',
          'Unanswered',
          `Round 2 Raw Score (/${maxRawScore})`,
          'Round 2 Score (/50)',
          'Time Taken (s)',
          'Tab Switches',
          'Fullscreen Exits',
          'Last Saved At',
        ];
        const rows = (tickets || [])
          .filter((t) => t.status === 'confirmed')
          .map((t) => {
            const att = attemptByTicket.get(t.id);
            const lb = lbByTicket.get(t.id);
            const hasScore = att && att.raw_score !== null && att.raw_score !== undefined;
            const normScore = hasScore
              ? att.round2_points != null
                ? roundHalfAwayFromZero(Number(att.round2_points), 2)
                : convertRawTo50(att.raw_score, maxRawScore)
              : null;
            return [
              lb?.rank ?? '',
              t.code,
              t.team_name,
              batchMap.get(t.id) ?? 1,
              att?.status ?? 'not_started',
              att?.correct_count ?? '',
              att?.wrong_count ?? '',
              att?.unanswered_count ?? '',
              hasScore ? att.raw_score : '',
              normScore !== null ? formatScoreOutOf50(normScore) : '',
              att?.time_taken_seconds ?? '',
              att?.tab_switch_count ?? 0,
              att?.fullscreen_exit_count ?? 0,
              att?.last_saved_at ?? '',
            ];
          });
        const csv = toCsvText(headers, rows);
        return sendDownload(
          req,
          res,
          `Round2_Results_${new Date().toISOString().slice(0, 10)}.csv`,
          'text/csv; charset=utf-8',
          csv
        );
      }

      const confirmedTeams = (tickets || []).filter((t) => t.status === 'confirmed');
      const monitorTeams = confirmedTeams.map((t) => {
        const att = attemptByTicket.get(t.id) || null;
        const hasScore = Boolean(att && att.raw_score !== null && att.raw_score !== undefined);
        const normPts = hasScore
          ? att.round2_points != null
            ? roundHalfAwayFromZero(Number(att.round2_points), 2)
            : convertRawTo50(att.raw_score, maxRawScore)
          : null;
        return {
          ticketId: t.id,
          teamCode: t.code,
          teamName: t.team_name,
          leaderName: t.user_name,
          batchNumber: batchMap.get(t.id) ?? 1,
          loggedIn: Boolean(loginMap.get(t.user_id) || att),
          lastLoginAt: loginMap.get(t.user_id) || null,
          status: att?.status || 'not_started',
          startedAt: att?.started_at || null,
          lastSavedAt: att?.last_saved_at || null,
          submittedAt: att?.submitted_at || null,
          timeTakenSeconds: att?.time_taken_seconds ?? null,
          tabSwitchCount: att?.tab_switch_count ?? 0,
          fullscreenExitCount: att?.fullscreen_exit_count ?? 0,
          rawScore: att?.raw_score ?? null,
          round2Points: normPts,
          round2ScoreOutOf50: normPts,
          maxRawScore,
        };
      });

      const counts = {
        totalConfirmed: confirmedTeams.length,
        loggedIn: monitorTeams.filter((m) => m.loggedIn).length,
        inProgress: monitorTeams.filter((m) => m.status === 'in_progress').length,
        manualSubmitted: monitorTeams.filter((m) => m.status === 'submitted').length,
        autoSubmitted: monitorTeams.filter((m) => m.status === 'auto_submitted').length,
        submitted: monitorTeams.filter((m) => m.status === 'submitted' || m.status === 'auto_submitted')
          .length,
        notStarted: monitorTeams.filter((m) => m.status === 'not_started').length,
      };

      const credByTicket = new Map((teamCredRows || []).map((c) => [c.ticket_id, c]));
      const visibleRegistered = (tickets || []).filter(
        (t) => credByTicket.has(t.id) || t.status === 'confirmed'
      );
      const totalParticipantsCount = visibleRegistered.reduce((acc, t) => {
        const cred = credByTicket.get(t.id);
        const count =
          Array.isArray(cred?.member_names) && cred.member_names.length > 0
            ? cred.member_names.length
            : Array.isArray(t.members) && t.members.length > 0
              ? t.members.length
              : 1;
        return acc + count;
      }, 0);
      const registrationSummary = {
        totalRegistered: visibleRegistered.length,
        totalParticipantsCount,
        pendingCount: visibleRegistered.filter(
          (t) => (credByTicket.get(t.id)?.approval_status || (t.status === 'confirmed' ? 'approved' : 'pending')) === 'pending'
        ).length,
        approvedCount: visibleRegistered.filter(
          (t) => (credByTicket.get(t.id)?.approval_status || (t.status === 'confirmed' ? 'approved' : 'pending')) === 'approved'
        ).length,
        rejectedCount: visibleRegistered.filter(
          (t) => (credByTicket.get(t.id)?.approval_status || 'approved') === 'rejected'
        ).length,
        activeQuizParticipants: counts.inProgress,
        submittedCount: counts.submitted,
      };

      let adminLogsRes = [];
      try {
        const { data: logsData } = await supabase
          .from('quiz_admin_logs')
          .select('id, actor_user_id, actor_name, actor_role, action, target_type, target_id, details, created_at')
          .eq('event_id', eventId)
          .order('created_at', { ascending: false })
          .limit(50);
        adminLogsRes = logsData || [];
      } catch {
        adminLogsRes = [];
      }

      return sendJson(req, res, 200, {
        ok: true,
        serverNow: new Date().toISOString(),
        events: eventsList || [],
        config: cfg,
        sets,
        selectedSetId,
        setAttemptCounts,
        questions: questions || [],
        imports: imports || [],
        adminLogs: adminLogsRes || [],
        registrationSummary,
        monitor: { counts, teams: monitorTeams },
        leaderboard,
      });
    }

    if (req.method !== 'POST') {
      return sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
    }

    await enforceRateLimit(supabase, `admin-write:${user.id}`, 90, 60);
    const body = await readJsonBody(req, 4 * 1024 * 1024);
    const eventId = String(body.eventId || getDefaultEventId()).trim();
    const action = String(body.action || '').trim();

    if (action === 'update_config') {
      const [{ data: existingCfg, error: cfgReadErr }, { data: existingAttRows, error: attCheckErr }] =
        await Promise.all([
          supabase.from('quiz_config').select('*').eq('event_id', eventId).maybeSingle(),
          supabase.from('quiz_attempts').select('id').eq('event_id', eventId).limit(1),
        ]);
      if (cfgReadErr) throw new Error(cfgReadErr.message);
      if (attCheckErr) throw new Error(attCheckErr.message);

      const hasAttempts = Array.isArray(existingAttRows) && existingAttRows.length > 0;
      const isEnded = existingCfg?.state === 'ended';

      const patch = {};
      if (body.activeSetId !== undefined) patch.active_set_id = body.activeSetId || null;
      if (body.round3RoundId !== undefined) patch.round3_round_id = String(body.round3RoundId || 'r-hb-3');
      if (body.questionCount !== undefined) patch.question_count = Math.max(1, Number(body.questionCount) || 30);
      if (body.totalMarks !== undefined) patch.total_marks = Math.max(1, Number(body.totalMarks) || 120);
      if (body.durationMinutes !== undefined) {
        const durMins = Math.max(1, Number(body.durationMinutes) || 30);
        patch.duration_minutes = durMins;
        patch.scheduled_duration_seconds = Math.max(60, durMins * 60);
      }
      if (body.marksCorrect !== undefined) patch.marks_correct = Math.max(0, Number(body.marksCorrect));
      if (body.marksWrong !== undefined) patch.marks_wrong = Math.max(0, Number(body.marksWrong));
      if (body.marksUnanswered !== undefined) patch.marks_unanswered = Number(body.marksUnanswered) || 0;
      if (body.minScore !== undefined) patch.min_score = Number(body.minScore) || 0;
      if (body.graceSeconds !== undefined) patch.grace_seconds = Math.max(0, Number(body.graceSeconds));
      // Common question paper rule: disable shuffling globally across all teams
      patch.shuffle_questions = false;
      patch.shuffle_options = false;
      if (body.batchEnabled !== undefined) patch.batch_enabled = Boolean(body.batchEnabled);
      if (body.activeBatch !== undefined) patch.active_batch = Math.max(1, Number(body.activeBatch) || 1);
      if (body.batchSize !== undefined) patch.batch_size = Math.max(1, Number(body.batchSize) || 25);
      if (body.leaderboardVisible !== undefined) patch.leaderboard_visible = Boolean(body.leaderboardVisible);

      if ((hasAttempts || isEnded) && existingCfg) {
        const lockedFieldChecks = [
          ['active_set_id', 'Active question set', (a, b) => (a || null) !== (b || null)],
          ['question_count', 'Question count', (a, b) => Number(a) !== Number(b)],
          ['total_marks', 'Total marks', (a, b) => Number(a) !== Number(b)],
          ['duration_minutes', 'Duration', (a, b) => Number(a) !== Number(b)],
          ['marks_correct', 'Positive marks', (a, b) => Number(a) !== Number(b)],
          ['marks_wrong', 'Negative marks', (a, b) => Number(a) !== Number(b)],
          ['marks_unanswered', 'Unanswered marks', (a, b) => Number(a ?? 0) !== Number(b ?? 0)],
          ['shuffle_questions', 'Question shuffle setting', (a, b) => Boolean(a) !== Boolean(b)],
          ['shuffle_options', 'Option shuffle setting', (a, b) => Boolean(a) !== Boolean(b)],
        ];
        const changedLocked = lockedFieldChecks
          .filter(([key, , differs]) => patch[key] !== undefined && differs(patch[key], existingCfg[key]))
          .map(([, label]) => label);
        if (changedLocked.length > 0) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'CONFIG_LOCKED_BY_ATTEMPTS',
            error: `Cannot modify ${changedLocked.join(', ')} after team attempts have started or concluded (strict single-attempt integrity lock).`,
          });
        }
      }

      patch.updated_by = user.name;
      patch.updated_at = new Date().toISOString();

      const { data: updated, error } = await supabase
        .from('quiz_config')
        .upsert({ event_id: eventId, ...patch }, { onConflict: 'event_id' })
        .select('*')
        .single();
      if (error) throw new Error(error.message);
      invalidateCachePrefix(`lb:${eventId}`);
      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'config:update',
        targetType: 'quiz_config',
        targetId: eventId,
        details: { updatedFields: Object.keys(patch).filter((k) => k !== 'updated_by' && k !== 'updated_at') },
      });
      return sendJson(req, res, 200, { ok: true, config: updated });
    }

    if (action === 'control') {
      const controlAction = String(body.controlAction || '').trim();
      if (controlAction === 'schedule') {
        return sendJson(req, res, 400, {
          ok: false,
          code: 'SCHEDULING_DISABLED',
          error: 'Fixed start scheduling is disabled. Use manual Start Quiz and End Quiz controls.',
        });
      }
      if (controlAction === 'start_now') {
        const [{ data: cfgRow, error: cfgErr }, { data: setsRows }, { data: inProgressRows, error: unfinishedErr }] =
          await Promise.all([
            supabase.from('quiz_config').select('*').eq('event_id', eventId).maybeSingle(),
            supabase.from('quiz_sets').select('*').eq('event_id', eventId),
            supabase
              .from('quiz_attempts')
              .select('id')
              .eq('event_id', eventId)
              .eq('status', 'in_progress')
              .eq('is_deleted', false),
          ]);
        if (cfgErr) throw new Error(cfgErr.message);
        if (unfinishedErr) throw new Error(unfinishedErr.message);
        if (cfgRow && cfgRow.state === 'live') {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'QUIZ_ALREADY_RUNNING',
            error: 'Quiz is already running.',
          });
        }
        if (cfgRow && cfgRow.state === 'paused') {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'QUIZ_PAUSED',
            error: 'Quiz is currently paused. Use Resume Quiz instead of Start Quiz.',
          });
        }
        if (Array.isArray(inProgressRows) && inProgressRows.length > 0) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'UNFINISHED_ATTEMPTS_EXIST',
            unfinishedCount: inProgressRows.length,
            error: `Cannot start a new run while ${inProgressRows.length} team attempt(s) remain in progress.`,
          });
        }
        const activeSet = (setsRows || []).find((s) => s.id === cfgRow?.active_set_id);
        const requiredQuestions = Math.max(1, Number(cfgRow?.question_count) || 1);
        if (!activeSet || activeSet.status !== 'approved') {
          return sendJson(req, res, 400, {
            ok: false,
            error: 'Select and approve an active question set before starting.',
          });
        }
        const { data: qIdRows, error: qCntErr } = await supabase
          .from('quiz_questions')
          .select('id')
          .eq('set_id', activeSet.id);
        if (qCntErr) throw new Error(qCntErr.message);
        const availableQuestions = Math.min(
          Number(activeSet.total_questions) || 0,
          (qIdRows || []).length
        );
        if (availableQuestions < requiredQuestions) {
          return sendJson(req, res, 400, {
            ok: false,
            error: `Active question set has ${availableQuestions} question(s), but ${requiredQuestions} are required before starting.`,
          });
        }
      } else if (controlAction === 'end_quiz') {
        const { data: cfgRow, error: cfgErr } = await supabase
          .from('quiz_config')
          .select('state, ended_at')
          .eq('event_id', eventId)
          .maybeSingle();
        if (cfgErr) throw new Error(cfgErr.message);
        if (cfgRow?.state === 'ended') {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'QUIZ_ALREADY_ENDED',
            error: 'Quiz has already ended.',
          });
        }
        if (!cfgRow || !['live', 'paused'].includes(cfgRow.state)) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'QUIZ_NOT_RUNNING',
            error: 'Quiz has not been started yet and cannot be ended.',
          });
        }
      } else if (controlAction === 'extend_time') {
        const extraMins = Number(body.payload?.extraMinutes);
        if (!Number.isInteger(extraMins) || extraMins <= 0 || extraMins > 180) {
          return sendJson(req, res, 400, {
            ok: false,
            code: 'INVALID_EXTENSION_MINUTES',
            error: 'Extension minutes must be an integer between 1 and 180.',
          });
        }
        const expectedEndsAt = body.payload?.expectedEndsAt;
        const { data: cfgRow, error: cfgErr } = await supabase
          .from('quiz_config')
          .select('state, ends_at')
          .eq('event_id', eventId)
          .maybeSingle();
        if (cfgErr) throw new Error(cfgErr.message);
        if (cfgRow?.state === 'ended') {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'QUIZ_ALREADY_ENDED',
            error: 'Cannot extend time after quiz has ended.',
          });
        }
        if (!cfgRow || !['live', 'paused'].includes(cfgRow.state)) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'QUIZ_NOT_RUNNING',
            error: 'Start the quiz first before extending time.',
          });
        }
        if (expectedEndsAt !== undefined && expectedEndsAt !== null && cfgRow.ends_at) {
          const curMs = Date.parse(cfgRow.ends_at);
          const expMs = Date.parse(String(expectedEndsAt));
          if (!Number.isFinite(expMs) || Math.abs(curMs - expMs) > 500) {
            return sendJson(req, res, 409, {
              ok: false,
              code: 'EXTENSION_CONFLICT',
              error: 'Quiz deadline already changed concurrently. Refresh before extending again.',
            });
          }
        }
        const recentCutoff = new Date(Date.now() - 3000).toISOString();
        const { data: recentLogs } = await supabase
          .from('quiz_admin_logs')
          .select('id, created_at')
          .eq('event_id', eventId)
          .eq('action', 'control:extend_time')
          .gte('created_at', recentCutoff)
          .limit(1);
        if (Array.isArray(recentLogs) && recentLogs.length > 0) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'DUPLICATE_EXTENSION',
            error: 'Duplicate time extension ignored. Wait a moment before extending again.',
          });
        }
        if (activeExtendLocks.has(eventId)) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'EXTENSION_IN_PROGRESS',
            error: 'Another time extension is currently processing.',
          });
        }
        activeExtendLocks.add(eventId);
        try {
          const extResult = await callRpc(supabase, 'round2_admin_control', {
            p_event_id: eventId,
            p_action: controlAction,
            p_admin_name: user.name,
            p_payload: {
              ...(body.payload || {}),
              _actorId: user.id,
              _actorRole: user.role,
            },
          });
          invalidateCachePrefix(`lb:${eventId}`);
          if (!extResult?.ok) {
            const errStatus =
              extResult?.code === 'QUIZ_ALREADY_ENDED' || extResult?.code === 'QUIZ_NOT_RUNNING'
                ? 409
                : 400;
            return sendJson(req, res, errStatus, extResult || { ok: false, error: 'Extend failed' });
          }
          return sendJson(req, res, 200, extResult);
        } finally {
          activeExtendLocks.delete(eventId);
        }
      } else if (['set_draft', 'set_ready'].includes(controlAction)) {
        const [{ data: cfgRow, error: cfgErr }, { data: attRows, error: attErr }] = await Promise.all([
          supabase.from('quiz_config').select('state').eq('event_id', eventId).maybeSingle(),
          supabase.from('quiz_attempts').select('id').eq('event_id', eventId).limit(1),
        ]);
        if (cfgErr) throw new Error(cfgErr.message);
        if (attErr) throw new Error(attErr.message);
        if (cfgRow?.state === 'ended' || (Array.isArray(attRows) && attRows.length > 0)) {
          return sendJson(req, res, 409, {
            ok: false,
            code: 'ATTEMPTS_ALREADY_EXIST',
            error: 'Cannot revert quiz to Draft or Ready once attempts have started or the quiz has ended.',
          });
        }
      }
      const result = await callRpc(supabase, 'round2_admin_control', {
        p_event_id: eventId,
        p_action: controlAction,
        p_admin_name: user.name,
        p_payload: {
          ...(body.payload || {}),
          _actorId: user.id,
          _actorRole: user.role,
        },
      });
      invalidateCachePrefix(`lb:${eventId}`);
      if (!result?.ok) {
        const conflictCodes = new Set([
          'QUIZ_ALREADY_ENDED',
          'QUIZ_ALREADY_RUNNING',
          'QUIZ_NOT_RUNNING',
          'QUIZ_PAUSED',
          'ATTEMPTS_ALREADY_EXIST',
          'UNFINISHED_ATTEMPTS_EXIST',
        ]);
        const errStatus =
          result?.code === 'EXPIRY_FINALIZATION_FAILED'
            ? 500
            : conflictCodes.has(result?.code)
              ? 409
              : 400;
        return sendJson(req, res, errStatus, result || { ok: false, error: 'Control action failed' });
      }
      return sendJson(req, res, 200, result);
    }

    if (action === 'create_set') {
      const name = String(body.name || '').trim();
      if (!name) return sendJson(req, res, 400, { ok: false, error: 'Question set name is required' });
      const { data: created, error } = await supabase
        .from('quiz_sets')
        .insert({
          id: makeId('qset'),
          event_id: eventId,
          name,
          description: String(body.description || '').trim(),
          status: 'draft',
          created_by: user.name,
        })
        .select('*')
        .single();
      if (error) return sendJson(req, res, 400, { ok: false, error: error.message });
      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'set:create',
        targetType: 'quiz_set',
        targetId: created.id,
        details: { name },
      });
      return sendJson(req, res, 201, { ok: true, set: created });
    }

    if (action === 'delete_set') {
      const setId = String(body.setId || '').trim();
      if (!setId) {
        return sendJson(req, res, 400, { ok: false, error: 'setId is required' });
      }
      const lockCheck = await ensureSetUnattempted(supabase, setId, 'delete');
      if (lockCheck.blocked) {
        return sendJson(req, res, 409, lockCheck.response);
      }
      const { error } = await supabase.from('quiz_sets').delete().eq('id', setId).eq('event_id', eventId);
      if (error) return sendJson(req, res, 400, { ok: false, error: error.message });
      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'set:delete',
        targetType: 'quiz_set',
        targetId: setId,
      });
      return sendJson(req, res, 200, { ok: true });
    }

    if (action === 'publish_set') {
      const setId = String(body.setId || '').trim();
      if (!setId) {
        return sendJson(req, res, 400, { ok: false, error: 'setId is required' });
      }
      const lockCheck = await ensureSetUnattempted(supabase, setId, 'publish');
      if (lockCheck.blocked) {
        return sendJson(req, res, 409, lockCheck.response);
      }
      const { data: qRows, error: qErr } = await supabase
        .from('quiz_questions')
        .select('*')
        .eq('set_id', setId)
        .order('question_number', { ascending: true });
      if (qErr) throw new Error(qErr.message);
      if (!qRows || qRows.length === 0) {
        return sendJson(req, res, 400, {
          ok: false,
          error: 'Add or upload at least one question before publishing this question paper.',
        });
      }
      const totalQuestions = qRows.length;
      const totalMarks = qRows.reduce((acc, r) => acc + (Number(r.marks) || 0), 0);
      const { data: updatedSet, error: setErr } = await supabase
        .from('quiz_sets')
        .update({
          status: 'approved',
          total_questions: totalQuestions,
          total_marks: totalMarks,
          approved_by: user.name,
          approved_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', setId)
        .eq('event_id', eventId)
        .select('*')
        .single();
      if (setErr) throw new Error(setErr.message);

      await supabase
        .from('quiz_config')
        .update({ active_set_id: setId, updated_at: new Date().toISOString() })
        .eq('event_id', eventId)
        .is('active_set_id', null);

      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'questions:publish',
        targetType: 'quiz_set',
        targetId: setId,
        details: { totalQuestions, totalMarks },
      });
      return sendJson(req, res, 200, {
        ok: true,
        setId,
        status: updatedSet.status,
        set: updatedSet,
        totalQuestions,
        totalMarks,
      });
    }

    if (action === 'approve_questions') {
      const setId = String(body.setId || '').trim();
      const mode = body.mode === 'append' ? 'append' : 'replace';
      const rawList = Array.isArray(body.questions) ? body.questions : [];
      if (!setId || rawList.length === 0) {
        return sendJson(req, res, 400, { ok: false, error: 'setId and non-empty questions list are required' });
      }

      let existing = [];
      if (mode === 'append') {
        const { data: ex } = await supabase
          .from('quiz_questions')
          .select('*')
          .eq('set_id', setId)
          .order('question_number', { ascending: true });
        existing = ex || [];
      }

      const validated = validateParsedQuestions(rawList, existing);
      const blocking = validated.questions.filter((q) =>
        q.warnings.some((w) => w !== 'duplicate_question')
      );
      if (blocking.length > 0) {
        return sendJson(req, res, 400, {
          ok: false,
          error: `${blocking.length} question(s) still have missing options, question text, or invalid/missing answers. Fix them before approving.`,
          validation: validated,
        });
      }

      const lockCheck = await ensureSetUnattempted(
        supabase,
        setId,
        mode === 'replace' ? 'replace questions in' : 'append questions to'
      );
      if (lockCheck.blocked) {
        return sendJson(req, res, 409, lockCheck.response);
      }

      if (mode === 'replace') {
        await supabase.from('quiz_questions').delete().eq('set_id', setId);
      }

      const offset = existing.length;
      const rowsToInsert = validated.questions.map((q, idx) => ({
        id: makeId('qq'),
        set_id: setId,
        question_number: offset + idx + 1,
        question_text: q.questionText,
        code_block: q.codeBlock || null,
        option_a: q.optionA,
        option_b: q.optionB,
        option_c: q.optionC,
        option_d: q.optionD,
        correct_answer: q.correctAnswer,
        marks: q.marks,
        difficulty: q.difficulty,
      }));

      const { error: insErr } = await supabase.from('quiz_questions').insert(rowsToInsert);
      if (insErr) throw new Error(insErr.message);

      const { data: allQs } = await supabase.from('quiz_questions').select('marks').eq('set_id', setId);
      const totalQuestions = (allQs || []).length;
      const totalMarks = (allQs || []).reduce((acc, row) => acc + (Number(row.marks) || 0), 0);

      const { data: updatedSet, error: setErr } = await supabase
        .from('quiz_sets')
        .update({
          status: 'approved',
          total_questions: totalQuestions,
          total_marks: totalMarks,
          approved_by: user.name,
          approved_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', setId)
        .select('*')
        .single();
      if (setErr) throw new Error(setErr.message);

      if (body.importId) {
        await supabase
          .from('quiz_imports')
          .update({ status: 'approved', approved_at: new Date().toISOString() })
          .eq('id', String(body.importId));
      }

      await supabase
        .from('quiz_config')
        .update({ active_set_id: setId, updated_at: new Date().toISOString() })
        .eq('event_id', eventId)
        .is('active_set_id', null);

      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'questions:approve',
        targetType: 'quiz_set',
        targetId: setId,
        details: { mode, insertedCount: rowsToInsert.length, totalQuestions, totalMarks, importId: body.importId || null },
      });

      return sendJson(req, res, 200, {
        ok: true,
        setId,
        status: updatedSet.status,
        set: updatedSet,
        totalQuestions,
        totalMarks,
      });
    }

    if (action === 'upsert_question') {
      const setId = String(body.setId || '').trim();
      const q = body.question || {};
      const validated = validateParsedQuestions([q], []);
      const clean = validated.questions[0];
      if (!setId || !clean || clean.warnings.some((w) => w !== 'duplicate_question')) {
        return sendJson(req, res, 400, {
          ok: false,
          error: 'Question text, 4 options (A–D), and valid Correct Answer (A–D) are required.',
          warnings: clean?.warnings || [],
        });
      }

      const lockCheck = await ensureSetUnattempted(supabase, setId, 'modify questions in');
      if (lockCheck.blocked) {
        return sendJson(req, res, 409, lockCheck.response);
      }

      const qId = q.id ? String(q.id).trim() : makeId('qq');
      const payload = {
        id: qId,
        set_id: setId,
        question_number: Number(q.questionNumber) || 1,
        question_text: clean.questionText,
        code_block: clean.codeBlock || null,
        option_a: clean.optionA,
        option_b: clean.optionB,
        option_c: clean.optionC,
        option_d: clean.optionD,
        correct_answer: clean.correctAnswer,
        marks: clean.marks,
        difficulty: clean.difficulty,
        updated_at: new Date().toISOString(),
      };

      const { error: upErr } = await supabase.from('quiz_questions').upsert(payload, { onConflict: 'id' });
      if (upErr) throw new Error(upErr.message);

      const { data: allQs } = await supabase.from('quiz_questions').select('marks').eq('set_id', setId);
      const totalQuestions = (allQs || []).length;
      const totalMarks = (allQs || []).reduce((acc, row) => acc + (Number(row.marks) || 0), 0);

      await supabase
        .from('quiz_sets')
        .update({
          total_questions: totalQuestions,
          total_marks: totalMarks,
          status: 'approved',
          approved_by: user.name,
          approved_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', setId);

      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'question:upsert',
        targetType: 'quiz_question',
        targetId: qId,
        details: { setId, questionNumber: payload.question_number, totalQuestions, totalMarks },
      });

      return sendJson(req, res, 200, { ok: true, question: payload, totalQuestions, totalMarks });
    }

    if (action === 'delete_question') {
      const setId = String(body.setId || '').trim();
      const questionId = String(body.questionId || '').trim();
      if (!setId || !questionId) {
        return sendJson(req, res, 400, { ok: false, error: 'setId and questionId are required.' });
      }
      const lockCheck = await ensureSetUnattempted(supabase, setId, 'delete questions from');
      if (lockCheck.blocked) {
        return sendJson(req, res, 409, lockCheck.response);
      }
      const { error: delErr } = await supabase
        .from('quiz_questions')
        .delete()
        .eq('id', questionId)
        .eq('set_id', setId);
      if (delErr) throw new Error(delErr.message);

      const { data: allQs } = await supabase.from('quiz_questions').select('marks').eq('set_id', setId);
      const totalQuestions = (allQs || []).length;
      const totalMarks = (allQs || []).reduce((acc, row) => acc + (Number(row.marks) || 0), 0);
      await supabase
        .from('quiz_sets')
        .update({
          total_questions: totalQuestions,
          total_marks: totalMarks,
          ...(totalQuestions === 0 ? { status: 'draft' } : {}),
          updated_at: new Date().toISOString(),
        })
        .eq('id', setId);
      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'question:delete',
        targetType: 'quiz_question',
        targetId: questionId,
        details: { setId, totalQuestions, totalMarks },
      });
      return sendJson(req, res, 200, { ok: true, totalQuestions, totalMarks });
    }

    if (action === 'assign_batches') {
      if (body.ticketId && body.batchNumber) {
        const assignedBatch = Math.max(1, Number(body.batchNumber) || 1);
        await supabase.from('quiz_batch_assignments').upsert(
          {
            ticket_id: String(body.ticketId),
            event_id: eventId,
            batch_number: assignedBatch,
            assigned_by: user.name,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'ticket_id' }
        );
        await logAdminAudit(supabase, {
          eventId,
          user,
          action: 'batches:assign_team',
          targetType: 'ticket',
          targetId: String(body.ticketId),
          details: { batchNumber: assignedBatch },
        });
        return sendJson(req, res, 200, { ok: true });
      }

      const batchSize = Math.max(1, Number(body.batchSize) || 25);
      const { data: confirmed } = await supabase
        .from('tickets')
        .select('id')
        .eq('event_id', eventId)
        .eq('status', 'confirmed')
        .order('created_at', { ascending: true });

      const rows = (confirmed || []).map((t, idx) => ({
        ticket_id: t.id,
        event_id: eventId,
        batch_number: Math.floor(idx / batchSize) + 1,
        assigned_by: user.name,
        updated_at: new Date().toISOString(),
      }));
      if (rows.length > 0) {
        const { error: bErr } = await supabase
          .from('quiz_batch_assignments')
          .upsert(rows, { onConflict: 'ticket_id' });
        if (bErr) throw new Error(bErr.message);
      }
      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'batches:auto_assign',
        targetType: 'quiz_config',
        targetId: eventId,
        details: { batchSize, assignedCount: rows.length },
      });
      return sendJson(req, res, 200, { ok: true, assignedCount: rows.length });
    }

    if (action === 'discard_import') {
      const importId = String(body.importId || '').trim();
      if (!importId) {
        return sendJson(req, res, 400, { ok: false, error: 'importId is required' });
      }
      await supabase
        .from('quiz_imports')
        .update({ status: 'discarded' })
        .eq('id', importId)
        .eq('event_id', eventId);
      await logAdminAudit(supabase, {
        eventId,
        user,
        action: 'upload:discard',
        targetType: 'quiz_import',
        targetId: importId,
      });
      return sendJson(req, res, 200, { ok: true });
    }

    return sendJson(req, res, 400, { ok: false, error: `Unknown admin action "${action}"` });
  } catch (err) {
    return handleApiError(req, res, err);
  }
}

export async function handleHealth(req, res) {
  if (handleCorsPreflight(req, res)) return;
  return sendJson(req, res, 200, {
    ok: true,
    service: 'round2-standalone',
    defaultEventId: getDefaultEventId(),
    now: new Date().toISOString(),
  });
}

// Keep unused export silent cleanly if needed for Round 3 parity checks
export { matchRound3Submission };
