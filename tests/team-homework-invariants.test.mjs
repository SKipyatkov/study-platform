import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';
import { createDatabaseBackup, restoreDatabaseBackup } from '../scripts/database-backup.mjs';

const path='/assignments/assignment-python';
async function fixture(t,options){const f=await collaborationFixture(options);t.after(()=>f.close());return f;}
async function setup(f,{matching=true}={}){
  f.db.prepare("UPDATE enrollments SET teacher_id='teacher-1',group_name='Python · ПТ-17' WHERE student_id='student-2' AND course_id='python'").run();
  f.db.prepare("INSERT INTO lesson_students VALUES('lesson-python','student-2')").run();
  if(matching)f.db.prepare("INSERT INTO assignments(id,template_id,student_id,due_at) SELECT 'assignment-team-second',template_id,'student-2',due_at FROM assignments WHERE id='assignment-python'").run();
  const r=await f.request('/projects','teacher',{title:'Общая домашняя работа',language:'python',code:'print("committed team code")',lessonId:'lesson-python',memberIds:['student-1','student-2']});assert.equal(r.status,201);return r.data.project;
}
async function assignment(f,account='student',id='assignment-python'){const r=await f.request('/assignments/'+id,account);assert.equal(r.status,200,JSON.stringify(r.data));return r.data.assignment;}
async function bind(f,p,account='teacher'){return f.request(`/projects/${p.id}/homework`,account,{assignmentId:'assignment-python'});}
async function submit(f,account='student',overrides={}){const a=await assignment(f,account,account==='student2'?'assignment-team-second':'assignment-python');return f.request(`/team-assignments/${a.team.id}/submissions`,account,{expectedAttempt:a.team.expectedAttempt,expectedRevision:a.team.projectRevision,...overrides});}
const review=(f,id,body,account='teacher')=>f.request(`/submissions/${id}/review`,account,body);

test('team homework requires all matching assignments and no previous personal submissions',async t=>{
  const f=await fixture(t),p=await setup(f,{matching:false});assert.equal((await bind(f,p)).status,409);
  f.db.prepare("INSERT INTO assignments(id,template_id,student_id,due_at) SELECT 'assignment-team-second',template_id,'student-2',due_at FROM assignments WHERE id='assignment-python'").run();
  assert.equal((await f.request(path+'/submissions','student',{answer:'already personal',idempotencyKey:'personal-before-team'})).status,200);
  assert.equal((await bind(f,p)).status,409);assert.ok(!(await assignment(f)).team);
});

test('team binding and review remain primary teacher operations even when substitute conducts the lesson',async t=>{
  const f=await fixture(t),p=await setup(f);f.db.prepare("UPDATE lessons SET teacher_id='teacher-2' WHERE id='lesson-python'").run();
  assert.equal((await f.request('/lessons/lesson-python','teacher2')).status,200);
  assert.ok([403,404].includes((await bind(f,p,'teacher2')).status));
  for(const who of ['student','parent'])assert.ok([403,404].includes((await bind(f,p,who)).status));
  assert.equal((await bind(f,p)).status,200);const s=await submit(f);assert.equal(s.status,200);
  assert.ok([403,404].includes((await review(f,s.data.submission.id,{grade:5,outcome:'accepted'},'teacher2')).status));
  assert.equal((await review(f,s.data.submission.id,{grade:5,outcome:'accepted'})).status,200);
});

test('two simultaneous team members create one attempt and immutable server snapshot; intentional next attempt is distinct',async t=>{
  const f=await fixture(t),p=await setup(f);assert.equal((await bind(f,p)).status,200);
  const a=await assignment(f),b=await assignment(f,'student2','assignment-team-second');assert.equal(a.team.id,b.team.id);assert.equal(a.team.expectedAttempt,1);
  const envelope={expectedAttempt:1,expectedRevision:a.team.projectRevision,answer:'untrusted forged code'};
  const replies=await Promise.all(['student','student2'].map(who=>f.request(`/team-assignments/${a.team.id}/submissions`,who,envelope)));
  for(const r of replies)assert.equal(r.status,200,JSON.stringify(r.data));assert.equal(replies[0].data.submission.id,replies[1].data.submission.id);
  const first=replies[0].data.submission;assert.equal(first.answer,'print("committed team code")');assert.equal(first.teamSnapshot.revision,a.team.projectRevision);assert.deepEqual(first.teamSnapshot.members.map(m=>m.id).sort(),['student-1','student-2']);
  const client=await f.join('student2',p.id);await client.update(text=>text.insert(text.length,'\n# changed after submit'),'qa-after-submit');
  const current=await assignment(f);assert.equal(current.attempts,1);assert.equal(current.submissions[0].answer,first.answer);assert.deepEqual(current.submissions[0].teamSnapshot,first.teamSnapshot);
  assert.equal((await f.request(`/team-assignments/${a.team.id}/submissions`,'student2',envelope)).data.submission.id,first.id);
  assert.equal((await submit(f,'student',{expectedAttempt:1})).status,409);
  const second=await submit(f,'student2');assert.equal(second.status,200);assert.notEqual(second.data.submission.id,first.id);assert.ok(second.data.submission.answer.includes('changed after submit'));
  assert.equal((await assignment(f)).attempts,2);assert.equal((await assignment(f,'student2','assignment-team-second')).attempts,2);
});

