import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { DEMO_PASSWORD } from '../server/db.mjs';

async function school(t) {
  let now = Date.parse('2026-12-14T05:30:00Z');
  const app = createApp({ demo: true, dbPath: ':memory:', now: () => now, videoConfig: {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    app.collaboration.close();
    app.video.stopSweep();
    await new Promise(resolve => app.server.close(resolve));
    app.db.close();
  });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const sessions = new Map();
  async function request(role, path, method = 'GET', body) {
    if (role && !sessions.has(role)) {
      const login = await fetch(origin + '/api/login', {
        method: 'POST', headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login: role, password: DEMO_PASSWORD }),
      });
      assert.equal(login.status, 200);
      sessions.set(role, login.headers.get('set-cookie').split(';')[0]);
      await login.json();
    }
    const response = await fetch(origin + '/api' + path, {
      method, headers: { origin, cookie: sessions.get(role) || '', 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }
  async function inbox(role, patch) {
    const result = await request(role, '/notifications', patch ? 'PATCH' : 'GET', patch);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.data;
  }
  return { db: app.db, request, inbox, advance(ms) { now += ms; }, iso: ms => new Date(now + ms).toISOString() };
}
const items = (data, type) => data.items.filter(item => item.type === type);
const minute = 60000;

test('private messages stay inside the conversation, with a separate inbox for each recipient', async t => {
  const f = await school(t);
  assert.equal((await f.request(null, '/notifications')).status, 401);
  const roles = ['student', 'parent', 'parent2', 'teacher'];
  const before = new Map();
  for (const role of roles) before.set(role, items(await f.inbox(role), 'message').length);
  f.advance(1000);
  assert.equal((await f.request('teacher', '/conversations/chat-student/messages', 'POST',
    { text: 'Только для ученика, не пересылать семье' })).status, 201);
  for (const role of roles) {
    const after = await f.inbox(role);
    assert.equal(items(after, 'message').length, before.get(role) + Number(role === 'student'), role);
    if (role !== 'student') assert.doesNotMatch(JSON.stringify(after), /не пересылать семье/);
  }
  f.db.prepare("DELETE FROM conversation_members WHERE conversation_id='chat-student' AND user_id='student-1'").run();
  assert.ok(items(await f.inbox('student'), 'message').length <= before.get('student'));
});

test('read state and subscriptions are scoped, concurrent polls do not duplicate events', async t => {
  const f = await school(t);
  const a = await f.inbox('student');
  const initial = items(a, 'assignment');
  assert.equal(initial.length, 2);
  assert.equal(items(await f.inbox('parent'), 'assignment').length, 2);
  assert.equal(items(await f.inbox('parent2'), 'assignment').length, 1);
  const id = initial[0].id;
  await f.request('parent', '/notifications', 'PATCH', { readIds: [id] });
  assert.equal((await f.inbox('student')).items.find(item => item.id === id).read, false);
  for (let i = 0; i < 2; i++) {
    const b = await f.inbox('student', { readIds: [id] });
    assert.equal(b.unread, a.unread - 1);
    assert.equal(b.items.find(item => item.id === id).read, true);
  }
  await f.inbox('student', { settings: { lesson: false } });
  assert.equal((await f.inbox('parent')).settings.lesson, true);
  for (const settings of [{ lesson: 0 }, { alien: true }]) {
    assert.equal((await f.request('student', '/notifications', 'PATCH', { settings })).status, 400);
  }
  f.advance(105 * minute);
  assert.equal(items(await f.inbox('student'), 'lesson').length, 0);
  const polls = await Promise.all(Array.from({ length: 5 }, () => f.inbox('parent')));
  const ids = polls.map(p => {
    assert.equal(items(p, 'lesson').length, 1);
    return items(p, 'lesson')[0].id;
  });
  assert.equal(new Set(ids).size, 1);
  assert.equal(items(await f.inbox('parent2'), 'lesson').length, 0);
});

test('lesson and deadline reminders respect exact thresholds and family membership changes', async t => {
  const f = await school(t);
  f.db.prepare("UPDATE assignments SET due_at=? WHERE id='assignment-python'").run(f.iso(24 * 60 * minute + 105 * minute));
  f.db.prepare('UPDATE assignment_times SET assigned_at=?').run(f.iso(-minute));
  f.advance(105 * minute - 1);
  const early = await f.inbox('parent');
  for (const type of ['lesson', 'deadline']) assert.equal(items(early, type).length, 0);
  f.advance(1);
  for (const role of ['student', 'parent']) {
    const at = await f.inbox(role);
    for (const type of ['lesson', 'deadline']) assert.equal(items(at, type).length, 1, type);
  }
  f.db.prepare("UPDATE users SET family_id=NULL WHERE id='parent-1'").run();
  const after = await f.inbox('parent');
  for (const type of ['assignment', 'lesson', 'deadline']) assert.equal(items(after, type).length, 0);
});

test('unfinished teaching reminder and exhausted balance are routed only to responsible staff', async t => {
  const f = await school(t);
  f.db.prepare("UPDATE lessons SET status='in_progress',started_at=?,starts_at=? WHERE id='lesson-python'").run(f.iso(-75 * minute + 1), f.iso(-75 * minute + 1));
  assert.equal(items(await f.inbox('teacher'), 'unfinished').length, 0);
  f.advance(1);
  f.db.prepare('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'debt', 'student-1', 'python', 'adjustment', -8, 0, 'admin-1', 'Исчерпание оплаты', null, null, 'debt', f.iso(0));
  for (const role of ['teacher', 'teacher2', 'student', 'parent', 'admin']) {
    const result = await f.inbox(role);
    assert.equal(items(result, 'unfinished').length, Number(role === 'teacher'), role);
    assert.equal(items(result, 'balance').length, Number(role === 'admin'), role);
  }
  assert.equal(items(await f.inbox('admin'), 'balance').length, 1);
});
