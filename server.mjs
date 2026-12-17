// JSON HTTP front for the handlers: Openoid's executor contract, locally.
// Node 22 built-ins only.
import http from 'node:http';
import { PROVIDER, ENDPOINTS, HANDLERS } from './handler.mjs';
import { ToolError } from './endpoints/_lib.mjs';

function parsePort(value) {
  if (value == null || value.trim() === '') return 8080;
  const port = Number(value);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 8080;
}

const PORT = parsePort(process.env.PORT);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 64 * 1024;

const STATUS = {
  invalid_input: 400,
  invalid_request: 400,
  not_found: 404,
  unknown_endpoint: 404,
  method_not_allowed: 405,
  not_supported: 422,
  rate_limited: 429,
  fetch_failure: 502,
  upstream_forbidden: 502,
  upstream_error: 502,
  upstream_invalid: 502,
  internal_error: 500,
};

const errorSchema = {
  type: 'object',
  required: ['ok', 'error'],
  properties: {
    ok: { const: false },
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: { code: { type: 'string' }, message: { type: 'string' } },
    },
  },
};

const successSchema = {
  type: 'object',
  required: ['ok', 'endpoint', 'data'],
  properties: { ok: { const: true }, endpoint: { type: 'string' }, data: { type: 'object' } },
};

// Each endpoint gets its own request branch so the published schema pins the id
// to its input spec without a $ref that would need a components section.
const openapi = {
  openapi: '3.1.0',
  info: {
    title: `${PROVIDER.name} free stand-in`,
    version: '0.1.0',
    description: PROVIDER.description,
    license: { name: 'Data from public sources, no SLA' },
  },
  servers: [{ url: '/' }],
  paths: {
    '/health': {
      get: {
        summary: 'Liveness and endpoint count',
        responses: {
          200: {
            description: 'Service is up',
            content: { 'application/json': { schema: { type: 'object', required: ['ok', 'provider', 'endpoints'], properties: { ok: { const: true }, provider: { type: 'string' }, endpoints: { type: 'integer' } } } } },
          },
        },
      },
    },
    '/v1/run': {
      post: {
        summary: 'Run one endpoint',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                oneOf: ENDPOINTS.map((e) => ({
                  type: 'object',
                  required: ['endpoint', 'input'],
                  additionalProperties: false,
                  properties: { endpoint: { const: e.id }, input: e.input },
                })),
              },
            },
          },
        },
        responses: {
          200: { description: 'Handler result', content: { 'application/json': { schema: successSchema } } },
          400: { description: 'Invalid input or body', content: { 'application/json': { schema: errorSchema } } },
          404: { description: 'Unknown endpoint or no data', content: { 'application/json': { schema: errorSchema } } },
          405: { description: 'Method not allowed', content: { 'application/json': { schema: errorSchema } } },
          422: { description: 'Not supported', content: { 'application/json': { schema: errorSchema } } },
          429: { description: 'Upstream rate limited', content: { 'application/json': { schema: errorSchema } } },
          500: { description: 'Internal error', content: { 'application/json': { schema: errorSchema } } },
          502: { description: 'Upstream failure', content: { 'application/json': { schema: errorSchema } } },
        },
      },
    },
  },
  'x-endpoints': ENDPOINTS.map(({ id, name, description, input }) => ({ id, name, description, input })),
};

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (message) => {
      failed = true;
      reject(new ToolError('invalid_request', message));
    };
    if (Number(req.headers['content-length']) > MAX_BODY) {
      fail(`body exceeds ${MAX_BODY} bytes`);
      req.resume();
      return;
    }
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY) return fail(`body exceeds ${MAX_BODY} bytes`);
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!failed) fail(err.message);
    });
  });
}

async function run(body) {
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new ToolError('invalid_request', 'body must be JSON');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ToolError('invalid_request', 'body must be a JSON object { endpoint, input }');
  }
  const { endpoint, input } = payload;
  if (typeof endpoint !== 'string' || !endpoint) throw new ToolError('invalid_request', 'endpoint is required');
  const handler = HANDLERS[endpoint];
  if (!handler) throw new ToolError('unknown_endpoint', `no such endpoint: ${endpoint}`);
  const data = await handler(input ?? {});
  return { ok: true, endpoint, data };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, provider: PROVIDER.id, endpoints: ENDPOINTS.length });
    }
    if (req.method === 'GET' && url.pathname === '/openapi.json') {
      return send(res, 200, openapi);
    }
    if (url.pathname === '/v1/run') {
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: { code: 'method_not_allowed', message: 'use POST' } });
      return send(res, 200, await run(await readBody(req)));
    }
    return send(res, 404, { ok: false, error: { code: 'not_found', message: 'no such path' } });
  } catch (err) {
    const code = err instanceof ToolError ? err.code : 'internal_error';
    const status = STATUS[code] ?? 500;
    if (status === 500) console.error(err);
    return send(res, status, { ok: false, error: { code, message: err.message } });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`yahoo-finance-free listening on http://${HOST}:${server.address().port} (${ENDPOINTS.length} endpoints)`);
});
