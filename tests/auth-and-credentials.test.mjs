/**
 * Phase B Verification: Standalone Auth, Normalization, Provisioning, Rate Limits & SQL 013 Checks.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import {
  TEAM_COOKIE_NAME,
  ADMIN_COOKIE_NAME,
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
} from '../api/round2/_lib/auth.mjs';
import { normalizeTeamName, generateTeamPasscode } from '../api/round2/_lib/credentials.mjs';
import { createStandaloneApiServer } from '../dev-server.mjs';

function createAuthMockSupabaseServer() {
  const eventId = 'evt-hackbiet';
  const db = {
    events: [
      { id: eventId, title: 'INCEPTA Round 2', status: 'live', student_fee: 100, outsider_fee: 200 },
    ],
    users: [
      {
        id: 'u-adm-1',
        name: 'Standalone Admin',
        email: 'admin_chief@biet.edu',
        role: 'superadmin',
        password_hash: hashPassword('AdminStrong#2026'),
        last_login_at: null,
      },
      {
        id: 'u-adm-underscore-spoof',
        name: 'Not Admin',
        email: 'adminXchief@biet.edu',
        role: 'student',
        password_hash: hashPassword('StudentPass#1'),
        last_login_at: null,
      },
      {
        id: 'u-lead-1',
        name: 'Aarav',
        email: 'aarav@biet.edu',
        role: 'student',
        password_hash: hashPassword('VyomaPortalSecret#99'),
        last_login_at: null,
      },
      {
        id: 'u-lead-2',
        name: 'Diya',
        email: 'diya@biet.edu',
        role: 'student',
        password_hash: null, // Google OAuth leader without portal password
        last_login_at: null,
      },
      {
        id: 'u-lead-unpaid',
        name: 'Pending Lead',
        email: 'pending@biet.edu',
        role: 'student',
        password_hash: null,
        last_login_at: null,
      },
    ],
    tickets: [
      {
        id: 'tkt-1',
        code: 'INC-101',
        event_id: eventId,
        user_id: 'u-lead-1',
        user_name: 'Aarav',
        user_email: 'aarav@biet.edu',
        team_name: '  Kernel   Panic  ',
        status: 'confirmed',
        visitor_type: 'student',
        members: ['Aarav', 'Teammate'],
        created_at: '2026-12-01T08:00:00Z',
      },
      {
        id: 'tkt-2',
        code: 'INC-102',
        event_id: eventId,
        user_id: 'u-lead-2',
        user_name: 'Diya',
        user_email: 'diya@biet.edu',
        team_name: 'Byte Runners',
        status: 'confirmed',
        visitor_type: 'student',
        members: ['Diya'],
        created_at: '2026-12-01T08:01:00Z',
      },
      {
        id: 'tkt-unpaid',
        code: 'INC-103',
        event_id: eventId,
        user_id: 'u-lead-unpaid',
        user_name: 'Pending Lead',
        user_email: 'pending@biet.edu',
        team_name: 'Unpaid Squad',
        status: 'confirmed',
        visitor_type: 'student',
        members: ['Pending Lead'],
        created_at: '2026-12-01T08:02:00Z',
      },
    ],
    payments: [
      { id: 'pay-1', ticket_id: 'tkt-1', event_id: eventId, status: 'approved' },
      { id: 'pay-2', ticket_id: 'tkt-2', event_id: eventId, status: 'approved' },
      { id: 'pay-3', ticket_id: 'tkt-unpaid', event_id: eventId, status: 'pending' },
    ],
    quiz_team_credentials: [],
    quiz_config: [
      {
        event_id: eventId,
        state: 'ready',
        active_set_id: null,
        question_count: 30,
        total_marks: 120,
        duration_minutes: 30,
        marks_correct: 4,
        marks_wrong: 1,
        marks_unanswered: 0,
        min_score: 0,
        grace_seconds: 15,
        leaderboard_visible: false,
      },
    ],
    quiz_sets: [],
    quiz_questions: [],
    quiz_attempts: [],
    quiz_admin_logs: [],
  };

  const rateLimits = new Map();

  function filterRows(rows, sp) {
    let out = rows.slice();
    for (const [k, v] of sp.entries()) {
      if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
      if (v.startsWith('eq.')) {
        out = out.filter((r) => String(r[k]) === v.slice(3));
      } else if (v.startsWith('in.(') && v.endsWith(')')) {
        const set = new Set(v.slice(4, -1).split(',').map((s) => s.trim()));
        out = out.filter((r) => set.has(String(r[k])));
      }
    }
    return out;
  }

  const readRaw = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });

  const server = http.createServer(async (req, res) => {
    const raw = await readRaw(req);
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathName = url.pathname;
    const isSingle = req.headers.accept?.includes('application/vnd.pgrst.object+json');
    const send = (status, data) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    };

    if (pathName === '/rest/v1/rpc/round2_check_rate_limit') {
      const cur = rateLimits.get(body.p_key) || { count: 0 };
      cur.count += 1;
      rateLimits.set(body.p_key, cur);
      return send(200, [
        {
          allowed: cur.count <= body.p_max_requests,
          remaining: Math.max(0, body.p_max_requests - cur.count),
          retry_after_seconds: body.p_window_seconds,
        },
      ]);
    }

    if (pathName === '/rest/v1/rpc/round2_resolve_leader_ticket') {
      const t = db.tickets.find((tk) => tk.event_id === body.p_event_id && tk.user_id === body.p_user_id);
      if (!t) return send(200, { found: false, confirmed: false, payment_verified: false });
      const hasApproved = db.payments.some((p) => p.ticket_id === t.id && p.status === 'approved');
      return send(200, {
        found: true,
        ticket_id: t.id,
        ticket_code: t.code,
        team_name: t.team_name,
        status: t.status,
        confirmed: t.status === 'confirmed',
        payment_verified: t.status === 'confirmed' && hasApproved,
        batch_number: 1,
        members_count: (t.members || []).length,
      });
    }

    if (pathName === '/rest/v1/rpc/round2_get_team_state') {
      const cfg = db.quiz_config[0];
      const t = db.tickets.find((tk) => tk.user_id === body.p_user_id);
      return send(200, {
        serverNow: new Date().toISOString(),
        config: {
          eventId: cfg.event_id,
          state: cfg.state,
          questionCount: cfg.question_count,
          totalMarks: cfg.total_marks,
          durationMinutes: cfg.duration_minutes,
          marksCorrect: cfg.marks_correct,
          marksWrong: cfg.marks_wrong,
          marksUnanswered: cfg.marks_unanswered,
          minScore: cfg.min_score,
          graceSeconds: cfg.grace_seconds,
          leaderboardVisible: cfg.leaderboard_visible,
        },
        ticket: {
          found: true,
          ticket_id: t.id,
          ticket_code: t.code,
          team_name: t.team_name,
          status: t.status,
          confirmed: true,
          payment_verified: true,
          batch_number: 1,
          members_count: t.members.length,
        },
        attempt: null,
        questions: [],
      });
    }

    if (pathName === '/rest/v1/rpc/round2_log_admin_action') {
      const id = `qadm-${db.quiz_admin_logs.length + 1}`;
      db.quiz_admin_logs.push({ id, ...body, created_at: new Date().toISOString() });
      return send(200, id);
    }

    const table = pathName.replace('/rest/v1/', '');
    const rows = db[table];
    if (!rows) return send(404, { error: `Unknown table ${table}` });

    if (req.method === 'GET') {
      const matched = filterRows(rows, url.searchParams);
      if (isSingle) return send(200, matched[0] || null);
      return send(200, matched);
    }
    if (req.method === 'POST') {
      const items = Array.isArray(body) ? body : [body];
      const onConflict = url.searchParams.get('on_conflict');
      for (const item of items) {
        if (onConflict) {
          const ex = rows.find((r) => String(r[onConflict]) === String(item[onConflict]));
          if (ex) {
            Object.assign(ex, item);
            continue;
          }
        }
        rows.push({ ...item });
      }
      return send(201, isSingle ? items[0] : items);
    }
    if (req.method === 'PATCH') {
      const matched = filterRows(rows, url.searchParams);
      for (const r of matched) Object.assign(r, body);
      return send(200, isSingle ? matched[0] || null : matched);
    }
    return send(405, { error: 'Unsupported method' });
  });

  return { server, db };
}

test('Team-name normalization and cryptographic helpers work consistently', () => {
  assert.equal(normalizeTeamName('  Kernel   Panic  '), 'kernel panic');
  assert.equal(normalizeTeamName('KERNEL\u00A0panic'), 'kernel panic');
  const code = generateTeamPasscode();
  assert.match(code, /^R2-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const h = hashPassword('MyPass#123');
  assert.equal(verifyPassword('MyPass#123', h), true);
  assert.equal(verifyPassword('WrongPass', h), false);

  // Domain separation: team tokens must NOT verify as admin tokens and vice versa
  process.env.ROUND2_SESSION_SECRET = 'standalone-phase-b-test-secret-key-at-least-32-chars';
  const teamTok = signSessionToken({ uid: 'u1', tid: 't1', eid: 'evt-hackbiet', tv: 1 }, 'team', 300);
  assert.ok(verifySessionToken(teamTok, 'team'));
  assert.equal(verifySessionToken(teamTok, 'admin'), null);

  const admTok = signSessionToken({ uid: 'u-adm', email: 'a@b.c', role: 'admin' }, 'admin', 300);
  assert.ok(verifySessionToken(admTok, 'admin'));
  assert.equal(verifySessionToken(admTok, 'team'), null);
});

test('Migration 013 SQL contains FK restrictions and strict service_role lockdown', () => {
  const sqlPath = path.resolve(process.cwd(), 'supabase/migrations/013_round2_standalone_credentials.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.quiz_team_credentials/);
  assert.match(sql, /REFERENCES public\.tickets\(id\) ON DELETE RESTRICT/);
  assert.match(sql, /REFERENCES public\.events\(id\) ON DELETE RESTRICT/);
  assert.match(sql, /REFERENCES public\.users\(id\) ON DELETE RESTRICT/);
  assert.match(sql, /UNIQUE \(event_id, team_name_normalized\)/);
  assert.match(sql, /leader_name TEXT NOT NULL DEFAULT ''/);
  assert.match(sql, /member_names JSONB NOT NULL DEFAULT '\[\]'::jsonb/);
  assert.match(sql, /registration_source TEXT NOT NULL DEFAULT 'admin_provisioned'/);
  assert.match(sql, /approval_status TEXT NOT NULL DEFAULT 'approved'/);
  assert.match(sql, /registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /REVOKE ALL ON TABLE public\.quiz_team_credentials FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT ALL ON TABLE public\.quiz_team_credentials TO service_role/);
});

test('Phase B Auth + Provisioning + Cookie Isolation + Rate Limiting + Revocation', async (t) => {
  const { server: dbServer, db } = createAuthMockSupabaseServer();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-phase-b-test-secret-key-at-least-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-service-role', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const apiServer = createStandaloneApiServer();
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => dbServer.close(resolve));
    delete globalThis.__round2StandaloneSupabaseClient;
  });

  async function apiCall(method, reqPath, { body, cookie, origin } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (origin) headers.Origin = origin;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${apiBase}${reqPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookies = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
    const data = await r.json();
    return { status: r.status, setCookies, data };
  }

  // 1. CSRF blocked on cross-origin
  const csrfRes = await apiCall('POST', '/api/round2/auth/admin-login', {
    origin: 'https://evil-phishing.example',
    body: { email: 'admin_chief@biet.edu', password: 'AdminStrong#2026' },
  });
  assert.equal(csrfRes.status, 403);

  // 2. Non-admin account cannot log in to admin portal (even matching underscore pattern)
  const nonAdminTry = await apiCall('POST', '/api/round2/auth/admin-login', {
    body: { email: 'adminXchief@biet.edu', password: 'StudentPass#1' },
  });
  assert.equal(nonAdminTry.status, 401);

  // 3. Valid admin login sets HttpOnly r2_admin_sess cookie & does NOT touch users password hash in response
  const adminLogin = await apiCall('POST', '/api/round2/auth/admin-login', {
    body: { email: 'ADMIN_CHIEF@BIET.EDU', password: 'AdminStrong#2026' },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.admin.role, 'superadmin');
  const adminCookie = adminLogin.setCookies.find((c) => c.startsWith(`${ADMIN_COOKIE_NAME}=`));
  assert.ok(adminCookie);
  assert.match(adminCookie, /HttpOnly/i);
  assert.match(adminCookie, /SameSite=Strict/i);
  const adminCookiePair = adminCookie.split(';')[0];

  // 4. Bulk provision confirmed verified teams (skips pending payment team tkt-unpaid)
  const bulk = await apiCall('POST', '/api/round2/credentials', {
    cookie: adminCookiePair,
    body: { eventId: 'evt-hackbiet', action: 'bulk_provision' },
  });
  assert.equal(bulk.status, 200);
  assert.equal(bulk.data.provisioned.length, 2);
  const t1Prov = bulk.data.provisioned.find((p) => p.ticketId === 'tkt-1');
  const t2Prov = bulk.data.provisioned.find((p) => p.ticketId === 'tkt-2');
  assert.ok(t1Prov.temporaryPassword);
  assert.ok(t2Prov.temporaryPassword);

  // Ensure original Vyoma users.password_hash was NOT mutated!
  assert.equal(verifyPassword('VyomaPortalSecret#99', db.users.find((u) => u.id === 'u-lead-1').password_hash), true);
  assert.equal(db.users.find((u) => u.id === 'u-lead-2').password_hash, null);

  // List credentials NEVER exposes password_hash
  const listRes = await apiCall('GET', '/api/round2/credentials?eventId=evt-hackbiet', {
    cookie: adminCookiePair,
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.teams.length, 3);
  assert.equal('password_hash' in listRes.data.teams[0], false);

  // 5. Team login using whitespace/case variant of Team Name + temporary password
  const teamLogin = await apiCall('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'kernel panic', password: t1Prov.temporaryPassword },
  });
  assert.equal(teamLogin.status, 200);
  const teamCookie = teamLogin.setCookies.find((c) => c.startsWith(`${TEAM_COOKIE_NAME}=`));
  assert.ok(teamCookie);
  assert.match(teamCookie, /HttpOnly/i);
  const teamCookiePair = teamCookie.split(';')[0];

  // Team session can read team state, CANNOT access admin credentials/admin endpoints!
  const teamStateOk = await apiCall('GET', '/api/round2/state', { cookie: teamCookiePair });
  assert.equal(teamStateOk.status, 200);
  assert.equal(teamStateOk.data.ticket.ticket_id, 'tkt-1');

  const teamBlockedAdmin = await apiCall('GET', '/api/round2/credentials', { cookie: teamCookiePair });
  assert.equal(teamBlockedAdmin.status, 401);

  // 6. Password reset increments token_version and immediately invalidates prior team session!
  const resetRes = await apiCall('POST', '/api/round2/credentials', {
    cookie: adminCookiePair,
    body: { eventId: 'evt-hackbiet', action: 'set_single', ticketId: 'tkt-1', customPassword: 'NewTeamPass#88' },
  });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.data.credential.tokenVersion, 2);

  const staleSessionRes = await apiCall('GET', '/api/round2/state', { cookie: teamCookiePair });
  assert.equal(staleSessionRes.status, 401);
  assert.equal(staleSessionRes.data.code, 'SESSION_REVOKED');

  // Re-login with new password works cleanly, then admin revocation locks it out!
  const teamReLogin = await apiCall('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Kernel Panic', password: 'NewTeamPass#88' },
  });
  assert.equal(teamReLogin.status, 200);
  const teamCookiePair2 = teamReLogin.setCookies[0].split(';')[0];

  const revokeRes = await apiCall('POST', '/api/round2/credentials', {
    cookie: adminCookiePair,
    body: { eventId: 'evt-hackbiet', action: 'set_active', ticketId: 'tkt-1', isActive: false },
  });
  assert.equal(revokeRes.status, 200);
  assert.equal((await apiCall('GET', '/api/round2/state', { cookie: teamCookiePair2 })).status, 401);

  // 7. Team login brute-force rate limit triggers 429 on excessive failures
  for (let i = 0; i < 10; i++) {
    await apiCall('POST', '/api/round2/auth/team-login', {
      body: { teamName: 'Byte Runners', password: `wrong-${i}` },
    });
  }
  const throttled = await apiCall('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Byte Runners', password: t2Prov.temporaryPassword },
  });
  assert.equal(throttled.status, 429);
  assert.equal(throttled.data.code, 'RATE_LIMITED');
});
