import {DEMO_PASSWORD} from '../server/db.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { createDatabaseBackup, restoreDatabaseBackup } from '../scripts/database-backup.mjs';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';

async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'master-koda-backup-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function serve(t, app) {
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => app.server.close(resolve)); app.db.close(); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  return async (path, { cookie, body } = {}) => {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(cookie ? { cookie } : {}), ...(body ? { origin, 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], data: await response.json() };
  };
}

test('online backup restores committed WAL records, ledger, private projects, ACL and revokes previous sessions', async t => {
  const directory = await temporary(t);
  const source = createApp({ dbPath: join(directory, 'source.sqlite'), demo: true });
  const request = await serve(t, source);
  const parent = await request('/api/login', { body: { login: 'parent', password: DEMO_PASSWORD } });
  const projects = source.db.prepare('SELECT * FROM projects ORDER BY id').all();
  const ledger = source.db.prepare('SELECT * FROM ledger ORDER BY id').all();
  const backup = await createDatabaseBackup(join(directory, 'source.sqlite'), join(directory, 'copies'));
  assert.equal(backup.manifest.database.counts.sessions, 1);
  // A later live change must not alter the already completed snapshot.
  source.db.prepare("UPDATE projects SET code='changed after snapshot' WHERE id='project-1'").run();
  const restored = await restoreDatabaseBackup(backup.directory, join(directory, 'restored.sqlite'));
  assert.equal(restored.sessionsRevoked, true);
  const app = createApp({ dbPath: restored.path, demo: false });
  const readRestored = await serve(t, app);
  assert.deepEqual(app.db.prepare('SELECT * FROM projects ORDER BY id').all(), projects);
  assert.deepEqual(app.db.prepare('SELECT * FROM ledger ORDER BY id').all(), ledger);
  assert.equal((await readRestored('/api/me', { cookie: parent.cookie })).data.user, null);
  const login = await readRestored('/api/login', { body: { login: 'parent', password: DEMO_PASSWORD } });
  assert.equal(login.status, 200);
  const entries = await readRestored('/api/ledger', { cookie: login.cookie });
  assert.ok(entries.data.entries.length > 0);
  assert.ok(entries.data.entries.every(entry => entry.studentId === 'student-1'));
  assert.equal((await readRestored('/api/lessons/lesson-private', { cookie: login.cookie })).status, 404);
  assert.equal((await readRestored('/api/conversations/chat-student/messages', { cookie: login.cookie })).status, 404);
  assert.throws(() => app.db.prepare('DELETE FROM ledger').run(), /append-only/);
  assert.equal(app.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(source.db.prepare("SELECT code FROM projects WHERE id='project-1'").get().code, 'changed after snapshot');
});

test('restore rejects a corrupted snapshot and never overwrites an existing destination', async t => {
  const directory = await temporary(t);
  const path = join(directory, 'source.sqlite');
  const source = createApp({ dbPath: path, demo: true });
  t.after(() => source.db.close());
  const backup = await createDatabaseBackup(path, join(directory, 'copies'));
  const target = join(directory, 'existing.sqlite');
  await writeFile(target, 'existing data must survive');
  await assert.rejects(restoreDatabaseBackup(backup.directory, target), error => error.code === 'EEXIST');
  assert.equal(await readFile(target, 'utf8'), 'existing data must survive');
  const manifestPath = join(backup.directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.database.sha256 = '0'.repeat(64);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(restoreDatabaseBackup(backup.directory, join(directory, 'new.sqlite')), /Контрольная сумма/);
});

test('backup preserves acknowledged collaborative state, revision and team access after restore',async t=>{
  const directory=await temporary(t),path=join(directory,'collaboration.sqlite');
  const source=await collaborationFixture({dbPath:path});let restored;
  try {
    source.db.prepare("UPDATE enrollments SET teacher_id='teacher-1',group_name='Python · ПТ-17' WHERE student_id='student-2' AND course_id='python'").run();
    const group=source.db.prepare("SELECT group_name FROM lessons WHERE id='lesson-python'").get().group_name;
    source.db.prepare("UPDATE enrollments SET group_name=? WHERE student_id IN ('student-1','student-2') AND course_id='python'").run(group);
    source.db.prepare("INSERT OR IGNORE INTO lesson_students VALUES('lesson-python','student-2')").run();
    const created=await source.request('/projects','teacher',{title:'Shared backup',language:'python',code:'print(1)',lessonId:'lesson-python',memberIds:['student-1','student-2']});
    assert.equal(created.status,201);const id=created.data.project.id;
    const writer=await source.join('student',id);await writer.update(text=>text.insert(0,'# acknowledged before backup\n'));
    const before=source.db.prepare('SELECT * FROM project_documents WHERE project_id=?').get(id);
    const snapshot=await createDatabaseBackup(path,join(directory,'copies'));
    await writer.update(text=>text.insert(0,'# after snapshot\n'));
    const recovered=await restoreDatabaseBackup(snapshot.directory,join(directory,'restored-collaboration.sqlite'));
    restored=await collaborationFixture({dbPath:recovered.path});
    assert.deepEqual(restored.db.prepare('SELECT * FROM project_documents WHERE project_id=?').get(id),before);
    const reader=await restored.join('student2',id);
    assert.equal(reader.text.toString(),'# acknowledged before backup\nprint(1)');
    assert.equal(reader.init.revision,before.revision);
    const outsider=await restored.connect('parent',id);assert.equal((await outsider.waitClosed()).status,403);
  }finally{if(restored)await restored.close();await source.close();}
});
