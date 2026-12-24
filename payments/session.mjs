// Who is signed in: a cookie holding the Google account id and an expiry, signed with a secret
// only this service has. Nothing is stored: a cookie that verifies is the session.
//
// HttpOnly, so no script on a page can read it. Secure, so it never travels over plain http
// (browsers make an exception for localhost). SameSite=Lax, so another site's form or script
// cannot send it along with a POST; a plain link to the download still carries it.

import crypto from 'node:crypto';

export function makeSessions({ secret, days = 30, name = 'kl_session', path = '/pay/api' }) {
  const mac = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const maxAge = days * 86_400;
  const flags = `Path=${path}; HttpOnly; Secure; SameSite=Lax`;
  const pattern = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`);

  const token = (sub, now = Date.now()) => {
    const payload = Buffer.from(JSON.stringify({ s: sub, e: Math.floor(now / 1000) + maxAge })).toString('base64url');
    return `${payload}.${mac(payload)}`;
  };

  return {
    token,
    /** The account id a Cookie header vouches for, or null. */
    read(cookieHeader, now = Date.now()) {
      const found = pattern.exec(String(cookieHeader ?? ''));
      if (!found) return null;
      const [payload, signature, extra] = found[1].split('.');
      if (!payload || !signature || extra !== undefined) return null;
      const want = Buffer.from(mac(payload));
      const got = Buffer.from(signature);
      if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
      try {
        const { s, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return typeof s === 'string' && Number(e) > now / 1000 ? s : null;
      } catch {
        return null;
      }
    },
    /** Set-Cookie values that sign an account in, and out. */
    set: (sub) => `${name}=${token(sub)}; Max-Age=${maxAge}; ${flags}`,
    clear: () => `${name}=; Max-Age=0; ${flags}`,
  };
}
