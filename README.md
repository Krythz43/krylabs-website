# krylabs-website

The Krylabs studio site, [krylabs.com](https://krylabs.com). Astro 5, compiled to static HTML,
served by Caddy on the droplet. No client-side framework; one short inline script on every page
(the nav hairline and the click counts, see [Traffic](#traffic)), the brief form's script on the
home page, the pay form's bundled module on `/pay/` (see [Payments](#payments)), the scripts of the
HoverCat and account pages (see [Accounts and the HoverCat store](#accounts-and-the-hovercat-store)), and a short
one on build notes that highlights the current section in the margin.

Split out of `MatchMyVibe-Backend` on 2026-08-02. History before that date lives in that repo.

## Commands

```bash
npm install        # install deps
npm run dev        # dev server with HMR → http://localhost:4321
npm run build      # static build → ./dist (also renders the /og/*.png images)
npm run preview    # serve ./dist to sanity-check the build
npm run sync       # refresh App Store data + screenshots (see below), then commit the result
npm run traffic    # visits, pages and contact clicks from Caddy's access log (see Traffic)
npm start          # zero-dependency production server → http://127.0.0.1:3070
npm test           # the payments service, end to end against stand-ins for Razorpay and Google
```

## Hosting

**The live site is on the droplet, not the laptop** (topology settled 2026-08-04):

- `krylabs.com` + `www` CNAME to the `leadoven-prod` tunnel → droplet `leadoven-prod-blr1`
  (ssh alias `leadoven`) → Caddy on `:3070` serving `/opt/krylabs-website/dist` (config: this
  repo's `Caddyfile`).
- The Caddy `@api` matcher proxies the legacy apex paths (`/api`, `/auth`, `/health`, `/config`,
  `/eventsweb`, `/events`, `/event-detail`, `/_next`) to the Go API, which runs on the same droplet
  (`127.0.0.1:8080`). Already-shipped app builds call the apex and can't be updated retroactively;
  new builds call `api.krylabs.com`.
- Caddy loads `/etc/caddy/Caddyfile`, not this repo's copy, and that file also serves another
  site. After changing the `:3070` block here, copy the change into that file and run
  `systemctl restart caddy` (the admin endpoint is off, so `caddy reload` does not work).
- The Caddy `@pay` matcher proxies `/pay/api/*` to the payments service on `127.0.0.1:3073`
  (see [Payments](#payments)). Sign-in, the account and the HoverCat download are routes of the same
  service under the same prefix, so they needed no change to Caddy.
- The laptop still runs `krylabs-website` under PM2 on `127.0.0.1:3070`, but nothing routes
  public traffic to it. Restarting it does **not** deploy.

### Deploy

```bash
git push                                                              # from wherever you edited
ssh leadoven 'cd /opt/krylabs-website && git pull && npm ci && npm run build'
```

`dist/` is gitignored, so the build runs on the droplet. A change under `payments/` also needs
`systemctl restart krylabs-pay` there. Caddy serves the files directly, no
service restart needed. The build needs no network: fonts, screenshots and store data are all
committed. Every package is a `dependency` (none are dev-only) because all of them are needed
to build, and a `NODE_ENV=production` install must not skip any.

## Where things live

```
src/
├── content/
│   ├── apps/*.md          # one file per app = one page at /<slug> + one row on the home page (unless `home: false`)
│   ├── products/*.md      # web products: a tile on /about and the home page (unless `home: false`), links out
│   └── posts/*.md         # build notes at /writing/<slug>
├── content.config.ts      # the schemas for the three collections
├── assets/
│   ├── appstore/          # `npm run sync` output: appstore.json + <slug>/*.webp (640px, committed)
│   ├── icons/             # app icons (png/jpg, see below) and svg marks for web products
│   ├── products/          # one screenshot of each web product's live site
│   └── krithick-santhosh.jpg
├── components/            # Strip (phone screenshots), AppRow, AppFacts, ProductTile, Defs, Faq, Stack, Founder, PostItem, Socials
├── layouts/Base.astro     # <head> meta/OG/JSON-LD, nav, footer, the one script
├── layouts/Legal.astro    # wrapper for /legal/* and the BubbleNest /privacy + /terms pages
├── lib/
│   ├── site.ts            # name, email, address, socials, date helpers
│   ├── appstore.ts        # reads the snapshot + resolves screenshot imports
│   ├── apps.ts            # getApps()/getPosts() (checked + sorted), reserved slugs, links, section ids
│   ├── palette.json       # brand colours for the renderers that cannot read CSS (og.ts, make-logo)
│   ├── jsonld.ts          # Organization / Person / SoftwareApplication / BlogPosting builders
│   └── og.ts              # satori + resvg renderer for /og/*.png
├── pages/
│   ├── index.astro, about.astro, 404.astro
│   ├── pay.astro          # /pay/: buy the audit or the call through Razorpay (see Payments)
│   ├── hovercat.astro     # /hovercat/: HoverCat's page, where it is sold (see Accounts and the HoverCat store)
│   ├── account/           # /account/: a buyer's purchases and downloads; /account/admin/: the owner's view
│   ├── [app].astro        # /reelmark, /bubblenest, /blockbud, /cocotree, /amara, /oneatatime
│   ├── skills.astro       # /skills/: the Claude Code skills, published and in-house
│   ├── writing/           # index + [slug]
│   ├── og/[slug].png.ts   # build-time Open Graph images, one per page
│   ├── bubblenest/download.astro   # store splitter (standalone, no layout on purpose)
│   ├── privacy.astro, terms.astro  # BubbleNest app legal pages (store-listing URLs)
│   └── legal/             # company legal: terms, privacy, refunds, shipping, pricing, contact
└── styles/global.css      # the whole design system
scripts/sync-appstore.mjs  # pulls listing data + screenshots from the iTunes lookup API
scripts/traffic.mjs        # reads Caddy's access log: visits, pages, referrers, contact clicks
scripts/make-logo.mjs      # renders public/logo.png (the Organization logo in JSON-LD)
public/                    # copied verbatim into dist/ (see below)
server.js                  # zero-dependency static server (fallback; Caddy is the origin)
payments/                  # the service behind /pay/api/: Razorpay, accounts, the HoverCat download; tests; systemd unit
```

### Adding or changing an app

1. Edit or add `src/content/apps/<slug>.md`. The slug is the URL.
2. If it is on the App Store, put its track id in the entry as `storeId:`, run `npm run sync`,
   and commit `src/assets/appstore/`. The build fails if an entry's `storeId` has no matching
   snapshot (or the other way round), so a forgotten sync cannot ship.
3. Put the icon under `src/assets/icons/` as a **PNG or JPEG** and reference it from the entry's
   `icon:` field; the page, the home row and the OG image all use that one import. It cannot be an
   SVG: the content layer turns SVGs into components with no file path, and the OG renderer
   needs the file. (Web product icons are not used in OG images, so those can stay SVG.)

Store facts on the site (version, updated date, price, minimum OS, screenshots) all come from
the snapshot, so a new release is `npm run sync` + commit + deploy.

`home: false` in an app or product entry keeps it off the home page without touching its own page or
its tile on /about. The founder picked what the home page shows on 2026-12-28. Sykyu Cats has no
apps entry (it is sold from `hovercat.astro`), so its row is written in `index.astro`.

Each `sections:` entry becomes a section with an anchor id, the slugified heading unless the entry
sets `id:`. The entries set the ids the previous pages exposed (`#features`, `#how-it-works`,
`#how`), so old links keep working; the legal block is `#legal` with a `#privacy` anchor. The build
fails on duplicate or reserved ids, and on an app slug that would collide with an existing page,
a public file, an apex path the Caddyfile proxies to the API, or a home-page section id.

### The home page's sales content

Everything a client reads on the home page is an array at the top of `src/pages/index.astro`.

The sections follow the questions a buyer asks, in the order they ask them: can this person do
it (track record), show me (work, then web products), who is it (founder), how do I start (start small, services),
how will it run (how it works, what you can count on), with what (stack), what about... (FAQ),
then writing and contact. The order is one list, `order`, which also sets the alternating bands.

- **Track record** is written as the checks worth making before hiring an iOS developer, each
  answered with something the reader can verify: live apps, updates in the past year (computed
  from the App Store snapshot at build time), work at scale, releases and crashes, public code.
- **Stack** (`Stack.astro`) is a dark card with one bubble per tool, modelled on Frame Sixty's
  stack section. The bubbles are hand-placed in three arrangements (`wide` above 760px, `mid`
  down to 480px, `phone` below), each scaled to the card's width, so labels never render
  under 12px. Adding a tool means placing a circle in all three.
- **FAQ** (`Faq.astro`) is an accordion of `<details>`, and the same questions are emitted as
  `FAQPage` structured data. The first eight are Frame Sixty's iOS FAQ, copied at the founder's
  request; the comment above the `faq` array lists every place the wording departs from theirs
  and why. Keep an answer only while it is true of this studio.

Three more are waiting on facts only the founder has:

- **`offers`** (the "Start small" section): each fixed-scope project has a `length` and an
  optional `price`. With no `price` the line reads "Fixed price, agreed before work starts".
  Set `price: 'From ₹…'` (or rupees and dollars together) to print a figure instead.
- **`testimonials`**: empty, so the "In their words" section is not rendered. Add
  `{ quote, name, role, href }` entries, with the person's permission, and it appears after
  the work.
- **`bookingUrl`** in `src/lib/site.ts`: `null`, so there is no "Book a call" link. Set it
  to a scheduling page and the link appears in the contact section.

An app's `built:` line in `src/content/apps/<slug>.md` is the "Built with" sentence on its home
row. It is for readers who are hiring, so it lists what the app is made of; keep it to things
the code really does.

The contact section's brief form has no server. Its script writes the answers into one message
and hands it to WhatsApp, the visitor's mail app or the clipboard. Without JavaScript the form
stays hidden and the email and WhatsApp links under it are the way in.

### `public/` — not just assets

`public/` holds pages carried over from the pre-Astro site that are **referenced by app store /
Play Console listings and must not move**. They are plain HTML kept at directory paths so their
URLs are byte-identical to before:

| URL | File |
| --- | --- |
| `/contact` | BubbleNest contact page (`public/contact/index.html`) |
| `/bubblenest/delete-account` | Google Play *Data safety* requirement |
| `/bubblenest/child-safety` | Google Play *child safety standards* requirement |
| `/reelmark/tos`, `/reelmark/privacypolicy` | App Store listing |
| `/blockbud/privacy.html`, `/blockbud/terms.html` | BlockBud legal (the index is now an Astro page) |
| `/oneatatime/privacy.html`, `/oneatatime/terms.html`, `/oneatatime/support.html` | One legal + support |
| `/static/css/style.css`, `/static/js/app.js` | the stylesheet those pages load |

## Payments

`/pay/` sells the two fixed-price offers, the iOS App Audit and the 30-minute call, in US
dollars: pick one, give a name and an email, then Razorpay's checkout (cards; UPI and netbanking
are rupee-only). A link can pick the offer: `https://krylabs.com/pay/?offer=call`. Anything else
is quoted and invoiced by hand, not paid here.

- **`payments/server.mjs`** holds the Razorpay key secret, which a static site cannot. Zero
  dependencies, like `server.js`. It creates the order (`POST /pay/api/order`), and before the
  page says "Paid" it checks the checkout's signature against an order it created itself, refuses
  a second confirmation of the same order, and asks Razorpay that the payment was captured for
  the right amount, capturing it itself if it is only authorized (`POST /pay/api/verify`).
  `POST /pay/api/webhook` files Razorpay's own record of each payment against this page's
  orders, captures one the page never confirmed (the payer closed the tab), and ignores
  everything else on the account. `GET /pay/api/health` says whether it runs on live or test
  keys. An order never has a second payment captured, so a payment approved late, after the
  payer tried again another way, is left for Razorpay to refund.
- **`payments/rules.mjs`** holds the offers and their prices, the field rules and their
  messages. The service charges from it and the page's script and the pricing page import it, so
  the price shown is the price charged, as long as both are deployed together: a price change is
  a one-line edit there, then the usual build and a `systemctl restart krylabs-pay`.
- **The price is the server's.** The page sends only which offer; any amount in the request is
  ignored. The offer and the buyer's details ride along in the order's notes, so the Razorpay
  dashboard (Transactions → the payment → Notes) shows who bought what.
- **The ledger** is `invoice-payments.jsonl` in the service's state directory (named when the
  page took invoices): every order, confirmation and webhook, one JSON line each. It is also how
  the service remembers its orders across a restart.
- **On the droplet** it runs as the systemd unit in `payments/krylabs-pay.service`, reading its
  keys from a root-only environment file that is never in git. Copy the unit to
  `/etc/systemd/system/` when it changes, then `systemctl daemon-reload`.
- **Checkout.js** is only fetched when Pay is pressed, so a visit to `/pay/` loads nothing from a
  third party (see `/legal/privacy/`).
- **In Razorpay** the webhook for this service is `https://krylabs.com/pay/api/webhook`, with the
  events `payment.authorized`, `payment.captured`, `payment.failed`, `refund.created`,
  `refund.processed` and `refund.failed`, and the secret in `RAZORPAY_WEBHOOK_SECRET`. It was only
  created on 2026-12-24: until then the secret was set here but Razorpay had no webhook pointing
  at it, so nothing was ever delivered. `GET /pay/api/health` saying `"webhook": true` means the
  secret is set, not that Razorpay is sending. To see what Razorpay has, ask its API from the
  droplet: `curl -u "$RAZORPAY_KEY_ID:$RAZORPAY_KEY_SECRET" https://api.razorpay.com/v1/webhooks`.
  The account's other webhook belongs to Comet. Webhooks are account-wide, so Comet's payments
  arrive here too and are answered and dropped.
- Each visitor (an IPv6 one by its /64) can start 8 payments and send 20 confirmations a minute.

## Accounts and the HoverCat store

HoverCat, the Mac desktop cat, is sold at `/hovercat/` for ₹499 as a `.dmg` that only its buyers
can download. A buyer signs in with Google, pays through Razorpay, and finds the download at
`/account/`, now and later. A buyer who posts a video of the cat gets half the price back.

**The pages**

- **Two names.** The cats are called Sykyu Cats (the owner's name for them, 2026-12-24), with the
  line "Just a bunch of useful, cute cats that roam over your desktop." That is the headline, the
  buy button and the share card. HoverCat is the Mac app they come in: it stays the name of the
  thing sold (`PRODUCTS.hovercat.name`), of the download, of the receipt and in the legal pages, and
  the page says so under the button and in its questions.
- `/hovercat/` (`src/pages/hovercat.astro`, `src/styles/hovercat.css`) wears its own palette, taken
  from the cat's art, and a bitmap display face (Jersey 10). The cat walking on it is the app's
  own sprite sheet driven by `src/scripts/cat.ts`: it stands on any element marked `data-ledge`,
  hops to another when its own scrolls away, can be petted, and falls to the nearest edge when
  dragged and dropped. The sheets in `src/assets/hovercat/` are copies of
  `Sources/HoverCat/Resources/cat-*.png` in the HoverCat repo: copy them again when the art changes
  (and `icon_512.png` to `src/assets/icons/hovercat.png`, which the share card uses).
  The little desktop under "It perches on your windows." (`.hc-desk`) is that repo's
  `art/preview/cats-nap-routine.gif` rebuilt live rather than embedded: the same wallpaper, two
  windows and a Dock, with four more `startCat()` cats that each keep to a home edge. A GIF would
  be 600 KB, soft on a sharp screen and frozen in the old art; this is the sprite sheets again, so
  it stays sharp, can be petted and dragged, and changes when the sheets do. The page says, under
  it, that the app puts one cat on screen, not four. Two of the four start asleep; a tap wakes a
  sleeping cat for a few seconds, then it yawns and goes back to sleep.
  Behind the page, pixel clouds drift left to right (`.hc-sky`): shapes typed as characters in
  `hovercat.astro`, moved by one CSS animation that snaps them to the cat's pixel. They stand
  still for a visitor who asked for less motion, and in a browser without CSS `mod()`.
- `/account/` shows the signed-in buyer's purchases, the download, the cashback form and their
  share link. `/account/admin/` is the owner's: claims to approve or turn down, builds to upload
  and put on sale, and sales. Both are shells filled by script (`src/scripts/store.ts`), marked
  `noindex` and left out of the sitemap.
- The price, the cashback's share and its terms live in `payments/rules.mjs` (`PRODUCTS`,
  `CASHBACK`). The pages, the legal pages and the service all read them from there.

**The service** (`payments/store.mjs`, mounted by `payments/server.mjs`, routes under `/pay/api/`)

| Route | What it does |
| --- | --- |
| `GET store` | What is on sale and the Google client id. Public. |
| `POST auth/google`, `POST auth/signout` | Checks the ID token from Google's button (`payments/google.mjs`: signature against Google's published keys, audience, expiry, verified email) and sets a signed, HttpOnly session cookie (`payments/session.mjs`). |
| `GET me` | The account, its purchases, and what it may download. |
| `POST buy` | A Razorpay order for the product, at the price in `rules.mjs`, in the buyer's name. One account owns a product once; a second press of Buy reopens the same order. |
| `GET download/hovercat` | Streams the build on sale, with Range support, to an account with a captured payment that has not been refunded in full. Anyone else gets 401 or 403, or is sent to `/account/` if they followed a link. The file is in the service's state directory, outside `dist/`, so there is no address that skips the check, and the answer is `private, no-store` so Cloudflare never keeps a copy. |
| `POST cashback` | A buyer sends the link to their post. Nothing is refunded here. |
| `GET admin`, `POST admin/claim` | The owner's view, and approve or reject. Approving refunds half the payment through Razorpay, to the method the buyer paid with. It is the only place this service sends money, it takes two presses in the page, and a refund whose record was lost is found by its claim id instead of being sent twice. |
| `PUT admin/release`, `POST admin/release` | Upload a build; publish or delete one. |

- **Who is the owner**: an account whose Google email is in `ADMIN_EMAILS`.
- **Requests that change something** must carry our own `Origin` (`SITE_ORIGINS`), so another site
  cannot make a signed-in visitor's browser act for them. The cookie is also `SameSite=Lax`.
- **A payment the page never confirmed** still counts: the webhook captures it, and failing that
  the order is checked with Razorpay when its buyer next opens their account.
- **A purchase refunded in full** (in Razorpay's dashboard, say) loses its download: when the
  refund's webhook arrives, or, if the webhook sends no refund events, when the service next
  checks the payment with Razorpay itself, which it does when the buyer comes for the download
  or opens their account (at most every ten minutes). Half back as cashback does not.
- Everything is rebuilt from the ledger on start: accounts, purchases, claims and builds.

**Environment** (in `/etc/krylabs-pay.env` on the droplet, beside the Razorpay keys)

| Variable | For |
| --- | --- |
| `GOOGLE_CLIENT_ID` | The OAuth **Web** client whose authorized JavaScript origins include `https://krylabs.com`. Public by design. |
| `SESSION_SECRET` | Signs the session cookie. At least 32 characters. Changing it signs everyone out and changes every buyer's share link. |
| `ADMIN_EMAILS` | Comma-separated Google emails that may open `/account/admin/`. |
| `RELEASE_TOKEN` | Optional, at least 32 characters. Lets `make publish` upload a build without a browser. |
| `SITE_ORIGINS` | Optional. Defaults to `https://krylabs.com,https://www.krylabs.com`. |

Without `GOOGLE_CLIENT_ID` and `SESSION_SECRET` the account routes answer 503 and `/pay/` carries on
as before.

**Putting a build on sale**

1. On the Mac, in the HoverCat repo: `make release` (build, notarize, staple, package the `.dmg`).
2. Upload it: `make publish VERSION=1.1.0` there, or drag the file into `/account/admin/` signed in
   as the owner. Either way the service writes it to a temporary file, checks its size, its
   SHA-256 against the one the sender worked out, and that it ends in a disk image's trailer, and
   only then moves it into place. A zip, a cut-off upload or a damaged file is refused and
   changes nothing. The limit is 95 MB, because Cloudflare refuses bigger request bodies.
3. Publish it (the "Put on sale" button, or `publish=1` on the upload). Until a first build is
   published, `/hovercat/` says "On sale soon" and `POST buy` refuses, so nobody can pay for
   something they cannot download. Buyers always get the published build; an uploaded one waits.

**Trying it on this machine**: `npm run dev` proxies `/pay/api` to `127.0.0.1:3073`, where the
service can run on Razorpay test keys with `SITE_ORIGINS=http://localhost:4321`. `npm test` runs the
whole flow (sign-in, buy, download byte for byte, cashback, upload, restart) against stand-ins
for Razorpay and Google, with no network.

**Wording to keep in step**: the price and cashback figures are read from `rules.mjs` everywhere,
but the promises around them are prose in `/legal/refunds/` (the 7-day refund and the cashback
terms), `/legal/privacy/#accounts`, `/legal/terms/#hovercat`, `/legal/pricing/#hovercat` and the
questions on `/hovercat/`. What the page says the app does is true of the app as built; check it
against the HoverCat repo when the app changes.

## Traffic

There is no analytics service and no tracking cookie (the only cookie the site sets is the one
that keeps a buyer signed in to their account). Caddy already writes every request to
`/var/log/caddy/krylabs-website.log`, and `scripts/traffic.mjs` turns that log into a report:

```bash
ssh leadoven 'cat /var/log/caddy/krylabs-website.log' | npm run --silent traffic              # last 30 days
ssh leadoven 'cat /var/log/caddy/krylabs-website.log' | npm run --silent traffic -- --days 7
```

- **Visits** are one per address and browser per day, counted only when that browser also
  fetched a stylesheet, script or font. Most page requests come from crawlers that send an
  ordinary browser's user agent and never load the page's assets; those are left out, along
  with anything that calls itself a bot. Headless browsers still get through, so treat the
  totals as a ceiling.
- **Clicks**: pressing a link or button with `data-e="name"` requests `/e.gif?n=name`, a
  one-pixel file in `public/` (the listener is in `Base.astro`). The line in the access log is
  the record, so no server configuration is involved. The hero buttons, the contact links, the
  brief form's three send buttons and every App Store button have one. To count another link,
  give it a `data-e`.
- **Download link tags**: `/bubblenest/download/?ref=<tag>` names where a link was handed out
  (a poster, a host, an ad; letters, digits, `.`, `-` and `_`, 30 at most). The report counts
  visits per tag, and the page passes the tag on to the store in the form its own report reads:
  Play Console shows it as UTM source and campaign, App Store Connect as a campaign (Analytics >
  Acquisition > Campaigns, after five installs). Apple ignores `ct` without `pt`, so the provider
  id sits in `IOS_PROVIDER_TOKEN` in `download.astro`.
- `/legal/privacy/` describes this under "Website visits". Change both together.

## Design system

- **Palette:** warm paper (`--bg`), one accent (terracotta), hairlines for structure. Tokens at
  `:root` in `src/styles/global.css`.
- **Type:** Instrument Serif for display headings, Inter for everything else. The writing pages
  (`/writing/`, build notes) use a quieter register: one 560px column of 15px Inter, emphasis by
  weight, no display type. Both self-hosted
  from `@fontsource` (latin subsets only); the two first-paint faces are preloaded. The OG
  renderer and the logo script use the same package's WOFF files, so there is one copy of each
  face in the repo.
- **Imagery:** real App Store screenshots are the only decoration. The hero strip is one
  screenshot from each featured app, then a second from each. Each app's row on the home page
  shows every screenshot from its listing: in one line on a wide screen, as a scrolling strip
  below 900px. So a new store screenshot reaches the home page with `npm run sync`.
- **Motion:** two entrance animations (the hero strip rises on load; the writing pages' text
  arrives a line at a time) and cross-document view transitions in CSS. Nothing on scroll, nothing on hover beyond a border. `prefers-reduced-motion`
  turns the entrance off.

## Note on this being a public repo

There are no secrets here and none should ever be added. The Razorpay key **id** that `/pay/`
hands to the browser is public by design; the key secret lives only in the payments service's
environment on the droplet. The Google client ID in
`public/bubblenest/delete-account/index.html` is an OAuth **Web client ID**, which is public by
design; the matching client *secret* lives only in the backend's environment. The account pages
use a Google client ID too, handed out by the payments service; sign-in there needs no client
secret at all. The session secret, the release token and the owner's email addresses live only
in the service's environment file.
