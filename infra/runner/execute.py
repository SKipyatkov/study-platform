"""Runs only inside the secret-free, network-free gVisor execution container."""
import json
import os
import signal
import subprocess
import sys
import tempfile

LIMIT = 32768
os.chdir('/work')
payload = json.load(sys.stdin)


def run(args, stdin='', timeout=30):
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        child = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=out, stderr=err,
                                 start_new_session=True,
                                 env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/work', 'TMPDIR': '/work', 'LANG': 'C.UTF-8'})
        timed_out = False
        try:
            child.communicate(stdin.encode(), timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(child.pid, signal.SIGKILL)
            child.communicate()
        out.seek(0)
        err.seek(0)
        stdout, stderr = out.read(LIMIT + 1), err.read(LIMIT + 1)
        exceeded = len(stdout) > LIMIT or len(stderr) > LIMIT
        return {'stdout': stdout[:LIMIT].decode(errors='replace'),
                'stderr': stderr[:LIMIT].decode(errors='replace') + ('\nOutput truncated' if exceeded else ''),
                'exitCode': child.returncode, 'timedOut': timed_out}


language = payload['language']
if language == 'python':
    with open('main.py', 'w') as source:
        source.write(payload['code'])
    result = run(['python3', '-I', 'main.py'], payload.get('stdin', ''))
else:
    filename = 'main.c' if language == 'c' else 'main.cpp'
    compiler = 'gcc' if language == 'c' else 'g++'
    standard = '-std=c17' if language == 'c' else '-std=c++20'
    with open(filename, 'w') as source:
        source.write(payload['code'])
    result = run([compiler, standard, '-O0', filename, '-o', '/work/program'], timeout=10)
    if result['exitCode'] == 0:
        result = run(['/work/program'], payload.get('stdin', ''))
print(json.dumps(result))
