/* HMAC signatures for rewritten CDN fragment URLs.
 *
 * The browser only ever sees a signed URL produced by the /parts response.
 * It cannot fabricate or alter an upstream URL, and an altered signature is
 * rejected before any upstream request is made.
 */

const encoder = new TextEncoder();

function keyMaterial(secret) {
  if (typeof secret !== 'string' || secret.length < 16) {
    throw new Error('FRAGMENT_SIGNING_KEY is missing or too short (minimum 16 characters).');
  }
  return encoder.encode(secret);
}

async function hmacHex(secret, value) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyMaterial(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return Array.from(new Uint8Array(signature)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function signFragmentUrl(secret, url) {
  return hmacHex(secret, url);
}

export async function verifyFragmentUrl(secret, url, signature) {
  if (!/^[0-9a-f]{64}$/i.test(String(signature || ''))) return false;
  const expected = await hmacHex(secret, url);
  const given = String(signature).toLowerCase();
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  }
  return difference === 0;
}
