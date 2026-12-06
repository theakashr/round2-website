import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callRpc } from './supabase.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

export const TEAM_COOKIE_NAME = 'r2_team_sess';
export const ADMIN_COOKIE_NAME = 'r2_admin_sess';

const DUMMY_SALT = '00112233445566778899aabbccddeeff';
const DUMMY_HASH = crypto.scryptSync('timing-equalizer-secret-placeholder', DUMMY_SALT, 64).toString('hex');

function getBaseSecret() {
  const envSecret = String(process.env.ROUND2_SESSION_SECRET || process.env.BIET_SECRET || '').trim();
  if (envSecret.length >= 32) return envSecret;
  if (envSecret && envSecret.length < 32 && (process.env.VERCEL || process.env.NODE_ENV === 'production')) {
    const err = new Error('ROUND2_SESSION_SECRET must be at least 32 characters in production');
    err.statusCode = 500;
    throw err;
  }
  if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
    const err = new Error('ROUND2_SESSION_SECRET environment variable must be set in production');
    err.statusCode = 500;
    throw err;
  }
  const secretPath = path.join(PROJECT_ROOT, '.dev-secret');
  if (fs.existsSync(secretPath)) {
    const saved = fs.readFileSync(secretPath, 'utf8').trim();
    if (saved.length >= 32) return saved;
  }
  const generated = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  return generated;
}

function deriveDomainKey(domainTag) {
  return crypto
    .createHmac('sha256', getBaseSecret())
    .update(`round2-standalone:${domainTag}:v1`)
    .digest();
}

