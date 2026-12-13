// Single source of truth for the frontend origins this backend serves —
// shared by CORS config (server.js) and by anything that builds an
// email link back to whichever frontend the request actually came from
// (auth.js, passwordReset.js), since one backend serves both the
// staging and production sites.
export const allowedOrigins = [
  'https://sell4life.com',
  'https://www.sell4life.com',
  'https://staging.sell4life.com',
  'http://127.0.0.1:8080',
  'http://localhost:8080',
];

// Picks the frontend URL to build email links against: the origin the
// request actually came from (if it's one of ours), falling back to
// FRONTEND_URL/production for non-browser requests where there's no
// Origin/Referer header.
export function getFrontendUrl(req) {
  const origin = req.get('origin') || req.get('referer');
  if (origin) {
    try {
      const url = new URL(origin);
      const candidate = `${url.protocol}//${url.host}`;
      if (allowedOrigins.includes(candidate)) return candidate;
    } catch {
      // malformed origin/referer — fall through to the default
    }
  }
  return process.env.FRONTEND_URL || 'https://sell4life.com';
}
