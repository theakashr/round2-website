import http from 'node:http';
import crypto from 'node:crypto';
import { hashPassword } from '../api/round2/_lib/auth.mjs';
import { convertRawTo50, resolveMaxRawMarks } from '../api/round2/_lib/scoring.mjs';

const DISPLAY_LETTERS = ['A', 'B', 'C', 'D'];

function assertValidOptionOrder(att, qId) {
  const order = att?.option_orders?.[qId];
  if (
    !Array.isArray(order) ||
    order.length !== 4 ||
    !DISPLAY_LETTERS.every((l) => order.includes(l))
  ) {
    throw new Error(`Invalid or missing option_orders mapping for attempt ${att?.id} question ${qId}`);
  }
  return order;
}

function mapDisplayedOptionToOriginal(att, qId, displayedKey) {
  const order = assertValidOptionOrder(att, qId);
  const idx = DISPLAY_LETTERS.indexOf(String(displayedKey || '').trim().toUpperCase());
  return idx >= 0 ? String(order[idx] || '').trim().toUpperCase() : '';
}

export function getDisplayedKeyForOriginal(db, attemptId, qId, originalLetter = 'A') {
  const att = db.quiz_attempts.find((a) => a.id === attemptId);
  const order = Array.isArray(att?.option_orders?.[qId]) && att.option_orders[qId].length === 4
    ? att.option_orders[qId]
    : DISPLAY_LETTERS;
  const idx = order.indexOf(String(originalLetter || '').trim().toUpperCase());
  return idx >= 0 ? DISPLAY_LETTERS[idx] : originalLetter;
}

function buildTeamQuestions(att, qMap, cfg) {
  return att.question_order
    .map((qId, idx) => {
      const q = qMap.get(qId);
      if (!q) return null;
      const optOrder = assertValidOptionOrder(att, qId);
      const textByOrig = {
        A: q.option_a,
        B: q.option_b,
        C: q.option_c,
        D: q.option_d,
      };
      return {
        id: q.id,
        displayIndex: idx + 1,
        questionText: q.question_text,
        codeBlock: q.code_block,
        marks: q.marks ?? cfg.marks_correct,
        difficulty: q.difficulty,
        options: DISPLAY_LETTERS.map((dispKey, pos) => ({
          key: dispKey,
          text: textByOrig[optOrder[pos]] ?? q.option_d,
        })),
      };
    })
    .filter(Boolean);
}

export function escapePdfText(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7e]/g, ' ');
}