export function hashPassword(password) {
  const clean = String(password || '');
  if (clean.length < 6) {
    const err = new Error('Password must be at least 6 characters.');
    err.statusCode = 400;
    throw err;
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    crypto.scryptSync(String(password || ''), DUMMY_SALT, 64);
    return false;
  }
  const [salt, expectedHex] = parts;
  if (!/^[0-9a-f]+$/i.test(salt) || !/^[0-9a-f]+$/i.test(expectedHex)) {
    crypto.scryptSync(String(password || ''), DUMMY_SALT, 64);
    return false;
  }
  const actualBuf = crypto.scryptSync(String(password || ''), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function runDummyPasswordCheck(password) {
  verifyPassword(password, `${DUMMY_SALT}:${DUMMY_HASH}`);
}

function scryptAsync(password, salt, keylen) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashPasswordAsync(password) {
  const clean = String(password || '');
  if (clean.length < 6) {
    const err = new Error('Password must be at least 6 characters.');
    err.statusCode = 400;
    throw err;
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = (await scryptAsync(clean, salt, 64)).toString('hex');
  return `${salt}:${derived}`;
}

export async function verifyPasswordAsync(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    await scryptAsync(String(password || ''), DUMMY_SALT, 64);
    return false;
  }
  const [salt, expectedHex] = parts;
  if (!/^[0-9a-f]+$/i.test(salt) || !/^[0-9a-f]+$/i.test(expectedHex)) {
    await scryptAsync(String(password || ''), DUMMY_SALT, 64);
    return false;
  }
  const actualBuf = await scryptAsync(String(password || ''), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export async function runDummyPasswordCheckAsync(password) {
  await verifyPasswordAsync(password, `${DUMMY_SALT}:${DUMMY_HASH}`);
}

export function signSessionToken(payload, scope = 'team', ttlSeconds = 8 * 3600) {
  const domain = scope === 'admin' ? 'admin-session' : 'team-session';
  const expectedTyp = scope === 'admin' ? 'round2_admin' : 'round2_team';
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    typ: expectedTyp,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const data = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', deriveDomainKey(domain))
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

export function verifySessionToken(token, expectedScope = 'team') {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;

  const domain = expectedScope === 'admin' ? 'admin-session' : 'team-session';
  const expectedTyp = expectedScope === 'admin' ? 'round2_admin' : 'round2_team';
  const expectedSig = crypto
    .createHmac('sha256', deriveDomainKey(domain))
    .update(data)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.typ !== expectedTyp) return null;
    if (typeof parsed.exp !== 'number' || parsed.exp <= nowSec) return null;
    if (!parsed.uid) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(req) {
  const raw = String(req.headers?.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function extractBearerToken(req) {
  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice(7).trim() || null;
}

export function extractScopeToken(req, scope = 'team') {
  const cookieName = scope === 'admin' ? ADMIN_COOKIE_NAME : TEAM_COOKIE_NAME;
  const cookies = parseCookies(req);
  if (cookies[cookieName]) return cookies[cookieName];
  return extractBearerToken(req);
}

function shouldUseSecureCookie(req) {
  if (process.env.VERCEL || process.env.NODE_ENV === 'production') return true;
  const proto = String(req.headers?.['x-forwarded-proto'] || '').toLowerCase();
  if (proto === 'https') return true;
  const host = String(req.headers?.host || '').toLowerCase();
  if (host.startsWith('127.0.0.1') || host.startsWith('localhost')) return false;
  return Boolean(req.socket?.encrypted);
}

export function buildSetCookieHeader(req, name, value, { maxAgeSeconds, strict = false } = {}) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/api/round2',
    'HttpOnly',
    `SameSite=${strict ? 'Strict' : 'Lax'}`,
  ];
  if (typeof maxAgeSeconds === 'number') {
    parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  }
  if (shouldUseSecureCookie(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearCookieHeader(req, name, { strict = false } = {}) {
  return buildSetCookieHeader(req, name, '', { maxAgeSeconds: 0, strict });
}

function safeRequestPath(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').pathname;
  } catch {
    return String(req.url || '').split('?')[0] || '/';
  }
}

export function safeClientIp(req) {
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

export function logFailedAuth(req, details = {}) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      method: String(req.method || 'GET'),
      path: safeRequestPath(req),
      status: Number(details.status) || 401,
      code: String(details.code || 'AUTH_FAILED'),
      reason: String(details.reason || 'Authentication failed'),
      userId: details.userId ? String(details.userId) : null,
      ticketId: details.ticketId ? String(details.ticketId) : null,
      ip: safeClientIp(req),
    };
    console.warn(`[round2-standalone:auth_denied] ${JSON.stringify(entry)}`);
  } catch {
    // Logging failures must not break requests
  }
}

export function isOriginAllowed(origin, req) {
  if (!origin) return true;
  const cleanOrigin = String(origin).trim();
  if (!cleanOrigin) return true;

  const host = String(req.headers?.host || '').trim().toLowerCase();
  try {
    const parsedOrigin = new URL(cleanOrigin);
    if (host && parsedOrigin.host.toLowerCase() === host) return true;
  } catch {
    return false;
  }

  const configured = String(process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured.includes(cleanOrigin)) return true;

  if (
    /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(cleanOrigin) ||
    /^http:\/\/(localhost|127\.0\.0\.1):517[3-9]$/i.test(cleanOrigin)
  ) {
    return true;
  }
  return false;
}

export function resolveAllowedOrigin(req) {
  const origin = String(req.headers?.origin || '').trim();
  if (origin && isOriginAllowed(origin, req)) {
    return origin;
  }
  const configured = String(process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured.length > 0) return configured[0];
  const host = String(req.headers?.host || '').trim();
  if (host) {
    const proto = shouldUseSecureCookie(req) ? 'https' : 'http';
    return `${proto}://${host}`;
  }
  return 'http://127.0.0.1:5175';
}

/**
 * Protects cookie-authenticated state-changing endpoints against CSRF.
 */
export function assertSafeMutationOrigin(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') {
    const err = new Error('Cross-site state mutations are forbidden.');
    err.statusCode = 403;
    err.code = 'CSRF_BLOCKED';
    throw err;
  }

  const origin = String(req.headers?.origin || '').trim();
  if (origin && !isOriginAllowed(origin, req)) {
    const err = new Error('Request origin is not permitted.');
    err.statusCode = 403;
    err.code = 'CSRF_ORIGIN_DENIED';
    throw err;
  }
}

export async function enforceRateLimit(supabase, key, maxRequests, windowSeconds) {
  const rows = await callRpc(supabase, 'round2_check_rate_limit', {
    p_key: key,
    p_max_requests: maxRequests,
    p_window_seconds: windowSeconds,
  });
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (row && row.allowed === false) {
    const retrySec = Math.max(1, Math.ceil(Number(row.retry_after_seconds) || 10));
    const err = new Error(
      `Too many requests. Please wait ${retrySec}s and try again.`
    );
    err.statusCode = 429;
    err.code = 'RATE_LIMITED';
    err.retryAfter = retrySec;
    throw err;
  }
}

/**
 * Verifies a team session (`r2_team_sess` cookie or Bearer token), enforces
 * credential active status + token_version match, and checks live leader ticket
 * & payment verification via round2_resolve_leader_ticket.
 */
export async function requireTeamSession(req, supabase, requestedEventId = null) {
  const token = extractScopeToken(req, 'team');
  const session = verifySessionToken(token, 'team');
  if (!session || !session.tid || !session.eid) {
    logFailedAuth(req, {
      status: 401,
      code: token ? 'INVALID_TEAM_SESSION' : 'MISSING_TEAM_SESSION',
      reason: token ? 'Invalid or expired team session' : 'Missing team session',
    });
    const err = new Error('Team sign-in required. Please log in with your team credentials.');
    err.statusCode = 401;
    err.code = 'UNAUTHENTICATED';
    throw err;
  }

  const eventId = requestedEventId ? String(requestedEventId).trim() : session.eid;
  if (eventId !== session.eid) {
    logFailedAuth(req, {
      status: 403,
      code: 'EVENT_SCOPE_MISMATCH',
      userId: session.uid,
      ticketId: session.tid,
      reason: `Session scoped to ${session.eid} attempted ${eventId}`,
    });
    const err = new Error('Team session is not authorized for this event.');
    err.statusCode = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }

  const { data: cred, error: credErr } = await supabase
    .from('quiz_team_credentials')
    .select('ticket_id, event_id, leader_user_id, team_name_display, leader_name, member_names, approval_status, token_version, is_active')
    .eq('ticket_id', session.tid)
    .eq('event_id', eventId)
    .maybeSingle();

  if (credErr) {
    const err = new Error(credErr.message || 'Failed to verify team credential');
    err.statusCode = 500;
    throw err;
  }

  const approved = !cred?.approval_status || cred.approval_status === 'approved';
  if (!cred || !cred.is_active || !approved || cred.token_version !== session.tv) {
    logFailedAuth(req, {
      status: 401,
      code: !approved ? 'REGISTRATION_NOT_APPROVED' : 'CREDENTIAL_REVOKED',
      userId: session.uid,
      ticketId: session.tid,
      reason: !approved
        ? `Team approval_status "${cred?.approval_status}" blocks session`
        : 'Team credential missing, inactive, or password reset incremented token_version',
    });
    const err = new Error('Team session expired or access was revoked by administrator. Please sign in again.');
    err.statusCode = 401;
    err.code = 'SESSION_REVOKED';
    throw err;
  }

  const ticket = await callRpc(supabase, 'round2_resolve_leader_ticket', {
    p_event_id: eventId,
    p_user_id: cred.leader_user_id,
  });

  if (!ticket || !ticket.found || ticket.ticket_id !== cred.ticket_id) {
    logFailedAuth(req, {
      status: 403,
      code: 'NO_TICKET',
      userId: cred.leader_user_id,
      ticketId: cred.ticket_id,
      reason: 'Team registration no longer valid for leader account',
    });
    const err = new Error('Team registration could not be verified.');
    err.statusCode = 403;
    err.code = 'NO_TICKET';
    throw err;
  }

  if (!ticket.confirmed || !ticket.payment_verified) {
    logFailedAuth(req, {
      status: 403,
      code: 'PAYMENT_UNVERIFIED',
      userId: cred.leader_user_id,
      ticketId: cred.ticket_id,
      reason: `Ticket status "${ticket.status || 'unknown'}" not payment-verified`,
    });
    const err = new Error('Only teams with verified payment and a confirmed pass can enter Round 2.');
    err.statusCode = 403;
    err.code = 'PAYMENT_UNVERIFIED';
    throw err;
  }

  return {
    eventId,
    userId: cred.leader_user_id,
    ticketId: cred.ticket_id,
    teamName: cred.team_name_display || ticket.team_name,
    leaderName: cred.leader_name || '',
    memberNames: Array.isArray(cred.member_names) ? cred.member_names : [],
    ticket,
    session,
  };
}

/**
 * Verifies an isolated admin session (`r2_admin_sess` cookie or Bearer token),
 * strictly rejects team tokens, and re-checks live role in public.users
 * (or configured bootstrap env admin).
 */
export async function requireAdminSession(req, supabase) {
  const token = extractScopeToken(req, 'admin');
  const session = verifySessionToken(token, 'admin');
  if (!session) {
    logFailedAuth(req, {
      status: 401,
      code: token ? 'INVALID_ADMIN_SESSION' : 'MISSING_ADMIN_SESSION',
      reason: token ? 'Invalid or expired admin session' : 'Missing admin session',
    });
    const err = new Error('Administrator authentication required.');
    err.statusCode = 401;
    err.code = 'UNAUTHENTICATED';
    throw err;
  }

  // Bootstrap admin support for isolated headless deployments without DB users row
  const bootEmail = String(process.env.ROUND2_BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
  if (session.uid === 'bootstrap-admin' && bootEmail && session.email === bootEmail) {
    return {
      id: 'bootstrap-admin',
      name: String(process.env.ROUND2_BOOTSTRAP_ADMIN_NAME || 'Round 2 Superadmin').trim(),
      email: bootEmail,
      role: 'superadmin',
    };
  }

  const { data: user, error } = await supabase
    .from('users')
    .select('id, name, email, role')
    .eq('id', session.uid)
    .maybeSingle();

  if (error) {
    const err = new Error(error.message || 'Failed to verify administrator account');
    err.statusCode = 500;
    throw err;
  }

  if (!user || !['admin', 'superadmin'].includes(user.role)) {
    logFailedAuth(req, {
      status: 403,
      code: 'ADMIN_ROLE_REQUIRED',
      userId: session.uid,
      reason: `User lacking admin/superadmin role attempted admin access (role=${user?.role || 'missing'})`,
    });
    const err = new Error('Administrator privileges required.');
    err.statusCode = 403;
    err.code = 'FORBIDDEN';
    throw err;
  }

  return user;
}

export function sendJson(req, res, status, payload, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', extraHeaders['Cache-Control'] || 'no-store');
  res.setHeader('Access-Control-Allow-Origin', resolveAllowedOrigin(req));
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  res.setHeader('X-Content-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (k === 'Set-Cookie') {
      res.setHeader('Set-Cookie', v);
    } else {
      res.setHeader(k, v);
    }
  }
  res.end(JSON.stringify(payload));
}

export function handleCorsPreflight(req, res) {
  if (req.method === 'OPTIONS') {
    sendJson(req, res, 204, {});
    return true;
  }
  return false;
}

export async function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        throw err;
      }
      return req.body ? JSON.parse(req.body) : {};
    }
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) {
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        throw err;
      }
      return req.body.length ? JSON.parse(req.body.toString('utf8')) : {};
    }
    return req.body;
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (bytes === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const err = new Error('Invalid JSON payload');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function getQueryParams(req) {
  const host = req.headers?.host || 'localhost';
  const url = new URL(req.url || '/', `http://${host}`);
  return url.searchParams;
}

export function handleApiError(req, res, err) {
  const status = Number(err?.statusCode) || 500;
  const retryAfter =
    typeof err?.retryAfter === 'number' && Number.isFinite(err.retryAfter) && err.retryAfter > 0
      ? Math.ceil(err.retryAfter)
      : undefined;
  const payload = {
    ok: false,
    error: err?.message || 'Internal server error',
    ...(err?.code ? { code: err.code } : {}),
    ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
  const extraHeaders =
    status === 429 && retryAfter !== undefined ? { 'Retry-After': String(retryAfter) } : {};
  sendJson(req, res, status, payload, extraHeaders);
}
