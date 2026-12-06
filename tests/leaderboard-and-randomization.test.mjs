/**
 * Part 1 & Part 2 Verification:
 *  - Round 2-only leaderboard (Rank, Team, Round 2 (/50), Time; zero Round 3 / Final columns)
 *  - Team-wise unbiased question & option shuffling, persistence across refresh/logout/login,
 *    authoritative server-side option-to-original answer mapping, and zero answer-key leakage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { createStandaloneMockSupabase } from './_mockStandaloneDb.mjs';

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
    const text = await r.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return {
      status: r.status,
      cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
      data,
    };
  };
}

test('Part 1: Admin Leaderboard Preview and /results display ONLY Rank, Team, Round 2 (/50), and Time', () => {
  const adminTab = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/admin/MonitorAndResultsTab.tsx'),
    'utf8'
  );
  const publicResults = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/PublicResultsPage.tsx'),
    'utf8'
  );

  for (const [label, src] of [
    ['MonitorAndResultsTab.tsx', adminTab],
    ['PublicResultsPage.tsx', publicResults],
  ]) {
    assert.ok(src.includes('>Rank<'), `${label} missing Rank column`);
    assert.ok(src.includes('>Team<'), `${label} missing Team column`);
    assert.ok(src.includes('>Round 2 (/50)<'), `${label} missing Round 2 (/50) column`);
    assert.ok(src.includes('>Time<'), `${label} missing Time column`);
    assert.equal(src.includes('Round 3'), false, `${label} must not contain Round 3`);
    assert.equal(src.includes('Final (/100)'), false, `${label} must not contain Final (/100)`);
    assert.equal(src.includes('Combined (/100)'), false, `${label} must not contain Combined (/100)`);
    assert.equal(src.includes('round3Points'), false, `${label} must not reference round3Points`);
    assert.equal(src.includes('finalScore'), false, `${label} must not reference finalScore`);
  }
});

test('Part 2: Identical common paper across teams, persistence, accurate scoring & Round 2 leaderboard', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-randomization-secret-at-least-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-key', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const server = createStandaloneApiServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = makeReq(base);

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => dbServer.close(resolve));
    delete globalThis.__round2StandaloneSupabaseClient;
  });

  // Create 10 distinct questions with varied correct answers (A/B/C/D) and distinct option texts
  const setId = 'set-rand-1';
  db.quiz_sets.push({
    id: setId,
    event_id: 'evt-hackbiet',
    name: 'Randomization Set',
    status: 'approved',
    total_questions: 10,
    total_marks: 40,
    created_at: new Date().toISOString(),
  });
  const answerCycle = ['D', 'B', 'A', 'C', 'D', 'A', 'C', 'B', 'D', 'A'];
  const trueAnswerTextByQid = new Map();
  const wrongAnswerTextByQid = new Map();
  for (let i = 1; i <= 10; i += 1) {
    const qId = `q-rand-${i}`;
    const optMap = {
      A: `Q${i}-Delhi`,
      B: `Q${i}-Mumbai`,
      C: `Q${i}-Chennai`,
      D: `Q${i}-Bengaluru`,
    };
    const correctKey = answerCycle[i - 1];
    const wrongKey = correctKey === 'D' ? 'A' : 'D';
    trueAnswerTextByQid.set(qId, optMap[correctKey]);
    wrongAnswerTextByQid.set(qId, optMap[wrongKey]);
    db.quiz_questions.push({
      id: qId,
      set_id: setId,
      question_number: i,
      question_text: `Question ${i} capital city?`,
      code_block: null,
      option_a: optMap.A,
      option_b: optMap.B,
      option_c: optMap.C,
      option_d: optMap.D,
      correct_answer: correctKey,
      marks: 4,
      difficulty: 'medium',
    });
  }

  // Register 4 teams via self-registration
  const teamCookies = [];
  for (let i = 1; i <= 4; i += 1) {
    const reg = await req('POST', '/api/round2/auth/register', {
      body: {
        eventId: 'evt-hackbiet',
        teamName: `Shuffle Team ${i}`,
        leaderName: `Lead ${i}`,
        member2: `Member ${i}`,
        password: `ShufflePass#${i}23`,
        confirmPassword: `ShufflePass#${i}23`,
      },
    });
    assert.equal(reg.status, 201);
    const login = await req('POST', '/api/round2/auth/team-login', {
      body: {
        eventId: 'evt-hackbiet',
        teamName: `Shuffle Team ${i}`,
        password: `ShufflePass#${i}23`,
      },
    });
    assert.equal(login.status, 200);
    teamCookies.push(login.cookies[0].split(';')[0]);
  }

  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  assert.equal(admLogin.status, 200);
  const admCookie = admLogin.cookies[0].split(';')[0];

  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'update_config',
      activeSetId: setId,
      questionCount: 10,
      totalMarks: 40,
      marksCorrect: 4,
      marksWrong: 1,
      leaderboardVisible: true,
    },
  });
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });

  // Start all 4 teams
  const starts = await Promise.all(
    teamCookies.map((cookie) => req('POST', '/api/round2/start', { cookie, body: { eventId: 'evt-hackbiet' } }))
  );
  for (const st of starts) {
    assert.equal(st.status, 200);
    assert.equal(st.data.questions.length, 10);
    // Security: never expose correct_answer or option_orders to frontend
    for (const q of st.data.questions) {
      assert.equal('correct_answer' in q, false);
      assert.equal('correctAnswer' in q, false);
      assert.equal('option_orders' in q, false);
      assert.deepEqual(q.options.map((o) => o.key), ['A', 'B', 'C', 'D']);
      assert.equal(q.marks, 4);
    }
    // Same published 10-question set
    assert.equal(new Set(st.data.questions.map((q) => q.id)).size, 10);
  }

  // Verify ALL teams receive identical question order AND identical A-D option order
  const refPaper = starts[0].data.questions.map((q) => ({
    id: q.id,
    displayIndex: q.displayIndex,
    options: q.options,
  }));
  for (let i = 1; i < starts.length; i += 1) {
    assert.deepEqual(
      starts[i].data.questions.map((q) => ({
        id: q.id,
        displayIndex: q.displayIndex,
        options: q.options,
      })),
      refPaper,
      `Team ${i + 1} must receive identical question and A-D option order`
    );
  }

  // Team 1: Refresh (/state) and Logout/Login (/start resume) preserve exact question & option mapping
  const t1AttId = starts[0].data.attempt.id;
  const t1PaperBefore = starts[0].data.questions.map((q) => ({
    id: q.id,
    displayIndex: q.displayIndex,
    options: q.options,
  }));

  // Save 1 answer on Team 1 before refresh/logout
  const qFirst = starts[0].data.questions[0];
  const displayedCorrectForFirst = qFirst.options.find((o) => o.text === trueAnswerTextByQid.get(qFirst.id)).key;
  const saveT1 = await req('POST', '/api/round2/save', {
    cookie: teamCookies[0],
    body: {
      eventId: 'evt-hackbiet',
      attemptId: t1AttId,
      answers: { [qFirst.id]: displayedCorrectForFirst },
      saveSeq: 1,
    },
  });
  assert.equal(saveT1.status, 200);

  const stateT1 = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: teamCookies[0] });
  assert.equal(stateT1.status, 200);
  assert.deepEqual(
    stateT1.data.questions.map((q) => ({ id: q.id, displayIndex: q.displayIndex, options: q.options })),
    t1PaperBefore
  );
  assert.equal(stateT1.data.attempt.answers[qFirst.id], displayedCorrectForFirst);

  await req('POST', '/api/round2/auth/session', {
    cookie: teamCookies[0],
    body: { action: 'logout', scope: 'team' },
  });
  const reloginT1 = await req('POST', '/api/round2/auth/team-login', {
    body: { eventId: 'evt-hackbiet', teamName: 'Shuffle Team 1', password: 'ShufflePass#123' },
  });
  const t1Cookie2 = reloginT1.cookies[0].split(';')[0];
  const resumeT1 = await req('POST', '/api/round2/start', { cookie: t1Cookie2, body: { eventId: 'evt-hackbiet' } });
  assert.equal(resumeT1.status, 200);
  assert.equal(resumeT1.data.resumed, true);
  assert.deepEqual(
    resumeT1.data.questions.map((q) => ({ id: q.id, displayIndex: q.displayIndex, options: q.options })),
    t1PaperBefore
  );

  // Team 1 answers ALL 10 correctly by matching displayed option text -> should score 40/40 (50.00/50)
  const t1AllCorrect = {};
  for (const q of resumeT1.data.questions) {
    t1AllCorrect[q.id] = q.options.find((o) => o.text === trueAnswerTextByQid.get(q.id)).key;
  }
  const subT1 = await req('POST', '/api/round2/submit', {
    cookie: t1Cookie2,
    body: { eventId: 'evt-hackbiet', attemptId: t1AttId, answers: t1AllCorrect },
  });
  assert.equal(subT1.status, 200);

  // Team 2 answers 5 correctly (by text) and 5 wrong (by wrong text) -> 5*4 - 5*1 = 15/40 (18.75/50)
  const t2Mixed = {};
  starts[1].data.questions.forEach((q, idx) => {
    const targetText = idx < 5 ? trueAnswerTextByQid.get(q.id) : wrongAnswerTextByQid.get(q.id);
    t2Mixed[q.id] = q.options.find((o) => o.text === targetText).key;
  });
  const subT2 = await req('POST', '/api/round2/submit', {
    cookie: teamCookies[1],
    body: { eventId: 'evt-hackbiet', attemptId: starts[1].data.attempt.id, answers: t2Mixed },
  });
  assert.equal(subT2.status, 200);

  // Single-attempt enforcement remains intact
  const dupStartT1 = await req('POST', '/api/round2/start', { cookie: t1Cookie2, body: { eventId: 'evt-hackbiet' } });
  assert.equal(dupStartT1.status, 409);
  assert.equal(dupStartT1.data.code, 'ALREADY_SUBMITTED');

  // Verify Round 2-only leaderboard JSON & CSV
  const lb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet');
  assert.equal(lb.status, 200);
  assert.equal(lb.data.published, true);
  assert.equal(lb.data.rows.length, 2);
  assert.equal(lb.data.rows[0].teamName, 'Shuffle Team 1');
  assert.equal(lb.data.rows[0].round2RawScore, 40);
  assert.equal(lb.data.rows[0].round2Points, 50);
  assert.equal(lb.data.rows[1].teamName, 'Shuffle Team 2');
  assert.equal(lb.data.rows[1].round2RawScore, 15);
  assert.equal(lb.data.rows[1].round2Points, 18.75);
  for (const row of lb.data.rows) {
    assert.equal('round3RawScore' in row, false);
    assert.equal('round3Points' in row, false);
    assert.equal('finalScore' in row, false);
  }

  const lbCsv = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet&format=csv');
  assert.equal(lbCsv.status, 200);
  const headerLine = String(lbCsv.data).split(/\r?\n/)[0];
  assert.equal(headerLine.includes('Round 3'), false);
  assert.equal(headerLine.includes('Combined Final'), false);
});
