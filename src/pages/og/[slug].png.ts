// Build-time Open Graph images: /og/home.png, /og/about.png, /og/writing.png,
// /og/<app>.png and /og/writing-<post>.png. Pages reference them via Base's ogImage prop.
// Screenshots arrive as inlined bytes and icons by the path the content layer declares,
// so nothing here guesses at the filesystem.
import type { APIRoute } from 'astro';
import { renderOg, type OgSpec } from '../../lib/og';
import { screenBytes } from '../../lib/appstore';
import { getApps, getPosts, listingFor } from '../../lib/apps';
import { site, credentials } from '../../lib/site';
import { PRODUCTS } from '../../../payments/rules.mjs';
import hovercatIcon from '../../assets/icons/hovercat.png';

export async function getStaticPaths() {
  const apps = await getApps();
  const posts = await getPosts();

  // The apps the home hero leads with, one screenshot each; the card fits three.
  const featured = apps.filter((a) => a.data.featured && listingFor(a)).slice(0, 3);

  const pages: { slug: string; spec: OgSpec }[] = [
    {
      slug: 'home',
      spec: {
        kicker: `${site.name}, an iOS app studio in Bengaluru`,
        title: site.tagline,
        description: 'Native iPhone apps, designed, built and shipped end to end.',
        screenshots: featured.flatMap((a) => screenBytes(a.id, 1)),
      },
    },
    {
      slug: 'about',
      spec: {
        kicker: `About ${site.name}`,
        title: 'An iOS studio that ships.',
        description: `Founded by ${site.founder.name}. ${credentials}`,
      },
    },
    {
      slug: 'writing',
      spec: {
        kicker: `${site.name} build notes`,
        title: 'What shipped, what broke, what it took.',
      },
    },
    {
      slug: 'skills',
      spec: {
        kicker: `${site.name} skills`,
        title: 'Skills for Claude Code.',
        description: 'Paywalls, SwiftUI motion and spinner themes, free on GitHub.',
      },
    },
    {
      // HoverCat is sold from its own page (src/pages/hovercat.astro), not from an apps entry.
      slug: 'hovercat',
      spec: {
        kicker: 'Sykyu Cats, for your Mac',
        title: 'Just a bunch of useful, cute cats that roam over your desktop.',
        // "Rs", because the card's typeface (Inter's latin subset) has no rupee sign.
        description: `They perch on your windows, nap there and talk back. Rs ${PRODUCTS.hovercat.paise / 100}, paid once.`,
        // An imported image carries the path it was read from, as the content layer's icons do.
        iconPath: (hovercatIcon as typeof hovercatIcon & { fsPath: string }).fsPath,
      },
    },
    ...apps.map((app) => ({
      slug: app.id,
      spec: {
        kicker: `${app.data.name}, ${app.data.tagline}`,
        title: app.data.hero.title,
        description: app.data.summary,
        iconPath: app.data.icon.fsPath,
        screenshots: listingFor(app) ? screenBytes(app.id, 3) : [],
      },
    })),
    ...posts.map((post) => ({
      slug: `writing-${post.id}`,
      spec: {
        kicker: `Build notes, ${site.name}`,
        title: post.data.title,
        description: post.data.description,
      },
    })),
  ];

  return pages.map((p) => ({ params: { slug: p.slug }, props: { spec: p.spec } }));
}

export const GET: APIRoute = async ({ props }) => {
  const png = await renderOg((props as { spec: OgSpec }).spec);
  return new Response(new Uint8Array(png), { headers: { 'Content-Type': 'image/png' } });
};
