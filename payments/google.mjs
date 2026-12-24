// Checks the credential "Sign in with Google" hands a page: a Google ID token, which is a JWT
// signed with one of Google's published keys. No package needed: fetch the keys, check the
// RS256 signature, then check that the token was made for this site and is still good.

import crypto from 'node:crypto';

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/**
 * Returns `verify(token)`, which resolves to `{ sub, email, name, picture }` for a token Google
 * signed for `clientId`, and rejects with an Error whose `why` says what was wrong otherwise.
 * `certsUrl` is only changed by the tests, to point at a stand-in for Google.
 */
export function makeGoogleVerifier({ clientId, certsUrl = 'https://www.googleapis.com/oauth2/v3/certs' }) {
  let keys = new Map(); // kid -> public key
  let freshUntil = 0;
  let lastFetch = 0;
  let loading = null;

  // Google rotates its keys every few days and says how long a copy may be kept.
  function load() {
    loading ??= (async () => {
      try {
        lastFetch = Date.now();
        const res = await fetch(certsUrl, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`google certs answered ${res.status}`);
        const body = await res.json();
        const next = new Map();
        for (const jwk of body.keys ?? []) {
          if (jwk.kty === 'RSA' && typeof jwk.kid === 'string') next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
        }
        if (!next.size) throw new Error('google certs held no keys');
        keys = next;
        const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 3600);
        freshUntil = Date.now() + Math.min(Math.max(maxAge, 300), 86_400) * 1000;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  async function keyFor(kid) {
    // A stale copy still works if Google cannot be reached; an empty one cannot.
    if (Date.now() > freshUntil) {
      await load().catch((err) => {
        if (!keys.size) throw err;
      });
    }
    // A key id we have not seen is usually a rotation. Ask again, but not on every bad token.
    if (!keys.has(kid) && Date.now() - lastFetch > 60_000) await load().catch(() => {});
    return keys.get(kid) ?? null;
  }

  return async function verify(token) {
    const fail = (why) => Object.assign(new Error(`google sign-in: ${why}`), { why });
    if (typeof token !== 'string' || token.length > 4096) throw fail('not a token');
    const parts = token.split('.');
    if (parts.length !== 3) throw fail('not a token');
    let header;
    let claims;
    try {
      header = decode(parts[0]);
      claims = decode(parts[1]);
    } catch {
      throw fail('unreadable token');
    }
    // Only RS256: a token that names another algorithm (or "none") is refused before any key is used.
    if (header?.alg !== 'RS256' || typeof header.kid !== 'string') throw fail('wrong algorithm');
    if (!claims || typeof claims !== 'object') throw fail('unreadable token');

    let key;
    try {
      key = await keyFor(header.kid);
    } catch {
      throw fail('could not fetch the signing keys');
    }
    if (!key) throw fail('unknown signing key');
    const signed = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!signed) throw fail('bad signature');

    const now = Date.now() / 1000;
    if (!ISSUERS.has(claims.iss)) throw fail('wrong issuer');
    if (claims.aud !== clientId) throw fail('made for another site');
    if (!(Number(claims.exp) > now - 60)) throw fail('expired');
    if (Number(claims.iat) > now + 300) throw fail('dated in the future');
    if (typeof claims.sub !== 'string' || !/^\d{1,64}$/.test(claims.sub)) throw fail('no account id');
    if (claims.email_verified !== true && claims.email_verified !== 'true') throw fail('email not verified');
    if (typeof claims.email !== 'string' || claims.email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(claims.email)) throw fail('no email');

    const email = claims.email.toLowerCase();
    const name = String(claims.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || email.split('@')[0];
    // The picture is shown on the account page, so only Google's own image host is kept.
    const picture = /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\//.test(String(claims.picture ?? '')) ? String(claims.picture).slice(0, 500) : '';
    return { sub: claims.sub, email, name, picture };
  };
}
