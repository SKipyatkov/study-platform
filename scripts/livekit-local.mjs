import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
const local = resolve(root, 'infra/livekit/local');
const envPath = resolve(local, 'runtime.env');
const yamlPath = resolve(local, 'livekit.yaml');
const action = process.argv[2] || 'prepare';

function docker(args, quiet = false) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {cwd: root, env: {...process.env, LIVEKIT_LOCAL_UID: String(process.getuid()), LIVEKIT_LOCAL_GID: String(process.getgid())}, stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit'});
    let output = '';
    if (quiet) {child.stdout.on('data', data => {output += data;}); child.stderr.resume();}
    child.on('error', () => reject(new Error('Docker CLI не найден')));
    child.on('exit', code => code === 0 ? resolve(output.trim()) : reject(new Error(`Docker завершился с кодом ${code}; проверьте доступ к локальному daemon`)));
  });
}

async function waitHealthy() {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {if ((await fetch('http://127.0.0.1:7880', {signal: AbortSignal.timeout(1000)})).ok) {console.log('LiveKit loopback health: OK.'); return;}} catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Контейнер запущен, но локальный health LiveKit не подтверждён; проверьте его logs');
}

async function prepare() {
  await mkdir(local, {recursive: true, mode: 0o700});
  await chmod(local, 0o700);
  let env;
  try { env = await readFile(envPath, 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    env = `LIVEKIT_URL=ws://127.0.0.1:7880\nLIVEKIT_API_URL=http://127.0.0.1:7880\nLIVEKIT_AUTO_CREATE_DISABLED=1\nLIVEKIT_API_KEY=local_${randomBytes(12).toString('hex')}\nLIVEKIT_API_SECRET=${randomBytes(32).toString('hex')}\n`;
    await writeFile(envPath, env, {flag: 'wx', mode: 0o600});
  }
  if (!env.includes('LIVEKIT_AUTO_CREATE_DISABLED=')) {
    env += 'LIVEKIT_AUTO_CREATE_DISABLED=1\n';
    await writeFile(envPath, env, {mode: 0o600});
  }
  const values = Object.fromEntries(env.trim().split('\n').map(line => line.split('=')));
  if (!/^[a-zA-Z0-9_]+$/.test(values.LIVEKIT_API_KEY || '') || !/^[a-f0-9]{64}$/.test(values.LIVEKIT_API_SECRET || '')) throw new Error('Некорректные локальные credentials; файл не перезаписан');
  const yaml = `# Generated for loopback-only Linux development; contains a private key.\nport: 7880\nbind_addresses: ["127.0.0.1"]\nrtc:\n  # ICE TCP binds wildcard in this server version; disable it locally.\n  tcp_port: 0\n  udp_port: 7882\n  use_external_ip: false\n  node_ip: 127.0.0.1\n  enable_loopback_candidate: true\n  ips:\n    includes: ["127.0.0.0/8"]\n  stun_servers: []\nkeys:\n  ${values.LIVEKIT_API_KEY}: ${values.LIVEKIT_API_SECRET}\nroom:\n  auto_create: false\n  enable_remote_unmute: false\n  max_participants: 9\n  empty_timeout: 300\n  departure_timeout: 20\nturn:\n  enabled: false\nlogging:\n  level: warn\n`;
  await writeFile(yamlPath, yaml, {mode: 0o600});
  await chmod(envPath, 0o600); await chmod(yamlPath, 0o600);
  console.log('Локальные настройки готовы: infra/livekit/local/runtime.env (секреты не выведены).');
}

try {
  if (process.platform !== 'linux') throw new Error('Профиль loopback host-network поддерживает только native Linux Docker Engine');
  if (!['prepare', 'up', 'down', 'status'].includes(action)) throw new Error('Использование: node scripts/livekit-local.mjs prepare|up|down|status');
  if (action === 'prepare' || action === 'up') await prepare();
  if (action !== 'prepare') {
    // Never pull/install an unverified fallback executable or alter Docker config.
    const endpoint = process.env.DOCKER_HOST || await docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], true);
    if (!endpoint.startsWith('unix://')) throw new Error('Для локального профиля разрешён только Docker daemon через локальный Unix socket');
    await docker(['info', '--format', '{{.ServerVersion}}'], true);
    const base = ['compose', '-p', 'master-koda-video-local', '-f', 'infra/compose.yml', '--profile', 'video-local'];
    if (action === 'up') {await docker([...base, 'up', '-d', '--force-recreate', 'livekit-local']); await waitHealthy();}
    if (action === 'down') await docker([...base, 'stop', 'livekit-local']);
    if (action === 'status') await docker([...base, 'ps', 'livekit-local']);
  }
} catch (error) {console.error(error.message); process.exitCode = 1;}
