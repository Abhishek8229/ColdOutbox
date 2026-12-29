import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defaultClientConditions, defineConfig, loadEnv } from 'vite';

const rootDir = fileURLToPath(new URL('../..', import.meta.url));
// Same fallback as the API and worker (@coldoutbox/runtime), so all three report one version.
const DEFAULT_VERSION = '0.0.0-dev';

export default defineConfig(({ mode }) => {
  // Read ports from the repository's .env (written by pnpm setup:local). Only
  // the two port numbers are used; nothing from .env reaches the browser bundle.
  const env = loadEnv(mode, rootDir, '');
  const apiPort = Number(env.API_PORT ?? '4310');
  const webPort = Number(env.WEB_DEV_PORT ?? '5310');

  return {
    plugins: [react()],
    // Bundle workspace packages from their TypeScript sources.
    resolve: { conditions: ['@coldoutbox/source', ...defaultClientConditions] },
    define: {
      __APP_VERSION__: JSON.stringify(process.env.COLDOUTBOX_VERSION ?? env.COLDOUTBOX_VERSION ?? DEFAULT_VERSION),
    },
    envPrefix: 'COLDOUTBOX_PUBLIC_',
    server: {
      host: '127.0.0.1',
      port: webPort,
      strictPort: true,
      // Match the API's headers that Google Identity Services depends on: popups that can
      // message back, and the page origin sent as referrer (Google's advice for http://localhost).
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
        'Referrer-Policy': 'no-referrer-when-downgrade',
        'X-Content-Type-Options': 'nosniff',
      },
      proxy: { '/api': { target: `http://127.0.0.1:${String(apiPort)}`, changeOrigin: false } },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      sourcemap: false,
      target: 'es2022',
      // The Content-Security-Policy allows fonts and images from this origin only, never data: URLs.
      assetsInlineLimit: 0,
    },
  };
});
