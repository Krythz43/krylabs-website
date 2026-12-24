// What the account pages and the HoverCat page share: calls to the payments service
// (payments/server.mjs, behind /pay/api/), Google's sign-in button and Razorpay's checkout.
// Both third-party scripts are fetched only when they are needed, so a page that is only
// read loads nothing from Google or Razorpay.

import { site } from '../lib/site';

export type Answer<T = Record<string, any>> = { status: number; body: T };
export type User = { name: string; email: string; picture: string; admin: boolean };
export type Cashback = {
  amount: number;
  currency: string;
  state: 'open' | 'pending' | 'paid' | 'rejected' | 'closed';
  url: string | null;
  platform: string | null;
  reason: string | null;
  at: string | null;
  decided_at: string | null;
  tries_left: number;
};
export type ProductFacts = {
  owned: boolean;
  on_sale: boolean;
  release: { version: string; size: number; sha256: string; at: string } | null;
  cashback: Cashback | null;
  share: { url: string; bought: number } | null;
};
export type Purchase = {
  id: string;
  item: string;
  name: string;
  amount: number;
  currency: string;
  at: string | null;
  payment_id: string;
  refunded: number;
  state: 'paid' | 'part_refunded' | 'refunded';
  download: boolean;
};
export type Me = { user: User; purchases: Purchase[]; products: Record<string, ProductFacts> };
export type Shop = {
  accounts: boolean;
  google_client_id: string | null;
  mode: 'test' | 'live';
  products: Record<string, { name: string; amount: number; currency: string; cashback: number; on_sale: boolean; version: string | null; size: number | null }>;
};

export const contact = site.email;

