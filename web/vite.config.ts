import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function appShell(): Plugin {
  return {
    name: 'selfhub-app-shell',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const files = Object.keys(bundle)
          .filter((name) => name === 'index.html' || name.startsWith('assets/')).sort();
        if (!files.includes('index.html')) this.error('缺少 PWA 网页入口 index.html');

        const worker = readFileSync(new URL('./src/service-worker.js', import.meta.url), 'utf8');
        const version = createHash('sha256').update(worker);
        for (const name of files) {
          const entry = bundle[name]!;
          version.update(name).update(entry.type === 'chunk' ? entry.code : entry.source);
        }
        const manifestPath = 'manifest.webmanifest';
        const manifest = readFileSync(new URL('./public/' + manifestPath, import.meta.url), 'utf8');
        const { icons } = JSON.parse(manifest) as { icons: { src: string }[] };
        const publicFiles = [manifestPath, ...icons.map(({ src }) => src.slice(1))];
        for (const name of publicFiles) {
          version.update(name).update(readFileSync(new URL('./public/' + name, import.meta.url)));
        }
        const paths = [...files, ...publicFiles].map((name) => '/' + name);
        this.emitFile({
          type: 'asset',
          fileName: 'service-worker.js',
          source: 'const version = ' + JSON.stringify(version.digest('hex').slice(0, 16)) + ';\n'
            + 'const shellPaths = ' + JSON.stringify(paths) + ';\n\n' + worker,
        });
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: mode === 'desktop' ? [react()] : [react(), appShell()],
  build: mode === 'desktop' ? { outDir: '../desktop/dist/renderer', emptyOutDir: true } : undefined,
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api/events/stream': { target: 'http://127.0.0.1:3000', ws: true },
      '/api': 'http://127.0.0.1:3000',
    },
  },
}));
