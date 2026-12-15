import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabaseBackup, restoreDatabaseBackup } from '../scripts/database-backup.mjs';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';

const assignmentPath='/assignments/assignment-python';
async function fixture(t){const f=await collaborationFixture();t.after(()=>f.close());return f;}
async function submit(f,key='attempt',answer='print(42)'){const r=await f.request(assignmentPath+'/submissions','student',{answer,idempotencyKey:key});assert.equal(r.status,200,JSON.stringify(r.data));return r.data.submission;}
async function assignment(f,account='student'){const r=await f.request(assignmentPath,account);assert.equal(r.status,200);return r.data.assignment;}
const review=(f,id,body,account='teacher')=>f.request(`/submissions/${id}/review`,account,body);
const settings=(f,body,account='teacher')=>f.request(assignmentPath+'/settings',account,body,'PATCH');

test('review outcome is explicit, every reviewed outcome requires grade 2–5, and low accepted grade stays accepted',async t=>{
  const f=await fixture(t),s=await submit(f);
  for(const grade of [undefined,null,1,6,2.5,'3'])assert.equal((await review(f,s.id,{grade,comment:'Нужно исправить',outcome:'needs_revision'})).status,400);
  assert.equal((await review(f,s.id,{grade:3,outcome:'unknown'})).status,400);
  const revised=await review(f,s.id,{grade:4,comment:'Уточнить условие',outcome:'needs_revision'});assert.equal(revised.status,200);
  assert.equal(revised.data.submission.grade,4);assert.equal(revised.data.submission.outcome,'needs_revision');
  assert.equal((await assignment(f)).status,'needs_revision');
  const next=await submit(f,'attempt-two');
  const accepted=await review(f,next.id,{grade:2,comment:'Зачтено',outcome:'accepted'});assert.equal(accepted.status,200);
  assert.equal(accepted.data.submission.outcome,'accepted');assert.equal((await assignment(f)).status,'reviewed');
});

test('only primary teacher or administrator reviews; family can read but cannot mutate checks/settings',async t=>{
  const f=await fixture(t),s=await submit(f);
  for(const who of ['student','parent'])assert.equal((await review(f,s.id,{grade:5,outcome:'accepted'},who)).status,403);
  f.db.prepare("UPDATE lessons SET teacher_id='teacher-2' WHERE id='lesson-python'").run();
  assert.equal((await f.request('/lessons/lesson-python','teacher2')).status,200);
  assert.equal((await review(f,s.id,{grade:5,outcome:'accepted'},'teacher2')).status,404);
  for(const who of ['student','parent'])assert.equal((await settings(f,{extraAttempts:1},who)).status,403);
  assert.ok([403,404].includes((await settings(f,{extraAttempts:1},'teacher2')).status));
  assert.equal((await review(f,s.id,{grade:5,outcome:'accepted'},'admin')).status,200);
  const parent=await assignment(f,'parent');assert.equal(parent.submissions[0].grade,5);
  for(const who of ['student2','parent2','teacher2'])assert.equal((await f.request(assignmentPath,who)).status,404);
});

test('review retry and deliberate correction preserve immutable ordered history without duplicate checks',async t=>{
  const f=await fixture(t),s=await submit(f),body={grade:3,comment:'Исправить цикл',outcome:'needs_revision'};
  const first=await review(f,s.id,body);assert.equal(first.status,200);const id=first.data.submission.reviewId;assert.ok(id);
  const duplicate=await Promise.all([review(f,s.id,body),review(f,s.id,body)]);for(const r of duplicate)assert.equal(r.status,200);
  assert.equal((await assignment(f)).submissions[0].reviewHistory.length,1);
  assert.equal((await review(f,s.id,{grade:5,comment:'Без подтверждения',outcome:'accepted'})).status,409);
  assert.equal((await review(f,s.id,{grade:5,comment:'OK',outcome:'accepted',replacesReviewId:id,reason:''})).status,400);
  const correction={grade:5,comment:'Проверено повторно',outcome:'accepted',replacesReviewId:id,reason:'Ошибочно выбран статус'};
  const corrected=await review(f,s.id,correction);assert.equal(corrected.status,200);
  assert.equal((await review(f,s.id,correction)).status,200);
  const history=corrected.data.submission.reviewHistory;assert.equal(history.length,2);assert.equal(history[0].id,id);assert.equal(history[0].grade,3);assert.equal(history[0].outcome,'needs_revision');assert.equal(history[1].replacesReviewId,id);assert.equal(history[1].reason,correction.reason);
  assert.equal((await review(f,s.id,{...correction,grade:4})).status,409);
  assert.equal((await assignment(f)).submissions[0].reviewHistory.length,2);
});

