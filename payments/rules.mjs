// What krylabs.com/pay sells, and what a buyer must give. payments/server.mjs enforces this; the
// script on src/pages/pay.astro imports the same module, so the page shows the price the server
// charges, catches a mistake next to its field with the same words, and the two never disagree.
//
// Only these fixed-price offers are paid here. Anything else is quoted and invoiced by hand.

export const CURRENCY = 'USD';

/** The offers, by the id the page sends. `cents` is what is charged; `was` is shown struck through. */
export const OFFERS = {
  audit: { name: 'iOS App Audit', cents: 200_00 },
  call: { name: '30-minute call', cents: 79_00, was: 99_00 },
};

export const MAX_LENGTH = { name: 80, email: 120, phone: 20 };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?\d{8,15}$/;

/** The offer with this id, or null. Own keys only, so "constructor" or "__proto__" is not an offer. */
export const offerFor = (id) => (typeof id === 'string' && Object.hasOwn(OFFERS, id) ? OFFERS[id] : null);

/** 20000 → "$200", 7950 → "$79.50". */
export const dollars = (cents) =>
  new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: CURRENCY,
    minimumFractionDigits: cents % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(cents / 100);

/** The buyer's details as they are checked and stored: spaces collapsed, the phone's formatting removed. */
export function tidy(raw) {
  const text = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  return {
    offer: text(raw.offer),
    name: text(raw.name),
    email: text(raw.email),
    phone: text(raw.phone).replace(/[\s()-]/g, ''),
  };
}

/** `[field, message]` for the first thing wrong with tidied details, or null when they will do. */
export function problemWith(d) {
  if (!offerFor(d.offer)) return ['offer', 'Pick the audit or the call.'];
  const long = Object.keys(MAX_LENGTH).find((k) => d[k].length > MAX_LENGTH[k]);
  if (long) return [long, `Keep this to ${MAX_LENGTH[long]} characters.`];
  if (d.name.length < 2) return ['name', 'Add your name.'];
  if (!EMAIL.test(d.email)) return ['email', 'Check your email address.'];
  if (d.phone && !PHONE.test(d.phone)) return ['phone', 'Check your phone number, or leave it empty.'];
  return null;
}

// ---------------------------------------------------------------- products
// Sold from an account at krylabs.com/account, to a buyer signed in with Google, and charged
// in rupees. payments/store.mjs enforces all of this; the pages import the same module.

/** `paise` is what is charged. `file` names the download, `page` is where it is sold. */
export const PRODUCTS = {
  hovercat: { name: 'HoverCat', paise: 499_00, currency: 'INR', file: 'HoverCat', page: '/hovercat/' },
};

/** The product with this id, or null. Own keys only, as with offers. */
export const productFor = (id) => (typeof id === 'string' && Object.hasOwn(PRODUCTS, id) ? PRODUCTS[id] : null);

/** Anything with a price here, offer or product, as `{ name, amount, currency }`, or null. */
export function itemFor(id) {
  const offer = offerFor(id);
  if (offer) return { name: offer.name, amount: offer.cents, currency: CURRENCY };
  const product = productFor(id);
  return product ? { name: product.name, amount: product.paise, currency: product.currency } : null;
}

/** 49900 → "₹499", 24950 → "₹249.50". */
export const rupees = (paise) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: paise % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(paise / 100);

/** An amount in its currency's smallest unit, as people read it. */
export const money = (amount, currency) => (currency === 'INR' ? rupees(amount) : dollars(amount));

/** A build's version as the owner types it: "1.1" or "1.1.0". It becomes part of a file name. */
export const VERSION = /^\d{1,4}(\.\d{1,4}){1,3}$/;

// ---------------------------------------------------------------- the video cashback
// A buyer who posts a video of HoverCat gets part of the price back, once per purchase.
//   share:      the part of the price refunded
//   keepDays:   how long the post has to stay up
//   reviewDays: how long a claim waits for an answer, in working days
//   maxTries:   how many posts one purchase can send in before it takes an email
export const CASHBACK = { share: 0.5, keepDays: 30, reviewDays: 3, maxTries: 3 };

/** What comes back on a purchase of this many paise. Half of ₹499 is ₹249.50, so no rounding up. */
export const cashbackFor = (paid) => Math.floor(paid * CASHBACK.share);

/** Where the video can be posted, by the host its link carries. */
export const PLATFORMS = {
  'instagram.com': 'Instagram',
  'youtube.com': 'YouTube',
  'youtu.be': 'YouTube',
  'tiktok.com': 'TikTok',
  'x.com': 'X',
  'twitter.com': 'X',
  'facebook.com': 'Facebook',
  'fb.watch': 'Facebook',
  'linkedin.com': 'LinkedIn',
  'threads.net': 'Threads',
  'threads.com': 'Threads',
};

/** "Instagram, YouTube, TikTok, X, Facebook, LinkedIn or Threads". */
export const platformList = new Intl.ListFormat('en-GB', { type: 'disjunction' }).format([...new Set(Object.values(PLATFORMS))]);

// Razorpay keeps the link in the refund's notes, and a note holds 256 characters at most.
export const MAX_POST_URL = 250;

/** The link as it is checked and stored. */
export const tidyPost = (raw) => String(raw ?? '').trim();

/** "Instagram" for a link to a post there, or null for anything else. */
export function platformOf(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m|mobile|vm|vt)\./, '');
  if (!Object.hasOwn(PLATFORMS, host)) return null;
  // The site's front page is not a post.
  if (url.pathname.replace(/\/+$/, '') === '') return null;
  return PLATFORMS[host];
}

/**
 * One post, however its link was written: with or without www, a trailing slash or the
 * tracking a share button adds. Two links with the same key are the same post. YouTube keeps
 * its video id, which lives in the query.
 */
export function postKey(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return String(link).toLowerCase();
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|mobile|vm|vt)\./, '');
  const video = host === 'youtube.com' ? url.searchParams.get('v') : null;
  return `${host}${url.pathname.replace(/\/+$/, '')}${video ? `?v=${video}` : ''}`;
}

/** What is wrong with a tidied link, in words for the buyer, or null when it will do. */
export function postProblem(link) {
  if (!link) return 'Paste the link to your post.';
  if (link.length > MAX_POST_URL) return `Keep the link to ${MAX_POST_URL} characters.`;
  if (!platformOf(link)) return `Paste the full https link to your public post on ${platformList}.`;
  return null;
}
