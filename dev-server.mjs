import http from 'node:http';
import {
  handleAdmin,
  handleAdminLogin,
  handleCredentials,
  handleHealth,
  handleLeaderboard,
  handleSave,
  handleSession,
  handleStart,
  handleState,
  handleSubmit,
  handleTeamLogin,
  handleTeamRegister,
  handleUpload,
} from './api/round2/_lib/handlers.mjs';

const ROUTES = {
  '/api/health': handleHealth,
  '/api/round2/health': handleHealth,
  '/api/round2/auth/team-login': handleTeamLogin,
  '/api/round2/auth/register': handleTeamRegister,
  '/api/round2/auth/admin-login': handleAdminLogin,
  '/api/round2/auth/session': handleSession,
  '/api/round2/credentials': handleCredentials,
  '/api/round2/state': handleState,
  '/api/round2/start': handleStart,
  '/api/round2/save': handleSave,
  '/api/round2/submit': handleSubmit,
  '/api/round2/upload': handleUpload,
  '/api/round2/admin': handleAdmin,
  '/api/round2/leaderboard': handleLeaderboard,
};

export function createStandaloneApiServer() {
  return http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const handler = ROUTES[pathname];
    if (!handler) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: `Route ${pathname} not found` }));
      return;
    }
    await handler(req, res);
  });
}

if (process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const port = Number(process.env.PORT) || 3005;
  const host = process.env.HOST || '127.0.0.1';
  const server = createStandaloneApiServer();
  server.listen(port, host, () => {
    console.log(`[round2-standalone-api] listening on http://${host}:${port}`);
  });
}
