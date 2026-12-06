/**
 * Phase 4.5 – 90-Team Simultaneous Concurrency & Load Verification Test:
 * Exercises 90 authenticated team sessions racing through:
 *  - Concurrent login from shared campus NAT IP (1200/300s rate limit validation)
 *  - Pre-start waiting state checks (zero leaked questions)
 *  - Admin manual start with fixed 45m duration & identical centralized endsAt
 *  - Staggered 75 + 15 late-joiner starts verifying identical question order & identical deadline
 *  - Concurrent deltaMode autosaves (batch 1 + batch 2) verifying zero lost answers
 *  - Live Admin +10m time extension syncing all 90 attempts atomically
 *  - 30 simultaneous manual submits racing with Admin end_quiz + 15 overlapping delta saves
 *  - Zero duplicate attempts/scores, zero stuck in_progress attempts, exact 50-mark scores, zero leakage
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { createStandaloneMockSupabase, getDisplayedKeyForOriginal } from './_mockStandaloneDb.mjs';

const TEAM_COUNT = 90;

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

test('Phase 4.5 Load Test: 90 concurrent teams — identical paper, centralized clock, delta saves, live extend & end race', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen({ port: 0, host: '127.0.0.1', backlog: 1024 }, resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-90-team-concurrency-secret-key-min-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-key', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Keep non-student accounts (e.g. superadmin/organizer), replace student tickets with 90 confirmed event teams (INC-201 .. INC-290)
  db.users = db.users.filter((u) => u.role !== 'student');
  db.tickets = [];
  for (let i = 1; i <= TEAM_COUNT; i += 1) {
    const uid = `u-load-${i}`;
    const num = 200 + i;
    db.users.push({
      id: uid,
      name: `Leader ${i}`,
      email: `team${i}@biet.edu`,
      role: 'student',
      password_hash: null,
      last_login_at: null,
    });
    db.tickets.push({
      id: `tkt-load-${i}`,
      code: `INC-${num}`,
      event_id: 'evt-hackbiet',
      user_id: uid,
      user_name: `Leader ${i}`,
      user_email: `team${i}@biet.edu`,
      team_name: `Team Load ${String(i).padStart(2, '0')}`,
      status: 'confirmed',
      visitor_type: 'student',
      members: [`Leader ${i}`, `Member ${i}B`],
      created_at: '2026-12-01T10:00:00Z',
    });
  }

  const apiServer = createStandaloneApiServer();
  await new Promise((resolve) => apiServer.listen({ port: 0, host: '127.0.0.1', backlog: 1024 }, resolve));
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
  assert.equal(prov.data.provisioned.length, TEAM_COUNT);
  const pwdByTicket = new Map(prov.data.provisioned.map((p) => [p.ticketId, p.temporaryPassword]));

  // Create & publish common 30-question paper
  const setRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'create_set', name: 'Final Common Paper (90 Teams)' },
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
      questions: Array.from({ length: 30 }, (_, idx) => ({
        questionNumber: idx + 1,
        questionText: `Common Paper Q${idx + 1}`,
        optionA: `Q${idx + 1} Option A`,
        optionB: `Q${idx + 1} Option B`,
        optionC: `Q${idx + 1} Option C`,
        optionD: `Q${idx + 1} Option D`,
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
      durationMinutes: 45,
      marksCorrect: 4,
      marksWrong: 1,
      minScore: 0,
      leaderboardVisible: false,
    },
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.data.config.duration_minutes, 45);
  assert.equal(cfgRes.data.config.scheduled_duration_seconds, 2700);
  assert.equal(cfgRes.data.config.shuffle_questions, false);
  assert.equal(cfgRes.data.config.shuffle_options, false);

  // 1. All 90 teams concurrently log in from same IP (campus Wi-Fi NAT)
  const logins = await Promise.all(
    Array.from({ length: TEAM_COUNT }, (_, i) => {
      const idx = i + 1;
      const ticketId = `tkt-load-${idx}`;
      return req('POST', '/api/round2/auth/team-login', {
        body: {
          teamName: `Team Load ${String(idx).padStart(2, '0')}`,
          password: pwdByTicket.get(ticketId),
        },
      });
    })
  );
  for (const r of logins) {
    assert.equal(r.status, 200, `Expected 200 on team login, got ${r.status}: ${JSON.stringify(r.data)}`);
  }
  const teamCookies = logins.map((r) => r.cookies[0].split(';')[0]);

  // 2. All 90 teams concurrently poll lobby state before start -> zero questions leaked
  const preStates = await Promise.all(
    teamCookies.map((cookie) => req('GET', '/api/round2/state?eventId=evt-hackbiet&light=1', { cookie }))
  );
  for (const s of preStates) {
    assert.equal(s.status, 200);
    assert.equal(s.data.config.state, 'draft');
    assert.equal(s.data.config.publishedPaperName, 'Final Common Paper (90 Teams)');
    assert.deepEqual(s.data.questions, []);
  }

  // 3. Admin starts quiz manually -> centralized official endsAt set once
  const startQuiz = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'start_now' },
  });
  assert.equal(startQuiz.status, 200);
  assert.equal(startQuiz.data.state, 'live');
  const officialEndsAt = startQuiz.data.endsAt;
  assert.ok(officialEndsAt);

  // 4. Wave 1 (75 teams) starts concurrently; simulate 2s late joiner Wave 2 (15 teams)
  const wave1Starts = await Promise.all(
    teamCookies.slice(0, 75).map((cookie) =>
      req('POST', '/api/round2/start', { cookie, body: { eventId: 'evt-hackbiet' } })
    )
  );
  const wave2Starts = await Promise.all(
    teamCookies.slice(75).map((cookie) =>
      req('POST', '/api/round2/start', { cookie, body: { eventId: 'evt-hackbiet' } })
    )
  );
  const allStarts = [...wave1Starts, ...wave2Starts];

  const refQuestionOrder = allStarts[0].data.questions.map((q) => ({
    id: q.id,
    displayIndex: q.displayIndex,
    options: q.options,
  }));
  const qIds = refQuestionOrder.map((q) => q.id);

  for (let i = 0; i < TEAM_COUNT; i += 1) {
    const st = allStarts[i];
    assert.equal(st.status, 200, `Team ${i + 1} start failed: ${st.status}`);
    assert.equal(st.data.attempt.deadlineAt, officialEndsAt);
    assert.deepEqual(
      st.data.questions.map((q) => ({ id: q.id, displayIndex: q.displayIndex, options: q.options })),
      refQuestionOrder
    );
  }
  assert.equal(db.quiz_attempts.length, TEAM_COUNT);

  // 5. All 90 teams perform Delta Autosave Batch #1, then Batch #2 concurrently
  const saveBatch1 = await Promise.all(
    allStarts.map((st, idx) => {
      const attId = st.data.attempt.id;
      const answers = {};
      if (idx % 3 === 0) {
        for (let q = 0; q < 15; q += 1) answers[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'A');
      } else if (idx % 3 === 1) {
        for (let q = 0; q < 20; q += 1) answers[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'A');
      }
      return req('POST', '/api/round2/save', {
        cookie: teamCookies[idx],
        body: {
          eventId: 'evt-hackbiet',
          attemptId: st.data.attempt.id,
          answers,
          deltaMode: true,
          saveSeq: 1,
        },
      });
    })
  );
  for (const sr of saveBatch1) assert.equal(sr.status, 200);

  const saveBatch2 = await Promise.all(
    allStarts.map((st, idx) => {
      const attId = st.data.attempt.id;
      const answers = {};
      if (idx % 3 === 0) {
        // Total across batch 1+2: Q0..19 = 'A' (20*4=80), Q20..24 = 'B' (-5) => 75 raw -> 31.25 / 50
        for (let q = 15; q < 20; q += 1) answers[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'A');
        for (let q = 20; q < 25; q += 1) answers[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'B');
      } else if (idx % 3 === 1) {
        // Total across batch 1+2: Q0..29 = 'A' (30*4=120) => 50.00 / 50
        for (let q = 20; q < 30; q += 1) answers[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'A');
      }
      return req('POST', '/api/round2/save', {
        cookie: teamCookies[idx],
        body: {
          eventId: 'evt-hackbiet',
          attemptId: st.data.attempt.id,
          answers,
          deltaMode: true,
          saveSeq: 2,
        },
      });
    })
  );
  for (const sr of saveBatch2) assert.equal(sr.status, 200);

  // 6. Live Admin Extend Time (+10m) updates all 90 teams atomically without refresh
  const extendRes = await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'extend_time', payload: { extraMinutes: 10 } },
  });
  assert.equal(extendRes.status, 200);
  assert.equal(extendRes.data.affectedAttempts, TEAM_COUNT);
  const extendedEndsAt = extendRes.data.endsAt;
  assert.equal(Date.parse(extendedEndsAt) - Date.parse(officialEndsAt), 600_000);

  const postExtendPolls = await Promise.all(
    teamCookies.map((cookie) => req('GET', '/api/round2/state?eventId=evt-hackbiet&light=1', { cookie }))
  );
  for (const p of postExtendPolls) {
    assert.equal(p.status, 200);
    assert.equal(p.data.config.endsAt, extendedEndsAt);
    assert.equal(p.data.config.extendedSeconds, 600);
    assert.equal(p.data.attempt.deadlineAt, extendedEndsAt);
  }

  const expectedAnswersForTeam = (idx) => {
    const attId = allStarts[idx].data.attempt.id;
    const out = {};
    if (idx % 3 === 0) {
      for (let q = 0; q < 20; q += 1) out[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'A');
      for (let q = 20; q < 25; q += 1) out[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'B');
    } else if (idx % 3 === 1) {
      for (let q = 0; q < 30; q += 1) out[qIds[q]] = getDisplayedKeyForOriginal(db, attId, qIds[q], 'A');
    }
    return out;
  };

  // 7. Storm: First 30 teams submit manually AT THE EXACT MOMENT Admin calls end_quiz, while 15 others fire late saves
  const raceReqs = [
    ...allStarts.slice(0, 30).map((st, idx) =>
      req('POST', '/api/round2/submit', {
        cookie: teamCookies[idx],
        body: {
          eventId: 'evt-hackbiet',
          attemptId: st.data.attempt.id,
          answers: expectedAnswersForTeam(idx),
        },
      })
    ),
    req('POST', '/api/round2/admin', {
      cookie: admCookie,
      body: { eventId: 'evt-hackbiet', action: 'control', controlAction: 'end_quiz' },
    }),
    ...allStarts.slice(30, 45).map((st, idx) =>
      req('POST', '/api/round2/save', {
        cookie: teamCookies[30 + idx],
        body: {
          eventId: 'evt-hackbiet',
          attemptId: st.data.attempt.id,
          answers: {},
          deltaMode: true,
          saveSeq: 3,
        },
      })
    ),
  ];
  const stormResults = await Promise.all(raceReqs);
  const adminEndResult = stormResults[30];
  assert.equal(adminEndResult.status, 200);
  assert.equal(adminEndResult.data.state, 'ended');

  // 8. Final consistency invariants across all 90 teams
  assert.equal(db.quiz_config[0].state, 'ended');
  assert.equal(db.quiz_attempts.length, TEAM_COUNT);

  const byTicket = new Map(db.quiz_attempts.map((a) => [a.ticket_id, a]));
  let manualCount = 0;
  let autoCount = 0;
  for (let i = 0; i < TEAM_COUNT; i += 1) {
    const att = byTicket.get(`tkt-load-${i + 1}`);
    assert.ok(att);
    assert.ok(['submitted', 'auto_submitted'].includes(att.status));
    if (att.status === 'submitted') manualCount += 1;
    else autoCount += 1;

    if (i % 3 === 0) {
      assert.equal(att.raw_score, 75);
      assert.equal(att.round2_points, 31.25);
    } else if (i % 3 === 1) {
      assert.equal(att.raw_score, 120);
      assert.equal(att.round2_points, 50);
    } else {
      assert.equal(att.raw_score, 0);
      assert.equal(att.round2_points, 0);
    }
  }
  assert.equal(manualCount + autoCount, TEAM_COUNT);

  // Admin counts reflect 90/90 finalized, 0 in_progress
  const adminAfter = await req('GET', '/api/round2/admin?eventId=evt-hackbiet', { cookie: admCookie });
  assert.equal(adminAfter.status, 200);
  assert.equal(adminAfter.data.monitor.counts.inProgress, 0);
  assert.equal(adminAfter.data.monitor.counts.submitted, TEAM_COUNT);

  // Publish leaderboard and verify all 90 ranked cleanly with no data leaks
  await req('POST', '/api/round2/admin', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'update_config', leaderboardVisible: true },
  });
  const lb = await req('GET', '/api/round2/leaderboard?eventId=evt-hackbiet', { cookie: teamCookies[0] });
  assert.equal(lb.status, 200);
  assert.equal(lb.data.published, true);
  assert.equal(lb.data.rows.length, TEAM_COUNT);
  assert.equal(lb.data.rows[0].round2Points, 50);
  assert.equal(lb.data.rows[TEAM_COUNT - 1].round2Points, 0);
});
