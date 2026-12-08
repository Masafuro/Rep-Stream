import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const base = process.env.VITE_BASE_PATH || '/Rep-Stream/';

export default defineConfig({
  base,
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'RepStream — Nostr Discourse War Observatory',
        short_name: 'RepStream',
        description:
          'Pure graph-math observatory for Nostr reference streams and discourse wars (no likes, no LLM, no blacklists).',
        theme_color: '#0b0f17',
        background_color: '#0b0f17',
        display: 'standalone',
        scope: base,
        start_url: base,
        icons: [
          {
            src: 'icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
      },
    }),
  ],
  worker: {
    format: 'es',
  },
});
