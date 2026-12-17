// Offline HTTP contract test: catalog invariants plus server routes, no upstream calls.
// Run: node test/contract.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PROVIDER, ENDPOINTS, HANDLERS } from '../handler.mjs';

const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));

let n = 0;
const ok = (cond, label) => {
  if (!cond) throw new Error(label);
  n += 1;
};

const errorEnvelope = (res, status, code, label) => {
  ok(res.status === status, `${label}: status ${res.status} !== ${status}`);
  const { json } = res;
  ok(json != null && typeof json === 'object' && !Array.isArray(json), `${label}: JSON object response`);
  ok(Object.keys(json).sort().join(',') === 'error,ok', `${label}: top-level envelope keys`);
  ok(json.ok === false, `${label}: ok is false`);
  ok(json.error != null && typeof json.error === 'object' && !Array.isArray(json.error), `${label}: error object`);
  ok(Object.keys(json.error).sort().join(',') === 'code,message', `${label}: error keys`);
  ok(json.error.code === code, `${label}: code ${json.error.code} !== ${code}`);
  ok(typeof json.error.message === 'string' && json.error.message !== '', `${label}: error message`);
};

function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error(`server did not report a listening port within 10s\n${stderr}`));
    }, 10_000);
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/listening on http:\/\/\S+:(\d+)/);
      if (match) finish(resolve, { child, port: Number(match[1]) });
    });
    child.on('error', (err) => finish(reject, new Error(`failed to start server: ${err.message}`)));
    child.on('exit', (code, signal) => {
      finish(reject, new Error(`server exited before listening (code=${code}, signal=${signal})\n${stderr}`));
    });
  });
}

function request(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(body);
    const headers = {};
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          reject(new Error(`${method} ${path}: non-JSON response (${res.statusCode}): ${text.slice(0, 120)}`));
          return;
        }
        resolve({ status: res.statusCode, json });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let child;
try {
  ok(PROVIDER.id === 'yahoo-finance-free', 'PROVIDER.id is yahoo-finance-free');
  ok(Array.isArray(ENDPOINTS) && ENDPOINTS.length === 6, 'ENDPOINTS has 6 rows');
  const ids = ENDPOINTS.map((e) => e.id);
  ok(new Set(ids).size === ids.length, 'ENDPOINTS ids are unique');
  ok(Object.keys(HANDLERS).slice().sort().join(',') === ids.slice().sort().join(','), 'HANDLERS keys equal ENDPOINTS ids');
  for (const e of ENDPOINTS) {
    ok(e.provider === PROVIDER.id, `${e.id}: provider matches PROVIDER.id`);
    ok(e.price_micros === 0, `${e.id}: price_micros is 0`);
    ok(e.input != null && typeof e.input === 'object' && !Array.isArray(e.input) && e.input.type === 'object', `${e.id}: input is an object schema`);
  }

  const { child: server, port } = await startServer();
  child = server;
  const call = (method, path, body) => request(port, method, path, body);

  const health = await call('GET', '/health');
  ok(health.status === 200, 'GET /health: status 200');
  ok(Object.keys(health.json).sort().join(',') === 'endpoints,ok,provider', 'GET /health: exact keys');
  ok(health.json.ok === true, 'GET /health: ok true');
  ok(health.json.provider === 'yahoo-finance-free', 'GET /health: provider');
  ok(health.json.endpoints === 6, 'GET /health: endpoints 6');

  const api = await call('GET', '/openapi.json');
  ok(api.status === 200, 'GET /openapi.json: status 200');
  const doc = api.json;
  ok(doc != null && doc.openapi === '3.1.0', 'openapi: version 3.1.0');
  ok(doc.paths != null && Object.keys(doc.paths).sort().join(',') === '/health,/v1/run', 'openapi: paths /health and /v1/run');
  ok(Array.isArray(doc['x-endpoints']) && doc['x-endpoints'].length === 6, 'openapi: 6 x-endpoints rows');
  ok(doc.components === undefined, 'openapi: no components');
  const run = doc.paths['/v1/run'].post;
  const oneOf = run.requestBody.content['application/json'].schema.oneOf;
  ok(Array.isArray(oneOf) && oneOf.length === 6, 'openapi: oneOf has 6 endpoint branches');
  const statuses = Object.keys(run.responses).map(Number);
  for (const status of [200, 400, 404, 405, 422, 429, 500, 502]) {
    ok(statuses.includes(status), `openapi: /v1/run documents ${status}`);
  }
  const healthSchema = doc.paths['/health'].get.responses[200].content['application/json'].schema;
  ok(Array.isArray(healthSchema.required), 'openapi: /health 200 schema has required');
  for (const key of ['ok', 'provider', 'endpoints']) {
    ok(healthSchema.required.includes(key), `openapi: /health required includes ${key}`);
  }

  errorEnvelope(await call('POST', '/v1/run', '{'), 400, 'invalid_request', 'POST /v1/run invalid JSON');
  errorEnvelope(await call('POST', '/v1/run', JSON.stringify({ input: {} })), 400, 'invalid_request', 'POST /v1/run missing endpoint');
  errorEnvelope(await call('POST', '/v1/run', JSON.stringify({ endpoint: 'yahoo-finance-free--nope', input: {} })), 404, 'unknown_endpoint', 'POST /v1/run unknown endpoint');
  errorEnvelope(await call('GET', '/v1/run'), 405, 'method_not_allowed', 'GET /v1/run');

  const oversized = `${' '.repeat(65536)}${JSON.stringify({ endpoint: 'yahoo-finance-free--nope', input: {} })}`;
  ok(Buffer.byteLength(oversized) > 65536, 'oversized test body exceeds 65536 bytes');
  errorEnvelope(await call('POST', '/v1/run', oversized), 400, 'invalid_request', 'POST /v1/run oversized body');

  errorEnvelope(
    await call('POST', '/v1/run', JSON.stringify({ endpoint: 'yahoo-finance-free--get-closing-price', input: {} })),
    400,
    'invalid_input',
    'POST /v1/run closing price missing symbol',
  );
  errorEnvelope(
    await call('POST', '/v1/run', JSON.stringify({ endpoint: 'yahoo-finance-free--get-quote', input: { symbols: '' } })),
    400,
    'invalid_input',
    'POST /v1/run quote empty symbols',
  );
  errorEnvelope(await call('GET', '/no-such-path'), 404, 'not_found', 'GET unknown path');

  console.log(`contract ok (${n} checks)`);
} catch (err) {
  console.error(`FAIL: ${err.message}`);
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
}
