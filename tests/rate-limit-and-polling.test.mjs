/**
 * Phase 4.1 Verification: Rate-Limit Bucket Isolation, Retry-After Header,
 * Window Expiry Recovery, Multi-Admin & High-Concurrency Team Quiz Independence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { hashPassword } from '../api/round2/_lib/auth.mjs';
import { createStandaloneMockSupabase, getDisplayedKeyForOriginal } from './_mockStandaloneDb.mjs';

function parseRetryAfterHeaderValue(headerVal) {
  if (!headerVal) return undefined;
  const t = String(headerVal).trim();
  if (/^\d+$/.test(t)) return Number(t);
  return undefined;
}

test('Phase 4.1: Admin/Team Rate-Limit Isolation, Retry-After Recovery & High-Load Concurrency', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();

  // Seed a second independent admin + 130 teams for simultaneous login / autosave checks
  db.users.push({
    id: 'u-adm-2',
    name: 'Admin Two',
    email: 'admin2@biet.edu',
    role: 'admin',
    password_hash: hashPassword('AdminTwo#2026'),
    last_login_at: null,
  });

  const bulkTeams = [];
  for (let i = 1; i <= 130; i++) {
    const uid = `u-bulk-${i}`;
    const tid = `tkt-bulk-${i}`;
    const tName = `Bulk Squad ${i}`;
    const pwd = `BulkPass#${i}`;
    db.users.push({
      id: uid,
      name: `Leader ${i}`,
      email: `bulk${i}@biet.edu`,
      role: 'student',
      password_hash: null,
      last_login_at: null,
    });
    db.tickets.push({
      id: tid,
      code: `INC-B-${i}`,
      event_id: 'evt-hackbiet',
      user_id: uid,
      user_name: `Leader ${i}`,
      user_email: `bulk${i}@biet.edu`,
      team_name: tName,
      status: 'confirmed',
      visitor_type: 'student',
      members: [`Leader ${i}`, `Mate ${i}`],
      created_at: '2026-12-01T10:00:00Z',
    });
    db.payments.push({ id: `pay-bulk-${i}`, ticket_id: tid, event_id: 'evt-hackbiet', status: 'approved' });
    db.quiz_team_credentials.push({
      ticket_id: tid,
      event_id: 'evt-hackbiet',
      leader_user_id: uid,
      team_name_display: tName,
      team_name_normalized: tName.toLowerCase(),
      leader_name: `Leader ${i}`,
      member_names: [`Leader ${i}`, `Mate ${i}`],
      password_hash: hashPassword(pwd),
      registration_source: 'admin_provisioned',
      approval_status: 'approved',
      token_version: 1,
      is_active: true,
      registered_at: '2026-12-01T10:00:00Z',
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
    });
    bulkTeams.push({ tid, tName, pwd });
  }

  // Seed 10 approved questions and set quiz live
  const setId = 'qset-rl-10';
  db.quiz_sets.push({
    id: setId,
    event_id: 'evt-hackbiet',
    name: 'Rate Limit Test Set',
    description: '10 MCQs',
    status: 'approved',
    total_questions: 10,
    total_marks: 40,
  });
  for (let i = 1; i <= 10; i++) {
    db.quiz_questions.push({
      id: `qq-rl-${i}`,
      set_id: setId,
      question_number: i,
      question_text: `Q${i}: Pointer size check?`,
      code_block: null,
      option_a: 'Valid',
      option_b: 'Invalid',
      option_c: 'Zero',
      option_d: 'UB',
      correct_answer: 'A',
      marks: 4,
      difficulty: 'easy',
    });
  }
  db.quiz_config[0].active_set_id = setId;
  db.quiz_config[0].question_count = 10;
  db.quiz_config[0].total_marks = 40;
  db.quiz_config[0].state = 'live';

  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-rate-limit-test-secret-at-least-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-service-role', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const apiServer = createStandaloneApiServer();
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${apiServer.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => dbServer.close(resolve));
    delete globalThis.__round2StandaloneSupabaseClient;
  });

  async function req(method, path, { body, cookie } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : await r.text();
    return {
      status: r.status,
      retryAfterHeader: parseRetryAfterHeaderValue(r.headers.get('Retry-After')),
      cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
      data,
    };
  }

  // Sign in both admins independently
  const adm1Login = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  assert.equal(adm1Login.status, 200);
  const adm1Cookie = adm1Login.cookies[0].split(';')[0];

  const adm2Login = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin2@biet.edu', password: 'AdminTwo#2026' },
  });
  assert.equal(adm2Login.status, 200);
  const adm2Cookie = adm2Login.cookies[0].split(';')[0];

  // Scenario 3: 130 simultaneous teams log in from shared campus NAT IP without false IP 429
  const teamCookies = [];
  for (let idx = 0; idx < 130; idx += 25) {
    const slice = bulkTeams.slice(idx, idx + 25);
    const logins = await Promise.all(
      slice.map((bt) =>
        req('POST', '/api/round2/auth/team-login', {
          body: { teamName: bt.tName, password: bt.pwd },
        })
      )
    );
    for (const res of logins) {
      assert.equal(res.status, 200);
      teamCookies.push(res.cookies[0].split(';')[0]);
    }
  }
  assert.equal(teamCookies.length, 130);

  // Start attempts for 30 teams in parallel, then run simultaneous autosaves + proctoring events
  const starts = await Promise.all(
    teamCookies.slice(0, 30).map((ck) =>
      req('POST', '/api/round2/start', { cookie: ck, body: { eventId: 'evt-hackbiet' } })
    )
  );
  for (const s of starts) assert.equal(s.status, 200);

  // Scenario 4: Simultaneous autosaves with proctoring telemetry across 30 teams
  const saves = await Promise.all(
    starts.map((s, idx) =>
      req('POST', '/api/round2/save', {
        cookie: teamCookies[idx],
        body: {
          eventId: 'evt-hackbiet',
          attemptId: s.data.attempt.id,
          answers: { [s.data.questions[0].id]: 'A' },
          skippedQuestions: [],
          markedForReview: [],
          tabSwitchCount: 1,
          fullscreenExitCount: 0,
          saveSeq: 1,
          events: [{ type: 'tab_switch', at: new Date().toISOString() }],
        },
      })
    )
  );
  for (const sv of saves) assert.equal(sv.status, 200);

  // Scenario 5 & 2: Exhaust Admin 1 READ quota (`admin-read:u-adm`, 180 reqs) -> triggers 429 + Retry-After header
  let hit429 = null;
  for (let i = 0; i < 185; i++) {
    const r = await req('GET', '/api/round2/admin?eventId=evt-hackbiet', { cookie: adm1Cookie });
    if (r.status === 429) {
      hit429 = r;
      break;
    }
  }
  assert.ok(hit429, 'Expected Admin 1 read polling burst above 180 req/60s to hit 429');
  assert.ok(hit429.retryAfterHeader >= 1 && hit429.retryAfterHeader <= 60);
  assert.equal(hit429.data.retryAfter, hit429.retryAfterHeader);
  assert.equal(hit429.data.code, 'RATE_LIMITED');

  // Scenario 2: Admin 2 remains completely unaffected (`200 OK`)
  const adm2Read = await req('GET', '/api/round2/admin?eventId=evt-hackbiet', { cookie: adm2Cookie });
  assert.equal(adm2Read.status, 200);

  // Scenario 5 & 7: Admin 1 MUTATION (`admin-write:u-adm`) remains unblocked for critical pause/resume/extend!
  const pauseRes = await req('POST', '/api/round2/admin', {
    cookie: adm1Cookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'pause' },
  });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.data.state, 'paused');

  const resumeRes = await req('POST', '/api/round2/admin', {
    cookie: adm1Cookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'resume' },
  });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.data.state, 'live');

  const extendRes = await req('POST', '/api/round2/admin', {
    cookie: adm1Cookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'extend_time', payload: { extraMinutes: 5 } },
  });
  assert.equal(extendRes.status, 200);

  // Scenario 7: While Admin 1 read dashboard is 429 rate-limited, team operations succeed normally
  const teamState = await req('GET', '/api/round2/state?eventId=evt-hackbiet&light=1', { cookie: teamCookies[0] });
  assert.equal(teamState.status, 200);

  const t0AttId = starts[0].data.attempt.id;
  const t0Q0 = starts[0].data.questions[0].id;
  const t0Q1 = starts[0].data.questions[1].id;
  const t0Ans = {
    [t0Q0]: getDisplayedKeyForOriginal(db, t0AttId, t0Q0, 'A'),
    [t0Q1]: getDisplayedKeyForOriginal(db, t0AttId, t0Q1, 'A'),
  };

  const teamSave = await req('POST', '/api/round2/save', {
    cookie: teamCookies[0],
    body: {
      eventId: 'evt-hackbiet',
      attemptId: t0AttId,
      answers: t0Ans,
      skippedQuestions: [],
      markedForReview: [],
      saveSeq: 2,
    },
  });
  assert.equal(teamSave.status, 200);

  const teamSubmit = await req('POST', '/api/round2/submit', {
    cookie: teamCookies[0],
    body: {
      eventId: 'evt-hackbiet',
      attemptId: t0AttId,
      answers: t0Ans,
      skippedQuestions: [],
      markedForReview: [],
    },
  });
  assert.equal(teamSubmit.status, 200);
  assert.equal(db.quiz_attempts.find((a) => a.id === starts[0].data.attempt.id).raw_score, 8);

  // Admin End Quiz auto-submits remaining active teams cleanly
  const endRes = await req('POST', '/api/round2/admin', {
    cookie: adm1Cookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.data.state, 'ended');
  assert.equal(endRes.data.autoSubmittedCount, 29);
});

test('Phase 4.1: Rate-Limit Window Expiration Allows Clean Recovery Across Long Quiz Duration', async (t) => {
  // Verify time-window reset behavior using short 1s window via RPC directly + live server
  const { server: dbServer } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  const client = createClient(dbUrl, 'mock-service-role', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  t.after(async () => {
    await new Promise((resolve) => dbServer.close(resolve));
  });

  // 3 calls allowed inside 1s window -> 4th call blocked with retry_after_seconds=1
  for (let i = 0; i < 3; i++) {
    const { data } = await client.rpc('round2_check_rate_limit', {
      p_key: 'admin-read:u-adm',
      p_max_requests: 3,
      p_window_seconds: 1,
    });
    assert.equal(data[0].allowed, true);
  }
  const blocked = await client.rpc('round2_check_rate_limit', {
    p_key: 'admin-read:u-adm',
    p_max_requests: 3,
    p_window_seconds: 1,
  });
  assert.equal(blocked.data[0].allowed, false);
  assert.equal(blocked.data[0].retry_after_seconds, 1);

  // Wait for window expiry (1.1s), then request recovers to allowed: true
  await new Promise((r) => setTimeout(r, 1100));
  const recovered = await client.rpc('round2_check_rate_limit', {
    p_key: 'admin-read:u-adm',
    p_max_requests: 3,
    p_window_seconds: 1,
  });
  assert.equal(recovered.data[0].allowed, true);
  assert.equal(recovered.data[0].remaining, 2);
});
