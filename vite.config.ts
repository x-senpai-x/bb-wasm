import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

export default defineConfig({
  server: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
  preview: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
  optimizeDeps: {
    // Both packages ship their own pre-bundled WASM — exclude from Vite's optimizer
    exclude: ['@aztec/bb.js', '@noir-lang/noir_js'],
  },
  build: {
    target: 'es2022',
  },
  plugins: [
    {
      // Vite's sirv middleware serves .gz files with Content-Encoding: gzip, causing the
      // browser to transparently decompress them. bb.js internally calls ungzip() on the
      // witness and expects raw gzip bytes — so we must intercept .gz requests and serve
      // them as plain binary with no Content-Encoding.
      name: 'raw-gz-server',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url?.match(/\.gz(\?.*)?$/)) {
            const urlPath = req.url.split('?')[0];
            const fullPath = path.join(process.cwd(), 'public', urlPath);
            if (fs.existsSync(fullPath)) {
              const size = fs.statSync(fullPath).size;
              res.setHeader('Content-Type', 'application/octet-stream');
              res.setHeader('Content-Length', String(size));
              // Deliberately omit Content-Encoding so the browser delivers raw gzip bytes
              fs.createReadStream(fullPath).pipe(res);
              return;
            }
          }
          next();
        });
      },
    },
  ],
});
