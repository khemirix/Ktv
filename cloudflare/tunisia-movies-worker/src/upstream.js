/* Streaming upstream fetch.
 *
 * The response body is handed straight to the browser as a ReadableStream.
 * Nothing here calls arrayBuffer()/text() on media responses, so full movies
 * are never buffered in Worker memory.
 */

const PASS_THROUGH_HEADERS = [
  'content-type', 'content-length', 'content-range', 'accept-ranges',
  'etag', 'last-modified'
];

export async function streamUpstream(url, request, extraHeaders) {
  const headers = new Headers({
    'User-Agent': 'ktv-tunisia-movies-worker/1.0 (+https://khemirix.com)',
    'Accept': (extraHeaders && extraHeaders.accept) || '*/*',
    'Referer': 'https://khemirix.com/'
  });
  if (extraHeaders && extraHeaders.range) headers.set('Range', extraHeaders.range);

  const upstream = await fetch(url, {
    method: 'GET',
    headers,
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: request.signal
  });

  if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
    return { response: upstream, body: null };
  }
  if (!upstream.body) {
    return { response: upstream, body: null };
  }

  const out = new Headers();
  PASS_THROUGH_HEADERS.forEach((name) => {
    const value = upstream.headers.get(name);
    if (value) out.set(name, value);
  });
  /* Tokenized CDN URLs and per-origin responses must never be cached. */
  out.set('Cache-Control', 'no-store');
  out.set('CDN-Cache-Control', 'no-store');
  out.set('X-Content-Type-Options', 'nosniff');
  out.set('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, Content-Length');

  const response = new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: out
  });
  return { response, body: upstream.body };
}

export async function readJson(response) {
  return response.json();
}