test('shared attempts, deadlines, outcomes and correction history cannot be bypassed by individual endpoint',async t=>{
  const f=await fixture(t),p=await setup(f);f.db.prepare("UPDATE assignment_templates SET max_attempts=1 WHERE id='template-assignment-python'").run();assert.equal((await bind(f,p)).status,200);
  for(const who of ['student','student2']){const id=who==='student'?'assignment-python':'assignment-team-second';assert.equal((await f.request(`/assignments/${id}/submissions`,who,{answer:'bypass',idempotencyKey:'bypass-'+who})).status,409);}
  const s=await submit(f);assert.equal(s.status,200);assert.equal((await submit(f,'student2')).status,409);
  const r=await review(f,s.data.submission.id,{grade:3,outcome:'needs_revision',comment:'Уточнить'});assert.equal(r.status,200);
  let a=await assignment(f),b=await assignment(f,'student2','assignment-team-second');assert.equal(a.outcome,b.outcome);assert.equal(a.grade,3);assert.equal(a.remainingAttempts,0);
  const settings=await f.request(path+'/settings','teacher',{dueAt:new Date(Date.now()+86400000).toISOString(),extraAttempts:1,expectedSettingsRevision:a.settingsRevision},'PATCH');assert.equal(settings.status,200);
  b=await assignment(f,'student2','assignment-team-second');assert.equal(b.remainingAttempts,1);assert.equal(b.dueAt,settings.data.assignment.dueAt);
  const correction=await review(f,s.data.submission.id,{grade:5,outcome:'accepted',comment:'Зачтено',replacesReviewId:r.data.submission.reviewId,reason:'Уточнение результата'});assert.equal(correction.status,200);
  a=await assignment(f);b=await assignment(f,'student2','assignment-team-second');assert.equal(a.outcome,'accepted');assert.equal(b.grade,5);assert.deepEqual(a.submissions[0].reviewHistory,b.submissions[0].reviewHistory);assert.equal(a.submissions[0].reviewHistory.length,2);
  assert.equal((await submit(f,'student2')).status,200);
});

test('family reads only own child assignment and outsiders cannot submit or bind arbitrary team identifiers',async t=>{
  const f=await fixture(t),p=await setup(f);assert.equal((await bind(f,p)).status,200);const s=await submit(f);assert.equal(s.status,200);
  const a=await assignment(f),own=await assignment(f,'parent'),other=await assignment(f,'parent2','assignment-team-second');assert.equal(own.studentId,'student-1');assert.equal(other.studentId,'student-2');
  assert.equal((await f.request('/assignments/assignment-team-second','parent')).status,404);assert.equal((await f.request(path,'parent2')).status,404);
  for(const who of ['parent','parent2','teacher2'])assert.ok([403,404].includes((await f.request(`/team-assignments/${a.team.id}/submissions`,who,{expectedAttempt:2,expectedRevision:a.team.projectRevision})).status));
  for(const who of ['parent','parent2'])assert.ok([403,404].includes((await review(f,s.data.submission.id,{grade:5,outcome:'accepted'},who)).status));
});

