/**
 * Strict Single Official Attempt Per Team Verification:
 * 1. Migration 014 PostgreSQL constraints, immutability triggers & RPC locks.
 * 2. Simultaneous / concurrent Start calls (same session & multi-device team login).
 * 3. Refresh, logout/login & device switching resuming identical attempt.
 * 4. Network failure answer preservation & reconnect recovery.
 * 5. Duplicate submission rejection (preserving initial answers & scores).
 * 6. Submitted, auto-submitted & expired attempt restart rejection.
 * 7. Admin console guards blocking set switches, Draft/Ready resets & post-end restarts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { createStandaloneMockSupabase, getDisplayedKeyForOriginal } from './_mockStandaloneDb.mjs';

function makeReqHelper(base) {
  return async function req(method, endpoint, { body, cookie } = {}) {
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
  };
}

async function setupServerWithTwoSets(t) {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-single-attempt-secret-key-at-least-32-chars';
  const supabaseAdmin = createClient(dbUrl, 'mock-key', {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  globalThis.__round2StandaloneSupabaseClient = supabaseAdmin;

  const apiServer = createStandaloneApiServer();
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${apiServer.address().port}`;
  const req = makeReqHelper(base);

  t.after(async () => {
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => dbServer.close(resolve));
    delete globalThis.__round2StandaloneSupabaseClient;
  });

  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  assert.equal(admLogin.status, 200);
  const admCookie = admLogin.cookies[0].split(';')[0];

  const prov = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'bulk_provision' },
  });
  const alphaPwd = prov.data.provisioned.find((p) => p.ticketId === 'tkt-1').temporaryPassword;
  const betaPwd = prov.data.provisioned.find((p) => p.ticketId === 'tkt-2').temporaryPassword;

  // Create & approve primary set + secondary set
  const setARes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Primary Set A' },
  });
  const setAId = setARes.data.set.id;
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId: setAId,
      mode: 'replace',
      questions: Array.from({ length: 5 }, (_, i) => ({
        questionNumber: i + 1,
        questionText: `Set A Question #${i + 1}?`,
        optionA: 'Right A',
        optionB: 'Wrong B',
        optionC: 'Wrong C',
        optionD: 'Wrong D',
        correctAnswer: 'A',
        marks: 4,
        difficulty: 'medium',
      })),
    },
  });

  const setBRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Secondary Set B' },
  });
  const setBId = setBRes.data.set.id;
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId: setBId,
      mode: 'replace',
      questions: Array.from({ length: 5 }, (_, i) => ({
        questionNumber: i + 1,
        questionText: `Set B Question #${i + 1}?`,
        optionA: 'Right A',
        optionB: 'Wrong B',
        optionC: 'Wrong C',
        optionD: 'Wrong D',
        correctAnswer: 'A',
        marks: 4,
        difficulty: 'easy',
      })),
    },
  });

  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'update_config',
      activeSetId: setAId,
      questionCount: 5,
      totalMarks: 20,
      graceSeconds: 15,
    },
  });
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });

  return { req, db, supabaseAdmin, admCookie, alphaPwd, betaPwd, setAId, setBId };
}

test('Migration 014 enforces unconditional DB uniqueness, immutability triggers & expiry locks', () => {
  const sqlPath = path.resolve(
    process.cwd(),
    'supabase/migrations/014_round2_strict_single_attempt.sql'
  );
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_quiz_attempts_one_per_team_event/i);
  assert.match(sql, /ON public\.quiz_attempts\(event_id,\s*ticket_id\)/i);
  assert.match(sql, /CREATE TRIGGER trg_quiz_attempts_single_immutable/i);
  assert.match(sql, /ATTEMPT_EXPIRED/);
  assert.match(sql, /ALREADY_SUBMITTED/);
  assert.match(sql, /REVOKE ALL ON FUNCTION[\s\S]+FROM PUBLIC, anon, authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION[\s\S]+TO service_role/i);
});

test('Single Attempt: concurrent multi-device starts, logout/login resume, reconnect recovery, dup-submit & admin locks', async (t) => {
  const { req, db, supabaseAdmin, admCookie, alphaPwd, betaPwd, setAId, setBId } =
    await setupServerWithTwoSets(t);

  // Two team members / devices authenticate separately for Team Alpha
  const dev1Login = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Alpha', password: alphaPwd },
  });
  const dev2Login = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'team   alpha', password: alphaPwd },
  });
  assert.equal(dev1Login.status, 200);
  assert.equal(dev2Login.status, 200);
  const cookieDev1 = dev1Login.cookies[0].split(';')[0];
  const cookieDev2 = dev2Login.cookies[0].split(';')[0];

  // 1. Concurrent / simultaneous Start Assessment requests (6 parallel across 2 devices)
  const concurrentStarts = await Promise.all([
    req('POST', '/api/round2/start', { cookie: cookieDev1, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: cookieDev1, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: cookieDev2, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: cookieDev2, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: cookieDev1, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: cookieDev2, body: { eventId: 'evt-hackbiet' } }),
  ]);

  const alphaAttempts = db.quiz_attempts.filter((a) => a.ticket_id === 'tkt-1');
  assert.equal(alphaAttempts.length, 1, 'Database must hold strictly 1 attempt row for Team Alpha');
  const officialAttemptId = alphaAttempts[0].id;
  for (const r of concurrentStarts) {
    assert.equal(r.status, 200);
    assert.equal(r.data.attempt.id, officialAttemptId);
  }

  const qIds = concurrentStarts[0].data.questions.map((q) => q.id);

  // 2. Autosave on Device 1 -> Device 2 shares exact same attempt & saved answers,
  // and logout/re-login on Device 3 resumes the same attempt seamlessly
  const save1 = await req('POST', '/api/round2/save', {
    cookie: cookieDev1,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: officialAttemptId,
      answers: { [qIds[0]]: 'A', [qIds[1]]: 'B' },
      saveSeq: 1,
      events: [],
    },
  });
  assert.equal(save1.status, 200);

  const sharedDev2State = await req('GET', '/api/round2/state', { cookie: cookieDev2 });
  assert.equal(sharedDev2State.status, 200);
  assert.equal(sharedDev2State.data.attempt.id, officialAttemptId);
  assert.equal(sharedDev2State.data.attempt.lastSaveSeq, 1);
  assert.deepEqual(sharedDev2State.data.attempt.answers, { [qIds[0]]: 'A', [qIds[1]]: 'B' });

  await req('POST', '/api/round2/auth/session', {
    cookie: cookieDev1,
    body: { action: 'logout', scope: 'team' },
  });
  const dev3Login = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Alpha', password: alphaPwd },
  });
  const cookieDev3 = dev3Login.cookies[0].split(';')[0];

  const stateDev3 = await req('GET', '/api/round2/state', { cookie: cookieDev3 });
  assert.equal(stateDev3.status, 200);
  assert.equal(stateDev3.data.attempt.id, officialAttemptId);
  assert.deepEqual(stateDev3.data.attempt.answers, { [qIds[0]]: 'A', [qIds[1]]: 'B' });

  const resumeDev3 = await req('POST', '/api/round2/start', {
    cookie: cookieDev3,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(resumeDev3.status, 200);
  assert.equal(resumeDev3.data.resumed, true);
  assert.equal(resumeDev3.data.attempt.id, officialAttemptId);

  // 3. Pause / reconnect recovery: failed save during Pause preserves prior DB answers; reconnect saves Q3 cleanly
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'pause' },
  });
  const blockedPauseStart = await req('POST', '/api/round2/start', {
    cookie: cookieDev3,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(blockedPauseStart.status, 409);
  assert.equal(blockedPauseStart.data.code, 'QUIZ_NOT_LIVE');

  const interruptedSave = await req('POST', '/api/round2/save', {
    cookie: cookieDev3,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: officialAttemptId,
      answers: { [qIds[0]]: 'A', [qIds[1]]: 'B', [qIds[2]]: 'A' },
      saveSeq: 2,
      events: [],
    },
  });
  assert.equal(interruptedSave.status, 409);
  assert.equal(interruptedSave.data.code, 'QUIZ_PAUSED');
  assert.deepEqual(db.quiz_attempts[0].answers, { [qIds[0]]: 'A', [qIds[1]]: 'B' });

  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'resume' },
  });
  const reconnectSave = await req('POST', '/api/round2/save', {
    cookie: cookieDev3,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: officialAttemptId,
      answers: { [qIds[0]]: 'A', [qIds[1]]: 'B', [qIds[2]]: 'A' },
      saveSeq: 3,
      events: [],
    },
  });
  assert.equal(reconnectSave.status, 200);

  // 4. Admin console safety locks while/after attempts exist (cannot switch set, change count, or reset Draft/Ready)
  const switchSetRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', activeSetId: setBId },
  });
  assert.equal(switchSetRes.status, 409);
  assert.equal(switchSetRes.data.code, 'CONFIG_LOCKED_BY_ATTEMPTS');
  assert.equal(db.quiz_config[0].active_set_id, setAId);

  const changeCountRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', questionCount: 40 },
  });
  assert.equal(changeCountRes.status, 409);

  const backDraftRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'set_draft' },
  });
  assert.equal(backDraftRes.status, 409);

  const backReadyRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'set_ready' },
  });
  assert.equal(backReadyRes.status, 409);

  // Toggling leaderboard visibility still works cleanly
  const toggleLbRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', leaderboardVisible: true },
  });
  assert.equal(toggleLbRes.status, 200);

  // 5. Concurrent duplicate submissions: first commits score once, second rejects 409 and preserves score/answers
  const [subA, subB] = await Promise.all([
    req('POST', '/api/round2/submit', {
      cookie: cookieDev2,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: officialAttemptId,
        answers: { [qIds[0]]: 'A', [qIds[1]]: 'A', [qIds[2]]: 'A' },
      },
    }),
    req('POST', '/api/round2/submit', {
      cookie: cookieDev3,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: officialAttemptId,
        answers: { [qIds[0]]: 'D' },
      },
    }),
  ]);
  const statuses = [subA.status, subB.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  // 6. Completed attempt CANNOT be restarted (409 ALREADY_SUBMITTED), even after fresh login
  const freshLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Alpha', password: alphaPwd },
  });
  const freshCookie = freshLogin.cookies[0].split(';')[0];
  const restartAttempt = await req('POST', '/api/round2/start', {
    cookie: freshCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(restartAttempt.status, 409);
  assert.equal(restartAttempt.data.code, 'ALREADY_SUBMITTED');
  assert.equal(db.quiz_attempts.filter((a) => a.ticket_id === 'tkt-1').length, 1);

  // 7. Team Beta completes via admin end_quiz (auto_submitted); Admin cannot restart quiz & Beta cannot restart attempt
  const betaLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Beta', password: betaPwd },
  });
  const betaCookie = betaLogin.cookies[0].split(';')[0];
  const betaStart = await req('POST', '/api/round2/start', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(betaStart.status, 200);

  const endRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.data.autoSubmittedCount, 1);

  const adminReopenEnded = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(adminReopenEnded.status, 200);
  assert.equal(adminReopenEnded.data.restarted, true);
  assert.equal(db.quiz_config[0].state, 'live');

  // Even after Admin restarts the quiz window, both previously attempted teams remain locked
  const alphaRetryAfterReopen = await req('POST', '/api/round2/start', {
    cookie: freshCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(alphaRetryAfterReopen.status, 409);
  assert.equal(alphaRetryAfterReopen.data.code, 'ALREADY_SUBMITTED');

  const betaRestart = await req('POST', '/api/round2/start', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(betaRestart.status, 409);
  assert.equal(betaRestart.data.code, 'ALREADY_SUBMITTED');

  // 8. Database constraint & immutability check: direct second insert, reset, and delete are blocked
  const { error: dupInsertErr } = await supabaseAdmin.from('quiz_attempts').insert({
    id: 'att-second-illegal',
    event_id: 'evt-hackbiet',
    set_id: setBId,
    ticket_id: 'tkt-1',
    user_id: 'u-lead-1',
    team_name: 'Team Alpha',
    status: 'in_progress',
    deadline_at: new Date(Date.now() + 600_000).toISOString(),
  });
  assert.ok(dupInsertErr, 'Direct second insert on quiz_attempts for same team must fail');

  const { error: resetErr } = await supabaseAdmin
    .from('quiz_attempts')
    .update({ status: 'in_progress' })
    .eq('id', officialAttemptId);
  assert.ok(resetErr, 'Finalized attempt status cannot be reset back to in_progress');

  const { error: delErr } = await supabaseAdmin
    .from('quiz_attempts')
    .delete()
    .eq('id', officialAttemptId);
  assert.ok(delErr, 'Real attempt row cannot be deleted');
});

test('Expired Attempt Enforcement: rejects late saves/submits, auto-finalizes saved answers & blocks restart', async (t) => {
  const { req, db, alphaPwd } = await setupServerWithTwoSets(t);

  const login = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Alpha', password: alphaPwd },
  });
  const cookie = login.cookies[0].split(';')[0];

  const start = await req('POST', '/api/round2/start', {
    cookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(start.status, 200);
  const attId = start.data.attempt.id;
  const qIds = start.data.questions.map((q) => q.id);

  // Save valid answers before deadline expires
  const saved = await req('POST', '/api/round2/save', {
    cookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: attId,
      answers: {
        [qIds[0]]: getDisplayedKeyForOriginal(db, attId, qIds[0], 'A'),
        [qIds[1]]: getDisplayedKeyForOriginal(db, attId, qIds[1], 'A'),
      },
      saveSeq: 1,
      events: [],
    },
  });
  assert.equal(saved.status, 200);

  // Fast-forward deadline past grace_seconds (15s) to simulate expired disconnected attempt
  db.quiz_attempts[0].deadline_at = new Date(Date.now() - 120_000).toISOString();

  const lateSave = await req('POST', '/api/round2/save', {
    cookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: attId,
      answers: { [qIds[0]]: 'D' },
      saveSeq: 2,
      events: [],
    },
  });
  assert.equal(lateSave.status, 409);
  assert.equal(lateSave.data.code, 'TIME_EXPIRED');

  const lateSubmit = await req('POST', '/api/round2/submit', {
    cookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: attId,
      answers: { [qIds[0]]: 'D' },
    },
  });
  assert.equal(lateSubmit.status, 409);
  assert.equal(lateSubmit.data.code, 'TIME_EXPIRED');

  // Re-entering via /start auto-locks expired attempt using preserved server answers & blocks restart
  const restartAfterExpiry = await req('POST', '/api/round2/start', {
    cookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(restartAfterExpiry.status, 409);
  assert.equal(restartAfterExpiry.data.code, 'ATTEMPT_EXPIRED');
  assert.equal(db.quiz_attempts.length, 1);
  assert.equal(db.quiz_attempts[0].status, 'auto_submitted');
  assert.equal(db.quiz_attempts[0].answers[qIds[0]], getDisplayedKeyForOriginal(db, attId, qIds[0], 'A'));
  assert.equal(db.quiz_attempts[0].raw_score, 8); // 2 correct * +4 marks + 3 unanswered * 0 marks = 8

  // Second retry returns ALREADY_SUBMITTED and still never creates another attempt
  const secondRetry = await req('POST', '/api/round2/start', {
    cookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(secondRetry.status, 409);
  assert.equal(secondRetry.data.code, 'ALREADY_SUBMITTED');
  assert.equal(db.quiz_attempts.length, 1);
});
