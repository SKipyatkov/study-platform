// Scan the Git index, including partially staged files. Never print matched values.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';

const git = (...args) => execFileSync('git', args, {maxBuffer:64*1024*1024});
const entries = git('ls-files','--stage','-z').toString().split('\0').filter(Boolean);
const secrets = new Set();
for (const path of ['.env','.env.local','infra/.env','infra/livekit/local/runtime.env','infra/runner/runner.env','data/demo-password.txt']) {
  if (!existsSync(path)) continue;
  for (const line of readFileSync(path,'utf8').split(/\r?\n/)) {
    const value = path.endsWith('.txt') ? line : line.match(/^\s*[\w]*(?:TOKEN|PASSWORD|SECRET|API_KEY)\s*=\s*(.+)$/i)?.[1];
    if (value?.trim().length>=8) secrets.add(value.trim().replace(/^['"]|['"]$/g,''));
  }
}
const patterns = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|glpat-[\w-]{20,}|sk-[\w-]{30,}|AKIA[A-Z\d]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{20,})/,
  /eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{16,}/,
  /(?:https?|postgres(?:ql)?|mysql|mongodb):\/\/[^\s/@:]+:[^\s/@]+@/i,
  /(?:password|api[_-]?key|secret|access[_-]?token|runner_token|_authToken)['"]?\s*[:=]\s*['"][^'"\r\n]{12,}['"]/i
];
let failed=false;
for (const entry of entries) {
  const [meta,...parts]=entry.split('\t'), path=parts.join('\t'), [,oid,stage]=meta.split(' ');
  const data=git('cat-file','blob',oid);
  const template=['infra/.env.example','infra/runner/runner.env.example'].includes(path);
  const blocked=!template && /(?:^|\/)(?:\.env(?:\.|$)|\.npmrc$|.*\.env(?:\.|$)|data\/|backups\/|secrets\/|infra\/livekit\/local\/|livekit\.yaml$|demo-password\.txt$|.*\.(?:pem|pfx|p12|key|sqlite.*|db|log)$)/i.test(path);
  const text=data.includes(0)?'':data.toString();
  if(stage!=='0'||blocked||[...secrets].some(value=>data.includes(value))||patterns.some(re=>re.test(text))||
     (template && text.split(/\r?\n/).some(line=>/^\s*\w*(?:PASSWORD|TOKEN|SECRET|API_KEY)\s*=\s*\S+/i.test(line)))){
    failed=true;
    console.error('Проверьте файл перед коммитом:',JSON.stringify(path));
  }
}
if(failed)process.exitCode=1;
else console.log('Проверено файлов в индексе Git:',entries.length);
