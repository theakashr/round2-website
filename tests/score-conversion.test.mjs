/**
 * Round 2 – 50-Mark Normalization & Preserved Raw Score Test Suite.
 * Verifies:
 * 1. Exact conversion formula (rawScore / 120) * 50 rounded to 2 decimal places.
 * 2. Maximum score (120 raw -> 50.00 / 50), negative marking penalties, unanswered
 *    questions (0), and fractional conversions (4.17, 15.42, 29.17, -2.92).
 * 3. Proportional Minimum Qualifying Score conversion on /50 scale (e.g. 40 raw -> 16.67).
 * 4. Raw scores preserved in database alongside normalized scores in Admin JSON,
 *    Leaderboard JSON, Participant /results after publication, and all CSV exports.
 * 5. Publication gating hides both raw & normalized scores until published.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import {
  ROUND2_DEFAULT_MAX_RAW_MARKS,
  ROUND2_MAX_DISPLAY_MARKS,
  convertRawTo50,
  formatScoreOutOf50,
  resolveMaxRawMarks,
} from '../api/round2/_lib/scoring.mjs';
import { createStandaloneMockSupabase, getDisplayedKeyForOriginal } from './_mockStandaloneDb.mjs';

test('Scoring helper: max score, negative marking, unanswered, fractional & qualifying floor math', () => {
  assert.equal(ROUND2_MAX_DISPLAY_MARKS, 50);
  assert.equal(ROUND2_DEFAULT_MAX_RAW_MARKS, 120);
  assert.equal(
    resolveMaxRawMarks({ question_count: 30, total_marks: 120, marks_correct: 4 }),
    120
  );

  // Max score: 30 * +4 = 120 raw -> 50.00 / 50
  assert.equal(convertRawTo50(120, 120), 50);
  assert.equal(formatScoreOutOf50(convertRawTo50(120, 120)), '50.00');

  // Unanswered only: 0 raw -> 0.00 / 50
  assert.equal(convertRawTo50(0, 120), 0);
  assert.equal(formatScoreOutOf50(convertRawTo50(0, 120)), '0.00');

  // Fractional & negative-marking deltas
  assert.equal(convertRawTo50(70, 120), 29.17); // 20 correct (+80) - 10 wrong (-10) = 70
  assert.equal(convertRawTo50(37, 120), 15.42); // 10 correct (+40) - 3 wrong (-3) + 17 unanswered = 37
  assert.equal(convertRawTo50(10, 120), 4.17); // 3 correct (+12) - 2 wrong (-2) = 10
  assert.equal(convertRawTo50(-12, 120), -5); // net negative raw when negative floor configured
  assert.equal(convertRawTo50(-7, 120), -2.92); // 2 correct (+8) - 15 wrong (-15) = -7

  // Proportional Minimum Qualifying Score conversion
  assert.equal(convertRawTo50(40, 120), 16.67);
  assert.equal(formatScoreOutOf50(convertRawTo50(40, 120)), '16.67');
  assert.equal(convertRawTo50(60, 120), 25);
  assert.equal(formatScoreOutOf50(convertRawTo50(60, 120)), '25.00');
});

test('E2E 30-MCQ 50-Mark Scoring: preserves raw scores & exports /50 across Admin, Leaderboard, Participant & CSV', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();

  // Add Team Gamma and Team Delta for 4 distinct scoring scenarios on 30 MCQs
  db.users.push(
    {
      id: 'u-lead-3',
      name: 'Gamma Lead',
      email: 'gamma@biet.edu',
      role: 'student',
      password_hash: null,
      last_login_at: null,
    },
    {
      id: 'u-lead-4',
      name: 'Delta Lead',
      email: 'delta@biet.edu',
      role: 'student',
      password_hash: null,
      last_login_at: null,
    }
  );
  db.tickets.push(
    {
      id: 'tkt-3',
      code: 'INC-103',
      event_id: 'evt-hackbiet',
      user_id: 'u-lead-3',
      user_name: 'Gamma Lead',
      user_email: 'gamma@biet.edu',
      team_name: 'Team Gamma',
      status: 'confirmed',
      visitor_type: 'student',
      members: ['Gamma Lead', 'Gamma Two'],
      created_at: '2026-12-01T10:10:00Z',
    },
    {
      id: 'tkt-4',
      code: 'INC-104',
      event_id: 'evt-hackbiet',
      user_id: 'u-lead-4',
      user_name: 'Delta Lead',
      user_email: 'delta@biet.edu',
      team_name: 'Team Delta',
      status: 'confirmed',
      visitor_type: 'student',
      members: ['Delta Lead', 'Delta Two'],
      created_at: '2026-12-01T10:15:00Z',
    }
  );
  db.payments.push(
    { id: 'pay-3', ticket_id: 'tkt-3', event_id: 'evt-hackbiet', status: 'approved' },
    { id: 'pay-4', ticket_id: 'tkt-4', event_id: 'evt-hackbiet', status: 'approved' }
  );

  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-score-conversion-secret-at-least-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-key', {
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

  async function req(method, endpoint, { body, cookie } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${base}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const ct = r.headers.get('content-type') || '';
    const data = ct.includes('json') ? await r.json() : await r.text();
    return {
      status: r.status,
      cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
      data,
    };
  }

  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  const admCookie = admLogin.cookies[0].split(';')[0];

  const prov = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'bulk_provision' },
  });
  const pwdByTicket = new Map(prov.data.provisioned.map((p) => [p.ticketId, p.temporaryPassword]));

  // Seed & approve 30 MCQs (all correct answers = 'A', 4 marks each => max raw 120)
  const setRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: '30 MCQ Standard Set' },
  });
  const setId = setRes.data.set.id;
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId,
      mode: 'replace',
      questions: Array.from({ length: 30 }, (_, i) => ({
        questionNumber: i + 1,
        questionText: `30-MCQ Item #${i + 1}?`,
        optionA: 'Correct Option A',
        optionB: 'Wrong Option B',
        optionC: 'Wrong Option C',
        optionD: 'Wrong Option D',
        correctAnswer: 'A',
        marks: 4,
        difficulty: 'medium',
      })),
    },
  });

  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'update_config',
      activeSetId: setId,
      questionCount: 30,
      totalMarks: 120,
      marksCorrect: 4,
      marksWrong: 1,
      marksUnanswered: 0,
      minScore: 0,
    },
  });
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });

  async function runTeamSubmission(teamName, ticketId, buildAnswers) {
    const login = await req('POST', '/api/round2/auth/team-login', {
      body: { teamName, password: pwdByTicket.get(ticketId) },
    });
    assert.equal(login.status, 200);
    const cookie = login.cookies[0].split(';')[0];
    const start = await req('POST', '/api/round2/start', {
      cookie,
      body: { eventId: 'evt-hackbiet' },
    });
    assert.equal(start.status, 200);
    assert.equal(start.data.questions.length, 30);
    const answers = buildAnswers(start.data.questions.map((q) => q.id), start.data.attempt.id);
    const sub = await req('POST', '/api/round2/submit', {
      cookie,
      body: { eventId: 'evt-hackbiet', attemptId: start.data.attempt.id, answers },
    });
    assert.equal(sub.status, 200);
    return cookie;
  }

  // 1. Alpha: Maximum score (30 correct = 120 raw -> 50.00 / 50)
  const alphaCookie = await runTeamSubmission('Team Alpha', 'tkt-1', (qIds, attId) =>
    Object.fromEntries(qIds.map((id) => [id, getDisplayedKeyForOriginal(db, attId, id, 'A')]))
  );

  // 2. Beta: Negative marking fractional (20 correct, 10 wrong, 0 unanswered = 70 raw -> 29.17 / 50)
  await runTeamSubmission('Team Beta', 'tkt-2', (qIds, attId) => {
    const out = {};
    qIds.forEach((id, idx) => {
      out[id] = getDisplayedKeyForOriginal(db, attId, id, idx < 20 ? 'A' : 'B');
    });
    return out;
  });

  // 3. Gamma: Unanswered + negative fractional (10 correct, 3 wrong, 17 unanswered = 37 raw -> 15.42 / 50)
  await runTeamSubmission('Team Gamma', 'tkt-3', (qIds, attId) => {
    const out = {};
    qIds.forEach((id, idx) => {
      if (idx < 10) out[id] = getDisplayedKeyForOriginal(db, attId, id, 'A');
      else if (idx < 13) out[id] = getDisplayedKeyForOriginal(db, attId, id, 'C');
    });
    return out;
  });

  // 4. Delta: All wrong penalized to DB floor (0 correct, 12 wrong, 18 unanswered -> 0 raw -> 0.00 / 50)
  await runTeamSubmission('Team Delta', 'tkt-4', (qIds, attId) => {
    const out = {};
    qIds.forEach((id, idx) => {
      if (idx < 12) out[id] = getDisplayedKeyForOriginal(db, attId, id, 'D');
    });
    return out;
  });

  // Verify raw scores remain preserved untouched in quiz_attempts
  const byTkt = new Map(db.quiz_attempts.map((a) => [a.ticket_id, a]));
  assert.equal(byTkt.get('tkt-1').raw_score, 120);
  assert.equal(byTkt.get('tkt-1').round2_points, 50);
  assert.equal(byTkt.get('tkt-2').raw_score, 70);
  assert.equal(byTkt.get('tkt-2').round2_points, 29.17);
  assert.equal(byTkt.get('tkt-3').raw_score, 37);
  assert.equal(byTkt.get('tkt-3').round2_points, 15.42);
  assert.equal(byTkt.get('tkt-4').raw_score, 0);
  assert.equal(byTkt.get('tkt-4').round2_points, 0);

  // Publication gate: participant /results API leaks NO scores while leaderboard_visible === false
  const unpublishedRes = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', {
    cookie: alphaCookie,
  });
  assert.equal(unpublishedRes.status, 200);
  assert.equal(unpublishedRes.data.published, false);
  assert.deepEqual(unpublishedRes.data.rows, []);

  // Admin state, credentials summary & admin CSV expose both distinct rawScore (120) and normalized (/50)
  const adminState = await req('GET', '/api/round2/admin?eventId=evt-hackbiet', {
    cookie: admCookie,
  });
  assert.equal(adminState.status, 200);
  const monMap = new Map(adminState.data.monitor.teams.map((m) => [m.ticketId, m]));
  assert.equal(monMap.get('tkt-1').rawScore, 120);
  assert.equal(monMap.get('tkt-1').round2Points, 50);
  assert.equal(monMap.get('tkt-1').maxRawScore, 120);
  assert.equal(monMap.get('tkt-2').rawScore, 70);
  assert.equal(monMap.get('tkt-2').round2Points, 29.17);
  assert.equal(monMap.get('tkt-3').rawScore, 37);
  assert.equal(monMap.get('tkt-3').round2Points, 15.42);

  const credsRes = await req('GET', '/api/round2/credentials?eventId=evt-hackbiet', {
    cookie: admCookie,
  });
  assert.equal(credsRes.status, 200);
  const credTeamMap = new Map(credsRes.data.teams.map((c) => [c.ticketId, c]));
  assert.equal(credTeamMap.get('tkt-2').rawScore, 70);
  assert.equal(credTeamMap.get('tkt-2').round2Points, 29.17);

  // Check Admin Results CSV and Credentials CSV contain 2-decimal /50 scores + preserved raw scores
  const adminCsv = await req('GET', '/api/round2/admin?eventId=evt-hackbiet&export=results', {
    cookie: admCookie,
  });
  assert.equal(adminCsv.status, 200);
  assert.match(adminCsv.data, /Round 2 Raw Score \(\/120\),Round 2 Score \(\/50\)/);
  assert.match(adminCsv.data, /120,50\.00/);
  assert.match(adminCsv.data, /70,29\.17/);
  assert.match(adminCsv.data, /37,15\.42/);
  assert.match(adminCsv.data, /0,0\.00/);

  const credsCsv = await req('GET', '/api/round2/credentials?eventId=evt-hackbiet&format=csv', {
    cookie: admCookie,
  });
  assert.equal(credsCsv.status, 200);
  assert.match(credsCsv.data, /Round 2 Score \(\/50\),Round 2 Raw Score \(\/120\)/);
  assert.match(credsCsv.data, /29\.17,70/);

  // Publish official leaderboard & verify participant /results JSON + CSV
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', leaderboardVisible: true },
  });

  const pubLb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', {
    cookie: alphaCookie,
  });
  assert.equal(pubLb.status, 200);
  assert.equal(pubLb.data.published, true);
  assert.equal(pubLb.data.scoreScale.maxRawScore, 120);
  assert.equal(pubLb.data.scoreScale.maxDisplayedScore, 50);
  assert.equal(pubLb.data.rows[0].round2RawScore, 120);
  assert.equal(pubLb.data.rows[0].round2Points, 50);
  assert.equal(pubLb.data.rows[0].round2ScoreOutOf50, 50);
  assert.equal(pubLb.data.rows[1].round2RawScore, 70);
  assert.equal(pubLb.data.rows[1].round2Points, 29.17);
  assert.equal(pubLb.data.rows[2].round2RawScore, 37);
  assert.equal(pubLb.data.rows[2].round2Points, 15.42);
  assert.equal(pubLb.data.rows[3].round2RawScore, 0);
  assert.equal(pubLb.data.rows[3].round2Points, 0);

  const pubCsv = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet&format=csv', {
    cookie: alphaCookie,
  });
  assert.equal(pubCsv.status, 200);
  assert.match(pubCsv.data, /Round 2 Score \(\/50\),Round 2 Raw Score \(\/120\)/);
  assert.match(pubCsv.data, /50\.00,120/);
  assert.match(pubCsv.data, /29\.17,70/);
  assert.match(pubCsv.data, /15\.42,37/);
});

test('Negative-mark floor & proportional Min Qualifying Score metadata conversion', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-negative-floor-secret-at-least-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-key', {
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

  async function req(method, endpoint, { body, cookie } = {}) {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${base}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return {
      status: r.status,
      cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
      data: await r.json(),
    };
  }

  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  const admCookie = admLogin.cookies[0].split(';')[0];

  const prov = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'bulk_provision' },
  });
  const alphaPwd = prov.data.provisioned.find((p) => p.ticketId === 'tkt-1').temporaryPassword;

  const setRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Negative Floor Bank' },
  });
  const setId = setRes.data.set.id;
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId,
      mode: 'replace',
      questions: Array.from({ length: 30 }, (_, i) => ({
        questionNumber: i + 1,
        questionText: `Neg Test Q#${i + 1}?`,
        optionA: 'A',
        optionB: 'B',
        optionC: 'C',
        optionD: 'D',
        correctAnswer: 'A',
        marks: 4,
        difficulty: 'hard',
      })),
    },
  });

  // Allow negative scores down to -30 raw, or configure minScore=40 to check proportional scale
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'update_config',
      activeSetId: setId,
      questionCount: 30,
      totalMarks: 120,
      marksCorrect: 4,
      marksWrong: 1,
      minScore: -30,
      leaderboardVisible: true,
    },
  });
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });

  const tLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Alpha', password: alphaPwd },
  });
  const tCookie = tLogin.cookies[0].split(';')[0];
  const start = await req('POST', '/api/round2/start', {
    cookie: tCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  const qIds = start.data.questions.map((q) => q.id);
  const attId = start.data.attempt.id;

  // 2 correct (+8), 15 wrong (-15), 13 unanswered (0) => net -7 raw => -2.92 / 50
  const answers = {};
  qIds.forEach((id, idx) => {
    if (idx < 2) answers[id] = getDisplayedKeyForOriginal(db, attId, id, 'A');
    else if (idx < 17) answers[id] = getDisplayedKeyForOriginal(db, attId, id, 'B');
  });
  await req('POST', '/api/round2/submit', {
    cookie: tCookie,
    body: { eventId: 'evt-hackbiet', attemptId: start.data.attempt.id, answers },
  });

  const lbRes = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', {
    cookie: tCookie,
  });
  assert.equal(lbRes.status, 200);
  assert.equal(lbRes.data.rows[0].round2RawScore, -7);
  assert.equal(lbRes.data.rows[0].round2Points, -2.92);

  // Updating qualifying floor to 40 raw dynamically reflects 16.67 / 50 in scoreScale
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', minScore: 40 },
  });
  const updatedLb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', {
    cookie: admCookie,
  });
  assert.equal(updatedLb.status, 200);
  assert.equal(updatedLb.data.scoreScale.minQualifyingRaw, 40);
  assert.equal(updatedLb.data.scoreScale.minQualifyingOutOf50, 16.67);
});