test('shared deadline closes both members and revision protected reopening restores common capacity',async t=>{
  const f=await fixture(t),p=await setup(f);assert.equal((await bind(f,p)).status,200);let a=await assignment(f);
  const closed=await f.request(path+'/settings','teacher',{dueAt:'2020-01-01T00:00:00.000Z',expectedSettingsRevision:a.settingsRevision},'PATCH');assert.equal(closed.status,200);
  assert.equal((await submit(f,'student')).status,409);assert.equal((await submit(f,'student2')).status,409);assert.equal((await assignment(f)).attempts,0);
  a=await assignment(f);assert.equal((await assignment(f,'student2','assignment-team-second')).canSubmit,false);
  const future=new Date(Date.now()+86400000).toISOString();assert.equal((await f.request('/assignments/assignment-team-second/settings','teacher',{dueAt:future,expectedSettingsRevision:a.settingsRevision},'PATCH')).status,200);
  assert.equal((await f.request(path+'/settings','teacher',{extraAttempts:10,expectedSettingsRevision:a.settingsRevision},'PATCH')).status,409);
  assert.equal((await submit(f,'student2')).status,200);assert.equal((await assignment(f)).attempts,1);
});

test('fixed submitted roster survives project membership removal while further team submission is blocked',async t=>{
  const f=await fixture(t),p=await setup(f);assert.equal((await bind(f,p)).status,200);const r=await submit(f);assert.equal(r.status,200);const first=r.data.submission;
  f.db.prepare('UPDATE project_members SET active=0 WHERE project_id=? AND student_id=?').run(p.id,'student-2');
  const departed=await assignment(f,'student2','assignment-team-second');assert.deepEqual(departed.submissions[0].teamSnapshot,first.teamSnapshot);assert.equal(departed.submissions[0].teamSnapshot.members.length,2);
  assert.ok([403,409].includes((await submit(f,'student2')).status));assert.ok([403,409].includes((await submit(f,'student')).status));
  assert.equal((await assignment(f)).attempts,1);
  assert.throws(()=>f.db.prepare('UPDATE team_assignment_members SET student_name=?').run('Changed'),/immutable/);
  assert.throws(()=>f.db.prepare('UPDATE team_attempts SET snapshot=?').run('{}'),/immutable/);
});

test('schema 7 upgrade preserves personal reviews and backup restores team snapshots, shared settings, history and deduplication',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'school-team-homework-')),dbPath=join(dir,'school.sqlite');let f;
  try{
    f=await collaborationFixture({dbPath});const personal=await f.request('/assignments/assignment-web/submissions','student',{answer:'personal preserved',idempotencyKey:'personal-migration'});assert.equal(personal.status,200);
    assert.equal((await review(f,personal.data.submission.id,{grade:4,outcome:'accepted',comment:'Сохранить проверку'})).status,200);
    const original=(await f.request('/assignments/assignment-web','student')).data.assignment;
    f.db.exec('DROP TABLE team_attempts; DROP TABLE team_assignment_members; DROP TABLE team_assignments; PRAGMA user_version=7');
    await f.close();f=null;f=await collaborationFixture({dbPath});assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,11);
    assert.deepEqual((await f.request('/assignments/assignment-web','student')).data.assignment,original);
    const p=await setup(f);assert.equal((await bind(f,p)).status,200);const a=await assignment(f),envelope={expectedAttempt:1,expectedRevision:a.team.projectRevision};
    const s=await f.request(`/team-assignments/${a.team.id}/submissions`,'student2',envelope);assert.equal(s.status,200);
    const r=await review(f,s.data.submission.id,{grade:3,outcome:'needs_revision',comment:'Исправить'});assert.equal(r.status,200);
    assert.equal((await review(f,s.data.submission.id,{grade:5,outcome:'accepted',comment:'Зачтено',replacesReviewId:r.data.submission.reviewId,reason:'Повторная проверка'})).status,200);
    const before=await assignment(f);assert.equal((await f.request(path+'/settings','teacher',{extraAttempts:2,expectedSettingsRevision:before.settingsRevision},'PATCH')).status,200);
    const expected=await assignment(f),backup=await createDatabaseBackup(dbPath,join(dir,'copies')),target=join(dir,'restored.sqlite');await restoreDatabaseBackup(backup.directory,target);
    await f.close();f=null;f=await collaborationFixture({dbPath:target});
    assert.deepEqual(await assignment(f),expected);const second=await assignment(f,'student2','assignment-team-second');assert.equal(second.grade,5);assert.equal(second.extraAttempts,2);assert.deepEqual(second.submissions.map(({assignmentId,studentId,...rest})=>rest),expected.submissions.map(({assignmentId,studentId,...rest})=>rest));
    const retry=await f.request(`/team-assignments/${a.team.id}/submissions`,'student',envelope);assert.equal(retry.status,200);assert.equal(retry.data.submission.id,s.data.submission.id);assert.equal((await assignment(f)).attempts,1);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{if(f)await f.close();rmSync(dir,{recursive:true,force:true});}
});
