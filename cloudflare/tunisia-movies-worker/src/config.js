/* Static configuration for the Tunisia Movies streaming proxy.
 *
 * Nothing in this project reads the existing Live TV proxy configuration.
 * The upstream host and watch IDs below were verified against
 * data/tunisia-movies.json and the live TunReplay API on 2026-12-14.
 */

export const UPSTREAM_ORIGIN = 'https://cdn154.thechessroom.site';

/* Verified fragment CDN host observed in /api/watch/{id}/parts responses. */
export const ALLOWED_FRAGMENT_HOSTS = Object.freeze(['cdn4.telesco.pe']);

/* 61 watch IDs from data/tunisia-movies.json (ids 912..972, all 61 present). */
export const ALLOWED_WATCH_IDS = Object.freeze([
  912, 913, 914, 915, 916, 917, 918, 919, 920, 921, 922, 923, 924, 925, 926,
  927, 928, 929, 930, 931, 932, 933, 934, 935, 936, 937, 938, 939, 940, 941,
  942, 943, 944, 945, 946, 947, 948, 949, 950, 951, 952, 953, 954, 955, 956,
  957, 958, 959, 960, 961, 962, 963, 964, 965, 966, 967, 968, 969, 970, 971,
  972
]);

export const WATCH_ID_SET = new Set(ALLOWED_WATCH_IDS);

/* Only these proxy endpoints exist. No arbitrary upstream path is accepted. */
export const ENDPOINTS = Object.freeze([
  'manifest', 'init', 'parts', 'decryption-key', 'fragment'
]);
export const ENDPOINT_SET = new Set(ENDPOINTS);

export const DEFAULT_ALLOWED_ORIGINS = Object.freeze([
  'https://khemirix.com',
  'https://www.khemirix.com'
]);

export const MAX_PARTS_COUNT = 64;
export const MAX_FROM_INDEX = 100000;

export function configuredOrigins(env) {
  const raw = String((env && env.ALLOWED_ORIGINS) || '').trim();
  if (!raw) return DEFAULT_ALLOWED_ORIGINS.slice();
  return raw.split(',').map((value) => value.trim().replace(/\/+$/, '')).filter(Boolean);
}

export function devOriginsEnabled(env) {
  return String((env && env.ALLOW_DEV_ORIGINS) || '').toLowerCase() === 'true';
}
