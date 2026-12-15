import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDatabaseBackup, restoreDatabaseBackup } from '../scripts/database-backup.mjs';
import { teamHomeworkFixture } from '../scripts/team-homework-smoke.mjs';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';

async function school(t, team = false) {
  const f = await (team ? teamHomeworkFixture() : collaborationFixture());
  t.after(() => f.close());
  async function ok(...args) {
    const {status, data} = await f.request(...args);
    assert.ok([200,201].includes(status), JSON.stringify({status,data}));
    return data;
  }
  const profiles = async account => (await ok('/rewards',account)).profiles;
  const profile = async (account = 'student', course = 'python') =>
    (await profiles(account)).find(p => p.courseId === course);
  return {...f, ok, profiles, profile};
}
const manual = (fields = {}) => ({studentId:'student-1',courseId:'python',xp:10,coins:3,
  reason:'Помощь группе',idempotencyKey:randomUUID(),...fields});

test('manual awards require staff, current course ownership, a reason and a unique operation', async t => {
  const f = await school(t);
  const event = manual();
  for (const role of ['student','parent','teacher2']) {
    assert.ok([403,404].includes((await f.request('/rewards',role,event)).status));
  }
  for (const fields of [{reason:'  '},{xp:-1},{coins:1.5},{xp:0,coins:0}]) {
    assert.equal((await f.request('/rewards','teacher',manual(fields))).status,400);
  }
  await Promise.all([f.ok('/rewards','teacher',event), f.ok('/rewards','teacher',event)]);
  assert.equal((await f.request('/rewards','teacher',{...event,xp:20})).status,409);
  const p = await f.profile();
  assert.deepEqual([p.xp,p.coins,p.history.length],[10,3,1]);
  assert.equal(p.history[0].reason,event.reason);
  assert.equal(p.history[0].authorName,'Анна Соколова');
  for (const role of ['parent','student','teacher']) {
    const profiles = await f.profiles(role);
    assert.ok(profiles.length>0 && profiles.every(p=>p.studentId==='student-1'));
    assert.ok(!JSON.stringify(profiles).includes('Миша Волков'));
  }
  assert.equal((await f.profile('parent')).overall?.length ?? 0,0);
  assert.equal((await f.profile('parent')).monthly?.length ?? 0,0);
  assert.equal((await f.profile('parent2')).xp,0);
});

test('current group ratings count only course XP and reset at midnight in Omsk, preserving level and coins',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-01-31T17:59:59Z')});
  const f = await school(t,true);
  await f.ok('/rewards','admin',manual({xp:100,coins:0}));
  await f.ok('/rewards','teacher',manual({studentId:'student-2',xp:100,coins:11}));
  await f.ok('/rewards','teacher',manual({courseId:'web',xp:7,coins:2}));
  const p = await f.profile();
  assert.deepEqual([p.xp,p.coins,p.level],[107,2,2]);
  assert.equal(p.overall.length,2);
  assert.ok(p.overall.every(row=>row.rank===1 && row.xp===100 && !('coins' in row)));
  assert.equal(p.monthly.find(r=>r.self).xp,100);
  t.mock.timers.tick(1000);
  await f.ok('/rewards','teacher',manual({xp:0,coins:50}));
  await f.ok('/rewards','teacher',manual({studentId:'student-2',xp:1,coins:0}));
  const next=await f.profile();
  assert.deepEqual([next.xp,next.coins,next.level],[107,52,2]);
  assert.equal(next.overall.find(r=>r.self).xp,100);
  assert.deepEqual(next.monthly.map(r=>[r.xp,r.rank]),[[1,1],[0,2]]);
  assert.equal(next.monthly.find(r=>r.self).rank,2);
});

test('only first acceptance awards full XP and first achievement to each team member',async t=>{
  const f=await school(t,true);
  const {assignment:a}=await f.ok('/projects/'+f.projectId+'/homework','teacher',{assignmentId:'assignment-python'});
  const submit=async ordinal=>(await f.ok('/team-assignments/'+a.team.id+'/submissions','student2',
    {expectedAttempt:ordinal,expectedRevision:a.team.projectRevision})).submission;
  const review=(s,fields)=>f.ok('/submissions/'+s.id+'/review','teacher',fields);
  const first=await submit(1);
  const {submission:returned}=await review(first,{grade:3,outcome:'needs_revision'});
  for(const role of ['student','student2'])assert.equal((await f.profile(role)).xp,0);
  const correction={grade:5,outcome:'accepted',replacesReviewId:returned.reviewId,reason:'Сверено с условием'};
  await Promise.all([review(first,correction),review(first,correction)]);
  await review(await submit(2),{grade:4,outcome:'accepted'});
  for(const role of ['student','student2']){
    const p=await f.profile(role);
    assert.deepEqual([p.xp,p.coins,p.achievements.length],[10,5,1]);
    assert.equal(p.overall.find(r=>r.self).xp,10);
  }
});

