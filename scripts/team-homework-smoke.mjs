import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { collaborationFixture } from './collaboration-smoke.mjs';

// Dedicated demonstration school; never changes the running school database.
export async function teamHomeworkFixture(options = {}) {
  const f = await collaborationFixture(options);
  f.db.prepare("UPDATE enrollments SET teacher_id='teacher-1',group_name='Python · ПТ-17' WHERE student_id='student-2' AND course_id='python'").run();
  f.db.prepare("INSERT OR IGNORE INTO lesson_students VALUES('lesson-python','student-2')").run();
  f.db.prepare("INSERT OR IGNORE INTO assignments(id,template_id,student_id,due_at) SELECT 'assignment-team-second',template_id,'student-2',due_at FROM assignments WHERE id='assignment-python'").run();
  const created = await f.request('/projects', 'teacher', {
    title: 'Командный калькулятор', language: 'python', code: 'age = int(input("Возраст: "))\nprint(age + 5)',
    lessonId: 'lesson-python', memberIds: ['student-1', 'student-2'],
  });
  assert.equal(created.status, 201);
  return { ...f, projectId: created.data.project.id };
}

export async function runTeamHomeworkSmoke() {
  const f = await teamHomeworkFixture();
  try {
    const binding = await f.request(`/projects/${f.projectId}/homework`, 'teacher', { assignmentId: 'assignment-python' });
    assert.equal(binding.status, 200);
    const a = binding.data.assignment;
    const payload = { expectedAttempt: a.team.expectedAttempt, expectedRevision: a.team.projectRevision };
    const path = `/team-assignments/${a.team.id}/submissions`;
    const concurrent = await Promise.all(['student', 'student2'].map(account => f.request(path, account, payload)));
    concurrent.forEach(result => assert.equal(result.status, 200));
    assert.equal(concurrent[0].data.submission.id, concurrent[1].data.submission.id);
    const id = concurrent[0].data.submission.id;
    assert.equal((await f.request(`/submissions/${id}/review`, 'teacher', { grade: 5, outcome: 'accepted', comment: 'Командная работа зачтена.' })).status, 200);
    for (const [account, assignmentId] of [['parent', 'assignment-python'], ['parent2', 'assignment-team-second']]) {
      const family = (await f.request(`/assignments/${assignmentId}`, account)).data.assignment;
      assert.equal(family.attempts, 1);
      assert.equal(family.grade, 5);
      assert.equal(family.outcome, 'accepted');
      assert.equal(family.submissions[0].teamSnapshot.members.length, 2);
    }
    assert.equal((await f.request('/assignments/assignment-team-second', 'parent')).status, 404);
    console.log('Team homework smoke: shared binding, concurrent deduplication, one snapshot, common grade and family isolation passed.');
  } finally { await f.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await runTeamHomeworkSmoke();