/** One call to the payments service. Never rejects: a dropped connection is status 0. */
export function api<T = Record<string, any>>(method: 'GET' | 'POST', route: string, body?: object): Promise<Answer<T>> {
  return fetch(`/pay/api/${route}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  }).then(
    (r) =>
      r
        .json()
        .catch(() => ({}))
        .then((b) => ({ status: r.status, body: b as T })),
    () => ({ status: 0, body: {} as T }),
  );
}

let shop: Promise<Shop | null> | null = null;
/** What is on sale and how sign-in is set up. Null when the service cannot be reached. */
export const getShop = () => (shop ??= api<Shop>('GET', 'store').then((r) => (r.status === 200 ? r.body : ((shop = null), null))));

/** The signed-in account with what it owns, or null when nobody is signed in. */
export const getMe = () => api<Me>('GET', 'me').then((r) => (r.status === 200 ? r.body : null));

export const signOut = () => api('POST', 'auth/signout', {});

// A script is loaded once. A failed load is forgotten, so the next try can succeed (after the
// visitor allows the domain in a blocker, for instance).
const loading = new Map<string, Promise<void>>();
function script(src: string): Promise<void> {
  let p = loading.get(src);
  if (!p) {
    p = new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        loading.delete(src);
        s.remove();
        reject(new Error(`${src} did not load`));
      };
      document.head.appendChild(s);
    });
    loading.set(src, p);
  }
  return p;
}

/**
 * Draws Google's own "Continue with Google" button inside `holder`. When the visitor picks an
 * account, the credential Google returns is checked by the payments service, which answers
 * with the session cookie; `onUser` then gets who signed in. `say` gets anything worth telling
 * the visitor. Resolves to false when sign-in cannot be offered at all.
 */
export async function googleButton(holder: HTMLElement, onUser: (u: User) => void, say: (text: string) => void): Promise<boolean> {
  const s = await getShop();
  if (!s?.accounts || !s.google_client_id) {
    say(`Sign-in is not available right now. Try again in a little while, or write to ${contact}.`);
    return false;
  }
  try {
    await script('https://accounts.google.com/gsi/client');
  } catch {
    say('Google\'s sign-in did not load. If a content blocker is on, allow accounts.google.com and reload the page.');
    return false;
  }
  const google = (window as any).google;
  google.accounts.id.initialize({
    client_id: s.google_client_id,
    ux_mode: 'popup',
    auto_select: false,
    callback: async (answer: { credential?: string }) => {
      if (!answer.credential) return say('Google did not finish the sign-in. Try again.');
      say('Signing you in…');
      const res = await api<{ user: User; error?: string }>('POST', 'auth/google', { credential: answer.credential });
      if (res.status === 200) {
        say('');
        onUser(res.body.user);
      } else {
        say(res.body.error || `Could not sign you in. Try again, or write to ${contact}.`);
      }
    },
  });
  holder.replaceChildren();
  google.accounts.id.renderButton(holder, {
    type: 'standard',
    theme: 'outline',
    size: 'large',
    shape: 'pill',
    text: 'continue_with',
    logo_alignment: 'left',
    width: Math.min(320, Math.max(220, holder.clientWidth || 280)),
  });
  return true;
}

type Order = { id: string; amount: number; currency: string; key_id: string; name: string; prefill: { name: string; email: string } };
type Paid = { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string };
export type Outcome = { state: 'paid'; payment_id: string } | { state: 'owned' } | { state: 'closed' } | { state: 'stuck'; payment_id?: string };

/**
 * Buys a product for the signed-in account: asks the service for an order, opens Razorpay's
 * checkout on it, then has the service confirm the payment with Razorpay before calling it
 * paid. `say` is told what is happening in words for the buyer. Resolves once there is
 * nothing more this page can do: paid, already owned, window closed, or stuck (told why).
 */
export async function checkout(product: string, opts: { via?: string | null; color: string; say: (text: string) => void }): Promise<Outcome> {
  const { say } = opts;
  say('Starting the payment…');
  // Checkout first: if it cannot load (a blocker, a flaky connection), no order is made.
  try {
    await script('https://checkout.razorpay.com/v1/checkout.js');
  } catch {
    say(`Razorpay's checkout did not load. If a content or tracker blocker is on, allow checkout.razorpay.com and try again, or write to ${contact}.`);
    return { state: 'stuck' };
  }
  const Razorpay = (window as any).Razorpay;
  if (!Razorpay) {
    say(`Razorpay's checkout did not load. Reload the page and try again, or write to ${contact}.`);
    return { state: 'stuck' };
  }

  const made = await api<Order & { error?: string; owned?: boolean }>('POST', 'buy', { product, via: opts.via ?? undefined });
  if (made.status === 409 && made.body.owned) return { state: 'owned' };
  if (made.status !== 200) {
    say(made.status === 0 ? 'Could not reach krylabs.com. Nothing was charged. Check your connection and try again.' : made.body.error || `Payments are down for a moment. Nothing was charged. Try again shortly, or write to ${contact}.`);
    return { state: 'stuck' };
  }
  const order = made.body;

  return new Promise<Outcome>((resolve) => {
    let paid = false;

    // Once Razorpay has taken the money, a confirmation that has not settled (Razorpay still
    // processing, a dropped connection) is tried again rather than given up on.
    const confirm = (r: Paid, attempt = 0) => {
      say(attempt ? 'Still confirming the payment with Razorpay…' : 'Confirming the payment with Razorpay…');
      const stuck = (why: string) => {
        say(`${why} If money left your account, it is safe: your account page will show the purchase once Razorpay confirms it. If it does not, write to ${contact} and quote payment ID ${r.razorpay_payment_id}.`);
        resolve({ state: 'stuck', payment_id: r.razorpay_payment_id });
      };
      const again = (why: string) => (attempt >= 4 ? stuck(why) : void setTimeout(() => confirm(r, attempt + 1), 2000 * 2 ** attempt));
      api<{ error?: string }>('POST', 'verify', r).then((res) => {
        // 409: an earlier try got through even though its answer did not.
        if (res.status === 200 || res.status === 409) {
          say('');
          resolve({ state: 'paid', payment_id: r.razorpay_payment_id });
        } else if (res.status === 0) again('Could not reach krylabs.com to confirm the payment.');
        else if (res.status >= 500 || res.status === 429) again(res.body.error || 'Could not confirm the payment yet.');
        else stuck(res.body.error || 'Could not confirm the payment.');
      });
    };

    const rzp = new Razorpay({
      key: order.key_id,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      name: site.name,
      description: order.name,
      image: `${location.origin}/logo.png`,
      prefill: order.prefill,
      notes: { offer: product },
      theme: { color: opts.color },
      handler: (r: Paid) => {
        paid = true;
        confirm(r);
      },
      modal: {
        ondismiss: () => {
          if (paid) return;
          say('The payment window was closed. If you finished paying with your bank, it can take a minute to arrive, so do not pay again: reload this page instead. Otherwise, press Buy to try again.');
          resolve({ state: 'closed' });
        },
      },
    });
    rzp.on('payment.failed', (r: any) => {
      const why = r?.error?.description;
      say(`${why ? why + ' ' : ''}Try again in the payment window, or write to ${contact} for another way to pay.`);
    });
    say('');
    rzp.open();
  });
}

type Kid = Node | string | null | false | undefined;
/**
 * Makes an element. Text always goes in as text, never as markup, so a name, an email or a
 * link someone typed cannot turn into HTML on the page.
 */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Kid[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === false || value === null || value === undefined) continue;
    if (key === 'class') el.className = String(value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  el.append(...(kids.filter((k) => k !== null && k !== false && k !== undefined) as (Node | string)[]));
  return el;
}

/** 1536000 → "1.5 MB". */
export const megabytes = (bytes: number) => `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;

/** "2026-12-24T10:00:00Z" → "24 December 2026", in the reader's own time zone. */
export const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '');
