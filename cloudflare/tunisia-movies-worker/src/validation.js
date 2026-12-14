/* Strict request validation. Every rejected input produces a clear error
 * before an upstream request is made. No arbitrary host, path or ID is
 * accepted from the browser.
 */

import {
  ALLOWED_FRAGMENT_HOSTS, ENDPOINT_SET, MAX_FROM_INDEX, MAX_PARTS_COUNT, WATCH_ID_SET
} from './config.js';

export function parseRoute(pathname) {
  const match = /^\/watch\/([^/]+)\/([^/]+)\/?$/.exec(String(pathname || ''));
  if (!match) return null;
  const id = decodeURIComponent(match[1]);
  const endpoint = decodeURIComponent(match[2]);
  if (!/^\d{3,6}$/.test(id) || !WATCH_ID_SET.has(Number(id))) return null;
  if (!ENDPOINT_SET.has(endpoint)) return null;
  return { id, endpoint };
}

export function parsePartsParams(searchParams) {
  const fromRaw = searchParams.get('from');
  const countRaw = searchParams.get('count');
  if (fromRaw == null || countRaw == null) return null;
  if (!/^\d+$/.test(fromRaw) || !/^\d+$/.test(countRaw)) return null;
  const from = Number(fromRaw);
  const count = Number(countRaw);
  if (!Number.isInteger(from) || from < 0 || from > MAX_FROM_INDEX) return null;
  if (!Number.isInteger(count) || count < 1 || count > MAX_PARTS_COUNT) return null;
  return { from, count };
}

export function parseFragmentParams(searchParams) {
  const url = searchParams.get('u');
  const signature = searchParams.get('s');
  if (!url || !signature) return null;
  if (url.length > 4096 || !/^[0-9a-f]{64}$/i.test(String(signature))) return null;
  return { url, signature: signature.toLowerCase() };
}

/* The only fragment URLs accepted come from verified TunReplay CDN responses. */
export function validateFragmentUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || ''));
  } catch (e) {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.hash || parsed.port) return null;
  if (ALLOWED_FRAGMENT_HOSTS.indexOf(parsed.hostname) === -1) return null;
  if (!/^\/file\/[a-f0-9]{8,}\.mp4$/.test(parsed.pathname)) return null;

  const keys = Array.from(parsed.searchParams.keys());
  if (keys.length !== 1 || keys[0] !== 'token') return null;
  if (!/^[A-Za-z0-9_-]{16,}$/.test(parsed.searchParams.get('token') || '')) return null;
  return parsed.href;
}

/* Reject anything other than a simple, bounded byte range. */
export function validateRangeHeader(value) {
  if (!value) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(String(value).trim());
  if (!match) return false;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;
  if (!Number.isSafeInteger(start) || start < 0) return false;
  if (end !== null && (!Number.isSafeInteger(end) || end < start)) return false;
  if (end !== null && end - start > 64 * 1024 * 1024) return false;
  return `bytes=${start}-${end === null ? '' : end}`;
}
