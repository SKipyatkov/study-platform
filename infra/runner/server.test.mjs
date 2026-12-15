import {randomBytes as testBytes} from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const token = testBytes(20).toString('hex');

async function start(t, enabled) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    // Docker deliberately absent: this test must never execute an actual job.
    env: { PATH: '/nonexistent', HOST: '127.0.0.1', PORT: '0', RUNNER_ENABLED: String(enabled), RUNNER_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGTERM'); });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Broker did not start')), 5000);
    child.stderr.on('data', data => { clearTimeout(timer); reject(new Error(data.toString())); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', data => {
      const match = data.toString().match(/listening on (\d+)/);
      if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
    });
  });
  return { url, run: (body, authorized = true) => fetch(`${url}/run`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(authorized ? { authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) };
}

test('disabled broker rejects unauthenticated, malformed and execution requests', async t => {
  const broker = await start(t, false);
  assert.equal((await fetch(`${broker.url}/health`)).status, 503);
  assert.equal((await broker.run({ language: 'python', code: 'print(1)' }, false)).status, 401);
  assert.equal((await broker.run('{bad json')).status, 400);
  assert.equal((await broker.run({ language: 'shell', code: 'id' })).status, 400);
  assert.equal((await broker.run({ language: 'python', code: 'x'.repeat(200001) })).status, 413);
  assert.equal((await broker.run({ language: 'python', code: 'print(1)' })).status, 503);
});

test('enabled broker fails closed when Docker or gVisor is unavailable', async t => {
  const broker = await start(t, true);
  const health = await fetch(`${broker.url}/health`);
  assert.equal(health.status, 503);
  assert.equal((await health.json()).available, false);
  const result = await broker.run({ language: 'cpp', code: 'int main(){}', stdin: '' });
  assert.equal(result.status, 503);
  assert.equal((await result.json()).error, 'Isolated runner unavailable');
});
