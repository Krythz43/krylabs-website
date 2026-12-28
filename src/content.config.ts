import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

// One entry per app. The file name is the URL: apps/reelmark.md → /reelmark. Store facts
// (version, price, screenshots) are NOT here; they come from src/assets/appstore/appstore.json via
// `npm run sync`, keyed by the same slug.
const apps = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/apps' }),
  schema: ({ image }) =>
    z.object({
      name: z.string(),
      tagline: z.string(),
      summary: z.string(),
      // PNG or JPEG only: the content layer turns an SVG into a component with no file path,
      // and the OG renderer (src/lib/og.ts) needs the file.
      icon: image().refine((i) => i.format !== 'svg', { message: 'app icons must be PNG or JPEG; the OG renderer needs a raster file' }),
      platforms: z.array(z.enum(['iPhone', 'iPad', 'Mac', 'Android'])),
      /** Apple track id. Present = `npm run sync` pulls this app's listing and screenshots. */
      storeId: z.number().int().optional(),
      status: z.enum(['live', 'in-development']).default('live'),
      order: z.number(),
      featured: z.boolean().default(false),
      /** On the home page. An app with `home: false` keeps its own page and its place in the sitemap. */
      home: z.boolean().default(true),
      /** What the app is made of, for someone hiring the studio: shown on its home page row. */
      built: z.string().optional(),
      // Where the primary button goes. Cross-platform apps point at their own store
      // splitter; single-store apps use the listing URL from appstore.json.
      download: z.object({ label: z.string(), href: z.string() }).optional(),
      hero: z.object({ title: z.string(), lead: z.string() }),
      sections: z.array(
        z.object({
          heading: z.string(),
          /** Anchor id; defaults to the slugified heading. Set it when something links here. */
          id: z.string().optional(),
          numbered: z.boolean().default(false),
          items: z.array(z.object({ t: z.string(), d: z.string() })),
        }),
      ),
      statement: z.object({ text: z.string(), sub: z.string().optional() }).optional(),
      legal: z.array(z.object({ t: z.string(), d: z.string(), href: z.string() })).optional(),
    }),
});

// Web products: a tile that links out to the product's own site. All of them are on /about;
// the home page shows the ones that do not set `home: false`.
const products = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/products' }),
  schema: ({ image }) =>
    z.object({
      name: z.string(),
      tagline: z.string(),
      summary: z.string(),
      url: z.string().url(),
      kind: z.string(),
      icon: image(),
      shot: image(),
      order: z.number(),
      home: z.boolean().default(true),
    }),
});

// Build notes. The body is the post.
const posts = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/posts' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    date: z.coerce.date(),
    updated: z.coerce.date().optional(),
  }),
});

export const collections = { apps, products, posts };
