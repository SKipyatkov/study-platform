import test from 'node:test';
import assert from 'node:assert/strict';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';

test('one graded module awards once and stays inside its course and family', async t => {
  const f = await collaborationFixture();
  t.after(() => f.close());
  const path = '/enrollments/student-1/python/modules';
  const award = { number: 2, grade: 4 };
  assert.equal((await f.request(path, 'parent2')).status, 404);
  assert.equal((await f.request(path, 'teacher2', award)).status, 404);
  assert.equal((await f.request(path, 'student', award)).status, 403);
  assert.equal((await f.request(path, 'teacher', { ...award, number: 9 })).status, 400);
  const responses = await Promise.all(['teacher', 'admin'].map(actor => f.request(path, actor, award)));
  for (const response of responses) assert.equal(response.status, 200);
  assert.equal((await f.request(path, 'teacher', { ...award, grade: 5 })).status, 409);
  const view = (await f.request(path, 'parent')).data;
  assert.equal(view.completed.length, 1);
  assert.equal(view.completed[0].grade, 4);
  const { profiles } = (await f.request('/rewards', 'student')).data;
  for (const p of profiles) {
    assert.equal(p.xp, 25);
    assert.equal(p.coins, 10);
    assert.equal(p.overall.find(row => row.self).xp, p.courseId === 'python' ? 25 : 0);
  }
});
