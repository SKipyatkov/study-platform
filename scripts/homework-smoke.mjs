import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { collaborationFixture } from './collaboration-smoke.mjs';

// Isolated school fixture: never changes the running school's assignments.
const f = await collaborationFixture();
try {
  const path = '/assignments/assignment-python';
  const first = await f.request(path + '/submissions', 'student', { answer: 'print(2 + 2)', idempotencyKey: randomUUID() });
  assert.equal(first.status, 200);
  const reviewPath = `/submissions/${first.data.submission.id}/review`;
  const review = await f.request(reviewPath, 'teacher', { grade: 3, outcome: 'needs_revision', comment: 'Добавь объяснение решения.' });
  assert.equal(review.status, 200);
  const returned = (await f.request(path, 'student')).data.assignment;
  assert.equal(returned.outcome, 'needs_revision');
  const settings = await f.request(path + '/settings', 'teacher', {
    dueAt: new Date(Date.now() + 86400000).toISOString(), extraAttempts: returned.extraAttempts + 1,
    expectedSettingsRevision: returned.settingsRevision,
  }, 'PATCH');
  assert.equal(settings.status, 200);
  const next = await f.request(path + '/submissions', 'student', { answer: 'print(2 + 2) # складываем два числа', idempotencyKey: randomUUID() });
  assert.equal(next.status, 200);
  assert.equal((await f.request(`/submissions/${next.data.submission.id}/review`, 'teacher', { grade: 5, outcome: 'accepted', comment: 'Решение зачтено.' })).status, 200);
  const family = (await f.request(path, 'parent')).data.assignment;
  assert.equal(family.outcome, 'accepted');
  assert.equal(family.grade, 5);
  assert.equal(family.submissions.length, 2);
  assert.equal(family.submissions[1].outcome, 'needs_revision');
  assert.equal((await f.request(reviewPath, 'parent', { grade: 5, outcome: 'accepted' })).status, 403);
  console.log('Homework smoke: returned work, extended deadline/attempts, new immutable submission, acceptance and family read passed.');
} finally {
  await f.close();
}
