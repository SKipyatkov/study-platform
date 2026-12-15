import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major !== 22 || minor < 16) {
  console.error('Установите Node.js 22.x начиная с версии 22.16. Текущая версия ' + process.version);
  process.exit(1);
}
function npm(...args) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], {stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
for (const prefix of ['.', 'frontend']) {
  const stamp = prefix + '/node_modules/.local-install';
  const hash = createHash('sha256').update(process.platform + process.arch + process.versions.modules);
  for (const name of ['package.json','package-lock.json']) hash.update(readFileSync(prefix + '/' + name));
  const signature = hash.digest('hex');
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== signature) {
    npm('--prefix', prefix, 'ci', '--include=dev', '--no-audit', '--no-fund', '--prefer-offline');
    mkdirSync(prefix + '/node_modules', {recursive:true});
    writeFileSync(stamp, signature);
  }
}
npm('run','build');
Object.assign(process.env, {
  NODE_ENV:'development', DEMO_MODE:'1', HOST:'127.0.0.1',
  DB_PATH:'data/local-demo.sqlite', APP_ORIGIN:'', PORT:'3001'
});
await import('../server/index.mjs');
