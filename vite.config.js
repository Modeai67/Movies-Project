import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, loadEnv } from 'vite';
import { handler as checkLinksHandler } from './netlify/functions/check-links.js';
import { handleTursoRequest } from './server/tursoHandler.js';

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function localApiDevPlugin() {
  return {
    name: 'filmyhub-local-api',
    configureServer(server) {
      const devEnv = {
        ...process.env,
        ...loadEnv('development', process.cwd(), ''),
      };

      server.middlewares.use('/api/turso', async (req, res, next) => {
        try {
          const urlObj = new URL(req.url || '/', 'http://localhost');
          const query = Object.fromEntries(urlObj.searchParams.entries());
          let body = {};
          if (req.method === 'POST') {
            const raw = await readRawBody(req);
            body = raw ? JSON.parse(raw) : {};
          }
          const result = await handleTursoRequest({
            method: req.method || 'GET',
            query,
            body,
            authHeader: req.headers?.authorization || '',
            appCheckHeader:
              req.headers?.['x-firebase-appcheck'] || req.headers?.['X-Firebase-AppCheck'] || '',
            env: devEnv,
          });
          res.statusCode = result.status || 200;
          if (result.headers) {
            for (const [k, v] of Object.entries(result.headers)) {
              res.setHeader(k, v);
            }
          }
          if (result.isBase64Encoded) {
            res.end(Buffer.from(result.rawBody || '', 'base64'));
          } else {
            res.end(JSON.stringify(result.data));
          }
        } catch (err) {
          next(err);
        }
      });

      server.middlewares.use('/api/check-links', async (req, res, next) => {
        try {
          const raw = req.method === 'POST' ? await readRawBody(req) : '{}';
          const result = await checkLinksHandler({
            httpMethod: req.method || 'POST',
            body: raw,
          });
          res.statusCode = result.statusCode || 200;
          if (result.headers) {
            for (const [k, v] of Object.entries(result.headers)) {
              res.setHeader(k, v);
            }
          }
          res.end(result.body || '{}');
        } catch (err) {
          next(err);
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), localApiDevPlugin()],
  build: {
    sourcemap: false,
  },
});
