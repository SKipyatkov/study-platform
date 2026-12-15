import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const token = process.env.RUNNER_TOKEN || '';
const enabled = process.env.RUNNER_ENABLED === 'true';
const image = process.env.RUNNER_IMAGE || 'master-koda-execution:local';
const port = Number(process.env.PORT || 8090);
const maxOutput = 131072;
let active = false;

function command(args, input = '', timeout = 5000) {
  return new Promise((resolve) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', size = 0, finished = false;
    const finish = (result) => { if (finished) return; finished = true; clearTimeout(timer); resolve(result); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ code: -1, stdout, stderr, timedOut: true }); }, timeout);
    for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
      stream.on('data', (data) => {
        size += data.length;
        if (size > maxOutput) { child.kill('SIGKILL'); finish({ code: -1, stdout, stderr: 'Output limit exceeded', overflow: true }); return; }
        if (name === 'stdout') stdout += data.toString(); else stderr += data.toString();
      });
    }
    child.on('error', () => finish({ code: -1, stdout: '', stderr: 'Container runtime unavailable' }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function ready() {
  if (!enabled || token.length < 32) return false;
  const runtimes = await command(['info', '--format', '{{json .Runtimes}}']);
  if (runtimes.code !== 0) return false;
  try { if (!JSON.parse(runtimes.stdout).runsc) return false; } catch { return false; }
  return (await command(['image', 'inspect', image])).code === 0;
}

function respond(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const available = await ready();
    respond(res, available ? 200 : 503, { available, enabled, busy: active }); return;
  }
  if (req.method !== 'POST' || req.url !== '/run') { respond(res, 404, { error: 'Not found' }); return; }
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (token.length < 32 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    respond(res, 401, { error: 'Unauthorized' }); return;
  }
  if (active) { respond(res, 429, { error: 'Runner busy; retry later' }); return; }
  // Reserve before awaiting runtime checks, so concurrent requests cannot exceed one job.
  active = true;
  let name;
  try {
    let raw = ''; let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 200000) { respond(res, 413, { error: 'Request too large' }); return; }
      raw += chunk.toString();
    }
    let payload;
    try { payload = JSON.parse(raw); } catch { respond(res, 400, { error: 'Invalid JSON' }); return; }
    if (!['python', 'c', 'cpp'].includes(payload.language) || typeof payload.code !== 'string' || payload.code.length > 100000 || typeof (payload.stdin ?? '') !== 'string' || (payload.stdin ?? '').length > 50000) {
      respond(res, 400, { error: 'Invalid language, code or stdin' }); return;
    }
    if (!(await ready())) { respond(res, 503, { error: 'Isolated runner unavailable' }); return; }
    name = `mk-job-${randomUUID()}`;
    const result = await command([
      'run', '--rm', '-i', '--name', name, '--pull=never', '--runtime=runsc',
      '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--pids-limit=64', '--memory=256m', '--memory-swap=256m', '--cpus=1',
      '--ulimit=nofile=64:64', '--ulimit=nproc=64:64', '--ulimit=fsize=2097152:2097152',
      '--tmpfs=/work:rw,nosuid,nodev,size=64m,mode=1777', '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m',
      image,
    ], JSON.stringify({ language: payload.language, code: payload.code, stdin: payload.stdin ?? '' }), 45000);
    if (result.timedOut || result.overflow) {
      respond(res, 200, { stdout: '', stderr: result.overflow ? 'Output limit exceeded' : 'Execution timeout', exitCode: -1, timedOut: Boolean(result.timedOut) }); return;
    }
    if (result.code !== 0) { respond(res, 503, { error: 'Execution container failed or exceeded resource limits' }); return; }
    try { respond(res, 200, JSON.parse(result.stdout)); }
    catch { respond(res, 503, { error: 'Invalid isolated runner result' }); }
  } catch {
    if (!res.writableEnded) respond(res, 400, { error: 'Request failed' });
  } finally {
    if (name) await command(['rm', '-f', name]);
    active = false;
  }
});
server.requestTimeout = 60000;
server.headersTimeout = 10000;
server.maxConnections = 16;
server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Isolated runner listening on ${server.address().port}; enabled=${enabled}`));
