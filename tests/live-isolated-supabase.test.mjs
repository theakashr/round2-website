/**
 * Live Isolated Supabase Integration Test for round2-standalone (`ktsgaioqzkynjwenclfq`).
 *
 * NOTE: Requires Migration 013 (`quiz_team_credentials`) to be applied to `ktsgaioqzkynjwenclfq`.
 * Guarded by `RUN_LIVE_STANDALONE_TESTS=1` so offline CI/local checks pass prior to Migration 013 execution.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { hashPassword } from '../api/round2/_lib/auth.mjs';
import { createStandaloneApiServer } from '../dev-server.mjs';
import { buildMcqPdfLines, buildPdfFromPages } from './_mockStandaloneDb.mjs';

const RUN_LIVE = process.env.RUN_LIVE_STANDALONE_TESTS === '1';

function loadEnvLocal() {
  const envPath = path.resolve(process.cwd(), '.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0 && !process.env[t.slice(0, eq).trim()]) {
      process.env[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
    }
  }
}

test(
  'Standalone Live E2E on ktsgaioqzkynjwenclfq (requires Migration 013 + RUN_LIVE_STANDALONE_TESTS=1)',
  { skip: !RUN_LIVE ? 'Skipped until Migration 013 is reviewed and approved for ktsgaioqzkynjwenclfq' : false },
  async () => {
    loadEnvLocal();
    const url = String(process.env.SUPABASE_URL || '').trim();
    const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    const parsed = new URL(url);
    assert.equal(parsed.protocol, 'https:');
    assert.equal(parsed.hostname, 'ktsgaioqzkynjwenclfq.supabase.co');

    const admin = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const server = createStandaloneApiServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const runId = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const eventId = `evt-r2s-${runId}`;
    const readyEventId = `evt-r2s-${runId}-rdy`;
    const admId = `usr-r2s-${runId}-adm`;
    const leadId = `usr-r2s-${runId}-lead`;
    const tktId = `tkt-r2s-${runId}-1`;
    const payId = `pay-r2s-${runId}-1`;
    const extraUserIds = new Set([admId, leadId]);
    const extraTicketIds = new Set([tktId]);
    const createdSets = [];
    const uploadedPaths = [];

    try {
      const { error: uInsErr } = await admin.from('users').insert([
        {
          id: admId,
          name: 'Standalone Live Admin',
          email: `adm-${runId}@disposable.test`,
          role: 'superadmin',
          password_hash: hashPassword('LiveAdmin#2026'),
        },
        {
          id: leadId,
          name: 'Standalone Live Lead',
          email: `lead-${runId}@disposable.test`,
          role: 'student',
        },
      ]);
      assert.equal(uInsErr, null, uInsErr?.message);

      const { error: eInsErr } = await admin.from('events').insert({
        id: eventId,
        title: `Standalone Live ${runId}`,
        category: 'Hackathon',
        date: '2026-12-12',
        time: '10:00 AM',
        deadline: '2026-12-11',
        start_iso: '2026-12-12T10:00:00Z',
        venue_id: 'v-r2s',
        venue_name: 'Lab 1',
        status: 'live',
        student_fee: 100,
        outsider_fee: 200,
      });
      assert.equal(eInsErr, null, eInsErr?.message);

      const { error: tInsErr } = await admin.from('tickets').insert({
        id: tktId,
        code: `INC-S-${runId.slice(-4).toUpperCase()}`,
        event_id: eventId,
        event_title: `Standalone Live ${runId}`,
        user_id: leadId,
        user_name: 'Standalone Live Lead',
        user_email: `lead-${runId}@disposable.test`,
        team_name: `Standalone Team ${runId}`,
        status: 'confirmed',
        visitor_type: 'student',
        members: [{ name: 'Standalone Live Lead' }, { name: 'Standalone Live Two' }],
        member_emails: [`lead-${runId}@disposable.test`],
        booked_at: '2026-12-04T10:00:00Z',
      });
      assert.equal(tInsErr, null, tInsErr?.message);

      const { error: pInsErr } = await admin.from('payments').insert({
        id: payId,
        ticket_id: tktId,
        event_id: eventId,
        event_title: `Standalone Live ${runId}`,
        user_id: leadId,
        user_name: 'Standalone Live Lead',
        user_email: `lead-${runId}@disposable.test`,
        team_name: `Standalone Team ${runId}`,
        amount: 100,
        utr_number: `UTRS${runId.slice(0, 8)}`.toUpperCase(),
        status: 'approved',
      });
      assert.equal(pInsErr, null, pInsErr?.message);

      const req = async (method, p, body, cookie) => {
        const r = await fetch(`${base}${p}`, {
          method,
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return {
          status: r.status,
          cookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [],
          data: await r.json(),
        };
      };

      // Admin login & setup (30 MCQs, 120 raw max, published results)
      const admLogin = await req('POST', '/api/round2/auth/admin-login', {
        email: `adm-${runId}@disposable.test`,
        password: 'LiveAdmin#2026',
      });
      assert.equal(admLogin.status, 200);
      const admCookie = admLogin.cookies[0].split(';')[0];

      const bulk = await req('POST', '/api/round2/credentials', { eventId, action: 'bulk_provision' }, admCookie);
      assert.equal(bulk.status, 200);
      assert.equal(bulk.data.provisioned.length, 1);

      const sRes = await req('POST', '/api/round2/admin', { eventId, action: 'create_set', name: `LiveSet ${runId}` }, admCookie);
      assert.equal(sRes.status, 201);
      const setId = sRes.data.set.id;
      createdSets.push(setId);

      const lines = buildMcqPdfLines(30);
      const pdfBuf = buildPdfFromPages([
        lines.slice(0, 42),
        lines.slice(42, 84),
        lines.slice(84, 126),
        lines.slice(126, 168),
        lines.slice(168, 210),
      ]);
      const up = await req(
        'POST',
        '/api/round2/upload',
        { eventId, setId, sourceType: 'file', fileName: `live-${runId}.pdf`, mimeType: 'application/pdf', base64Data: pdfBuf.toString('base64') },
        admCookie
      );
      assert.equal(up.status, 200);
      if (up.data.storagePath) uploadedPaths.push(up.data.storagePath);
      assert.equal(up.data.questions.length, 30);

      const appRes = await req('POST', '/api/round2/admin', { eventId, action: 'approve_questions', setId, mode: 'replace', questions: up.data.questions, importId: up.data.importId }, admCookie);
      assert.equal(appRes.status, 200);

      const cfgRes = await req(
        'POST',
        '/api/round2/admin',
        {
          eventId,
          action: 'update_config',
          activeSetId: setId,
          questionCount: 30,
          totalMarks: 120,
          marksCorrect: 4,
          marksWrong: 1,
          minQualifyingScore: 40,
          leaderboardVisible: true,
        },
        admCookie
      );
      assert.equal(cfgRes.status, 200);

      const liveRes = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'start_now' }, admCookie);
      assert.equal(liveRes.status, 200);
      assert.equal(liveRes.data.restarted, false);
      assert.equal(liveRes.data.previousState, 'draft');
      assert.equal(liveRes.data.state, 'live');

      // Migration 016: Also verify start_now from 'ready' state on a disposable evt-r2s-* event
      const { error: rdyEvErr } = await admin.from('events').insert({
        id: readyEventId,
        title: `Standalone Ready ${runId}`,
        category: 'Hackathon',
        date: '2026-12-12',
        time: '10:00 AM',
        deadline: '2026-12-11',
        start_iso: '2026-12-12T10:00:00Z',
        venue_id: 'v-r2s',
        venue_name: 'Lab 1',
        status: 'live',
        student_fee: 100,
        outsider_fee: 200,
      });
      assert.equal(rdyEvErr, null, rdyEvErr?.message);

      const rdySetRes = await req('POST', '/api/round2/admin', { eventId: readyEventId, action: 'create_set', name: `ReadySet ${runId}` }, admCookie);
      assert.equal(rdySetRes.status, 201);
      const rdySetId = rdySetRes.data.set.id;
      createdSets.push(rdySetId);

      const rdyApprove = await req(
        'POST',
        '/api/round2/admin',
        { eventId: readyEventId, action: 'approve_questions', setId: rdySetId, mode: 'replace', questions: up.data.questions },
        admCookie
      );
      assert.equal(rdyApprove.status, 200);

      const rdyCfg = await req(
        'POST',
        '/api/round2/admin',
        { eventId: readyEventId, action: 'update_config', activeSetId: rdySetId, questionCount: 30, totalMarks: 120 },
        admCookie
      );
      assert.equal(rdyCfg.status, 200);

      const setReadyRes = await req('POST', '/api/round2/admin', { eventId: readyEventId, action: 'control', controlAction: 'set_ready' }, admCookie);
      assert.equal(setReadyRes.status, 200);
      assert.equal(setReadyRes.data.state, 'ready');

      const startFromReady = await req('POST', '/api/round2/admin', { eventId: readyEventId, action: 'control', controlAction: 'start_now' }, admCookie);
      assert.equal(startFromReady.status, 200);
      assert.equal(startFromReady.data.restarted, false);
      assert.equal(startFromReady.data.previousState, 'ready');
      assert.equal(startFromReady.data.state, 'live');

      // Migration 016: Reject start_now while 'live' and while 'paused'
      const startWhileLive = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'start_now' }, admCookie);
      assert.equal(startWhileLive.status, 409);
      assert.equal(startWhileLive.data.code, 'QUIZ_ALREADY_RUNNING');

      const pauseRes = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'pause' }, admCookie);
      assert.equal(pauseRes.status, 200);
      assert.equal(pauseRes.data.state, 'paused');

      const startWhilePaused = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'start_now' }, admCookie);
      assert.equal(startWhilePaused.status, 409);
      assert.equal(startWhilePaused.data.code, 'QUIZ_PAUSED');

      const resumeRes = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'resume' }, admCookie);
      assert.equal(resumeRes.status, 200);
      assert.equal(resumeRes.data.state, 'live');

      // 4. Immediate team self-registration & immediate login (no admin approval step)
      const regA = await req('POST', '/api/round2/auth/register', {
        eventId,
        teamName: `Live SelfReg ${runId}`,
        leaderName: 'Riya Lead',
        member2: 'Kabir Dev',
        member3: 'Ananya Ops',
        password: 'SelfRegPass#2026',
        confirmPassword: 'SelfRegPass#2026',
      });
      assert.equal(regA.status, 201, JSON.stringify(regA.data));
      assert.equal(regA.data.registration.approvalStatus, 'approved');
      assert.equal(regA.data.registration.membersCount, 3);
      const teamATicketId = regA.data.registration.ticketId;
      extraTicketIds.add(teamATicketId);

      const regB = await req('POST', '/api/round2/auth/register', {
        eventId,
        teamName: `Live Disposable ${runId}`,
        leaderName: 'Fake Lead',
        member2: 'Fake Two',
        password: 'DispPass#2026',
        confirmPassword: 'DispPass#2026',
      });
      assert.equal(regB.status, 201, JSON.stringify(regB.data));
      assert.equal(regB.data.registration.approvalStatus, 'approved');
      const teamBTicketId = regB.data.registration.ticketId;
      extraTicketIds.add(teamBTicketId);

      const { data: credRowsForCleanup } = await admin
        .from('quiz_team_credentials')
        .select('leader_user_id')
        .eq('event_id', eventId);
      for (const c of credRowsForCleanup || []) {
        if (c.leader_user_id) extraUserIds.add(c.leader_user_id);
      }

      const loginA = await req('POST', '/api/round2/auth/team-login', {
        eventId,
        teamName: `  LIVE selfreg ${runId}  `,
        password: 'SelfRegPass#2026',
      });
      assert.equal(loginA.status, 200, JSON.stringify(loginA.data));
      const teamACookie = loginA.cookies[0].split(';')[0];

      const loginB = await req('POST', '/api/round2/auth/team-login', {
        eventId,
        teamName: `Live Disposable ${runId}`,
        password: 'DispPass#2026',
      });
      assert.equal(loginB.status, 200, JSON.stringify(loginB.data));
      const teamBCookie = loginB.cookies[0].split(';')[0];

      // 5. Admin Registered Teams and participant counts
      const listBefore = await req('GET', `/api/round2/credentials?eventId=${encodeURIComponent(eventId)}`, undefined, admCookie);
      assert.equal(listBefore.status, 200);
      assert.equal(listBefore.data.summary.totalRegistered, 3);
      assert.equal(listBefore.data.summary.totalParticipantsCount, 7); // PreReg(2) + TeamA(3) + TeamB(2)
      for (const row of listBefore.data.teams) {
        assert.equal('password_hash' in row, false);
        assert.equal('password' in row, false);
      }

      // 6 & 8. Safe deletion of unattempted team, revoked session, and safe team-name reuse
      const delB = await req(
        'POST',
        '/api/round2/credentials',
        { eventId, action: 'delete_team', ticketId: teamBTicketId },
        admCookie
      );
      assert.equal(delB.status, 200, JSON.stringify(delB.data));
      assert.equal(delB.data.deletedTicketId, teamBTicketId);
      assert.equal(delB.data.fullCleanup, true);

      // Existing Team B session must be rejected (revoked) and Team B cannot log back in
      const revokedState = await req('GET', `/api/round2/state?eventId=${encodeURIComponent(eventId)}`, undefined, teamBCookie);
      assert.equal(revokedState.status, 401);
      const deletedLogin = await req('POST', '/api/round2/auth/team-login', {
        eventId,
        teamName: `Live Disposable ${runId}`,
        password: 'DispPass#2026',
      });
      assert.equal(deletedLogin.status, 401);

      const listAfterDel = await req('GET', `/api/round2/credentials?eventId=${encodeURIComponent(eventId)}`, undefined, admCookie);
      assert.equal(listAfterDel.status, 200);
      assert.equal(listAfterDel.data.summary.totalRegistered, 2);
      assert.equal(listAfterDel.data.summary.totalParticipantsCount, 5); // PreReg(2) + TeamA(3)

      // Team name reuse after deletion succeeds safely (then clean up that reusable test account)
      const reuseReg = await req('POST', '/api/round2/auth/register', {
        eventId,
        teamName: `  LIVE   disposable ${runId} `,
        leaderName: 'Real Lead',
        member2: 'Real Two',
        password: 'ReusePass#2026',
        confirmPassword: 'ReusePass#2026',
      });
      assert.equal(reuseReg.status, 201, JSON.stringify(reuseReg.data));
      if (reuseReg.data?.registration?.ticketId) extraTicketIds.add(reuseReg.data.registration.ticketId);
      const { data: reuseCredRow } = await admin
        .from('quiz_team_credentials')
        .select('leader_user_id')
        .eq('ticket_id', reuseReg.data.registration.ticketId)
        .maybeSingle();
      if (reuseCredRow?.leader_user_id) extraUserIds.add(reuseCredRow.leader_user_id);

      const delReuse = await req(
        'POST',
        '/api/round2/credentials',
        { eventId, action: 'delete_team', ticketId: reuseReg.data.registration.ticketId },
        admCookie
      );
      assert.equal(delReuse.status, 200);

      // 7 & 9. Concurrent single-attempt start + 409 delete block + autosave + submit + 50-mark conversion
      const concurrentStarts = await Promise.all([
        req('POST', '/api/round2/start', { eventId }, teamACookie),
        req('POST', '/api/round2/start', { eventId }, teamACookie),
        req('POST', '/api/round2/start', { eventId }, teamACookie),
      ]);
      const attemptIds = new Set(concurrentStarts.map((r) => r.data?.attempt?.id));
      assert.equal(attemptIds.size, 1);
      for (const r of concurrentStarts) {
        assert.equal(r.status, 200);
        assert.equal(r.data.questions.length, 30);
      }
      const attemptId = concurrentStarts[0].data.attempt.id;

      const { data: attemptRows } = await admin
        .from('quiz_attempts')
        .select('id')
        .eq('event_id', eventId)
        .eq('ticket_id', teamATicketId);
      assert.equal((attemptRows || []).length, 1);

      // Deleting a team with an existing in-progress attempt MUST return HTTP 409
      const delInProgress = await req(
        'POST',
        '/api/round2/credentials',
        { eventId, action: 'delete_team', ticketId: teamATicketId },
        admCookie
      );
      assert.equal(delInProgress.status, 409, JSON.stringify(delInProgress.data));
      assert.equal(delInProgress.data.code, 'TEAM_HAS_ATTEMPTS');

      // Autosave 10 correct ('A') and 3 wrong ('B') -> raw 37/120 -> 15.42/50
      const qs = concurrentStarts[0].data.questions;
      const answers = {};
      for (let i = 0; i < 10; i++) answers[qs[i].id] = 'A';
      for (let i = 10; i < 13; i++) answers[qs[i].id] = 'B';

      const saveRes = await req(
        'POST',
        '/api/round2/save',
        { eventId, attemptId, answers, skippedQuestions: [], markedForReview: [], saveSeq: 1 },
        teamACookie
      );
      assert.equal(saveRes.status, 200);

      // Logout + re-login resumes exact same attempt & saved answers
      await req('POST', '/api/round2/auth/session', { action: 'logout', scope: 'team' }, teamACookie);
      const reLoginA = await req('POST', '/api/round2/auth/team-login', {
        eventId,
        teamName: `Live SelfReg ${runId}`,
        password: 'SelfRegPass#2026',
      });
      assert.equal(reLoginA.status, 200);
      const teamACookie2 = reLoginA.cookies[0].split(';')[0];

      const resumedState = await req('GET', `/api/round2/state?eventId=${encodeURIComponent(eventId)}`, undefined, teamACookie2);
      assert.equal(resumedState.status, 200);
      assert.equal(resumedState.data.attempt.id, attemptId);
      assert.equal(Object.keys(resumedState.data.attempt.answers).length, 13);

      // Final submission -> status submitted, raw score 37 preserved in DB, displayed score = 15.42 / 50
      const subRes = await req(
        'POST',
        '/api/round2/submit',
        { eventId, attemptId, answers },
        teamACookie2
      );
      assert.equal(subRes.status, 200, JSON.stringify(subRes.data));
      assert.equal(subRes.data.ok, true);
      assert.equal(subRes.data.status, 'submitted');
      assert.equal(subRes.data.alreadySubmitted, false);

      const { data: scoredRow } = await admin
        .from('quiz_attempts')
        .select('id, status, raw_score, round2_points')
        .eq('id', attemptId)
        .single();
      assert.equal(scoredRow.status, 'submitted');
      assert.equal(scoredRow.raw_score, 37);

      // Duplicate submission and post-submit start must reject with 409 and never create a second attempt
      const dupSub = await req('POST', '/api/round2/submit', { eventId, attemptId, answers: {} }, teamACookie2);
      assert.equal(dupSub.status, 409);
      assert.equal(dupSub.data.code, 'ALREADY_SUBMITTED');

      const postStart = await req('POST', '/api/round2/start', { eventId }, teamACookie2);
      assert.equal(postStart.status, 409);
      assert.equal(postStart.data.code, 'ALREADY_SUBMITTED');

      const { data: postAttemptRows } = await admin
        .from('quiz_attempts')
        .select('id')
        .eq('event_id', eventId)
        .eq('ticket_id', teamATicketId);
      assert.equal((postAttemptRows || []).length, 1);

      // Deleting a team with a submitted attempt MUST also return HTTP 409
      const delSubmitted = await req(
        'POST',
        '/api/round2/credentials',
        { eventId, action: 'delete_team', ticketId: teamATicketId },
        admCookie
      );
      assert.equal(delSubmitted.status, 409);
      assert.equal(delSubmitted.data.code, 'TEAM_HAS_ATTEMPTS');

      // Leaderboard reflects converted /50 score and preserved raw score
      const lbRes = await req('GET', `/api/round2/leaderboard?eventId=${encodeURIComponent(eventId)}`);
      assert.equal(lbRes.status, 200);
      assert.equal(lbRes.data.published, true);
      assert.equal(lbRes.data.scoreScale.maxRawScore, 120);
      assert.equal(lbRes.data.scoreScale.maxDisplayedScore, 50);
      assert.equal(lbRes.data.rows.length, 1);
      assert.equal(lbRes.data.rows[0].round2RawScore, 37);
      assert.equal(lbRes.data.rows[0].round2Points, 15.42);
      assert.equal(lbRes.data.rows[0].round2ScoreOutOf50, 15.42);

      const adminView = await req('GET', `/api/round2/admin?eventId=${encodeURIComponent(eventId)}`, undefined, admCookie);
      assert.equal(adminView.status, 200);
      assert.equal(adminView.data.registrationSummary.totalRegistered, 2);
      assert.equal(adminView.data.registrationSummary.totalParticipantsCount, 5);

      // 10. Migration 016: Restart lifecycle, unfinished-attempt guard, Team A lock, and Team B Run 2
      const regC = await req('POST', '/api/round2/auth/register', {
        eventId,
        teamName: `Live Unfinished ${runId}`,
        leaderName: 'TeamC Lead',
        member2: 'TeamC Two',
        password: 'TeamCPass#2026',
        confirmPassword: 'TeamCPass#2026',
      });
      assert.equal(regC.status, 201, JSON.stringify(regC.data));
      const teamCTicketId = regC.data.registration.ticketId;
      extraTicketIds.add(teamCTicketId);

      const { data: teamCCred } = await admin
        .from('quiz_team_credentials')
        .select('leader_user_id')
        .eq('ticket_id', teamCTicketId)
        .maybeSingle();
      if (teamCCred?.leader_user_id) extraUserIds.add(teamCCred.leader_user_id);

      const loginC = await req('POST', '/api/round2/auth/team-login', {
        eventId,
        teamName: `Live Unfinished ${runId}`,
        password: 'TeamCPass#2026',
      });
      assert.equal(loginC.status, 200);
      const teamCCookie = loginC.cookies[0].split(';')[0];

      // Genuine in_progress attempt created through the API during Run 1
      const startC = await req('POST', '/api/round2/start', { eventId }, teamCCookie);
      assert.equal(startC.status, 200);
      assert.equal(startC.data.attempt.status, 'in_progress');
      const teamCAttemptId = startC.data.attempt.id;

      // Guard-only test setup: temporarily mark ONLY this disposable evt-r2s-* quiz_config 'ended'
      // to verify UNFINISHED_ATTEMPTS_EXIST while Team C's genuine attempt is still in_progress.
      const { error: guardPrepErr } = await admin
        .from('quiz_config')
        .update({ state: 'ended' })
        .eq('event_id', eventId);
      assert.equal(guardPrepErr, null, guardPrepErr?.message);
      try {
        const blockedRestart = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'start_now' }, admCookie);
        assert.equal(blockedRestart.status, 409, JSON.stringify(blockedRestart.data));
        assert.equal(blockedRestart.data.code, 'UNFINISHED_ATTEMPTS_EXIST');
        assert.equal(blockedRestart.data.unfinishedCount, 1);
      } finally {
        const { error: guardRestoreErr } = await admin
          .from('quiz_config')
          .update({ state: 'live' })
          .eq('event_id', eventId);
        assert.equal(guardRestoreErr, null, guardRestoreErr?.message);
      }

      // End Run 1 -> Team C is auto-submitted
      const endRun1 = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'end_quiz' }, admCookie);
      assert.equal(endRun1.status, 200, JSON.stringify(endRun1.data));
      assert.equal(endRun1.data.state, 'ended');
      assert.equal(endRun1.data.autoSubmittedCount, 1);

      const { data: teamCAfterEnd } = await admin
        .from('quiz_attempts')
        .select('id, status')
        .eq('id', teamCAttemptId)
        .single();
      assert.equal(teamCAfterEnd.status, 'auto_submitted');

      // Restart from 'ended' -> Run 2 with fresh global timer and reset lifecycle fields
      const restartRun2 = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'start_now' }, admCookie);
      assert.equal(restartRun2.status, 200, JSON.stringify(restartRun2.data));
      assert.equal(restartRun2.data.restarted, true);
      assert.equal(restartRun2.data.previousState, 'ended');
      assert.equal(restartRun2.data.state, 'live');
      assert.ok(new Date(restartRun2.data.endsAt).getTime() > new Date(restartRun2.data.startedAt).getTime());

      const { data: cfgAfterRestart } = await admin
        .from('quiz_config')
        .select('state, started_at, ends_at, ended_at, paused_at, extra_minutes, extended_seconds, total_paused_seconds')
        .eq('event_id', eventId)
        .single();
      assert.equal(cfgAfterRestart.state, 'live');
      assert.equal(cfgAfterRestart.ended_at, null);
      assert.equal(cfgAfterRestart.paused_at, null);
      assert.equal(cfgAfterRestart.extra_minutes, 0);
      assert.equal(cfgAfterRestart.extended_seconds, 0);
      assert.equal(cfgAfterRestart.total_paused_seconds, 0);

      // Team A's Run 1 attempt, answers, and score remain unchanged and Team A cannot create another attempt
      const { data: teamAAttemptsRun2 } = await admin
        .from('quiz_attempts')
        .select('id, status, answers, raw_score, round2_points')
        .eq('event_id', eventId)
        .eq('ticket_id', teamATicketId);
      assert.equal((teamAAttemptsRun2 || []).length, 1);
      assert.equal(teamAAttemptsRun2[0].id, attemptId);
      assert.equal(teamAAttemptsRun2[0].status, 'submitted');
      assert.equal(teamAAttemptsRun2[0].raw_score, 37);
      assert.equal(Number(teamAAttemptsRun2[0].round2_points), 15.42);
      assert.equal(Object.keys(teamAAttemptsRun2[0].answers || {}).length, 13);

      const teamARestartBlocked = await req('POST', '/api/round2/start', { eventId }, teamACookie2);
      assert.equal(teamARestartBlocked.status, 409);
      assert.equal(teamARestartBlocked.data.code, 'ALREADY_SUBMITTED');

      // Team B (verified, never attempted) participates in Run 2
      const regRun2B = await req('POST', '/api/round2/auth/register', {
        eventId,
        teamName: `Live Run2 ${runId}`,
        leaderName: 'TeamB Lead',
        member2: 'TeamB Two',
        password: 'TeamBPass#2026',
        confirmPassword: 'TeamBPass#2026',
      });
      assert.equal(regRun2B.status, 201, JSON.stringify(regRun2B.data));
      if (regRun2B.data?.registration?.ticketId) extraTicketIds.add(regRun2B.data.registration.ticketId);
      const { data: teamBCred } = await admin
        .from('quiz_team_credentials')
        .select('leader_user_id')
        .eq('ticket_id', regRun2B.data.registration.ticketId)
        .maybeSingle();
      if (teamBCred?.leader_user_id) extraUserIds.add(teamBCred.leader_user_id);

      const loginRun2B = await req('POST', '/api/round2/auth/team-login', {
        eventId,
        teamName: `Live Run2 ${runId}`,
        password: 'TeamBPass#2026',
      });
      assert.equal(loginRun2B.status, 200);
      const teamRun2BCookie = loginRun2B.cookies[0].split(';')[0];

      const startB = await req('POST', '/api/round2/start', { eventId }, teamRun2BCookie);
      assert.equal(startB.status, 200, JSON.stringify(startB.data));
      assert.equal(startB.data.attempt.status, 'in_progress');
      assert.equal(startB.data.questions.length, 30);

      const answersB = {};
      for (let i = 0; i < 5; i++) answersB[startB.data.questions[i].id] = 'A';
      const subB = await req(
        'POST',
        '/api/round2/submit',
        { eventId, attemptId: startB.data.attempt.id, answers: answersB },
        teamRun2BCookie
      );
      assert.equal(subB.status, 200, JSON.stringify(subB.data));
      assert.equal(subB.data.status, 'submitted');

      // Leaderboard contains preserved Team A (37 -> 15.42) and Team B (20 -> 8.33)
      const lbRun2 = await req('GET', `/api/round2/leaderboard?eventId=${encodeURIComponent(eventId)}`);
      assert.equal(lbRun2.status, 200);
      const rowA = lbRun2.data.rows.find((r) => r.ticketId === teamATicketId);
      const rowB = lbRun2.data.rows.find((r) => r.ticketId === regRun2B.data.registration.ticketId);
      assert.ok(rowA, 'Team A preserved on leaderboard');
      assert.equal(rowA.round2RawScore, 37);
      assert.equal(rowA.round2Points, 15.42);
      assert.ok(rowB, 'Team B present on leaderboard');
      assert.equal(rowB.round2RawScore, 20);
      assert.equal(rowB.round2Points, 8.33);

      // End Run 2
      const endRun2 = await req('POST', '/api/round2/admin', { eventId, action: 'control', controlAction: 'end_quiz' }, admCookie);
      assert.equal(endRun2.status, 200);
      assert.equal(endRun2.data.state, 'ended');
      assert.equal(endRun2.data.autoSubmittedCount, 0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      if (uploadedPaths.length > 0) await admin.storage.from('quiz-uploads').remove(uploadedPaths);
      const { data: attRows } = await admin.from('quiz_attempts').select('id').eq('event_id', eventId);
      const attIds = (attRows || []).map((a) => a.id);
      if (attIds.length > 0) await admin.from('quiz_attempt_events').delete().in('attempt_id', attIds);
      await admin.from('quiz_attempt_events').delete().eq('ticket_id', tktId);
      await admin.from('quiz_attempts').delete().eq('event_id', eventId);
      await admin.from('quiz_batch_assignments').delete().eq('event_id', eventId);
      await admin.from('quiz_team_credentials').delete().eq('event_id', eventId);
      await admin.from('quiz_admin_logs').delete().eq('event_id', eventId);
      await admin.from('quiz_imports').delete().eq('event_id', eventId);
      await admin.from('quiz_config').delete().eq('event_id', eventId);
      if (createdSets.length > 0) await admin.from('quiz_questions').delete().in('set_id', createdSets);
      await admin.from('quiz_sets').delete().eq('event_id', eventId);
      await admin.from('payments').delete().eq('event_id', eventId);
      await admin.from('tickets').delete().eq('event_id', eventId);
      await admin.from('events').delete().eq('id', eventId);
      await admin.from('quiz_admin_logs').delete().eq('event_id', readyEventId);
      await admin.from('quiz_config').delete().eq('event_id', readyEventId);
      await admin.from('quiz_sets').delete().eq('event_id', readyEventId);
      await admin.from('events').delete().eq('id', readyEventId);
      const uidList = [...extraUserIds];
      if (uidList.length > 0) await admin.from('users').delete().in('id', uidList);

      // Delete only quiz_rate_limits rows uniquely attributable to this test run
      // (excludes shared IP-only keys like r2-alog-ip:<ip>).
      const rateLimitKeys = [
        `r2-alog:adm-${runId}@disposable.test`,
        `admin-creds-read:${admId}`,
        `admin-creds-write:${admId}`,
        `lb-admin:${admId}`,
        `upload:${admId}`,
        `admin-read:${admId}`,
        `admin-write:${admId}`,
        ...[...extraTicketIds].flatMap((tid) => [
          `state:${tid}`,
          `start:${tid}`,
          `save:${tid}`,
          `submit:${tid}`,
        ]),
      ];
      const rateLimitOrFilter = [eventId, readyEventId]
        .flatMap((eid) => [
          `rate_key.like.r2-treg-ip:${eid}:%`,
          `rate_key.like.r2-treg-team:${eid}:%`,
          `rate_key.like.r2-tlog:${eid}:%`,
          `rate_key.like.r2-tlog-ip:${eid}:%`,
        ])
        .join(',');
      if (rateLimitKeys.length > 0) {
        await admin.from('quiz_rate_limits').delete().in('rate_key', rateLimitKeys);
      }
      await admin.from('quiz_rate_limits').delete().or(rateLimitOrFilter);

      // 11. Verify zero disposable records remain for this test run
      for (const tbl of ['quiz_attempts', 'quiz_batch_assignments', 'quiz_team_credentials', 'quiz_admin_logs', 'quiz_imports', 'quiz_config', 'quiz_sets', 'payments', 'tickets']) {
        const { count } = await admin.from(tbl).select('*', { count: 'exact', head: true }).eq('event_id', eventId);
        assert.equal(count, 0, `Cleanup check failed: leftover rows in ${tbl}`);
      }
      for (const tbl of ['quiz_admin_logs', 'quiz_config', 'quiz_sets']) {
        const { count } = await admin.from(tbl).select('*', { count: 'exact', head: true }).eq('event_id', readyEventId);
        assert.equal(count, 0, `Cleanup check failed: leftover rows in ${tbl} for readyEventId`);
      }
      const { count: evCount } = await admin.from('events').select('*', { count: 'exact', head: true }).in('id', [eventId, readyEventId]);
      assert.equal(evCount, 0, 'Cleanup check failed: leftover event');
      if (uidList.length > 0) {
        const { count: usrCount } = await admin.from('users').select('*', { count: 'exact', head: true }).in('id', uidList);
        assert.equal(usrCount, 0, 'Cleanup check failed: leftover users');
      }
      if (createdSets.length > 0) {
        const { count: qCount, error: qErr } = await admin
          .from('quiz_questions')
          .select('*', { count: 'exact', head: true })
          .in('set_id', createdSets);
        assert.equal(qErr, null, qErr?.message);
        assert.equal(qCount, 0, 'Cleanup check failed: leftover rows in quiz_questions');
      }
      if (attIds.length > 0) {
        const { count: evByAttCount, error: evByAttErr } = await admin
          .from('quiz_attempt_events')
          .select('*', { count: 'exact', head: true })
          .in('attempt_id', attIds);
        assert.equal(evByAttErr, null, evByAttErr?.message);
        assert.equal(evByAttCount, 0, 'Cleanup check failed: leftover rows in quiz_attempt_events for attIds');
      }
      const { count: evByTktCount, error: evByTktErr } = await admin
        .from('quiz_attempt_events')
        .select('*', { count: 'exact', head: true })
        .eq('ticket_id', tktId);
      assert.equal(evByTktErr, null, evByTktErr?.message);
      assert.equal(evByTktCount, 0, 'Cleanup check failed: leftover rows in quiz_attempt_events for tktId');
      for (const storagePath of uploadedPaths) {
        const { data: stillExists } = await admin.storage.from('quiz-uploads').exists(storagePath);
        assert.equal(stillExists, false, `Cleanup check failed: leftover storage object ${storagePath}`);
      }
      if (rateLimitKeys.length > 0) {
        const { count: rlExactCount, error: rlExactErr } = await admin
          .from('quiz_rate_limits')
          .select('*', { count: 'exact', head: true })
          .in('rate_key', rateLimitKeys);
        assert.equal(rlExactErr, null, rlExactErr?.message);
        assert.equal(rlExactCount, 0, 'Cleanup check failed: leftover quiz_rate_limits for test keys');
      }
      const { count: rlEventCount, error: rlEventErr } = await admin
        .from('quiz_rate_limits')
        .select('*', { count: 'exact', head: true })
        .or(rateLimitOrFilter);
      assert.equal(rlEventErr, null, rlEventErr?.message);
      assert.equal(rlEventCount, 0, 'Cleanup check failed: leftover event-scoped quiz_rate_limits');
    }
  }
);
