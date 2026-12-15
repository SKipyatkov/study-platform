import { spawn } from 'node:child_process';

// Demo identities are opt-in and restricted to the local development launcher.
const processGroups = process.platform !== 'win32';
const backend = spawn(process.execPath, ['server/index.mjs'], {
  stdio: 'inherit', detached: processGroups,
  env: { ...process.env, DEMO_MODE: '1', HOST: '127.0.0.1' },
});
const frontend = spawn('npm', ['--prefix', 'frontend', 'run', 'dev', '--', '--host', '127.0.0.1'], { stdio: 'inherit', detached: processGroups });
let stopping = false;
function stopChild(child) {
  if (!child.pid) return;
  try {
    // npm starts Vite as a grandchild. Terminate the owned group as well, so a
    // subsequent dev launch does not inherit an abandoned frontend listener.
    if (processGroups) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch (error) { if (error.code !== 'ESRCH') console.error(error.message); }
}
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  stopChild(backend);
  stopChild(frontend);
  process.exitCode = code;
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());
backend.on('error', error => { console.error(error.message); stop(1); });
frontend.on('error', error => { console.error(error.message); stop(1); });
backend.on('exit', code => stop(code ?? 1));
frontend.on('exit', code => stop(code ?? 1));
