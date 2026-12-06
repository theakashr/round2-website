/**
 * Team Self-Registration + Admin Registered Teams Management Verification.
 * Covers scenarios 1–10: registration validation, normalized deduplication,
 * pending gate, approval, quiz access, rejection/deactivation, password reset +
 * session revocation, team-to-team isolation, admin authorization & no secret exposure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { verifyPassword } from '../api/round2/_lib/auth.mjs';
import { createStandaloneMockSupabase, getDisplayedKeyForOriginal } from './_mockStandaloneDb.mjs';

test('Team Self-Registration & Admin Registered Teams Workflow (Scenarios 1-10)', async (t) => {
  const { server: dbServer, db } = createStandaloneMockSupabase();
  await new Promise((resolve) => dbServer.listen(0, '127.0.0.1', resolve));
  const dbUrl = `http://127.0.0.1:${dbServer.address().port}`;
  process.env.ROUND2_SESSION_SECRET = 'standalone-self-reg-test-secret-at-least-32-chars';
  globalThis.__round2StandaloneSupabaseClient = createClient(dbUrl, 'mock-service-role', {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Seed 10 approved questions and set quiz live for Round 2 authorization checks
  const setId = 'qset-selfreg-10';
  db.quiz_sets.push({
    id: setId,
    event_id: 'evt-hackbiet',
    name: 'Self-Reg Verification Set',
    description: '10 MCQs',
    status: 'approved',
    total_questions: 10,
    total_marks: 40,
  });
  for (let i = 1; i <= 10; i++) {
    db.quiz_questions.push({
      id: `qq-sr-${i}`,
      set_id: setId,
      question_number: i,
      question_text: `MCQ #${i}: What is the sizeof(char) in C?`,
      code_block: null,
      option_a: '1',
      option_b: '2',
      option_c: '4',
      option_d: '8',
      correct_answer: 'A',
      marks: 4,
      difficulty: 'easy',
    });
  }
  db.quiz_config[0].active_set_id = setId;
  db.quiz_config[0].question_count = 10;
  db.quiz_config[0].total_marks = 40;
  db.quiz_config[0].state = 'live';

  const apiServer = createStandaloneApiServer();
  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${apiServer.address().port}`;

  t.after(async () => {
    await new Promise((resolve) => apiServer.close(resolve));
    await new Promise((resolve) => dbServer.close(resolve));
    delete globalThis.__round2StandaloneSupabaseClient;
  });

  async function req(method, path, { body, cookie, headers: extraHeaders = {} } = {}) {
    const headers = { ...extraHeaders };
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

  // Record original Vyoma team lead user state to ensure never overwritten
  const originalLead = db.users.find((u) => u.id === 'u-lead-2');
  assert.equal(originalLead.password_hash, null);

  // ---------------------------------------------------------------
  // 3. Registration input validation (mismatch, weak, team size, duplicate members)
  // ---------------------------------------------------------------
  const mismatchRes = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Null Pointers',
      leaderName: 'Riya Sharma',
      member2: 'Kabir Verma',
      password: 'AlphaPass99',
      confirmPassword: 'DifferentPass99',
    },
  });
  assert.equal(mismatchRes.status, 400);
  assert.equal(mismatchRes.data.code, 'PASSWORD_MISMATCH');

  const weakRes = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Null Pointers',
      leaderName: 'Riya Sharma',
      member2: 'Kabir Verma',
      password: 'onlyletters',
      confirmPassword: 'onlyletters',
    },
  });
  assert.equal(weakRes.status, 400);
  assert.equal(weakRes.data.code, 'WEAK_PASSWORD');

  const missingMember2Res = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Solo Team',
      leaderName: 'Riya Sharma',
      member2: '',
      password: 'AlphaPass99',
      confirmPassword: 'AlphaPass99',
    },
  });
  assert.equal(missingMember2Res.status, 400);
  assert.equal(missingMember2Res.data.code, 'MEMBER2_REQUIRED');

  const dupMemberRes = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Clone Team',
      leaderName: 'Riya Sharma',
      member2: 'riya   sharma',
      password: 'AlphaPass99',
      confirmPassword: 'AlphaPass99',
    },
  });
  assert.equal(dupMemberRes.status, 400);
  assert.equal(dupMemberRes.data.code, 'DUPLICATE_MEMBER_NAME');

  // CSRF check blocks cross-site registration requests
  const csrfReg = await req('POST', '/api/round2/auth/register', {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
    body: {
      teamName: 'Evil Team',
      leaderName: 'Mallory',
      member2: 'Eve',
      password: 'AlphaPass99',
      confirmPassword: 'AlphaPass99',
    },
  });
  assert.equal(csrfReg.status, 403);

  // ---------------------------------------------------------------
  // 1. Successful new team registrations (2-member & 4-member) -> immediately `approved` & `confirmed`
  // ---------------------------------------------------------------
  const regNull = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: '  Null   Pointers  ',
      leaderName: 'Riya Sharma',
      member2: 'Kabir Verma',
      member3: 'Ananya Rao',
      member4: 'Vikram Nair',
      password: 'NullPass#2026',
      confirmPassword: 'NullPass#2026',
    },
  });
  assert.equal(regNull.status, 201);
  assert.equal(regNull.data.registration.approvalStatus, 'approved');
  assert.equal(regNull.data.registration.teamName, 'Null Pointers');
  assert.equal(regNull.data.registration.membersCount, 4);
  assert.deepEqual(regNull.data.registration.memberNames, [
    'Riya Sharma',
    'Kabir Verma',
    'Ananya Rao',
    'Vikram Nair',
  ]);
  const nullTicketId = regNull.data.registration.ticketId;

  // Verify scrypt hash persisted (never plaintext!) and immediately active/confirmed
  const storedCred = db.quiz_team_credentials.find((c) => c.ticket_id === nullTicketId);
  assert.ok(storedCred);
  assert.notEqual(storedCred.password_hash, 'NullPass#2026');
  assert.equal(verifyPassword('NullPass#2026', storedCred.password_hash), true);
  assert.equal(storedCred.approval_status, 'approved');
  assert.equal(db.tickets.find((tk) => tk.id === nullTicketId).status, 'confirmed');

  // Register a second 2-member team for isolation & rejection checks
  const regStack = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Stack Smashers',
      leaderName: 'Meera Nair',
      member2: 'Rohan Das',
      password: 'StackPass#2026',
      confirmPassword: 'StackPass#2026',
    },
  });
  assert.equal(regStack.status, 201);
  assert.equal(regStack.data.registration.approvalStatus, 'approved');
  assert.equal(regStack.data.registration.membersCount, 2);
  const stackTicketId = regStack.data.registration.ticketId;

  // Register a third unregistered dummy team to verify Admin Delete workflow
  const regBogus = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Bogus Unregistered',
      leaderName: 'Fake Lead',
      member2: 'Fake Member',
      password: 'BogusPass#2026',
      confirmPassword: 'BogusPass#2026',
    },
  });
  assert.equal(regBogus.status, 201);
  const bogusTicketId = regBogus.data.registration.ticketId;

  // ---------------------------------------------------------------
  // 2. Duplicate team registration rejection (case + extra whitespace + existing Vyoma team)
  // ---------------------------------------------------------------
  const dupNormRes = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'NULL   pointers',
      leaderName: 'Other Lead',
      member2: 'Other Member',
      password: 'OtherPass#2026',
      confirmPassword: 'OtherPass#2026',
    },
  });
  assert.equal(dupNormRes.status, 409);
  assert.equal(dupNormRes.data.code, 'DUPLICATE_TEAM_NAME');

  const dupVyomaRes = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'team alpha',
      leaderName: 'Impersonator',
      member2: 'Accomplice',
      password: 'OtherPass#2026',
      confirmPassword: 'OtherPass#2026',
    },
  });
  assert.equal(dupVyomaRes.status, 409);
  assert.equal(dupVyomaRes.data.code, 'DUPLICATE_TEAM_NAME');

  // ---------------------------------------------------------------
  // 4. Wrong password still returns generic 401; valid credentials log in immediately without approval
  // ---------------------------------------------------------------
  const wrongPwdLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'null pointers', password: 'WrongPassword1' },
  });
  assert.equal(wrongPwdLogin.status, 401);
  assert.equal(wrongPwdLogin.data.code, 'INVALID_CREDENTIALS');

  // Both self-registered teams sign in immediately without admin approval
  const loginNull = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'NULL POINTERS', password: 'NullPass#2026' },
  });
  assert.equal(loginNull.status, 200);
  const nullCookie = loginNull.cookies[0].split(';')[0];

  const loginStack = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'stack smashers', password: 'StackPass#2026' },
  });
  assert.equal(loginStack.status, 200);
  const stackCookie = loginStack.cookies[0].split(';')[0];

  // ---------------------------------------------------------------
  // 10. Admin authorization + Admin Registered Teams & Delete workflow
  // ---------------------------------------------------------------
  // Unauthenticated caller cannot view registered teams or delete teams
  assert.equal((await req('GET', '/api/round2/credentials?eventId=evt-hackbiet')).status, 401);
  assert.equal(
    (
      await req('POST', '/api/round2/credentials', {
        body: { eventId: 'evt-hackbiet', action: 'delete_team', ticketId: bogusTicketId },
      })
    ).status,
    401
  );

  // Team cookie MUST NOT access admin Registered Teams or delete_team endpoints
  assert.equal(
    (await req('GET', '/api/round2/credentials?eventId=evt-hackbiet', { cookie: nullCookie })).status,
    401
  );
  assert.equal(
    (
      await req('POST', '/api/round2/credentials', {
        cookie: nullCookie,
        body: { eventId: 'evt-hackbiet', action: 'delete_team', ticketId: bogusTicketId },
      })
    ).status,
    401
  );

  // Sign in as Admin
  const admLogin = await req('POST', '/api/round2/auth/admin-login', {
    body: { email: 'admin@biet.edu', password: 'AdminCmd#2026' },
  });
  assert.equal(admLogin.status, 200);
  const admCookie = admLogin.cookies[0].split(';')[0];

  // Admin lists Registered Teams -> sees team names, leader names, member counts & totalParticipantsCount, zero hashes!
  const listBefore = await req('GET', '/api/round2/credentials?eventId=evt-hackbiet', {
    cookie: admCookie,
  });
  assert.equal(listBefore.status, 200);
  assert.equal(listBefore.data.summary.totalRegistered, 5);
  const expectedParticipants = listBefore.data.teams.reduce((sum, t) => sum + t.membersCount, 0);
  assert.equal(listBefore.data.summary.totalParticipantsCount, expectedParticipants);
  for (const row of listBefore.data.teams) {
    assert.equal('password_hash' in row, false);
    assert.equal('password' in row, false);
  }

  // Admin deletes unregistered/unused dummy team -> completely cleans up records and frees team name
  const deleteBogus = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'delete_team', ticketId: bogusTicketId },
  });
  assert.equal(deleteBogus.status, 200);
  assert.equal(deleteBogus.data.deletedTicketId, bogusTicketId);
  assert.equal(deleteBogus.data.fullCleanup, true);
  assert.equal(db.tickets.some((tk) => tk.id === bogusTicketId), false);
  assert.equal(db.quiz_team_credentials.some((c) => c.ticket_id === bogusTicketId), false);

  // Team name is now released if a valid team registers under that name later (then clean up once verified? No need — check registration succeeds or keep test clean)
  const reRegisterBogus = await req('POST', '/api/round2/auth/register', {
    body: {
      teamName: 'Bogus Unregistered',
      leaderName: 'Real Lead',
      member2: 'Real Member',
      password: 'RealPass#2026',
      confirmPassword: 'RealPass#2026',
    },
  });
  assert.equal(reRegisterBogus.status, 201);
  // Delete the verification account again so team directory stays tidy
  const deleteBogus2 = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'delete_team',
      ticketId: reRegisterBogus.data.registration.ticketId,
    },
  });
  assert.equal(deleteBogus2.status, 200);

  // Both confirmed teams enter lobby and start quiz
  const stateNull = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: nullCookie });
  assert.equal(stateNull.status, 200);
  assert.equal(stateNull.data.ticket.confirmed, true);
  assert.equal(stateNull.data.ticket.payment_verified, true);

  const startNull = await req('POST', '/api/round2/start', {
    cookie: nullCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(startNull.status, 200);
  const nullAttId = startNull.data.attempt.id;

  const startStack = await req('POST', '/api/round2/start', {
    cookie: stackCookie,
    body: { eventId: 'evt-hackbiet' },
  });
  assert.equal(startStack.status, 200);
  const stackAttId = startStack.data.attempt.id;

  // Deleting a team that has already started Round 2 MUST be strictly blocked (409 TEAM_HAS_ATTEMPTS)
  const deleteAttempted = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'delete_team', ticketId: nullTicketId },
  });
  assert.equal(deleteAttempted.status, 409);
  assert.equal(deleteAttempted.data.code, 'TEAM_HAS_ATTEMPTS');

  // ---------------------------------------------------------------
  // 9. Team-to-team data isolation
  // ---------------------------------------------------------------
  const crossSave = await req('POST', '/api/round2/save', {
    cookie: stackCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: nullAttId,
      answers: { 'qq-sr-1': 'B' },
      skippedQuestions: [],
      markedForReview: [],
      saveSeq: 1,
    },
  });
  assert.equal(crossSave.status, 403);

  const crossSubmit = await req('POST', '/api/round2/submit', {
    cookie: stackCookie,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: nullAttId,
      answers: {},
      skippedQuestions: [],
      markedForReview: [],
    },
  });
  assert.equal(crossSubmit.status, 403);

  // ---------------------------------------------------------------
  // 8. Password reset & immediate old-session revocation
  // ---------------------------------------------------------------
  const resetNull = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'set_single',
      ticketId: nullTicketId,
      customPassword: 'RotatedPass#2026',
    },
  });
  assert.equal(resetNull.status, 200);
  assert.equal(resetNull.data.credential.tokenVersion, 2);

  // Old session cookie MUST fail immediately
  const staleState = await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: nullCookie });
  assert.equal(staleState.status, 401);
  assert.equal(staleState.data.code, 'SESSION_REVOKED');

  // Old password stops working, new password works cleanly
  const oldPwdLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Null Pointers', password: 'NullPass#2026' },
  });
  assert.equal(oldPwdLogin.status, 401);

  const newPwdLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Null Pointers', password: 'RotatedPass#2026' },
  });
  assert.equal(newPwdLogin.status, 200);
  const nullCookie2 = newPwdLogin.cookies[0].split(';')[0];

  // Submit Null Pointers attempt cleanly before rejection/deactivation tests
  const submitNull = await req('POST', '/api/round2/submit', {
    cookie: nullCookie2,
    body: {
      eventId: 'evt-hackbiet',
      attemptId: nullAttId,
      answers: { 'qq-sr-1': getDisplayedKeyForOriginal(db, nullAttId, 'qq-sr-1', 'A') },
      skippedQuestions: [],
      markedForReview: [],
    },
  });
  assert.equal(submitNull.status, 200);

  // ---------------------------------------------------------------
  // 7. Admin deactivation & rejection block access & preserve historical data
  // ---------------------------------------------------------------
  const deactivateNull = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'set_active', ticketId: nullTicketId, isActive: false },
  });
  assert.equal(deactivateNull.status, 200);
  assert.equal(deactivateNull.data.isActive, false);

  assert.equal(
    (await req('GET', '/api/round2/state?eventId=evt-hackbiet', { cookie: nullCookie2 })).status,
    401
  );
  const deactLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Null Pointers', password: 'RotatedPass#2026' },
  });
  assert.equal(deactLogin.status, 403);
  assert.equal(deactLogin.data.code, 'CREDENTIAL_REVOKED');

  // Reactivating restores access cleanly
  const reactivateNull = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'set_active', ticketId: nullTicketId, isActive: true },
  });
  assert.equal(reactivateNull.status, 200);
  const reactLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Null Pointers', password: 'RotatedPass#2026' },
  });
  assert.equal(reactLogin.status, 200);

  // Admin rejects Stack Smashers -> active session kicked out & login rejected
  const rejectStack = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: {
      eventId: 'evt-hackbiet',
      action: 'reject',
      ticketId: stackTicketId,
      rejectionReason: 'Duplicate registration verification failed',
    },
  });
  assert.equal(rejectStack.status, 200);
  assert.equal(rejectStack.data.approvalStatus, 'rejected');

  // Active cookie immediately revoked
  assert.equal(
    (
      await req('POST', '/api/round2/save', {
        cookie: stackCookie,
        body: {
          eventId: 'evt-hackbiet',
          attemptId: stackAttId,
          answers: { 'qq-sr-1': 'A' },
          skippedQuestions: [],
          markedForReview: [],
          saveSeq: 2,
        },
      })
    ).status,
    401
  );

  // Subsequent login blocked cleanly
  const rejectedLogin = await req('POST', '/api/round2/auth/team-login', {
    body: { teamName: 'Stack Smashers', password: 'StackPass#2026' },
  });
  assert.equal(rejectedLogin.status, 403);
  assert.equal(rejectedLogin.data.code, 'REGISTRATION_REJECTED');

  // Cannot activate a rejected registration without approving first
  const activateRejected = await req('POST', '/api/round2/credentials', {
    cookie: admCookie,
    body: { eventId: 'evt-hackbiet', action: 'set_active', ticketId: stackTicketId, isActive: true },
  });
  assert.equal(activateRejected.status, 409);

  // Historical attempt for Null Pointers remains preserved!
  assert.equal(db.quiz_attempts.find((a) => a.id === nullAttId).raw_score, 4);

  // Export CSV excludes passwords/hashes and reflects active/rejected/approved statuses accurately
  const csvRes = await req('GET', '/api/round2/credentials?eventId=evt-hackbiet&format=csv', {
    cookie: admCookie,
  });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.contentType, /text\/csv/);
  assert.match(csvRes.data, /Null Pointers/);
  assert.match(csvRes.data, /Stack Smashers/);
  assert.equal(csvRes.data.includes('RotatedPass#2026'), false);
  assert.equal(csvRes.data.includes('StackPass#2026'), false);
  assert.equal(csvRes.data.includes('password_hash'), false);

  // Pre-existing Vyoma user password_hash remains untouched
  assert.equal(db.users.find((u) => u.id === 'u-lead-2').password_hash, null);
});
