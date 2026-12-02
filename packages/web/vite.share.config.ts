import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';

// The share viewer (docs/superpowers/specs/2026-12-01-share-thread-design.md, Web): a second, small
// build of share.html for the lookwith relay (services/lookwith serves dist-share as static assets,
// with a single-page fallback to index.html). It shares source with the app, not its bundle.

/** The relay's fallback serves index.html, so the entry page is written under that name. */
function entryAsIndex(): Plugin {
  let outDir = '';
  return {
    name: 'dispatch:share-index',
    apply: 'build',
    configResolved(c) { outDir = c.build.outDir; },
    writeBundle() {
      const from = path.resolve(import.meta.dirname, outDir, 'share.html');
      if (fs.existsSync(from)) fs.renameSync(from, path.resolve(import.meta.dirname, outDir, 'index.html'));
    },
  };
}

export default defineConfig({
  plugins: [react(), entryAsIndex()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  publicDir: false,
  base: '/',
  server: {
    port: 5174,
    proxy: { '/api': { target: process.env.LOOKWITH_TARGET ?? 'http://localhost:8798', changeOrigin: true, ws: true } },
  },
  build: {
    outDir: 'dist-share',
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(import.meta.dirname, 'share.html'),
    },
  },
});