test('concurrent submission respects limit, identical retry spends one attempt and reopening adds only explicit capacity',async t=>{
  const f=await fixture(t);
  f.db.prepare("UPDATE assignment_templates SET max_attempts=1 WHERE id='template-assignment-python'").run();
  const body={answer:'Единственный снимок',idempotencyKey:'double-click'};
  const duplicate=await Promise.all(Array.from({length:5},()=>f.request(assignmentPath+'/submissions','student',body)));
  for(const r of duplicate)assert.equal(r.status,200);assert.equal(new Set(duplicate.map(r=>r.data.submission.id)).size,1);
  assert.equal((await f.request(assignmentPath+'/submissions','student',{...body,idempotencyKey:'second'})).status,409);
  let a=await assignment(f);assert.equal(a.attempts,1);assert.equal(a.remainingAttempts,0);assert.equal(a.canSubmit,false);
  const future=new Date(Date.now()+86400000).toISOString();
  const opened=await settings(f,{dueAt:future,extraAttempts:1,expectedSettingsRevision:a.settingsRevision});assert.equal(opened.status,200);
  assert.equal((await settings(f,{dueAt:future,extraAttempts:2,expectedSettingsRevision:a.settingsRevision})).status,409);
  const competing=await Promise.all(['new-a','new-b','new-c'].map(key=>f.request(assignmentPath+'/submissions','student',{answer:key,idempotencyKey:key})));
  assert.equal(competing.filter(r=>r.status===200).length,1);assert.equal(competing.filter(r=>r.status===409).length,2);
  a=await assignment(f);assert.equal(a.attempts,2);assert.equal(a.maxAttempts,2);assert.equal(a.remainingAttempts,0);
  assert.equal(f.db.prepare("SELECT count(*) n FROM submissions WHERE assignment_id='assignment-python'").get().n,2);
});

test('expired assignments reopen through teacher settings while previous attempts and their condition versions remain frozen',async t=>{
  const f=await fixture(t),old=await submit(f,'old','Первый ответ');
  const original=JSON.stringify(old.snapshot);
  f.db.prepare("UPDATE assignment_templates SET title='Новое условие',description='Новая версия',version=version+1 WHERE id='template-assignment-python'").run();
  f.db.prepare("UPDATE assignments SET due_at='2020-01-01T00:00:00.000Z' WHERE id='assignment-python'").run();
  let a=await assignment(f);assert.equal(a.canSubmit,false);
  const late={answer:'Поздний ответ',idempotencyKey:'late'};assert.equal((await f.request(assignmentPath+'/submissions','student',late)).status,409);
  assert.equal((await settings(f,{dueAt:new Date(Date.now()+86400000).toISOString(),expectedSettingsRevision:a.settingsRevision})).status,200);
  const reopened=await f.request(assignmentPath+'/submissions','student',late);assert.equal(reopened.status,200);assert.equal(reopened.data.submission.snapshot.version,2);
  a=await assignment(f);assert.equal(JSON.stringify(a.submissions.find(s=>s.id===old.id).snapshot),original);assert.equal(a.submissions.find(s=>s.id===old.id).answer,'Первый ответ');
  assert.ok(!JSON.stringify(a).includes('teacherAnswer'));assert.ok(!JSON.stringify(a).includes('hiddenTests'));
  assert.throws(()=>f.db.prepare('UPDATE submissions SET answer=? WHERE id=?').run('changed',old.id),/immutable/);
});


test('schema 6 migration preserves legacy reviews as accepted history and backup restores a corrected chain',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'school-homework-')),dbPath=join(dir,'school.sqlite');let f;
  try{
    f=await collaborationFixture({dbPath});const s=await submit(f);
    // Reconstruct the prior schema using legacy reviews, without touching any live school database.
    f.db.exec('DROP TABLE review_history; ALTER TABLE assignments DROP COLUMN settings_revision; PRAGMA user_version=6');
    f.db.prepare('INSERT INTO reviews VALUES(?,?,?,?,?,?)').run('legacy-review',s.id,'teacher-1',2,'Старая проверка','2026-01-01T00:00:00.000Z');
    const project=f.db.prepare("SELECT code FROM projects WHERE id='project-1'").get().code;
    await f.close();f=null;f=await collaborationFixture({dbPath});
    assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,11);
    let a=await assignment(f),restored=a.submissions[0];assert.equal(restored.grade,2);assert.equal(restored.outcome,'accepted');assert.equal(restored.reviewHistory.length,1);assert.equal(restored.reviewId,'legacy-review');
    assert.equal(f.db.prepare("SELECT code FROM projects WHERE id='project-1'").get().code,project);
    const corrected=await review(f,s.id,{grade:4,outcome:'needs_revision',comment:'Уточнить решение',replacesReviewId:'legacy-review',reason:'Уточнение проверки'});assert.equal(corrected.status,200);
    const expected=corrected.data.submission.reviewHistory;
    assert.throws(()=>f.db.prepare('UPDATE review_history SET grade=5 WHERE id=?').run('legacy-review'),/immutable/);
    assert.throws(()=>f.db.prepare('DELETE FROM review_history WHERE id=?').run('legacy-review'),/immutable/);
    const backup=await createDatabaseBackup(dbPath,join(dir,'copies')),target=join(dir,'restored.sqlite');await restoreDatabaseBackup(backup.directory,target);
    await f.close();f=null;f=await collaborationFixture({dbPath:target});
    a=await assignment(f);assert.deepEqual(a.submissions[0].reviewHistory,expected);assert.equal(a.status,'needs_revision');assert.equal(a.submissions[0].answer,s.answer);
    assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{if(f)await f.close();rmSync(dir,{recursive:true,force:true});}
});
