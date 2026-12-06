import { createClient } from '@supabase/supabase-js';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../../..');

let networkDefaultsApplied = false;

/**
 * Prefer IPv4 DNS resolution and avoid flaky Happy Eyeballs IPv6 racing on
 * Windows/NAT64 networks where IPv6 connections to Supabase intermittently fail.
 */
function applyIpv4NetworkDefaults() {
  if (networkDefaultsApplied) return;
  networkDefaultsApplied = true;
  try {
    if (typeof dns.setDefaultResultOrder === 'function') {
      dns.setDefaultResultOrder('ipv4first');
    }
  } catch {
    // Ignore on restricted runtimes
  }
  try {
    if (typeof net.setDefaultAutoSelectFamily === 'function') {
      net.setDefaultAutoSelectFamily(false);
    }
  } catch {
    // Ignore on restricted runtimes
  }
}

const PRE_CONNECT_RETRY_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ETIMEDOUT',
]);

const SOCKET_DROP_RETRY_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);

function shouldRetryTransportError(err, method) {
  if (!err || typeof err !== 'object') return false;
  const cause = err.cause && typeof err.cause === 'object' ? err.cause : null;
  const code = String(cause?.code || err.code || '').toUpperCase();
  if (PRE_CONNECT_RETRY_CODES.has(code)) return true;
  if (SOCKET_DROP_RETRY_CODES.has(code)) {
    const upperMethod = String(method || 'GET').toUpperCase();
    if (upperMethod === 'GET' || upperMethod === 'HEAD') return true;
    const bytesRead = cause?.socket?.bytesRead;
    if (bytesRead === 0) return true;
  }
  return false;
}

/**
 * Resilient fetch wrapper for Supabase REST/RPC calls that ensures IPv4-first
 * defaults and retries transient pre-response transport drops cleanly.
 */
async function resilientSupabaseFetch(input, init = {}) {
  applyIpv4NetworkDefaults();
  const method =
    init?.method ||
    (input && typeof input === 'object' && 'method' in input ? input.method : 'GET');
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetch(input, init);
    } catch (err) {
      lastError = err;
      if (attempt === 2 || !shouldRetryTransportError(err, method)) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }
  throw lastError;
}

function loadStandaloneEnvOnce() {
  if (process.env.VERCEL) return;
  const candidates = [
    ...(process.env.ROUND2_ENV_FILE ? [path.resolve(process.env.ROUND2_ENV_FILE)] : []),
    path.join(PROJECT_ROOT, '.env.local'),
    path.join(PROJECT_ROOT, '.env'),
  ];
  for (const envPath of candidates) {
    if (!fs.existsSync(envPath)) continue;
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        let val = trimmed.slice(idx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
}

let cachedClient = null;
let cachedKeySignature = '';

export function getSupabaseAdmin() {
  if (globalThis.__round2StandaloneSupabaseClient) {
    return globalThis.__round2StandaloneSupabaseClient;
  }
  loadStandaloneEnvOnce();
  const url = String(process.env.SUPABASE_URL || '').trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!url || !key) {
    const err = new Error(
      'Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.'
    );
    err.statusCode = 500;
    throw err;
  }

  const sig = `${url}|${key.slice(0, 12)}`;
  if (cachedClient && cachedKeySignature === sig) {
    return cachedClient;
  }

  applyIpv4NetworkDefaults();
  cachedClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: resilientSupabaseFetch },
  });
  cachedKeySignature = sig;
  return cachedClient;
}

export async function callRpc(supabase, fnName, params = {}) {
  const { data, error } = await supabase.rpc(fnName, params);
  if (error) {
    const err = new Error(error.message || `Database RPC ${fnName} failed`);
    err.statusCode = 500;
    err.details = error;
    throw err;
  }
  return data;
}

export function getDefaultEventId() {
  loadStandaloneEnvOnce();
  return String(process.env.ROUND2_DEFAULT_EVENT_ID || 'evt-hackbiet').trim() || 'evt-hackbiet';
}
