/**
 * Phase D + E E2E Verification: Standalone Admin Login, PDF Extraction, 30/40/Custom Config,
 * Readiness Guards, 409 SET_HAS_ATTEMPTS, Pause/Resume/Extend/End Controls & CSV Exports.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import {
  buildMcqPdfLines,
  buildPdfFromPages,
  createStandaloneMockSupabase,
  getDisplayedKeyForOriginal,
} from './_mockStandaloneDb.mjs';

test('Standalone Admin E2E: separate admin auth, PDF -> preview -> fix -> approve -> 30/40/32 -> controls -> exports', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-phase-d-test-secret-key-at-least-32-chars';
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
      contentType: ct,
      cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
      data,
    };
  }

  // 1. Admin login + provision Team Alpha
  const badLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'wrong' },
  });
  assert.equal(badLogin.status, 401);

  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  assert.equal(admLogin.status, 200);
  const adminCookie = admLogin.cookies[0].split(';')[0];

  const prov = await req('POST', '/api/round2/credentials', {
    cookie: adminCookie,
    body: { eventId: 'evt-hackbiet', action: 'bulk_provision' },
  });
  assert.equal(prov.status, 200);
  const alphaPass = prov.data.provisioned.find((p) => p.ticketId === 'tkt-1').temporaryPassword;

  const teamLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Team Alpha', password: alphaPass },
  });
  assert.equal(teamLogin.status, 200);
  const teamCookie = teamLogin.cookies[0].split(';')[0];

  // Team cookie must be blocked from admin & upload endpoints
  assert.equal((await req('GET', '/api/round2/admin', { cookie: teamCookie })).status, 401);
  assert.equal((await req('POST', '/api/round2/upload', { cookie: teamCookie, body: { sourceType: 'paste', rawText: 'x' } })).status, 401);

  // 2. Create Set + Scanned PDF Warning + 42-MCQ PDF Upload
  const setRes = await req('POST', '/api/round2/admin', {
    cookie: adminCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Standalone PDF Bank' },
  });
  assert.equal(setRes.status, 201);
  const setId = setRes.data.set.id;

  const scannedRes = await req('POST', '/api/round2/upload', {
    cookie: adminCookie,
    body: {
      eventId: 'evt-hackbiet',
      setId,
      sourceType: 'file',
      fileName: 'scanned.pdf',
      mimeType: 'application/pdf',
      base64Data: buildPdfFromPages([['']]).toString('base64'),
    },
  });
  assert.equal(scannedRes.status, 200);
  assert.equal(scannedRes.data.scannedPdfSuspected, true);

  const lines = buildMcqPdfLines(42, { omitAnswerIdx: 41, duplicateIdx: 42 });
  const pages = [];
  for (let i = 0; i < lines.length; i += 42) pages.push(lines.slice(i, i + 42));
  const pdfRes = await req('POST', '/api/round2/upload', {
    cookie: adminCookie,
    body: {
      eventId: 'evt-hackbiet',
      setId,
      sourceType: 'file',
      fileName: 'finalsa42.pdf',
      mimeType: 'application/pdf',
      base64Data: buildPdfFromPages(pages).toString('base64'),
    },
  });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.data.questions.length, 42);
  assert.ok(pdfRes.data.questions[40].warnings.includes('missing_answer'));
  assert.ok(pdfRes.data.questions[41].warnings.includes('duplicate_question'));

  // 3. Reject invalid batch (400), then fix Q41 & remove duplicate Q42 -> Replace 35 -> Append 5 = 40
  assert.equal(
    (
      await req('POST', '/api/round2/admin', {
        cookie: adminCookie,
        body: { eventId: 'evt-hackbiet', action: 'approve_questions', setId, mode: 'replace', questions: pdfRes.data.questions },
      })
    ).status,
    400
  );

  const cleaned = pdfRes.data.questions.filter((_, i) => i !== 41).map((q, i) =>
    i === 40 ? { ...q, correctAnswer: 'A' } : q
  );
  const repRes = await req('POST', '/api/round2/admin', {
    cookie: adminCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'approve_questions',
      setId,
      mode: 'replace',
      questions: cleaned.slice(0, 35),
      importId: pdfRes.data.importId,
    },
  });
  assert.equal(repRes.status, 200);
  assert.equal(repRes.data.totalQuestions, 35);

  // Readiness blocks set_ready & start_now when configured > available (40 vs 35)
  await req('POST', '/api/round2/admin', {
    cookie: adminCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', activeSetId: setId, questionCount: 40, totalMarks: 160 },
  });
  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'set_ready' } })).status,
    400
  );
  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' } })).status,
    400
  );

  // Append 5 => 40 Qs total; test 40, custom 32, and 30
  const appRes = await req('POST', '/api/round2/admin', {
    cookie: adminCookie,
    body: { eventId: 'evt-hackbiet', action: 'approve_questions', setId, mode: 'append', questions: cleaned.slice(35, 40) },
  });
  assert.equal(appRes.status, 200);
  assert.equal(appRes.data.totalQuestions, 40);

  for (const cnt of [40, 32, 30]) {
    const rCfg = await req('POST', '/api/round2/admin', {
      cookie: adminCookie,
      body: { eventId: 'evt-hackbiet', action: 'update_config', questionCount: cnt, totalMarks: cnt * 4 },
    });
    assert.equal(rCfg.status, 200);
    assert.equal(rCfg.data.config.question_count, cnt);
  }

  // 4. Ready -> Start -> Team Alpha starts attempt -> 409 SET_HAS_ATTEMPTS on mutations!
  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'set_ready' } })).status,
    200
  );
  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' } })).status,
    200
  );

  const startTeam = await req('POST', '/api/round2/start', {
    cookie: teamCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(startTeam.status, 200);
  assert.equal(startTeam.data.questions.length, 30);

  const qRow = db.quiz_questions.find((q) => q.set_id === setId);
  assert.equal(
    (
      await req('POST', '/api/round2/admin', {
        cookie: adminCookie,
        body: {
          eventId: 'evt-hackbiet',
          action: 'upsert_question',
          setId,
          question: {
            id: qRow.id,
            questionNumber: 1,
            questionText: 'Mutated?',
            optionA: '1',
            optionB: '2',
            optionC: '3',
            optionD: '4',
            correctAnswer: 'A',
          },
        },
      })
    ).status,
    409
  );
  assert.equal(
    (
      await req('POST', '/api/round2/admin', {
        cookie: adminCookie,
        body: { eventId: 'evt-hackbiet', action: 'delete_question', setId, questionId: qRow.id },
      })
    ).status,
    409
  );
  assert.equal(
    (
      await req('POST', '/api/round2/admin', {
        cookie: adminCookie,
        body: { eventId: 'evt-hackbiet', action: 'delete_set', setId },
      })
    ).status,
    409
  );

  // 5. Save -> Pause -> Submit 409 QUIZ_PAUSED -> Resume -> Extend -> End Quiz (auto-submit)
  const q1 = startTeam.data.questions[0].id;
  const q2 = startTeam.data.questions[1].id;
  const attTeamId = startTeam.data.attempt.id;
  const q1Correct = getDisplayedKeyForOriginal(db, attTeamId, q1, 'A');
  const q2Wrong = getDisplayedKeyForOriginal(db, attTeamId, q2, 'B');
  await req('POST', '/api/round2/save', {
    cookie: teamCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: attTeamId,
      answers: { [q1]: q1Correct, [q2]: q2Wrong },
      saveSeq: 1,
      events: [],
    },
  });

  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'pause' } })).status,
    200
  );
  const pausedSub = await req('POST', '/api/round2/submit', {
    cookie: teamCookie,
    body: { eventId: 'evt-hackbiet', attemptId: startTeam.data.attempt.id, answers: { [q1]: 'A' } },
  });
  assert.equal(pausedSub.status, 409);
  assert.equal(pausedSub.data.code, 'QUIZ_PAUSED');

  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'resume' } })).status,
    200
  );
  assert.equal(
    (await req('POST', '/api/round2/admin', { cookie: adminCookie, body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'extend_time', payload: { extraMinutes: 10 } } })).status,
    200
  );
  const endRes = await req('POST', '/api/round2/admin', {
    cookie: adminCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
  });
  assert.equal(endRes.status, 200);
  assert.equal(endRes.data.autoSubmittedCount, 1);

  // 6. Leaderboard gate + CSV exports
  const hiddenPub = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet');
  assert.equal(hiddenPub.status, 200);
  assert.equal(hiddenPub.data.published, false);
  assert.deepEqual(hiddenPub.data.rows, []);

  assert.equal((await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet&includeUnpublished=1', { cookie: teamCookie })).status, 401);

  await req('POST', '/api/round2/admin', {
    cookie: adminCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', leaderboardVisible: true },
  });
  const pubLb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet');
  assert.equal(pubLb.status, 200);
  assert.equal(pubLb.data.published, true);
  assert.equal(pubLb.data.rows[0].teamName, 'Team Alpha');
  assert.equal(pubLb.data.rows[0].round2RawScore, 3);

  const csvResults = await req('GET', '/api/round2/admin?eventId=evt-hackbiet&export=results', { cookie: adminCookie });
  assert.equal(csvResults.status, 200);
  assert.match(csvResults.contentType, /text\/csv/);
  assert.match(csvResults.data, /Team Alpha/);
});
