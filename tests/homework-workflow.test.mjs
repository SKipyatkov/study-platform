import test from 'node:test';
import assert from 'node:assert/strict';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';
import { randomUUID } from 'node:crypto';

test('review outcomes and explicit corrections preserve immutable history',async t=>{
 const f=await collaborationFixture();t.after(()=>f.close());
 const send=await f.request('/assignments/assignment-python/submissions','student',{answer:'answer',idempotencyKey:randomUUID()});assert.equal(send.status,200);
 const path=`/submissions/${send.data.submission.id}/review`;
 const first=await f.request(path,'teacher',{grade:3,comment:'Исправить',outcome:'needs_revision'});assert.equal(first.status,200);
 assert.equal(first.data.submission.outcome,'needs_revision');
 assert.equal((await f.request('/assignments/assignment-python','student')).data.assignment.status,'needs_revision');
 assert.equal((await f.request(path,'teacher',{grade:5,comment:'Готово'})).status,409);
 const correction={grade:5,comment:'Готово',outcome:'accepted',replacesReviewId:first.data.submission.reviewId,reason:'Проверены исправления'};
 const second=await f.request(path,'teacher',correction);assert.equal(second.status,200);assert.equal(second.data.submission.reviewHistory.length,2);
 assert.equal((await f.request(path,'teacher',correction)).status,200);
 assert.equal(f.db.prepare('SELECT count(*) n FROM review_history').get().n,2);
 assert.throws(()=>f.db.prepare('DELETE FROM review_history').run(),/immutable/);
 assert.throws(()=>f.db.prepare('UPDATE review_history SET grade=2').run(),/immutable/);
 assert.equal(f.db.prepare("SELECT count(*) n FROM audit WHERE action='submission.review.correct'").get().n,1);
});
test('settings revisions reject concurrent stale changes and preserve separate attempts',async t=>{
 const f=await collaborationFixture();t.after(()=>f.close());
 const path='/assignments/assignment-python/settings';
 const payload={extraAttempts:1,expectedSettingsRevision:0};
 const results=await Promise.all([f.request(path,'teacher',payload,'PATCH'),f.request(path,'teacher',{...payload,extraAttempts:2},'PATCH')]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 const a=(await f.request('/assignments/assignment-python','student')).data.assignment;
 assert.equal(a.settingsRevision,1);assert.equal(a.canSubmit,true);assert.equal(a.remainingAttempts,a.maxAttempts);
 const sends=await Promise.all(Array.from({length:a.maxAttempts+2},(_,i)=>f.request('/assignments/assignment-python/submissions','student',{answer:`try${i}`,idempotencyKey:randomUUID()})));
 assert.equal(sends.filter(r=>r.status===200).length,a.maxAttempts);
 assert.equal((await f.request('/assignments/assignment-python','student')).data.assignment.remainingAttempts,0);
});
