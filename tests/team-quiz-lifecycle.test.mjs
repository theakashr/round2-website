/**
 * Phase C + E Verification: Team Quiz Runner Lifecycle, Refresh/Resume, Monotonic save_seq,
 * Team-to-Team Attempt Isolation, No Answer Leaks & Duplicate Submit Rejection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { createStandaloneMockSupabase } from './_mockStandaloneDb.mjs';

test('Standalone Team Lifecycle: login -> lobby gate -> start -> autosave -> resume -> cross-team lock -> submit -> results', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-phase-c-test-secret-key-at-least-32-chars';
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
      cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
      data,
    };
  }

  // Admin seeds 10 approved questions, provisions Team Alpha & Team Beta, sets Ready
  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  const admCookie = admLogin.cookies[0].split(';')[0];

  const prov = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'bulk_provision' },
  });
  const alphaPwd = prov.data.provisioned.find((p) => p.ticketId === 'tkt-1').temporaryPassword;
  const betaPwd = prov.data.provisioned.find((p) => p.ticketId === 'tkt-2').temporaryPassword;

  const setRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Lifecycle Set' },
  });
  const setId = setRes.data.set.id;
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId,
      mode: 'replace',
      questions: Array.from({ length: 10 }, (_, i) => ({
        questionNumber: i + 1,
        questionText: `Question #${i + 1}?`,
        optionA: 'Opt A',
        optionB: 'Opt B',
        optionC: 'Opt C',
        optionD: 'Opt D',
        correctAnswer: 'A',
        marks: 4,
        difficulty: 'medium',
      })),
    },
  });
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', activeSetId: setId, questionCount: 10, totalMarks: 40 },
  });
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'set_ready' },
  });

  // Both teams log in via Registered Team Name + Team Password
  const alphaLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'team alpha', password: alphaPwd },
  });
  const alphaCookie = alphaLogin.cookies[0].split(';')[0];

  const betaLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'TEAM   BETA', password: betaPwd },
  });
  const betaCookie = betaLogin.cookies[0].split(';')[0];

  // Start blocked when state === 'ready' (409 QUIZ_NOT_LIVE)
  const blockedStart = await req('POST', '/api/round2/start', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(blockedStart.status, 409);

  // Admin starts quiz
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });

  // Alpha starts attempt & receives questions WITHOUT correct_answer
  const startAlpha = await req('POST', '/api/round2/start', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(startAlpha.status, 200);
  assert.equal(startAlpha.data.questions.length, 10);
  const rawPayloadStr = JSON.stringify(startAlpha.data.questions);
  assert.equal(rawPayloadStr.includes('correct_answer') || rawPayloadStr.includes('correctAnswer'), false);
  const alphaAttId = startAlpha.data.attempt.id;

  // Cross-team isolation: Beta CANNOT save or submit Alpha's attemptId!
  const crossSave = await req('POST', '/api/round2/save', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: alphaAttId, answers: { [startAlpha.data.questions[0].id]: 'B' }, saveSeq: 1 },
  });
  assert.equal(crossSave.status, 403);

  const crossSubmit = await req('POST', '/api/round2/submit', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: alphaAttId, answers: {} },
  });
  assert.equal(crossSubmit.status, 403);

  // Monotonic save_seq + proctoring events + stale save rejection
  const qIds = startAlpha.data.questions.map((q) => q.id);
  const save2 = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaAttId,
      answers: { [qIds[0]]: 'A', [qIds[1]]: 'A' },
      markedForReview: [qIds[2]],
      skippedQuestions: [qIds[3]],
      tabSwitchCount: 1,
      fullscreenExitCount: 0,
      saveSeq: 2,
      events: [{ type: 'tab_switch', at: new Date().toISOString() }],
    },
  });
  assert.equal(save2.status, 200);
  assert.equal(save2.data.stale, false);

  const staleSave1 = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: alphaAttId, answers: { [qIds[0]]: 'D' }, saveSeq: 1 },
  });
  assert.equal(staleSave1.status, 200);
  assert.equal(staleSave1.data.stale, true);

  // Refresh continuity preserves seq=2 answers cleanly without overwriting by stale saveSeq=1
  const resumedState = await req('GET', '/api/round2/state', { cookie: alphaCookie });
  assert.equal(resumedState.status, 200);
  assert.equal(resumedState.data.attempt.answers[qIds[0]], 'A');
  assert.deepEqual(resumedState.data.attempt.markedForReview, [qIds[2]]);
  assert.equal(db.quiz_attempt_events.length, 1);

  // Final submission & duplicate submit block (409 ALREADY_SUBMITTED)
  const submitRes = await req('POST', '/api/round2/submit', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaAttId,
      answers: { [qIds[0]]: 'A', [qIds[1]]: 'A', [qIds[2]]: 'B' },
    },
  });
  assert.equal(submitRes.status, 200);
  assert.equal(submitRes.data.status, 'submitted');

  const dupSubmit = await req('POST', '/api/round2/submit', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: alphaAttId, answers: {} },
  });
  assert.equal(dupSubmit.status, 409);
  assert.equal(dupSubmit.data.code, 'ALREADY_SUBMITTED');

  // Verify results withheld until published
  const hiddenRes = await req('GET', '/api/round2/leaderboard', { cookie: alphaCookie });
  assert.equal(hiddenRes.status, 200);
  assert.equal(hiddenRes.data.published, false);
  assert.deepEqual(hiddenRes.data.rows, []);
});