export function buildPdfFromPages(pageLineGroups) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj('');
  const pagesId = addObj('');
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds = [];

  for (const lines of pageLineGroups) {
    const streamCommands = [
      'BT',
      '/F1 11 Tf',
      '14 TL',
      '50 760 Td',
      ...lines.flatMap((line, i) =>
        i === 0 ? [`(${escapePdfText(line)}) Tj`] : ['T*', `(${escapePdfText(line)}) Tj`]
      ),
      'ET',
    ].join('\n');
    const streamLen = Buffer.byteLength(streamCommands, 'latin1');
    const contentId = addObj(`<< /Length ${streamLen} >>\nstream\n${streamCommands}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

export function buildMcqPdfLines(count, { omitAnswerIdx = null, duplicateIdx = null } = {}) {
  const lines = [];
  for (let i = 1; i <= count; i++) {
    lines.push(
      i === duplicateIdx
        ? `Q${i}. Question number 1 about C systems?`
        : `Q${i}. Question number ${i} about C systems?`
    );
    lines.push(`A) Correct choice for Q${i}`);
    lines.push(`B) Second choice for Q${i}`);
    lines.push(`C) Third choice for Q${i}`);
    lines.push(`D) Fourth choice for Q${i}`);
    if (i !== omitAnswerIdx) lines.push('Answer: A');
    lines.push('');
  }
  return lines;
}

export function createStandaloneMockSupabase() {
  const eventId = 'evt-hackbiet';
  const db = {
    events: [
      { id: eventId, title: 'INCEPTA Round 2', status: 'live', student_fee: 100, outsider_fee: 200, created_at: '2026-12-01T00:00:00Z' },
    ],
    users: [
      {
        id: 'u-adm',
        name: 'Admin Commander',
        email: 'admin@biet.edu',
        role: 'superadmin',
        password_hash: hashPassword('AdminCmd#2026'),
        last_login_at: null,
      },
      {
        id: 'u-lead-1',
        name: 'Alpha Lead',
        email: 'alpha@biet.edu',
        role: 'student',
        password_hash: null,
        last_login_at: null,
      },
      {
        id: 'u-lead-2',
        name: 'Beta Lead',
        email: 'beta@biet.edu',
        role: 'student',
        password_hash: null,
        last_login_at: null,
      },
    ],
    tickets: [
      {
        id: 'tkt-1',
        code: 'INC-101',
        event_id: eventId,
        user_id: 'u-lead-1',
        user_name: 'Alpha Lead',
        user_email: 'alpha@biet.edu',
        team_name: 'Team Alpha',
        status: 'confirmed',
        visitor_type: 'student',
        members: ['Alpha Lead', 'Member 2'],
        created_at: '2026-12-01T10:00:00Z',
      },
      {
        id: 'tkt-2',
        code: 'INC-102',
        event_id: eventId,
        user_id: 'u-lead-2',
        user_name: 'Beta Lead',
        user_email: 'beta@biet.edu',
        team_name: 'Team Beta',
        status: 'confirmed',
        visitor_type: 'student',
        members: ['Beta Lead'],
        created_at: '2026-12-01T10:05:00Z',
      },
    ],
    payments: [
      { id: 'pay-1', ticket_id: 'tkt-1', event_id: eventId, status: 'approved' },
      { id: 'pay-2', ticket_id: 'tkt-2', event_id: eventId, status: 'approved' },
    ],
    quiz_team_credentials: [],
    quiz_config: [
      {
        event_id: eventId,
        state: 'draft',
        active_set_id: null,
        round3_round_id: 'r-hb-3',
        question_count: 30,
        total_marks: 120,
        duration_minutes: 30,
        scheduled_duration_seconds: 1800,
        marks_correct: 4,
        marks_wrong: 1,
        marks_unanswered: 0,
        min_score: 0,
        grace_seconds: 15,
        shuffle_questions: false,
        shuffle_options: false,
        scheduled_start_at: null,
        started_at: null,
        ends_at: null,
        paused_at: null,
        total_paused_seconds: 0,
        extra_minutes: 0,
        extended_seconds: 0,
        ended_at: null,
        batch_enabled: false,
        active_batch: 1,
        batch_size: 25,
        leaderboard_visible: false,
        updated_by: 'system',
        updated_at: '2026-12-04T09:00:00Z',
      },
    ],
    quiz_sets: [],
    quiz_questions: [],
    quiz_imports: [],
    quiz_attempts: [],
    quiz_attempt_events: [],
    quiz_batch_assignments: [],
    quiz_admin_logs: [],
    submissions: [],
  };

  const storageFiles = new Map();
  const rateLimits = new Map();

  function applyFilters(rows, searchParams) {
    let out = rows.slice();
    for (const [k, v] of searchParams.entries()) {
      if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
      if (v.startsWith('eq.')) out = out.filter((r) => String(r[k]) === v.slice(3));
      else if (v.startsWith('gte.')) out = out.filter((r) => String(r[k] ?? '') >= v.slice(4));
      else if (v.startsWith('in.(') && v.endsWith(')')) {
        const set = new Set(v.slice(4, -1).split(',').map((s) => s.trim()));
        out = out.filter((r) => set.has(String(r[k])));
      } else if (v === 'is.null') out = out.filter((r) => r[k] === null || r[k] === undefined);
    }
    const order = searchParams.get('order');
    if (order) {
      const [col, dir] = order.split('.');
      const desc = dir === 'desc';
      out.sort((a, b) => ((a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (desc ? -1 : 1)));
    }
    const limit = Number(searchParams.get('limit'));
    if (limit > 0) out = out.slice(0, limit);
    return out;
  }

  function scoreAttempt(att, finalStatus) {
    const cfg = db.quiz_config[0];
    const qMap = new Map(db.quiz_questions.filter((q) => q.set_id === att.set_id).map((q) => [q.id, q]));
    let correct = 0;
    let wrong = 0;
    let unanswered = 0;
    let raw = 0;
    for (const qId of att.question_order) {
      const q = qMap.get(qId);
      const ans = att.answers?.[qId];
      if (!ans) unanswered += 1;
      else {
        const mappedAns = mapDisplayedOptionToOriginal(att, qId, ans);
        if (q && mappedAns === String(q.correct_answer || '').trim().toUpperCase()) {
          correct += 1;
          raw += Number(q.marks ?? cfg.marks_correct ?? 4);
        } else {
          wrong += 1;
          raw -= Number(cfg.marks_wrong ?? 0);
        }
      }
    }
    raw = Math.max(Number(cfg.min_score ?? 0), raw);
    const maxRaw = resolveMaxRawMarks({
      total_marks: cfg.total_marks,
      question_count: att.question_order.length || cfg.question_count,
      marks_correct: cfg.marks_correct ?? 4,
    });
    const r2Pts = convertRawTo50(raw, maxRaw);
    att.status = finalStatus;
    att.submitted_at = new Date().toISOString();
    att.correct_count = correct;
    att.wrong_count = wrong;
    att.unanswered_count = unanswered;
    att.raw_score = raw;
    att.round2_points = r2Pts;
    att.time_taken_seconds = Math.max(1, Math.round((Date.now() - Date.parse(att.started_at)) / 1000));
    return att;
  }

  function finalizeExpiredQuizIfNeeded(cfg) {
    if (!cfg || cfg.state !== 'live' || !cfg.ends_at) return;
    const graceMs = Math.max(0, Number(cfg.grace_seconds ?? 15)) * 1000;
    if (Date.now() <= Date.parse(cfg.ends_at) + graceMs) return;
    const nowIso = new Date().toISOString();
    cfg.state = 'ended';
    cfg.ended_at = nowIso;
    cfg.paused_at = null;
    cfg.updated_by = 'System Deadline Timer';
    cfg.updated_at = nowIso;
    let count = 0;
    for (const a of db.quiz_attempts.filter(
      (att) => att.event_id === cfg.event_id && att.status === 'in_progress' && !att.is_deleted
    )) {
      scoreAttempt(a, 'auto_submitted');
      db.quiz_attempt_events.push({
        id: `qev-${crypto.randomUUID()}`,
        attempt_id: a.id,
        ticket_id: a.ticket_id,
        event_type: 'auto_submit',
        metadata: {
          reason: 'central_deadline_expired',
          endsAt: cfg.ends_at,
          rawScore: a.raw_score,
          round2Points: a.round2_points,
        },
        created_at: nowIso,
      });
      count += 1;
    }
    db.quiz_admin_logs.push({
      id: `qadm-${crypto.randomUUID()}`,
      event_id: cfg.event_id,
      actor_name: 'System Deadline Timer',
      actor_role: 'system',
      action: 'system:auto_end',
      target_type: 'quiz_config',
      target_id: cfg.event_id,
      details: { endsAt: cfg.ends_at, endedAt: nowIso, autoSubmittedCount: count },
      created_at: nowIso,
    });
  }

  function formatAttemptPublic(att, cfg = null) {
    if (!att) return null;
    const showScore = Boolean(cfg?.leaderboard_visible) && ['submitted', 'auto_submitted'].includes(att.status);
    const effectiveDeadline = cfg?.ends_at || att.deadline_at;
    return {
      id: att.id,
      status: att.status,
      startedAt: att.started_at,
      deadlineAt: effectiveDeadline,
      remainingSeconds: Math.max(0, Math.round((Date.parse(effectiveDeadline) - Date.now()) / 1000)),
      lastSavedAt: att.last_saved_at,
      lastSaveSeq: att.last_save_seq,
      submittedAt: att.submitted_at,
      tabSwitchCount: att.tab_switch_count,
      fullscreenExitCount: att.fullscreen_exit_count,
      rawScore: showScore ? att.raw_score : null,
      round2Points: showScore ? att.round2_points : null,
      answers: att.answers,
      skippedQuestions: att.skipped_questions,
      markedForReview: att.marked_for_review,
    };
  }

  const readRaw = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

  const server = http.createServer(async (req, res) => {
    const rawBuf = await readRaw(req);
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathName = url.pathname;
    const isSingle = req.headers.accept?.includes('application/vnd.pgrst.object+json');
    const send = (status, data) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(data));
    };

    if (pathName.startsWith('/storage/v1/object/')) {
      const key = pathName.replace('/storage/v1/object/', '');
      if (req.method === 'POST' || req.method === 'PUT') {
        storageFiles.set(key, rawBuf);
        return send(200, { Key: key, Id: key });
      }
      if (req.method === 'GET') {
        const buf = storageFiles.get(key);
        if (!buf) return send(404, { error: 'Not found' });
        res.statusCode = 200;
        res.end(buf);
        return;
      }
    }

    const body = rawBuf.length > 0 && req.headers['content-type']?.includes('json') ? JSON.parse(rawBuf.toString('utf8')) : {};

    if (pathName.startsWith('/rest/v1/rpc/')) {
      const rpc = pathName.replace('/rest/v1/rpc/', '');
      const cfg = db.quiz_config[0];

      if (rpc === 'round2_check_rate_limit') {
        const nowMs = Date.now();
        const winSec = Math.max(1, Number(body.p_window_seconds) || 60);
        const winMs = winSec * 1000;
        let cur = rateLimits.get(body.p_key);
        if (!cur || nowMs - cur.windowStartMs >= winMs) {
          cur = { count: 1, windowStartMs: nowMs };
        } else {
          cur.count += 1;
        }
        rateLimits.set(body.p_key, cur);
        const elapsedSec = Math.max(0, Math.floor((nowMs - cur.windowStartMs) / 1000));
        const retryAfterSec = Math.max(1, winSec - elapsedSec);
        return send(200, [
          {
            allowed: cur.count <= body.p_max_requests,
            remaining: Math.max(0, body.p_max_requests - cur.count),
            retry_after_seconds: retryAfterSec,
          },
        ]);
      }

      if (rpc === 'round2_sync_scheduled_state') {
        finalizeExpiredQuizIfNeeded(cfg);
        return send(200, null);
      }

      if (rpc === 'round2_log_admin_action') {
        const id = `qadm-${db.quiz_admin_logs.length + 1}`;
        db.quiz_admin_logs.push({ id, ...body, created_at: new Date().toISOString() });
        return send(200, id);
      }

      if (rpc === 'round2_resolve_leader_ticket') {
        const t = db.tickets.find((tk) => tk.event_id === body.p_event_id && tk.user_id === body.p_user_id);
        if (!t) return send(200, { found: false, confirmed: false, payment_verified: false });
        const ev = db.events.find((e) => e.id === body.p_event_id);
        const fee = Number(t.visitor_type === 'outsider' ? ev?.outsider_fee || 0 : ev?.student_fee || 0);
        const hasApproved = db.payments.some((p) => p.ticket_id === t.id && p.status === 'approved');
        const hasUnapproved = db.payments.some(
          (p) => p.ticket_id === t.id && (p.status === 'pending' || p.status === 'rejected')
        );
        const paymentVerified = t.status === 'confirmed' && (fee <= 0 || hasApproved || !hasUnapproved);
        return send(200, {
          found: true,
          ticket_id: t.id,
          ticket_code: t.code,
          team_name: t.team_name,
          status: t.status,
          confirmed: t.status === 'confirmed',
          payment_verified: paymentVerified,
          batch_number: 1,
          members_count: (t.members || []).length,
        });
      }

      if (rpc === 'round2_get_combined_leaderboard') {
        finalizeExpiredQuizIfNeeded(cfg);
        if (!cfg.leaderboard_visible && !body.p_include_unpublished) {
          return send(200, { published: false, rows: [] });
        }
        const rows = db.tickets
          .map((t) => {
            const att = db.quiz_attempts.find(
              (a) => a.event_id === body.p_event_id && a.ticket_id === t.id && !a.is_deleted
            );
            if (!att || att.status === 'in_progress') return null;
            return {
              rank: 1,
              ticketId: t.id,
              teamCode: t.code,
              teamName: t.team_name,
              round2RawScore: att.raw_score ?? 0,
              round2Points: att.round2_points ?? 0,
              timeTakenSeconds: att.time_taken_seconds ?? null,
              round2Status: att.status,
            };
          })
          .filter(Boolean)
          .sort((a, b) => {
            if (b.round2Points !== a.round2Points) return b.round2Points - a.round2Points;
            if (b.round2RawScore !== a.round2RawScore) return b.round2RawScore - a.round2RawScore;
            return (a.timeTakenSeconds ?? Number.MAX_SAFE_INTEGER) - (b.timeTakenSeconds ?? Number.MAX_SAFE_INTEGER);
          });
        rows.forEach((r, idx) => (r.rank = idx + 1));
        return send(200, { published: Boolean(cfg.leaderboard_visible), rows });
      }

      if (rpc === 'round2_get_team_state') {
        finalizeExpiredQuizIfNeeded(cfg);
        const t = db.tickets.find((tk) => tk.event_id === body.p_event_id && tk.user_id === body.p_user_id);
        const pubSet =
          cfg.active_set_id
            ? db.quiz_sets.find((s) => s.id === cfg.active_set_id && s.status === 'approved') || null
            : null;
        const ev = db.events.find((e) => e.id === body.p_event_id);
        const fee = Number(t?.visitor_type === 'outsider' ? ev?.outsider_fee || 0 : ev?.student_fee || 0);
        const hasApproved = t ? db.payments.some((p) => p.ticket_id === t.id && p.status === 'approved') : false;
        const hasUnapproved = t
          ? db.payments.some((p) => p.ticket_id === t.id && (p.status === 'pending' || p.status === 'rejected'))
          : false;
        const confirmed = Boolean(t && t.status === 'confirmed');
        const paymentVerified = confirmed && (fee <= 0 || hasApproved || !hasUnapproved);
        const att =
          db.quiz_attempts.find(
            (a) => a.event_id === body.p_event_id && a.ticket_id === t?.id && !a.is_deleted
          ) || null;
        const qMap = new Map(db.quiz_questions.map((q) => [q.id, q]));
        const qs =
          body.p_include_questions && confirmed && paymentVerified && att && att.status === 'in_progress'
            ? buildTeamQuestions(att, qMap, cfg)
            : [];
        return send(200, {
          serverNow: new Date().toISOString(),
          config: {
            eventId: cfg.event_id,
            state: cfg.state,
            activeSetId: cfg.active_set_id,
            publishedPaperName: pubSet ? pubSet.name : null,
            publishedTotalQuestions: pubSet ? pubSet.total_questions : null,
            publishedTotalMarks: pubSet ? pubSet.total_marks : null,
            questionCount: cfg.question_count,
            totalMarks: cfg.total_marks,
            durationMinutes: cfg.duration_minutes,
            scheduledDurationSeconds: cfg.scheduled_duration_seconds ?? cfg.duration_minutes * 60,
            marksCorrect: cfg.marks_correct,
            marksWrong: cfg.marks_wrong,
            marksUnanswered: cfg.marks_unanswered,
            minScore: cfg.min_score,
            graceSeconds: cfg.grace_seconds,
            scheduledStartAt: null,
            startedAt: cfg.started_at,
            endsAt: cfg.ends_at,
            pausedAt: cfg.paused_at,
            extraMinutes: cfg.extra_minutes,
            extendedSeconds: cfg.extended_seconds ?? cfg.extra_minutes * 60,
            endedAt: cfg.ended_at,
            batchEnabled: cfg.batch_enabled,
            activeBatch: cfg.active_batch,
            batchSize: cfg.batch_size,
            leaderboardVisible: cfg.leaderboard_visible,
          },
          ticket: t
            ? {
                found: true,
                ticket_id: t.id,
                ticket_code: t.code,
                team_name: t.team_name,
                status: t.status,
                confirmed,
                payment_verified: paymentVerified,
                batch_number: 1,
                members_count: (t.members || []).length,
              }
            : { found: false, confirmed: false, payment_verified: false },
          attempt: formatAttemptPublic(att, cfg),
          questions: qs,
        });
      }

      if (rpc === 'round2_start_attempt') {
        finalizeExpiredQuizIfNeeded(cfg);
        const t = db.tickets.find((tk) => tk.event_id === body.p_event_id && tk.user_id === body.p_user_id);
        if (!t) return send(200, { ok: false, code: 'NO_TICKET', error: 'Ticket not found.' });
        const ev = db.events.find((e) => e.id === body.p_event_id);
        const fee = Number(t.visitor_type === 'outsider' ? ev?.outsider_fee || 0 : ev?.student_fee || 0);
        const hasApproved = db.payments.some((p) => p.ticket_id === t.id && p.status === 'approved');
        const hasUnapproved = db.payments.some(
          (p) => p.ticket_id === t.id && (p.status === 'pending' || p.status === 'rejected')
        );
        if (t.status !== 'confirmed' || !(fee <= 0 || hasApproved || !hasUnapproved)) {
          return send(200, {
            ok: false,
            code: 'PAYMENT_UNVERIFIED',
            error: 'Registration approval required before starting quiz.',
          });
        }
        let att = db.quiz_attempts.find(
          (a) => a.event_id === body.p_event_id && a.ticket_id === t.id
        );
        const graceMs = Math.max(0, Number(cfg.grace_seconds ?? 15)) * 1000;
        if (att) {
          if (att.status !== 'in_progress' || att.is_deleted) {
            return send(200, {
              ok: false,
              code: 'ALREADY_SUBMITTED',
              status: att.status,
              submittedAt: att.submitted_at,
              error: 'Your team has already completed Round 2. Only one attempt is allowed per team.',
            });
          }
          const isExpired =
            cfg.state === 'ended' ||
            (cfg.state !== 'paused' && Date.now() > Date.parse(att.deadline_at) + graceMs);
          if (isExpired) {
            scoreAttempt(att, 'auto_submitted');
            db.quiz_attempt_events.push({
              id: `qev-${crypto.randomUUID()}`,
              attempt_id: att.id,
              ticket_id: att.ticket_id,
              event_type: 'auto_submit',
              metadata: { reason: 'attempt_expired_locked' },
            });
            return send(200, {
              ok: false,
              code: 'ATTEMPT_EXPIRED',
              status: att.status,
              submittedAt: att.submitted_at,
              error: "Your team's official attempt has expired and saved answers were locked. Only one attempt is allowed per team.",
            });
          }
          if (cfg.state !== 'live') {
            return send(200, {
              ok: false,
              code: 'QUIZ_NOT_LIVE',
              state: cfg.state,
              error: 'Quiz is currently paused or inactive.',
            });
          }
        }
        if (cfg.state !== 'live' && !att) {
          return send(200, { ok: false, code: 'QUIZ_NOT_LIVE', state: cfg.state, error: 'Quiz has not been started by admin.' });
        }
        let resumed = true;
        if (!att) {
          const activeSet = db.quiz_sets.find((s) => s.id === cfg.active_set_id && s.event_id === body.p_event_id);
          if (!activeSet || activeSet.status !== 'approved') {
            return send(200, { ok: false, code: 'SET_NOT_APPROVED', error: 'Active question set is not approved yet.' });
          }
          resumed = false;
          const setQs = db.quiz_questions
            .filter((q) => q.set_id === cfg.active_set_id)
            .sort((a, b) => a.question_number - b.question_number)
            .slice(0, cfg.question_count);
          const nowMs = Date.now();
          const allowed =
            (cfg.scheduled_duration_seconds ?? cfg.duration_minutes * 60) +
            (cfg.extended_seconds ?? cfg.extra_minutes * 60);
          const sharedDeadlineIso =
            cfg.ends_at ||
            new Date((cfg.started_at ? Date.parse(cfg.started_at) : nowMs) + allowed * 1000).toISOString();
          if (nowMs > Date.parse(sharedDeadlineIso) + graceMs) {
            return send(200, { ok: false, code: 'QUIZ_ENDED', state: 'ended', error: 'Quiz window expired.' });
          }
          const orderedQuestionIds = setQs.map((q) => q.id);
          const optionOrders = {};
          for (const qId of orderedQuestionIds) {
            optionOrders[qId] = [...DISPLAY_LETTERS];
          }
          att = {
            id: `att-${db.quiz_attempts.length + 1}`,
            event_id: body.p_event_id,
            set_id: cfg.active_set_id,
            ticket_id: t.id,
            user_id: t.user_id,
            team_name: t.team_name,
            batch_number: 1,
            question_order: orderedQuestionIds,
            option_orders: optionOrders,
            answers: {},
            skipped_questions: [],
            marked_for_review: [],
            status: 'in_progress',
            started_at: new Date(nowMs).toISOString(),
            deadline_at: sharedDeadlineIso,
            allowed_seconds: allowed,
            paused_seconds: 0,
            last_saved_at: new Date(nowMs).toISOString(),
            last_save_seq: 0,
            submitted_at: null,
            tab_switch_count: 0,
            fullscreen_exit_count: 0,
            raw_score: null,
            round2_points: null,
            is_deleted: false,
          };
          db.quiz_attempts.push(att);
        }
        const qMap = new Map(db.quiz_questions.map((q) => [q.id, q]));
        const qs = buildTeamQuestions(att, qMap, cfg);
        return send(200, {
          ok: true,
          resumed,
          serverNow: new Date().toISOString(),
          attempt: formatAttemptPublic(att, cfg),
          questions: qs,
        });
      }

      if (rpc === 'round2_save_progress') {
        finalizeExpiredQuizIfNeeded(cfg);
        const att = db.quiz_attempts.find((a) => a.id === body.p_attempt_id && !a.is_deleted);
        const tk = att ? db.tickets.find((x) => x.event_id === att.event_id && x.user_id === body.p_user_id) : null;
        if (!att || !tk || att.ticket_id !== tk.id) {
          return send(200, { ok: false, code: 'FORBIDDEN', error: 'Attempt does not belong to this team.' });
        }
        if (cfg.state === 'ended') return send(200, { ok: false, code: 'QUIZ_ENDED', state: 'ended', error: 'Quiz has already ended.' });
        if (att.status !== 'in_progress') return send(200, { ok: false, code: 'ALREADY_SUBMITTED', error: 'Already submitted.' });
        if (cfg.state === 'paused') return send(200, { ok: false, code: 'QUIZ_PAUSED', error: 'Quiz is paused.' });
        if (cfg.state !== 'live') return send(200, { ok: false, code: 'QUIZ_NOT_LIVE', state: cfg.state, error: 'Quiz is not currently running.' });
        const graceMs = Math.max(0, Number(cfg.grace_seconds ?? 15)) * 1000;
        const effectiveDeadlineMs = cfg.ends_at ? Math.min(Date.parse(att.deadline_at), Date.parse(cfg.ends_at)) : Date.parse(att.deadline_at);
        if (Date.now() > effectiveDeadlineMs + graceMs) {
          return send(200, { ok: false, code: 'TIME_EXPIRED', error: 'Save rejected: quiz time limit plus grace period has expired.' });
        }
        if (Number(body.p_save_seq) < att.last_save_seq) {
          return send(200, {
            ok: true,
            stale: true,
            lastSaveSeq: att.last_save_seq,
            lastSavedAt: att.last_saved_at,
            remainingSeconds: Math.max(0, Math.round((effectiveDeadlineMs - Date.now()) / 1000)),
            serverNow: new Date().toISOString(),
            state: cfg.state,
          });
        }
        att.last_save_seq = Number(body.p_save_seq) || att.last_save_seq;
        att.last_saved_at = new Date().toISOString();
        if (body.p_answers) {
          if (body.p_delta_mode) {
            const merged = { ...(att.answers || {}) };
            for (const [k, v] of Object.entries(body.p_answers)) {
              if (!v) delete merged[k];
              else merged[k] = v;
            }
            att.answers = merged;
          } else {
            att.answers = { ...body.p_answers };
          }
        }
        if (body.p_skipped) att.skipped_questions = [...body.p_skipped];
        if (body.p_marked) att.marked_for_review = [...body.p_marked];
        att.tab_switch_count = Math.max(att.tab_switch_count, Number(body.p_tab_switches) || 0);
        att.fullscreen_exit_count = Math.max(att.fullscreen_exit_count, Number(body.p_fullscreen_exits) || 0);
        for (const ev of body.p_events || []) {
          db.quiz_attempt_events.push({ id: `qev-${crypto.randomUUID()}`, attempt_id: att.id, ticket_id: att.ticket_id, event_type: ev.type });
        }
        return send(200, {
          ok: true,
          stale: false,
          lastSaveSeq: att.last_save_seq,
          lastSavedAt: att.last_saved_at,
          remainingSeconds: Math.max(0, Math.round((Date.parse(att.deadline_at) - Date.now()) / 1000)),
          serverNow: new Date().toISOString(),
          state: cfg.state,
        });
      }

      if (rpc === 'round2_submit_attempt') {
        finalizeExpiredQuizIfNeeded(cfg);
        const att = db.quiz_attempts.find((a) => a.id === body.p_attempt_id && !a.is_deleted);
        const tk = att ? db.tickets.find((x) => x.event_id === att.event_id && x.user_id === body.p_user_id) : null;
        if (!att || !tk || att.ticket_id !== tk.id) {
          return send(200, { ok: false, code: 'FORBIDDEN', error: 'Attempt does not belong to this team.' });
        }
        if (att.status !== 'in_progress') return send(200, { ok: false, code: 'ALREADY_SUBMITTED', status: att.status, submittedAt: att.submitted_at, error: 'Already submitted.' });
        if (cfg.state === 'paused') return send(200, { ok: false, code: 'QUIZ_PAUSED', error: 'Quiz is paused by admin.' });
        if (cfg.state === 'ended') return send(200, { ok: false, code: 'QUIZ_ENDED', error: 'Submission rejected: quiz has already ended.' });
        const graceMs = Math.max(0, Number(cfg.grace_seconds ?? 15)) * 1000;
        if (Date.now() > Date.parse(att.deadline_at) + graceMs) {
          return send(200, { ok: false, code: 'TIME_EXPIRED', error: 'Submission rejected: time limit plus grace period has expired.' });
        }
        if (body.p_answers) att.answers = { ...body.p_answers };
        scoreAttempt(att, body.p_auto ? 'auto_submitted' : 'submitted');
        return send(200, { ok: true, status: att.status, submittedAt: att.submitted_at });
      }

      if (rpc === 'round2_admin_control') {
        finalizeExpiredQuizIfNeeded(cfg);
        const act = body.p_action;
        const payload = body.p_payload || {};
        const nowIso = new Date().toISOString();
        const set = db.quiz_sets.find((s) => s.id === cfg.active_set_id);

        if (act === 'set_draft') {
          if (cfg.state === 'ended') {
            return send(200, { ok: false, error: 'Cannot return an ended quiz to Draft.' });
          }
          if (db.quiz_attempts.some((a) => a.event_id === body.p_event_id && !a.is_deleted)) {
            return send(200, { ok: false, error: 'Cannot move to Draft after teams have started or submitted attempts.' });
          }
          cfg.state = 'draft';
          cfg.scheduled_start_at = null;
          cfg.updated_by = body.p_admin_name || 'Admin';
          cfg.updated_at = nowIso;
          return send(200, { ok: true, state: cfg.state, serverNow: nowIso });
        }
        if (act === 'schedule') {
          return send(200, {
            ok: false,
            code: 'SCHEDULING_DISABLED',
            error: 'Fixed start scheduling is disabled. Use manual Start Quiz and End Quiz controls.',
          });
        }
        if (act === 'set_ready') {
          if (['live', 'paused', 'ended'].includes(cfg.state)) {
            return send(200, { ok: false, error: `Cannot move to Ready from ${cfg.state}` });
          }
          if (db.quiz_attempts.some((a) => a.event_id === body.p_event_id && !a.is_deleted)) {
            return send(200, { ok: false, code: 'ATTEMPTS_ALREADY_EXIST', error: 'Cannot move to Ready once team attempts exist.' });
          }
          const qCount = db.quiz_questions.filter((q) => q.set_id === cfg.active_set_id).length;
          if (!set || set.status !== 'approved' || qCount < Math.max(1, cfg.question_count)) {
            return send(200, { ok: false, error: `Set has ${qCount} questions, ${cfg.question_count} required.` });
          }
          cfg.state = 'ready';
          cfg.scheduled_start_at = null;
          cfg.updated_at = nowIso;
          db.quiz_admin_logs.push({
            id: `qadm-${crypto.randomUUID()}`,
            event_id: body.p_event_id,
            actor_name: body.p_admin_name || 'Admin',
            actor_role: payload._actorRole || 'admin',
            action: 'control:set_ready',
            target_type: 'quiz_config',
            target_id: body.p_event_id,
            details: { state: cfg.state },
            created_at: nowIso,
          });
          return send(200, { ok: true, state: cfg.state, serverNow: nowIso });
        }
        if (act === 'start_now') {
          if (cfg.state === 'live') {
            return send(200, { ok: false, code: 'QUIZ_ALREADY_RUNNING', error: 'Quiz is already running.' });
          }
          if (cfg.state === 'paused') {
            return send(200, { ok: false, code: 'QUIZ_PAUSED', error: 'Quiz is currently paused. Use Resume Quiz instead.' });
          }
          const unfinishedAttempts = db.quiz_attempts.filter(
            (a) => a.event_id === body.p_event_id && a.status === 'in_progress' && !a.is_deleted
          );
          if (unfinishedAttempts.length > 0) {
            return send(200, {
              ok: false,
              code: 'UNFINISHED_ATTEMPTS_EXIST',
              unfinishedCount: unfinishedAttempts.length,
              error: `Cannot start a new run while ${unfinishedAttempts.length} team attempt(s) remain in progress.`,
            });
          }
          const prevState = cfg.state;
          const prevStartedAt = cfg.started_at;
          const prevEndsAt = cfg.ends_at;
          const prevEndedAt = cfg.ended_at;
          const durSecs = Math.max(60, Number(cfg.duration_minutes || 30) * 60);
          const endsAtIso = new Date(Date.parse(nowIso) + durSecs * 1000).toISOString();
          cfg.state = 'live';
          cfg.started_at = nowIso;
          cfg.scheduled_duration_seconds = durSecs;
          cfg.extended_seconds = 0;
          cfg.extra_minutes = 0;
          cfg.total_paused_seconds = 0;
          cfg.ends_at = endsAtIso;
          cfg.scheduled_start_at = null;
          cfg.paused_at = null;
          cfg.ended_at = null;
          cfg.shuffle_questions = false;
          cfg.shuffle_options = false;
          cfg.updated_at = nowIso;
          db.quiz_admin_logs.push({
            id: `qadm-${crypto.randomUUID()}`,
            event_id: body.p_event_id,
            actor_name: body.p_admin_name || 'Admin',
            actor_role: payload._actorRole || 'admin',
            action: 'control:start_now',
            target_type: 'quiz_config',
            target_id: body.p_event_id,
            details: {
              previousState: prevState,
              restartedFromEnded: prevState === 'ended',
              previousStartedAt: prevStartedAt,
              previousEndsAt: prevEndsAt,
              previousEndedAt: prevEndedAt,
              state: cfg.state,
              startedAt: cfg.started_at,
              endsAt: cfg.ends_at,
              scheduledDurationSeconds: cfg.scheduled_duration_seconds,
              activeSetId: cfg.active_set_id,
            },
            created_at: nowIso,
          });
          return send(200, {
            ok: true,
            restarted: prevState === 'ended',
            previousState: prevState,
            previousEndsAt: prevEndsAt,
            state: cfg.state,
            startedAt: cfg.started_at,
            endsAt: cfg.ends_at,
            scheduledDurationSeconds: cfg.scheduled_duration_seconds,
            serverNow: nowIso,
          });
        }
        if (act === 'pause') {
          if (cfg.state !== 'live') return send(200, { ok: false, error: 'Not live' });
          const prevEndsAt = cfg.ends_at;
          cfg.state = 'paused';
          cfg.paused_at = nowIso;
          cfg.updated_at = nowIso;
          const activeCount = db.quiz_attempts.filter(
            (att) => att.event_id === body.p_event_id && att.status === 'in_progress' && !att.is_deleted
          ).length;
          db.quiz_admin_logs.push({
            id: `qadm-${crypto.randomUUID()}`,
            event_id: body.p_event_id,
            actor_name: body.p_admin_name || 'Admin',
            actor_role: payload._actorRole || 'admin',
            action: 'control:pause',
            target_type: 'quiz_config',
            target_id: body.p_event_id,
            details: {
              state: cfg.state,
              pausedAt: cfg.paused_at,
              previousEndsAt: prevEndsAt,
              affectedAttempts: activeCount,
            },
            created_at: nowIso,
          });
          return send(200, { ok: true, state: cfg.state, pausedAt: cfg.paused_at, serverNow: nowIso });
        }
        if (act === 'resume') {
          if (cfg.state !== 'paused') return send(200, { ok: false, error: 'Not paused' });
          const prevEndsAt = cfg.ends_at;
          const delta = Math.max(1, Math.round((Date.now() - Date.parse(cfg.paused_at || nowIso)) / 1000));
          const nextEndsAt = new Date(Date.parse(cfg.ends_at || nowIso) + delta * 1000).toISOString();
          cfg.ends_at = nextEndsAt;
          for (const a of db.quiz_attempts.filter(
            (att) => att.event_id === body.p_event_id && att.status === 'in_progress' && !att.is_deleted
          )) {
            a.deadline_at = nextEndsAt;
            a.paused_seconds += delta;
          }
          cfg.state = 'live';
          cfg.paused_at = null;
          cfg.total_paused_seconds += delta;
          cfg.updated_at = nowIso;
          db.quiz_admin_logs.push({
            id: `qadm-${crypto.randomUUID()}`,
            event_id: body.p_event_id,
            actor_name: body.p_admin_name || 'Admin',
            actor_role: payload._actorRole || 'admin',
            action: 'control:resume',
            target_type: 'quiz_config',
            target_id: body.p_event_id,
            details: {
              state: cfg.state,
              previousEndsAt: prevEndsAt,
              newEndsAt: cfg.ends_at,
              endsAt: cfg.ends_at,
              pauseDeltaSeconds: delta,
            },
            created_at: nowIso,
          });
          return send(200, {
            ok: true,
            state: cfg.state,
            previousEndsAt: prevEndsAt,
            endsAt: cfg.ends_at,
            pauseDeltaSeconds: delta,
            serverNow: nowIso,
          });
        }
        if (act === 'extend_time') {
          if (cfg.state === 'ended') {
            return send(200, { ok: false, code: 'QUIZ_ALREADY_ENDED', error: 'Cannot extend time after quiz has ended.' });
          }
          if (!['live', 'paused'].includes(cfg.state)) {
            return send(200, { ok: false, code: 'QUIZ_NOT_RUNNING', error: 'Start the quiz first before extending time.' });
          }
          const extra = Number(payload.extraMinutes) || 0;
          if (extra <= 0 || extra > 180) {
            return send(200, { ok: false, error: 'Extension minutes must be between 1 and 180.' });
          }
          const extSecs = extra * 60;
          const prevEndsAt =
            cfg.ends_at ||
            new Date(
              Date.parse(cfg.started_at || nowIso) +
                (cfg.scheduled_duration_seconds ?? cfg.duration_minutes * 60) * 1000
            ).toISOString();
          const anchorMs = cfg.state === 'paused' ? Date.parse(prevEndsAt) : Math.max(Date.parse(prevEndsAt), Date.now());
          const newEndsAt = new Date(anchorMs + extSecs * 1000).toISOString();

          cfg.extra_minutes += extra;
          cfg.extended_seconds = (cfg.extended_seconds ?? 0) + extSecs;
          cfg.ends_at = newEndsAt;
          let affected = 0;
          for (const a of db.quiz_attempts.filter(
            (att) => att.event_id === body.p_event_id && att.status === 'in_progress' && !att.is_deleted
          )) {
            a.deadline_at = newEndsAt;
            a.allowed_seconds = (cfg.scheduled_duration_seconds ?? cfg.duration_minutes * 60) + cfg.extended_seconds;
            db.quiz_attempt_events.push({
              id: `qev-${crypto.randomUUID()}`,
              attempt_id: a.id,
              ticket_id: a.ticket_id,
              event_type: 'admin_extend',
              metadata: {
                by: body.p_admin_name || 'Admin',
                extraMinutes: extra,
                extraSeconds: extSecs,
                previousDeadlineAt: prevEndsAt,
                newDeadlineAt: newEndsAt,
              },
              created_at: nowIso,
            });
            affected += 1;
          }
          cfg.updated_at = nowIso;
          db.quiz_admin_logs.push({
            id: `qadm-${crypto.randomUUID()}`,
            event_id: body.p_event_id,
            actor_name: body.p_admin_name || 'Admin',
            actor_role: payload._actorRole || 'admin',
            action: 'control:extend_time',
            target_type: 'quiz_config',
            target_id: body.p_event_id,
            details: {
              extraMinutesAdded: extra,
              extraSecondsAdded: extSecs,
              totalExtraMinutes: cfg.extra_minutes,
              totalExtendedSeconds: cfg.extended_seconds,
              previousEndsAt: prevEndsAt,
              newEndsAt,
              affectedAttempts: affected,
            },
            created_at: nowIso,
          });
          return send(200, {
            ok: true,
            extraMinutes: cfg.extra_minutes,
            extendedSeconds: cfg.extended_seconds,
            previousEndsAt: prevEndsAt,
            endsAt: cfg.ends_at,
            affectedAttempts: affected,
            serverNow: nowIso,
          });
        }
        if (act === 'end_quiz') {
          if (cfg.state === 'ended') {
            return send(200, { ok: false, code: 'QUIZ_ALREADY_ENDED', error: 'Quiz has already ended.' });
          }
          if (!['live', 'paused'].includes(cfg.state)) {
            return send(200, { ok: false, code: 'QUIZ_NOT_RUNNING', error: 'Quiz has not been started yet.' });
          }
          const prevState = cfg.state;
          const prevEndsAt = cfg.ends_at;
          cfg.state = 'ended';
          cfg.ended_at = nowIso;
          cfg.scheduled_start_at = null;
          cfg.paused_at = null;
          let count = 0;
          for (const a of db.quiz_attempts.filter(
            (att) => att.event_id === body.p_event_id && att.status === 'in_progress' && !att.is_deleted
          )) {
            scoreAttempt(a, 'auto_submitted');
            db.quiz_attempt_events.push(
              {
                id: `qev-${crypto.randomUUID()}`,
                attempt_id: a.id,
                ticket_id: a.ticket_id,
                event_type: 'admin_end',
                metadata: { by: body.p_admin_name || 'Admin', endedAt: nowIso },
                created_at: nowIso,
              },
              {
                id: `qev-${crypto.randomUUID()}`,
                attempt_id: a.id,
                ticket_id: a.ticket_id,
                event_type: 'auto_submit',
                metadata: {
                  reason: 'admin_ended_quiz',
                  by: body.p_admin_name || 'Admin',
                  rawScore: a.raw_score,
                  round2Points: a.round2_points,
                },
                created_at: nowIso,
              }
            );
            count += 1;
          }
          cfg.updated_at = nowIso;
          db.quiz_admin_logs.push({
            id: `qadm-${crypto.randomUUID()}`,
            event_id: body.p_event_id,
            actor_name: body.p_admin_name || 'Admin',
            actor_role: payload._actorRole || 'admin',
            action: 'control:end_quiz',
            target_type: 'quiz_config',
            target_id: body.p_event_id,
            details: {
              previousState: prevState,
              state: 'ended',
              startedAt: cfg.started_at,
              previousEndsAt: prevEndsAt,
              endedAt: nowIso,
              autoSubmittedCount: count,
            },
            created_at: nowIso,
          });
          return send(200, {
            ok: true,
            state: cfg.state,
            endedAt: cfg.ended_at,
            autoSubmittedCount: count,
            serverNow: nowIso,
          });
        }
        return send(200, { ok: false, error: 'Unsupported action' });
      }
    }

    const table = pathName.replace('/rest/v1/', '');
    const rows = db[table];
    if (!rows) return send(404, { error: `Unknown table ${table}` });

    if (req.method === 'GET') {
      const matched = applyFilters(rows, url.searchParams);
      if (isSingle) return send(200, matched[0] || null);
      return send(200, matched);
    }
    if (req.method === 'POST') {
      const items = Array.isArray(body) ? body : [body];
      const onConflict = url.searchParams.get('on_conflict');
      const ignoreDup = String(req.headers.prefer || '').includes('resolution=ignore-duplicates');
      const resItems = [];
      for (const item of items) {
        if (table === 'quiz_attempts') {
          if (item.is_deleted) {
            return send(400, { code: '23514', message: 'Cannot insert soft-deleted quiz attempt.' });
          }
          const dupTeam = rows.find(
            (r) => r.event_id === item.event_id && r.ticket_id === item.ticket_id
          );
          if (dupTeam) {
            return send(409, {
              code: '23505',
              message: 'duplicate key value violates unique constraint uq_quiz_attempts_one_per_team_event',
            });
          }
        }
        if (onConflict) {
          const ex = rows.find((r) => String(r[onConflict]) === String(item[onConflict]));
          if (ex) {
            if (!ignoreDup) Object.assign(ex, item);
            resItems.push(ex);
            continue;
          }
        }
        const inserted = { ...item };
        if (!inserted.created_at) inserted.created_at = new Date().toISOString();
        rows.push(inserted);
        resItems.push(inserted);
      }
      return send(201, isSingle ? resItems[0] : resItems);
    }
    if (req.method === 'PATCH') {
      const matched = applyFilters(rows, url.searchParams);
      if (table === 'quiz_attempts') {
        for (const r of matched) {
          if (
            body.is_deleted === true ||
            ['submitted', 'auto_submitted'].includes(r.status) ||
            (body.event_id !== undefined && body.event_id !== r.event_id) ||
            (body.ticket_id !== undefined && body.ticket_id !== r.ticket_id) ||
            (body.set_id !== undefined && body.set_id !== r.set_id) ||
            (body.user_id !== undefined && body.user_id !== r.user_id) ||
            (body.started_at !== undefined && body.started_at !== r.started_at)
          ) {
            return send(409, {
              code: '23514',
              message: 'Attempt row is immutable or already finalized.',
            });
          }
        }
      }
      for (const r of matched) Object.assign(r, body);
      return send(200, isSingle ? matched[0] || null : matched);
    }
    if (req.method === 'DELETE') {
      const matched = new Set(applyFilters(rows, url.searchParams));
      if (table === 'quiz_attempts') {
        for (const r of matched) {
          if (!String(r.event_id || '').startsWith('evt-r2s-')) {
            return send(409, {
              code: '23514',
              message: 'Round 2 attempts cannot be deleted; only one official attempt per team is allowed.',
            });
          }
        }
      }
      db[table] = rows.filter((r) => !matched.has(r));
      return send(200, Array.from(matched));
    }
    return send(405, { error: 'Unsupported' });
  });

  return { server, db };
}