test('attendance changes and retries award only actual presence; completion is once per course',async t=>{
  const f=await school(t);
  const path='/lessons/lesson-python/';
  const attendance=status=>[{studentId:'student-1',status}];
  await f.ok(path+'start','teacher',{});
  for(let i=0;i<2;i++)await f.ok(path+'complete','teacher',{attendance:attendance('present')});
  assert.equal((await f.profile()).xp,5);
  for(const status of ['absent','present']){
    const body={attendance:attendance(status),reason:'Сверка журнала',idempotencyKey:randomUUID()};
    for(let i=0;i<2;i++)await f.ok(path+'attendance-corrections','admin',body);
    const p=await f.profile();
    assert.deepEqual([p.xp,p.coins],[status==='present'?5:0,0]);
  }
  for(let i=0;i<2;i++)await f.ok('/enrollments/student-1/python/complete','teacher',{grade:5});
  const p=await f.profile();
  assert.deepEqual([p.xp,p.coins],[55,20]);
});

test('partial team credit failure rolls back the grade, XP and achievement for both members',async t=>{
  const f=await school(t,true);
  const {assignment:a}=await f.ok('/projects/'+f.projectId+'/homework','teacher',{assignmentId:'assignment-python'});
  const {submission}=await f.ok('/team-assignments/'+a.team.id+'/submissions','student',
    {expectedAttempt:1,expectedRevision:a.team.projectRevision});
  const path='/submissions/'+submission.id+'/review';
  f.db.exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON reward_events
    WHEN NEW.student_id='student-2' BEGIN SELECT RAISE(ABORT,'simulated reward failure'); END`);
  assert.equal((await f.request(path,'teacher',{grade:5,outcome:'accepted'})).status,500);
  assert.equal((await f.ok('/assignments/assignment-python','student')).assignment.grade,null);
  for(const role of ['student','student2'])assert.equal((await f.profile(role)).history.length,0);
  f.db.exec('DROP TRIGGER fail_second');
  await f.ok(path,'teacher',{grade:5,outcome:'accepted'});
  for(const role of ['student','student2'])assert.equal((await f.profile(role)).xp,10);
});

test('v8 migration credits accepted team attempts only once, then preserves history and manual retries through backup',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'master-koda-rewards-'));
  const dbPath=join(dir,'school.sqlite');
  let f;
  try {
    f=await teamHomeworkFixture({dbPath});
    const {assignment}= (await f.request('/projects/'+f.projectId+'/homework','teacher',{assignmentId:'assignment-python'})).data;
    for(const attempt of [1,2]){
      const {submission}= (await f.request('/team-assignments/'+assignment.team.id+'/submissions','student',
        {expectedAttempt:attempt,expectedRevision:assignment.team.projectRevision})).data;
      assert.equal((await f.request('/submissions/'+submission.id+'/review','teacher',{grade:5,outcome:'accepted'})).status,200);
    }
    f.db.exec('DROP TABLE reward_events; DROP TABLE module_completions; PRAGMA user_version=8');
    await f.close(); f=null;
    f=await collaborationFixture({dbPath});
    assert.ok(f.db.prepare('PRAGMA user_version').get().user_version>=9);
    for(const account of ['student','student2']){
      const p=(await f.request('/rewards',account)).data.profiles.find(row=>row.courseId==='python');
      assert.deepEqual([p.xp,p.coins,p.history.length],[10,5,2]);
    }
    const event=manual();
    const grant=await f.request('/rewards','teacher',event);
    assert.equal(grant.status,200);
    assert.throws(()=>f.db.exec('UPDATE reward_events SET xp=0'),/immutable/);
    assert.throws(()=>f.db.exec('DELETE FROM reward_events'),/immutable/);
    const history=f.db.prepare('SELECT * FROM reward_events ORDER BY id').all();
    const backup=await createDatabaseBackup(dbPath,join(dir,'copies'));
    const restored=await restoreDatabaseBackup(backup.directory,join(dir,'restored.sqlite'));
    await f.close(); f=null;
    f=await collaborationFixture({dbPath:restored.path});
    assert.deepEqual((await f.request('/rewards','teacher',event)).data,grant.data);
    assert.deepEqual(f.db.prepare('SELECT * FROM reward_events ORDER BY id').all(),history);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  } finally {
    if(f)await f.close();
    await rm(dir,{recursive:true,force:true});
  }
});
