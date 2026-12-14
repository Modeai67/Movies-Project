import { handleTursoRequest } from '../server/tursoHandler.js';

export default async function handler(req, res) {
  const result = await handleTursoRequest({
    method: req.method,
    query: req.query || {},
    body: req.body || {},
    authHeader: req.headers?.authorization || '',
    appCheckHeader:
      req.headers?.['x-firebase-appcheck'] || req.headers?.['X-Firebase-AppCheck'] || '',
    env: process.env,
  });

  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
  }
  if (result.isBase64Encoded) {
    return res.status(result.status).send(Buffer.from(result.rawBody || '', 'base64'));
  }
  return res.status(result.status).json(result.data);
}
