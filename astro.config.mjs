// @ts-check
import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import rehypeFigures from './src/lib/rehype-figures.mjs';

// Static HTML in ./dist, served by Caddy on the droplet (see Caddyfile) or server.js.
export default defineConfig({
  site: 'https://krylabs.com',
  integrations: [
    sitemap({
      // /bubblenest/download is a store-redirect stub, /og/* are images, and /account/ is
      // a signed-in buyer's own page: none of them belong in a search result.
      filter: (page) => !page.includes('/bubblenest/download') && !page.includes('/og/') && !page.includes('/account/'),
    }),
  ],
  markdown: { rehypePlugins: [rehypeFigures] },
  // Dev-only toolbar pill clutters screenshots and is never in the static build.
  devToolbar: { enabled: false },
  // In production Caddy sends /pay/api/* to the payments service. `npm run dev` does the same,
  // so the pay and account pages work against a service running on this machine.
  vite: { server: { proxy: { '/pay/api': 'http://127.0.0.1:3073' } } },
  build: {
    // Emit /about/index.html style pages so plain file serving resolves cleanly.
    format: 'directory',
  },
});
