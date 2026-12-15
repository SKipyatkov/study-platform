import test from 'node:test';
import assert from 'node:assert/strict';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';
async function fixture(t){
 const f=await collaborationFixture();t.after(()=>f.close());
 f.db.prepare("UPDATE enrollments SET teacher_id='teacher-1',group_name='Python · ПТ-17' WHERE student_id='student-2' AND course_id='python'").run();
 f.db.prepare("INSERT INTO lesson_students VALUES('lesson-python','student-2')").run();
 f.db.prepare("INSERT INTO assignments(id,template_id,student_id,due_at) SELECT 'assignment-team2',template_id,'student-2',due_at FROM assignments WHERE id='assignment-python'").run();
 const project=await f.request('/projects','teacher',{title:'Shared',language:'python',code:'print(42)',lessonId:'lesson-python',memberIds:['student-1','student-2']});assert.equal(project.status,201);
 const bind=await f.request(`/projects/${project.data.project.id}/homework`,'teacher',{assignmentId:'assignment-python'});assert.equal(bind.status,200);
 return {...f,assignment:bind.data.assignment,project:project.data.project};
}
test('completed course still permits committed final team snapshot before deadline',async t=>{
 const f=await fixture(t);f.db.prepare("UPDATE enrollments SET status='completed' WHERE course_id='python'").run();
 const a=(await f.request('/assignments/assignment-python','student')).data.assignment;assert.equal(a.canSubmit,true);
 const r=await f.request(`/team-assignments/${a.team.id}/submissions`,'student',{expectedAttempt:1,expectedRevision:0});assert.equal(r.status,200);assert.equal(r.data.submission.answer,'print(42)');
});
test('roster drift blocks new submission and uncertain retry, history remains child scoped',async t=>{
 const f=await fixture(t),body={expectedAttempt:1,expectedRevision:0},path=`/team-assignments/${f.assignment.team.id}/submissions`;
 assert.equal((await f.request(path,'student',body)).status,200);
 f.db.prepare("UPDATE project_members SET active=0 WHERE project_id=? AND student_id='student-2'").run(f.project.id);
 const a=(await f.request('/assignments/assignment-team2','parent2')).data.assignment;assert.equal(a.canSubmit,false);assert.equal(a.submissions.length,1);assert.equal(a.submissions[0].studentId,'student-2');assert.equal(a.submissions[0].assignmentId,'assignment-team2');assert.equal(a.submissions[0].teamSnapshot.members.length,2);
 assert.equal((await f.request(path,'student',body)).status,409);
 assert.equal((await f.request(path,'student2',body)).status,403);
 assert.throws(()=>f.db.prepare('DELETE FROM team_attempts').run(),/immutable/);
 assert.throws(()=>f.db.prepare('UPDATE team_assignment_members SET student_name=?').run('changed'),/immutable/);
});
