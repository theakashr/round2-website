/**
 * Phase 4.5 – Flexible Manual Quiz Start and End Controls Test Suite:
 * 1. Fixed scheduling (`schedule`) disabled; admin can start at an arbitrary time without start/end times.
 * 2. Teams waiting before Start Quiz are blocked (`409 QUIZ_NOT_LIVE`).
 * 3. Teams start cleanly once admin invokes Start Quiz (`state = 'live'`), with single-attempt concurrency safety.
 * 4. Admin ending while teams have active attempts (`end_quiz`) atomically finalizes all in-progress attempts.
 * 5. Saved answers in DB are evaluated using negative marking (+4/-1/0) and 50-mark conversion.
 * 6. No answer modifications (`409 QUIZ_ENDED`) or new attempts (`409 QUIZ_NOT_LIVE`) allowed after quiz end.
 * 7. Duplicate `start_now` (`409 QUIZ_ALREADY_RUNNING`) and duplicate `end_quiz` (`409 QUIZ_ALREADY_ENDED`) rejected.
 * 8. Concurrent team submission/save during Admin `end_quiz` finalizes each attempt strictly once (no duplicates).
 * 9. Separate `manualSubmitted` / `autoSubmitted` counts, audit logs (`control:start_now`, `control:end_quiz`, `admin_end`, `auto_submit`), and leaderboard/state result visibility rules.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { createStandaloneMockSupabase, getDisplayedKeyForOriginal } from './_mockStandaloneDb.mjs';

function makeReq(base) {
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

async function setupArena(t) {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-phase45-manual-controls-secret-key-min-32';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-key', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Add Team Gamma & Team Delta (confirmed) for multi-team + non-starter + concurrent checks
  db.users.push(
    { id: 'u-lead-3', name: 'Gamma Lead', email: 'gamma@biet.edu', role: 'student', password_hash: null, last_login_at: null },
    { id: 'u-lead-4', name: 'Delta Lead', email: 'delta@biet.edu', role: 'student', password_hash: null, last_login_at: null }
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

  const apiServer = createStandaloneApiServer();
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const req = makeReq(`http://127.0.0.1:${apiServer.address().port}`);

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
  assert.equal(prov.status, 200);
  const pwds = new Map(prov.data.provisioned.map((p) => [p.ticketId, p.temporaryPassword]));

  const setRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Phase 4.5 Bank' },
  });
  assert.equal(setRes.status, 201);
  const setId = setRes.data.set.id;

  const approveRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId,
      mode: 'replace',
      questions: Array.from({ length: 30 }, (_, i) => ({
        questionNumber: i + 1,
        questionText: `Systems Question #${i + 1}?`,
        optionA: 'Correct Choice A',
        optionB: 'Wrong Choice B',
        optionC: 'Wrong Choice C',
        optionD: 'Wrong Choice D',
        correctAnswer: 'A',
        marks: 4,
        difficulty: 'medium',
      })),
    },
  });
  assert.equal(approveRes.status, 200);

  const cfgRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'update_config',
      activeSetId: setId,
      questionCount: 30,
      totalMarks: 120,
      durationMinutes: 30,
      marksCorrect: 4,
      marksWrong: 1,
      minScore: 0,
      leaderboardVisible: false,
    },
  });
  assert.equal(cfgRes.status, 200);

  const loginTeam = async (teamName, ticketId) => {
    const res = await req('POST', '/api/round2/auth/team-login', {
      body: { teamName, password: pwds.get(ticketId) },
    });
    assert.equal(res.status, 200);
    return res.cookies[0].split(';')[0];
  };

  return {
    db,
    req,
    admCookie,
    alphaCookie: await loginTeam('Team Alpha', 'tkt-1'),
    betaCookie: await loginTeam('Team Beta', 'tkt-2'),
    gammaCookie: await loginTeam('Team Gamma', 'tkt-3'),
    deltaCookie: await loginTeam('Team Delta', 'tkt-4'),
  };
}

test('Phase 4.5: Manual Start/End controls, atomic auto-submit scoring, negative marking & post-end locks', async (t) => {
  const { db, req, admCookie, alphaCookie, betaCookie, gammaCookie, deltaCookie } = await setupArena(t);

  // 1. Fixed scheduling disabled; ending before start rejected
  const schedRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'control',
      controlAction: 'schedule',
      payload: { scheduledStartAt: new Date(Date.now() + 300_000).toISOString() },
    },
  });
  assert.equal(schedRes.status, 400);
  assert.equal(schedRes.data.code, 'SCHEDULING_DISABLED');

  const earlyEnd = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
  });
  assert.equal(earlyEnd.status, 409);
  assert.equal(earlyEnd.data.code, 'QUIZ_NOT_RUNNING');

  // 2. Teams waiting in lobby before admin clicks Start Quiz cannot start attempts
  const preState = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: alphaCookie });
  assert.equal(preState.status, 200);
  assert.equal(preState.data.config.state, 'draft');
  assert.equal(preState.data.attempt, null);

  const preStart = await req('POST', '/api/round2/start', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(preStart.status, 409);
  assert.equal(preStart.data.code, 'QUIZ_NOT_LIVE');

  // 3. Admin starts manually at an arbitrary time directly from draft -> live (RUNNING)
  const startQuiz = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(startQuiz.status, 200);
  assert.equal(startQuiz.data.state, 'live');
  assert.ok(startQuiz.data.startedAt);

  // Duplicate start_now while running is rejected cleanly
  const dupStart = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(dupStart.status, 409);
  assert.equal(dupStart.data.code, 'QUIZ_ALREADY_RUNNING');

  // 4. Alpha, Beta, and Gamma start attempts (Delta waits and does not start)
  const [startAlpha, startBeta, startGamma] = await Promise.all([
    req('POST', '/api/round2/start', { cookie: alphaCookie, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: betaCookie, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: gammaCookie, body: { eventId: 'evt-hackbiet' } }),
  ]);
  assert.equal(startAlpha.status, 200);
  assert.equal(startBeta.status, 200);
  assert.equal(startGamma.status, 200);

  const qIds = startAlpha.data.questions.map((q) => q.id);
  const alphaId = startAlpha.data.attempt.id;
  const betaId = startBeta.data.attempt.id;
  const gammaId = startGamma.data.attempt.id;

  // Alpha submits manually: 30 correct = 120 raw -> 50.00 / 50
  const alphaAnswers = Object.fromEntries(
    qIds.map((id) => [id, getDisplayedKeyForOriginal(db, alphaId, id, 'A')])
  );
  const subAlpha = await req('POST', '/api/round2/submit', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: alphaId, answers: alphaAnswers },
  });
  assert.equal(subAlpha.status, 200);
  assert.equal(subAlpha.data.status, 'submitted');

  // Beta autosaves 10 correct ('A') and 3 wrong ('B') -> 10*4 - 3*1 = 37 raw -> 15.42 / 50
  const betaAnswers = {};
  qIds.forEach((id, idx) => {
    if (idx < 10) betaAnswers[id] = getDisplayedKeyForOriginal(db, betaId, id, 'A');
    else if (idx < 13) betaAnswers[id] = getDisplayedKeyForOriginal(db, betaId, id, 'B');
  });
  const saveBeta = await req('POST', '/api/round2/save', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: betaId, answers: betaAnswers, saveSeq: 1 },
  });
  assert.equal(saveBeta.status, 200);

  // Gamma leaves all 30 unanswered -> 0 raw -> 0.00 / 50 (only started attempt)
  // Now Admin clicks End Quiz while Beta & Gamma are active (in_progress)
  const endRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.data.state, 'ended');
  assert.equal(endRes.data.autoSubmittedCount, 2); // Beta + Gamma finalized; Alpha stays 'submitted'
  const firstEndedAt = endRes.data.endedAt;

  // 5. Verify scores, statuses, negative marking, 50-mark conversion & audit logs
  const attAlpha = db.quiz_attempts.find((a) => a.id === alphaId);
  const attBeta = db.quiz_attempts.find((a) => a.id === betaId);
  const attGamma = db.quiz_attempts.find((a) => a.id === gammaId);

  assert.equal(attAlpha.status, 'submitted');
  assert.equal(attAlpha.raw_score, 120);
  assert.equal(attAlpha.round2_points, 50);

  assert.equal(attBeta.status, 'auto_submitted');
  assert.equal(attBeta.raw_score, 37);
  assert.equal(attBeta.round2_points, 15.42);
  assert.ok(attBeta.submitted_at);

  assert.equal(attGamma.status, 'auto_submitted');
  assert.equal(attGamma.raw_score, 0);
  assert.equal(attGamma.round2_points, 0);

  // Audit logs & attempt events recorded cleanly
  assert.ok(db.quiz_admin_logs.some((l) => l.action === 'control:start_now'));
  assert.ok(
    db.quiz_admin_logs.some((l) => l.action === 'control:end_quiz' && l.details.autoSubmittedCount === 2)
  );
  assert.equal(db.quiz_attempt_events.filter((e) => e.event_type === 'admin_end').length, 2);
  assert.equal(
    db.quiz_attempt_events.filter((e) => e.event_type === 'auto_submit' && e.metadata?.reason === 'admin_ended_quiz')
      .length,
    2
  );

  // Admin Monitor separates manualSubmitted (1) vs autoSubmitted (2)
  const adminViewUnpub = await req('GET', '/api/round2/admin?eventId=evt-hackbiet', { cookie: admCookie });
  assert.equal(adminViewUnpub.status, 200);
  assert.equal(adminViewUnpub.data.config.state, 'ended');
  assert.equal(adminViewUnpub.data.monitor.counts.inProgress, 0);
  assert.equal(adminViewUnpub.data.monitor.counts.manualSubmitted, 1);
  assert.equal(adminViewUnpub.data.monitor.counts.autoSubmitted, 2);
  assert.equal(adminViewUnpub.data.monitor.counts.submitted, 3);
  assert.equal(adminViewUnpub.data.monitor.counts.notStarted, 1); // Delta

  // 6. Post-end restrictions: no saves, no late submissions, no new attempts for Delta, no restart
  const lateSave = await req('POST', '/api/round2/save', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: betaId, answers: alphaAnswers, saveSeq: 2 },
  });
  assert.equal(lateSave.status, 409);
  assert.equal(lateSave.data.code, 'QUIZ_ENDED');
  assert.deepEqual(attBeta.answers, betaAnswers); // Saved answers remain unmodified!

  const lateSub = await req('POST', '/api/round2/submit', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet', attemptId: betaId, answers: alphaAnswers },
  });
  assert.equal(lateSub.status, 409);
  assert.equal(lateSub.data.code, 'ALREADY_SUBMITTED');

  const lateBetaRestart = await req('POST', '/api/round2/start', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(lateBetaRestart.status, 409);
  assert.equal(lateBetaRestart.data.code, 'ALREADY_SUBMITTED');

  const deltaStartAfterEnd = await req('POST', '/api/round2/start', {
    cookie: deltaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(deltaStartAfterEnd.status, 409);
  assert.equal(deltaStartAfterEnd.data.code, 'QUIZ_NOT_LIVE');
  assert.equal(db.quiz_attempts.filter((a) => a.ticket_id === 'tkt-4').length, 0);

  // 7. Duplicate End Quiz rejected cleanly without overwriting ended_at;
  //    subsequent checks keep results intact before testing admin restart in later cycle
  const dupEnd = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
  });
  assert.equal(dupEnd.status, 409);
  assert.equal(dupEnd.data.code, 'QUIZ_ALREADY_ENDED');
  assert.equal(db.quiz_config[0].ended_at, firstEndedAt);

  // 8. Result visibility rules before & after leaderboard publication
  const betaStateHidden = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: betaCookie });
  assert.equal(betaStateHidden.status, 200);
  assert.equal(betaStateHidden.data.config.state, 'ended');
  assert.equal(betaStateHidden.data.attempt.status, 'auto_submitted');
  assert.equal(betaStateHidden.data.attempt.rawScore, null);
  assert.equal(betaStateHidden.data.attempt.round2Points, null);

  const hiddenLb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', { cookie: betaCookie });
  assert.equal(hiddenLb.status, 200);
  assert.equal(hiddenLb.data.published, false);
  assert.deepEqual(hiddenLb.data.rows, []);

  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', leaderboardVisible: true },
  });

  const betaStatePub = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: betaCookie });
  assert.equal(betaStatePub.status, 200);
  assert.equal(betaStatePub.data.attempt.rawScore, 37);
  assert.equal(betaStatePub.data.attempt.round2Points, 15.42);

  const pubLb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', { cookie: betaCookie });
  assert.equal(pubLb.status, 200);
  assert.equal(pubLb.data.published, true);
  assert.equal(pubLb.data.rows.length, 3);
  assert.equal(pubLb.data.rows[1].teamName, 'Team Beta');
  assert.equal(pubLb.data.rows[1].round2RawScore, 37);
  assert.equal(pubLb.data.rows[1].round2Points, 15.42);
  assert.equal(pubLb.data.rows[1].round2Status, 'auto_submitted');
});

test('Phase 4.5: Concurrent team submissions & saves racing with Admin End Quiz produce zero duplicates', async (t) => {
  const { db, req, admCookie, alphaCookie, betaCookie, gammaCookie } = await setupArena(t);

  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });

  const [sAlpha, sBeta, sGamma] = await Promise.all([
    req('POST', '/api/round2/start', { cookie: alphaCookie, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: betaCookie, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: gammaCookie, body: { eventId: 'evt-hackbiet' } }),
  ]);
  const qIds = sAlpha.data.questions.map((q) => q.id);

  // Fire simultaneous team submits/saves and duplicate admin end_quiz calls together
  const raceResults = await Promise.all([
    req('POST', '/api/round2/submit', {
      cookie: alphaCookie,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: sAlpha.data.attempt.id,
        answers: Object.fromEntries(qIds.map((id) => [id, 'A'])),
      },
    }),
    req('POST', '/api/round2/save', {
      cookie: betaCookie,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: sBeta.data.attempt.id,
        answers: { [qIds[0]]: 'A', [qIds[1]]: 'A' },
        saveSeq: 1,
      },
    }),
    req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
    }),
    req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
    }),
    req('POST', '/api/round2/submit', {
      cookie: gammaCookie,
      body: { eventId: 'evt-hackbiet', attemptId: sGamma.data.attempt.id, answers: {} },
    }),
  ]);

  const endCalls = [raceResults[2], raceResults[3]];
  assert.equal(endCalls.filter((r) => r.status === 200).length, 1);
  assert.equal(endCalls.filter((r) => r.status === 409 && r.data.code === 'QUIZ_ALREADY_ENDED').length, 1);

  assert.equal(db.quiz_config[0].state, 'ended');
  // Strictly 1 attempt per active team and every attempt is finalized
  assert.equal(db.quiz_attempts.length, 3);
  for (const att of db.quiz_attempts) {
    assert.ok(['submitted', 'auto_submitted'].includes(att.status));
    assert.ok(att.submitted_at);
    assert.equal(typeof att.raw_score, 'number');
    assert.equal(typeof att.round2_points, 'number');
  }
});

test('Phase 4.5: Common paper publication, identical fixed order across teams & mid-quiz edit lock', async (t) => {
  const { db, req, admCookie, alphaCookie, betaCookie, gammaCookie } = await setupArena(t);

  // Create a second draft set (not published yet)
  const draftSetRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Draft Paper V2' },
  });
  assert.equal(draftSetRes.status, 201);
  const draftSetId = draftSetRes.data.set.id;

  // Insert 5 questions as draft via upsert_question (Note: handler sets set status to approved or keeps draft -> create another draft set directly in preview or check set status)
  for (let i = 1; i <= 5; i += 1) {
    const up = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: {
        eventId: 'evt-hackbiet',
        action: 'upsert_question',
        setId: draftSetId,
        question: {
          questionNumber: i,
          questionText: `Draft Q${i}`,
          optionA: `A-${i}`,
          optionB: `B-${i}`,
          optionC: `C-${i}`,
          optionD: `D-${i}`,
          correctAnswer: 'A',
          marks: 4,
          difficulty: 'medium',
        },
      },
    });
    assert.equal(up.status, 200);
  }
  // Reset set status back to draft to explicitly verify publish_set transition draft -> approved
  const draftSetObj = db.quiz_sets.find((s) => s.id === draftSetId);
  if (draftSetObj) draftSetObj.status = 'draft';

  // Admin tries update_config with shuffle flags ON -> server forces false/false for common paper
  const cfgAttempt = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'update_config',
      shuffleQuestions: true,
      shuffleOptions: true,
    },
  });
  assert.equal(cfgAttempt.status, 200);
  assert.equal(cfgAttempt.data.config.shuffle_questions, false);
  assert.equal(cfgAttempt.data.config.shuffle_options, false);

  // Pre-start state never returns question texts or answers
  const preTeamState = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: alphaCookie });
  assert.equal(preTeamState.status, 200);
  assert.deepEqual(preTeamState.data.questions, []);
  assert.equal(preTeamState.data.config.publishedPaperName, 'Phase 4.5 Bank');

  // Explicit publish_set promotes Draft Paper V2 from draft -> approved
  const pubRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'publish_set', setId: draftSetId },
  });
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.data.status, 'approved');
  assert.equal(pubRes.data.totalQuestions, 5);

  // Switch back to Phase 4.5 Bank (30 Qs) and start quiz
  const startRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(startRes.status, 200);

  // All teams receive identical question order and identical A-D option order
  const [sAlpha, sBeta, sGamma] = await Promise.all([
    req('POST', '/api/round2/start', { cookie: alphaCookie, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: betaCookie, body: { eventId: 'evt-hackbiet' } }),
    req('POST', '/api/round2/start', { cookie: gammaCookie, body: { eventId: 'evt-hackbiet' } }),
  ]);
  assert.equal(sAlpha.status, 200);
  assert.equal(sBeta.status, 200);
  assert.equal(sGamma.status, 200);

  assert.deepEqual(
    sAlpha.data.questions.map((q) => ({ id: q.id, idx: q.displayIndex, opts: q.options })),
    sBeta.data.questions.map((q) => ({ id: q.id, idx: q.displayIndex, opts: q.options }))
  );
  assert.deepEqual(
    sAlpha.data.questions.map((q) => ({ id: q.id, idx: q.displayIndex, opts: q.options })),
    sGamma.data.questions.map((q) => ({ id: q.id, idx: q.displayIndex, opts: q.options }))
  );

  // Active paper cannot be modified or deleted mid-quiz
  const activeSetId = cfgAttempt.data.config.active_set_id;
  const midEdit = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'upsert_question',
      setId: activeSetId,
      question: {
        questionNumber: 31,
        questionText: 'Tamper Question',
        optionA: 'A',
        optionB: 'B',
        optionC: 'C',
        optionD: 'D',
        correctAnswer: 'A',
        marks: 4,
      },
    },
  });
  assert.equal(midEdit.status, 409);

  const midDelete = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'delete_set', setId: activeSetId },
  });
  assert.equal(midDelete.status, 409);
});

test('Phase 4.5: Centralized timer, late login remaining time, Extend Time & server auto-expiry without browsers', async (t) => {
  const { db, req, admCookie, alphaCookie, betaCookie } = await setupArena(t);

  // Start quiz with 30m base duration
  const startRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(startRes.status, 200);
  const cfg = db.quiz_config[0];
  assert.ok(cfg.ends_at);

  // Fast-forward wall clock by shifting started_at and ends_at back by 10 minutes (600s elapsed, 1200s left)
  cfg.started_at = new Date(Date.parse(cfg.started_at) - 600_000).toISOString();
  cfg.ends_at = new Date(Date.parse(cfg.ends_at) - 600_000).toISOString();

  // Team Alpha joins 10 minutes late -> receives remaining centralized time (~1200s), NOT fresh 1800s!
  const alphaStart = await req('POST', '/api/round2/start', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(alphaStart.status, 200);
  assert.equal(alphaStart.data.attempt.deadlineAt, cfg.ends_at);
  assert.ok(alphaStart.data.attempt.remainingSeconds <= 1202 && alphaStart.data.attempt.remainingSeconds >= 1190);

  const qIds = alphaStart.data.questions.map((q) => q.id);
  const alphaAttId = alphaStart.data.attempt.id;
  const k0 = getDisplayedKeyForOriginal(db, alphaAttId, qIds[0], 'A');
  const k1 = getDisplayedKeyForOriginal(db, alphaAttId, qIds[1], 'A');
  const k2Wrong = getDisplayedKeyForOriginal(db, alphaAttId, qIds[2], 'B');

  // Save partial delta answer #1
  const d1 = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaAttId,
      answers: { [qIds[0]]: k0, [qIds[1]]: k1 },
      deltaMode: true,
      saveSeq: 1,
    },
  });
  assert.equal(d1.status, 200);

  // Refresh (/state & /start) keeps identical deadlineAt and saved answers
  const refreshState = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: alphaCookie });
  assert.equal(refreshState.status, 200);
  assert.equal(refreshState.data.attempt.deadlineAt, cfg.ends_at);
  assert.equal(refreshState.data.attempt.answers[qIds[0]], k0);

  const preExtendEndsAt = cfg.ends_at;

  // Admin extends time by +10 minutes (600s)
  const extRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'extend_time', payload: { extraMinutes: 10 } },
  });
  assert.equal(extRes.status, 200);
  assert.equal(extRes.data.extendedSeconds, 600);
  assert.equal(extRes.data.affectedAttempts, 1);
  assert.equal(
    Date.parse(cfg.ends_at) - Date.parse(preExtendEndsAt),
    600_000
  );

  // Late joiner Team Beta joins AFTER extension -> shares exact same extended ends_at
  const betaStart = await req('POST', '/api/round2/start', {
    cookie: betaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(betaStart.status, 200);
  assert.equal(betaStart.data.attempt.deadlineAt, cfg.ends_at);

  // Delta autosave #2 updates ONLY qIds[2] while preserving qIds[0..1]
  const d2 = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaStart.data.attempt.id,
      answers: { [qIds[2]]: k2Wrong }, // +4 +4 -1 = 7 raw -> 2.92 / 50
      deltaMode: true,
      saveSeq: 2,
    },
  });
  assert.equal(d2.status, 200);
  assert.equal(Object.keys(db.quiz_attempts[0].answers).length, 3);

  // Audit log stores previous and new deadlines
  const extLog = db.quiz_admin_logs.find((l) => l.action === 'control:extend_time');
  assert.ok(extLog);
  assert.equal(extLog.details.previousEndsAt, preExtendEndsAt);
  assert.equal(extLog.details.newEndsAt, cfg.ends_at);

  // Now simulate central deadline expiring past grace_seconds with ZERO open team browsers
  cfg.ends_at = new Date(Date.now() - (cfg.grace_seconds + 10) * 1000).toISOString();

  // Admin or public leaderboard check triggers atomic server-side auto-finalization
  const adminPollAfterExpiry = await req('GET', '/api/round2/admin?eventId=evt-hackbiet', { cookie: admCookie });
  assert.equal(adminPollAfterExpiry.status, 200);
  assert.equal(adminPollAfterExpiry.data.config.state, 'ended');
  assert.equal(adminPollAfterExpiry.data.monitor.counts.inProgress, 0);
  assert.equal(adminPollAfterExpiry.data.monitor.counts.autoSubmitted, 2);

  const attAlphaFinal = db.quiz_attempts.find((a) => a.ticket_id === 'tkt-1');
  assert.equal(attAlphaFinal.status, 'auto_submitted');
  assert.equal(attAlphaFinal.raw_score, 7);
  assert.equal(attAlphaFinal.round2_points, 2.92);

  // Further save after expiry rejected cleanly
  const afterExpirySave = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaStart.data.attempt.id,
      answers: { [qIds[3]]: 'A' },
      saveSeq: 3,
    },
  });
  assert.equal(afterExpirySave.status, 409);
  assert.equal(afterExpirySave.data.code, 'QUIZ_ENDED');
});

test('Phase 4.7 Regression: Simultaneous extend_time applies once & save always passes explicit p_delta_mode', async (t) => {
  const { db, req, admCookie, alphaCookie } = await setupArena(t);

  const startRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(startRes.status, 200);
  const initialEndsAt = startRes.data.endsAt;

  const alphaStart = await req('POST', '/api/round2/start', {
    cookie: alphaCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(alphaStart.status, 200);
  const qIds = alphaStart.data.questions.map((q) => q.id);

  // Fire two simultaneous extend_time (+5m) calls together -> strictly 1 succeeds, 1 rejects 409
  const [e1, e2] = await Promise.all([
    req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: {
        eventId: 'evt-hackbiet',
        action: 'control',
        controlAction: 'extend_time',
        payload: { extraMinutes: 5, expectedEndsAt: initialEndsAt },
      },
    }),
    req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: {
        eventId: 'evt-hackbiet',
        action: 'control',
        controlAction: 'extend_time',
        payload: { extraMinutes: 5, expectedEndsAt: initialEndsAt },
      },
    }),
  ]);
  assert.deepEqual([e1.status, e2.status].sort(), [200, 409]);
  assert.equal(db.quiz_config[0].extended_seconds, 300);

  // Save with deltaMode: true then non-delta (omitted) verifies unambiguous path
  const d1 = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaStart.data.attempt.id,
      answers: { [qIds[0]]: 'A' },
      saveSeq: 1,
      deltaMode: true,
    },
  });
  assert.equal(d1.status, 200);

  const nonDelta = await req('POST', '/api/round2/save', {
    cookie: alphaCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: alphaStart.data.attempt.id,
      answers: { [qIds[1]]: 'B' },
      saveSeq: 2,
    },
  });
  assert.equal(nonDelta.status, 200);
  assert.deepEqual(db.quiz_attempts[0].answers, { [qIds[1]]: 'B' });
});

test('Restartable Admin Window: multiple end/restart cycles, timer resets, concurrent start, and permanent 1-attempt lock', async (t) => {
  const { db, req, admCookie, alphaCookie, betaCookie, gammaCookie } = await setupArena(t);
  const setId = db.quiz_sets[0].id;
  const qIds = db.quiz_questions.map((q) => q.id);

    // Run 1: Start from draft -> extend +5m -> pause -> resume -> Alpha starts & submits -> End Run 1
    const run1Start = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
    });
    assert.equal(run1Start.status, 200);
    assert.equal(run1Start.data.restarted, false);
    const run1InitialEndsAt = run1Start.data.endsAt;

    const ext1 = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: {
        eventId: 'evt-hackbiet',
        action: 'control',
        controlAction: 'extend_time',
        payload: { extraMinutes: 5, expectedEndsAt: run1InitialEndsAt },
      },
    });
    assert.equal(ext1.status, 200);
    assert.equal(db.quiz_config[0].extended_seconds, 300);

    const alphaStart = await req('POST', '/api/round2/start', {
      cookie: alphaCookie,
      body: { eventId: 'evt-hackbiet' },
    });
    assert.equal(alphaStart.status, 200);

    const alphaOriginalAttemptId = alphaStart.data.attempt.id;
    const alphaSubmit = await req('POST', '/api/round2/submit', {
      cookie: alphaCookie,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: alphaOriginalAttemptId,
        answers: {
          [qIds[0]]: getDisplayedKeyForOriginal(db, alphaOriginalAttemptId, qIds[0], 'A'),
          [qIds[1]]: getDisplayedKeyForOriginal(db, alphaOriginalAttemptId, qIds[1], 'A'),
        }, // 8 raw marks
      },
    });
    assert.equal(alphaSubmit.status, 200);

    const pause1 = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'pause' },
    });
    assert.equal(pause1.status, 200);

    // Reject start_now while paused
    const startWhilePaused = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
    });
    assert.equal(startWhilePaused.status, 409);
    assert.equal(startWhilePaused.data.code, 'QUIZ_PAUSED');

    const resume1 = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'resume' },
    });
    assert.equal(resume1.status, 200);
    assert.ok(db.quiz_config[0].total_paused_seconds > 0);

    const end1 = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
    });
    assert.equal(end1.status, 200);
    const run1EndedAt = end1.data.endedAt;

    // Safeguard 5: Reject restart if any unfinished in_progress attempt somehow exists
    const strayId = 'att-unfinished-stray';
    db.quiz_attempts.push({
      id: strayId,
      event_id: 'evt-hackbiet',
      set_id: setId,
      ticket_id: 'tkt-99',
      user_id: 'u-99',
      team_name: 'Stray Team',
      batch_number: 1,
      status: 'in_progress',
      question_order: qIds,
      option_orders: {},
      answers: {},
      skipped_questions: [],
      marked_for_review: [],
      started_at: new Date().toISOString(),
      deadline_at: new Date(Date.now() + 60_000).toISOString(),
      allowed_seconds: 600,
      paused_seconds: 0,
      last_saved_at: new Date().toISOString(),
      last_save_seq: 0,
      tab_switch_count: 0,
      fullscreen_exit_count: 0,
      submitted_at: null,
      time_taken_seconds: null,
      raw_score: null,
      correct_count: null,
      wrong_count: null,
      unanswered_count: null,
      round2_points: null,
      is_deleted: false,
    });

    const blockedByUnfinished = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
    });
    assert.equal(blockedByUnfinished.status, 409);
    assert.equal(blockedByUnfinished.data.code, 'UNFINISHED_ATTEMPTS_EXIST');
    db.quiz_attempts = db.quiz_attempts.filter((a) => a.id !== strayId);

    // Run 2: Concurrent Start clicks from ended -> strictly one 200 (restarted) and one 409 (QUIZ_ALREADY_RUNNING)
    await new Promise((r) => setTimeout(r, 20));
    const [concA, concB] = await Promise.all([
      req('POST', '/api/round2/admin', {
        cookie: admCookie,
        body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
      }),
      req('POST', '/api/round2/admin', {
        cookie: admCookie,
        body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
      }),
    ]);
    assert.deepEqual([concA.status, concB.status].sort(), [200, 409]);
    const concWin = concA.status === 200 ? concA : concB;
    const concLose = concA.status === 409 ? concA : concB;
    assert.equal(concLose.data.code, 'QUIZ_ALREADY_RUNNING');
    assert.equal(concWin.data.restarted, true);
    assert.equal(concWin.data.previousState, 'ended');

    // Fresh timer fields reset cleanly on restart
    assert.equal(db.quiz_config[0].state, 'live');
    assert.equal(db.quiz_config[0].ended_at, null);
    assert.equal(db.quiz_config[0].paused_at, null);
    assert.equal(db.quiz_config[0].extended_seconds, 0);
    assert.equal(db.quiz_config[0].extra_minutes, 0);
    assert.equal(db.quiz_config[0].total_paused_seconds, 0);
    assert.notEqual(db.quiz_config[0].started_at, run1Start.data.startedAt);
    assert.notEqual(db.quiz_config[0].ends_at, run1EndedAt);

    // Previously attempted Team Alpha remains permanently blocked and score preserved
    const alphaBlocked = await req('POST', '/api/round2/start', {
      cookie: alphaCookie,
      body: { eventId: 'evt-hackbiet' },
    });
    assert.equal(alphaBlocked.status, 409);
    assert.equal(alphaBlocked.data.code, 'ALREADY_SUBMITTED');
    const alphaAttempts = db.quiz_attempts.filter((a) => a.ticket_id === 'tkt-1');
    assert.equal(alphaAttempts.length, 1);
    assert.equal(alphaAttempts[0].id, alphaOriginalAttemptId);
    assert.equal(alphaAttempts[0].raw_score, 8);

    // Unattempted Team Beta can attend & submit during Run 2
    const betaStart = await req('POST', '/api/round2/start', {
      cookie: betaCookie,
      body: { eventId: 'evt-hackbiet' },
    });
    assert.equal(betaStart.status, 200);
    const betaAttId = betaStart.data.attempt.id;
    const betaSubmit = await req('POST', '/api/round2/submit', {
      cookie: betaCookie,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: betaAttId,
        answers: { [qIds[0]]: getDisplayedKeyForOriginal(db, betaAttId, qIds[0], 'A') }, // 4 raw marks
      },
    });
    assert.equal(betaSubmit.status, 200);

    // End Run 2 -> Restart Run 3 -> Unattempted Team Gamma participates while Alpha & Beta stay blocked
    const end2 = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
    });
    assert.equal(end2.status, 200);

    const run3Start = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
    });
    assert.equal(run3Start.status, 200);
    assert.equal(run3Start.data.restarted, true);

    const betaBlockedRun3 = await req('POST', '/api/round2/start', {
      cookie: betaCookie,
      body: { eventId: 'evt-hackbiet' },
    });
    assert.equal(betaBlockedRun3.status, 409);
    assert.equal(betaBlockedRun3.data.code, 'ALREADY_SUBMITTED');

    const gammaStart = await req('POST', '/api/round2/start', {
      cookie: gammaCookie,
      body: { eventId: 'evt-hackbiet' },
    });
    assert.equal(gammaStart.status, 200);
    const gammaSubmit = await req('POST', '/api/round2/submit', {
      cookie: gammaCookie,
      body: {
        eventId: 'evt-hackbiet',
        attemptId: gammaStart.data.attempt.id,
        answers: { [qIds[0]]: 'A', [qIds[1]]: 'A', [qIds[2]]: 'A' },
      },
    });
    assert.equal(gammaSubmit.status, 200);

    const end3 = await req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
    });
    assert.equal(end3.status, 200);

    // Audit log completeness check across start/restart/pause/resume/extend/end
    const actions = db.quiz_admin_logs.map((l) => l.action);
    assert.equal(actions.filter((a) => a === 'control:start_now').length, 3);
    assert.equal(actions.filter((a) => a === 'control:end_quiz').length, 3);
    assert.ok(actions.includes('control:pause'));
    assert.ok(actions.includes('control:resume'));
    assert.ok(actions.includes('control:extend_time'));

    const restartLog = db.quiz_admin_logs.filter((l) => l.action === 'control:start_now')[1];
    assert.equal(restartLog.details.restartedFromEnded, true);
    assert.equal(restartLog.details.previousState, 'ended');
    assert.ok(restartLog.details.previousEndsAt);
    assert.ok(restartLog.details.previousEndedAt);
    assert.ok(restartLog.details.endsAt);

    const resumeLog = db.quiz_admin_logs.find((l) => l.action === 'control:resume');
    assert.ok(resumeLog.details.previousEndsAt);
    assert.ok(resumeLog.details.newEndsAt);
});
