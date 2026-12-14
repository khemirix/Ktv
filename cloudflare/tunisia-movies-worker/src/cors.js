/* Strict CORS for the Khemirix TV Tunisia Movies player.
 *
 * No wildcard origin is ever emitted. Requests without an Origin header are
 * allowed (health checks / scripts) but do not receive an ACAO header.
 */

import { configuredOrigins, devOriginsEnabled } from './config.js';

const DEV_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const ALLOWED_REQUEST_HEADERS = 'accept, content-type, range';

function normalizeOrigin(value) {
  try {
    return new URL(String(value || '')).origin;
  } catch (e) {
    return '';
  }
}

export function isAllowedOrigin(env, origin) {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (configuredOrigins(env).indexOf(normalized) !== -1) return true;
  if (devOriginsEnabled(env) && DEV_ORIGIN_RE.test(normalized)) return true;
  return false;
}

export function requestOrigin(request) {
  return request.headers.get('Origin') || '';
}

export function withCors(headers, env, origin) {
  const result = new Headers(headers || {});
  result.set('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  const raw = requestOriginFromValue(origin);
  if (isAllowedOrigin(env, raw)) {
    result.set('Access-Control-Allow-Origin', normalizeOrigin(raw));
    result.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    result.set('Access-Control-Allow-Headers', ALLOWED_REQUEST_HEADERS);
    result.set('Access-Control-Max-Age', '86400');
  }
  return result;
}

/* Accept either a raw Origin header value or a Request object. */
function requestOriginFromValue(value) {
  if (value && typeof value === 'object' && typeof value.headers === 'object') {
    return requestOrigin(value);
  }
  return value || '';
}

export function preflight(env, request) {
  const origin = requestOrigin(request);
  if (!isAllowedOrigin(env, origin)) {
    return new Response(JSON.stringify({ error: 'origin_not_allowed', message: 'Origin is not allowed.' }), {
      status: 403,
      headers: withCors({ 'Content-Type': 'application/json; charset=utf-8' }, env, origin)
    });
  }

  const method = (request.headers.get('Access-Control-Request-Method') || 'GET').toUpperCase();
  const requested = String(request.headers.get('Access-Control-Request-Headers') || '')
    .split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  const invalidHeader = requested.find((name) => ALLOWED_REQUEST_HEADERS.split(', ').indexOf(name) === -1);
  if (method !== 'GET' || invalidHeader) {
    return new Response(JSON.stringify({ error: 'preflight_rejected', message: 'Preflight request is not allowed.' }), {
      status: 403,
      headers: withCors({ 'Content-Type': 'application/json; charset=utf-8' }, env, origin)
    });
  }

  return new Response(null, { status: 204, headers: withCors({}, env, origin) });
}

export function errorResponse(env, request, status, code, message, extra) {
  const origin = requestOrigin(request);
  const headers = withCors({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, env, origin);
  if (extra) Object.keys(extra).forEach((key) => headers.set(key, String(extra[key])));
  const body = { error: code, message: message };
  if (origin && !isAllowedOrigin(env, origin)) {
    // The browser cannot read this response; keep it useful for curl/tests.
    body.hint = 'Origin is not on the Tunisia Movies proxy allowlist.';
  }
  return new Response(JSON.stringify(body), { status, headers });
}
