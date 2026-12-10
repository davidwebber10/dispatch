import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
import { SHIMS } from './src/share/viewerShims/map';
import { iconWeights } from './vite.config';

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
      // The hosted relay serves the viewer page without the Worker: its headers come from _headers (/assets/* runs the Worker).
      const headers = path.resolve(import.meta.dirname, '../../services/lookwith/_headers');
      if (fs.existsSync(headers)) fs.copyFileSync(headers, path.resolve(import.meta.dirname, outDir, '_headers'));
    },
  };
}

/**
 * The viewer page draws the owner's own transcript components (PrettyView → renderTimeline). The few
 * modules of theirs that talk to the daemon (stores, the Claude login, the Inbox card) are swapped
 * here for read-only shims with the same exports (src/share/viewerShims/map.ts), so no daemon client
 * reaches this bundle. scripts/check-share-bundle.mjs fails the build when one does.
 */
export function viewerShims(): Plugin {
  const root = import.meta.dirname;
  const byId = new Map(Object.entries(SHIMS).map(([real, shim]) => [path.resolve(root, real), path.resolve(root, shim)]));
  const shimDir = path.resolve(root, 'src/share/viewerShims') + path.sep;
  return {
    name: 'dispatch:share-viewer-shims',
    enforce: 'pre',
    async resolveId(source, importer, opts) {
      if (!importer || importer.startsWith(shimDir)) return null;
      const r = await this.resolve(source, importer, { ...opts, skipSelf: true });
      return (r && byId.get(r.id.split('?')[0])) ?? null;
    },
  };
}

export default defineConfig({
  plugins: [viewerShims(), react(), iconWeights(), entryAsIndex()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  // Only the share page's own static files (pin-boot.js), never the app's public folder.
  publicDir: 'share-public',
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
