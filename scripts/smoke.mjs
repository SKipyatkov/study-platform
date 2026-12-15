import assert from 'node:assert/strict';

const base = process.env.SMOKE_URL || 'http://127.0.0.1:3001';
import {readFileSync} from 'node:fs';
import {passwordFile} from '../server/demo-password.mjs';
if (!process.env.SMOKE_PASSWORD && !['127.0.0.1','localhost','[::1]'].includes(new URL(base).hostname)) {
  throw new Error('Для внешнего стенда требуется отдельный SMOKE_PASSWORD');
}
const password = process.env.SMOKE_PASSWORD || readFileSync(passwordFile,'utf8').trim();
async function account(login) {
  const response = await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(base).origin },
    body: JSON.stringify({ login, password }),
  });
  assert.equal(response.status, 200, `${login}: login`);
  const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  assert.ok(cookie, `${login}: session cookie`);
  return async (path, method = 'GET', body) => {
    const res = await fetch(`${base}/api${path}`, {
      method, headers: { cookie, origin: new URL(base).origin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, data: await res.json() };
  };
}

for (const role of ['student', 'parent', 'teacher', 'admin']) {
  const api = await account(role);
  const me = await api('/me');
  assert.equal(me.data.user.role, role);
  for (const path of ['/dashboard', '/notifications', '/rewards', '/courses', '/lessons', '/assignments', '/conversations', '/students', '/journal', '/cancellation-requests', '/makeups', '/completions', '/certificates', '/projects']) {
    const result = await api(path);
    assert.equal(result.status, 200, `${role}: ${path}`);
  }
  if(role==='parent')assert.equal((await api('/projects')).data.projects.length,0);
  const lessons = (await api('/lessons')).data.lessons;
  if (lessons.length) {
    const board = await api(`/lessons/${lessons[0].id}/whiteboard`);
    if (role === 'parent') assert.equal(board.status, 404);
    else if (role === 'student' && board.status === 403) assert.ok(!lessons[0].started_at && lessons[0].status !== 'completed');
    else {
      assert.equal(board.status, 200, `${role}: whiteboard access`);
      assert.ok(Array.isArray(board.data.board.elements));
      assert.equal(typeof board.data.board.canDraw, 'boolean');
    }
    const video = await api(`/lessons/${lessons[0].id}/video/status`);
    assert.equal(video.status, 200, `${role}: video access state`);
    assert.equal(typeof video.data.canJoin, 'boolean');
    assert.equal(video.data.recordingAvailable, false);
    assert.ok(!('token' in video.data) && !('secret' in video.data));
    if (role === 'parent') assert.equal(video.data.canJoin, false);
  }
  assert.equal((await api('/ledger')).status, role === 'student' ? 403 : 200, `${role}: finance access`);
  const users = await api('/users');
  assert.equal(users.status, role === 'admin' ? 200 : 403, `${role}: user administration`);
  assert.equal((await api('/logout', 'POST', {})).status, 200);
  const loggedOut = await api('/me');
  assert.equal(loggedOut.data.user, null, `${role}: session revoked`);
  console.log(`${role}: authenticated screens and logout verified`);
}
console.log('HTTP smoke checks passed');
