/* Dedicated Cloudflare Worker: Tunisia Movies streaming proxy only.
 *
 * Browser (Khemirix TV) -> this Worker -> TunReplay API / fragment CDN
 *                       -> streamed response -> Media Source Extensions player
 *
 * No other Khemirix playback path is routed here.
 */

import { UPSTREAM_ORIGIN } from './config.js';
import { errorResponse, isAllowedOrigin, preflight, requestOrigin, withCors } from './cors.js';
import { signFragmentUrl, verifyFragmentUrl } from './signing.js';
import { readJson, streamUpstream } from './upstream.js';
import {
  parseFragmentParams, parsePartsParams, parseRoute, validateFragmentUrl, validateRangeHeader
} from './validation.js';

function signingSecret(env) {
  const value = String((env && env.FRAGMENT_SIGNING_KEY) || '');
  if (value.length < 16) {
    throw Object.assign(new Error('FRAGMENT_SIGNING_KEY is not configured.'), { configError: true });
  }
  return value;
}

function upstreamError(env, request, status) {
  const known = {
    400: 'The stream server rejected this request.',
    401: 'The stream server requires authorization we do not have.',
    403: 'The stream server refused this request (403).',
    404: 'The movie or stream part was not found (404).',
    429: 'The stream server is rate limiting requests. Please try again shortly.'
  };
  const message = known[status]
    || (status >= 500 ? 'The stream server is temporarily unavailable.' : 'The stream request failed.');
  return errorResponse(env, request, status >= 500 ? 502 : status, 'upstream_error', message, {
    'X-Upstream-Status': String(status)
  });
}

function networkError(env, request, err) {
  const aborted = err && (err.name === 'AbortError' || /abort/i.test(err.message || ''));
  return errorResponse(env, request, aborted ? 499 : 502, 'upstream_unreachable',
    aborted ? 'The stream request was cancelled.' : 'The stream server could not be reached.');
}

/* Rebuild only the response headers; the body stream is passed through. */
function withProxyCors(response, env, request) {
  const headers = withCors(response.headers, env, requestOrigin(request));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function rewriteCandidate(secret, value, id, base) {
  if (typeof value !== 'string' || !value) return value;
  const normalized = validateFragmentUrl(value);
  if (!normalized) return value; // Only verified CDN URLs are routed via the Worker.
  const signature = await signFragmentUrl(secret, normalized);
  return base + '/watch/' + encodeURIComponent(id) + '/fragment'
    + '?u=' + encodeURIComponent(normalized)
    + '&s=' + signature;
}

async function handleParts(env, request, id, url) {
  const params = parsePartsParams(url.searchParams);
  if (!params) {
    return errorResponse(env, request, 400, 'invalid_parts_parameters',
      'Parts requests require numeric from and count parameters (1-64).');
  }
  const secret = signingSecret(env);
  const base = url.origin;
  const upstream = `${UPSTREAM_ORIGIN}/api/watch/${id}/parts?from=${params.from}&count=${params.count}`;

  let result;
  try {
    result = await streamUpstream(upstream, request, { accept: 'application/json, */*' });
  } catch (err) {
    return networkError(env, request, err);
  }
  if (!result.response.ok) return upstreamError(env, request, result.response.status);

  let payload;
  try {
    payload = await readJson(result.response);
  } catch (e) {
    return errorResponse(env, request, 502, 'invalid_parts_response',
      'The stream server returned invalid part data.');
  }
  if (!payload || typeof payload !== 'object') {
    return errorResponse(env, request, 502, 'invalid_parts_response',
      'The stream server returned an empty part list.');
  }

  /* Preserve every field except CDN URLs, which are rebased onto this Worker
   * so following fragment requests carry the Khemirix CORS headers. */
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (!part || typeof part !== 'object') continue;
      if (typeof part.url === 'string') {
        part.url = await rewriteCandidate(secret, part.url, id, base);
      }
      if (Array.isArray(part.urls)) {
        part.urls = await Promise.all(
          part.urls.map((value) => rewriteCandidate(secret, value, id, base))
        );
      }
    }
  }

  const headers = withCors({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, env, requestOrigin(request));
  return new Response(JSON.stringify(payload), { status: 200, headers });
}

async function handleFragment(env, request, id, url) {
  const params = parseFragmentParams(url.searchParams);
  if (!params) {
    return errorResponse(env, request, 400, 'invalid_fragment_parameters',
      'Fragment requests require signed u and s parameters.');
  }
  const normalized = validateFragmentUrl(params.url);
  if (!normalized) {
    return errorResponse(env, request, 400, 'upstream_host_not_allowed',
      'Only verified Tunisia fragment URLs can be requested through this Worker.');
  }
  let secret;
  try {
    secret = signingSecret(env);
  } catch (e) {
    return errorResponse(env, request, 500, 'worker_not_configured', e.message);
  }
  if (!await verifyFragmentUrl(secret, normalized, params.signature)) {
    return errorResponse(env, request, 403, 'invalid_fragment_signature',
      'The fragment URL signature is invalid.');
  }

  const range = validateRangeHeader(request.headers.get('Range'));
  if (range === false) {
    return errorResponse(env, request, 400, 'invalid_range',
      'Only simple byte ranges are supported.');
  }

  let result;
  try {
    result = await streamUpstream(normalized, request, {
      accept: 'video/mp4',
      range: range || undefined
    });
  } catch (err) {
    return networkError(env, request, err);
  }
  if (!result.response.ok) return upstreamError(env, request, result.response.status);
  return withProxyCors(result.response, env, request);
}

async function handleEndpoint(env, request, id, endpoint, url) {
  if (endpoint === 'parts') return handleParts(env, request, id, url);
  if (endpoint === 'fragment') return handleFragment(env, request, id, url);

  const upstream = `${UPSTREAM_ORIGIN}/api/watch/${id}/${endpoint}`;
  let result;
  try {
    result = await streamUpstream(upstream, request, {
      accept: endpoint === 'init' ? 'video/mp4' : 'application/json, */*'
    });
  } catch (err) {
    return networkError(env, request, err);
  }
  if (!result.response.ok) return upstreamError(env, request, result.response.status);
  return withProxyCors(result.response, env, request);
}

export async function handle(request, env, ctx) {
  const url = new URL(request.url);
  const origin = requestOrigin(request);

  if (request.method === 'OPTIONS') return preflight(env, request);

  if (origin && !isAllowedOrigin(env, origin)) {
    return errorResponse(env, request, 403, 'origin_not_allowed',
      'This origin is not allowed to use the Tunisia Movies streaming proxy.');
  }
  if (request.method !== 'GET') {
    return errorResponse(env, request, 405, 'method_not_allowed',
      'Only GET and OPTIONS are supported.', { Allow: 'GET, OPTIONS' });
  }

  if (url.pathname === '/health') {
    const headers = withCors({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }, env, origin);
    return new Response(JSON.stringify({ ok: true, service: 'ktv-tunisia-movies' }), {
      status: 200, headers
    });
  }

  const route = parseRoute(url.pathname);
  if (!route) {
    return errorResponse(env, request, 404, 'route_not_allowed',
      'Only /watch/{catalog watch id}/{manifest|init|parts|decryption-key|fragment} is available.');
  }

  try {
    return await handleEndpoint(env, request, route.id, route.endpoint, url);
  } catch (err) {
    if (err && err.configError) {
      return errorResponse(env, request, 500, 'worker_not_configured', err.message);
    }
    return errorResponse(env, request, 500, 'worker_error',
      'The Tunisia stream proxy could not complete this request.');
  }
}

export default { fetch: handle };
