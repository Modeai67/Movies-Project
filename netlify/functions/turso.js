import { handleTursoRequest } from '../../server/tursoHandler.js';

export async function handler(event) {
  let body = {};
  if (event.httpMethod === 'POST' && event.body) {
    try {
      body = JSON.parse(event.body);
    } catch {
      return {
        statusCode: 400,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Invalid JSON body' }),
      };
    }
  }

  const res = await handleTursoRequest({
    method: event.httpMethod,
    query: event.queryStringParameters || {},
    body,
    authHeader: event.headers?.authorization || event.headers?.Authorization || '',
    appCheckHeader:
      event.headers?.['x-firebase-appcheck'] || event.headers?.['X-Firebase-AppCheck'] || '',
    env: process.env,
  });

  if (res.isBase64Encoded) {
    return {
      statusCode: res.status,
      headers: res.headers,
      body: res.rawBody || '',
      isBase64Encoded: true,
    };
  }

  return {
    statusCode: res.status,
    headers: res.headers,
    body: JSON.stringify(res.data),
  };
}
