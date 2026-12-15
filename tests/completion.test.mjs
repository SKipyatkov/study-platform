import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApp } from '../server/app.mjs';
import { DEMO_PASSWORD } from '../server/db.mjs';

async function fixture(t,now=Date.parse('2031-12-31T22:00:00.000Z')) {
  let clock=now;
  const app=createApp({dbPath:':memory:',demo:true,now:()=>clock});t.after(()=>app.db.close());
  async function request(path,{method='GET',cookie='',body}={}) {
    const req=Readable.from(body===undefined?[]:[JSON.stringify(body)]);
    Object.assign(req,{url:path,method,socket:{remoteAddress:'127.0.0.1'},headers:{host:'localhost',cookie,...(body===undefined?{}:{'content-type':'application/json'})}});
    const headers={};let status,bytes;
    const res={setHeader:(k,v)=>{headers[k.toLowerCase()]=v;},writeHead:(code,h={})=>{status=code;for(const [k,v] of Object.entries(h))headers[k.toLowerCase()]=v;},end:value=>{bytes=Buffer.from(value||'');}};
    await app.handler(req,res);return {status,headers,bytes,data:(headers['content-type']||'').includes('application/json')?JSON.parse(bytes):null};
  }
  const cookies={};
  for(const name of ['admin','teacher','teacher2','student','parent','parent2']) {
    const result=await request('/api/login',{method:'POST',body:{login:name,password:DEMO_PASSWORD}});assert.equal(result.status,200);cookies[name]=result.headers['set-cookie'].split(';')[0];
  }
  const post=(path,account,body)=>request(path,{method:'POST',cookie:cookies[account],body});
  return {...app,request,post,cookies,setNow:value=>{clock=Date.parse(value);}};
}

test('manual completion keeps final homework submittable and materials available without changing another family',async(t)=>{
  const f=await fixture(t),student=f.cookies.student;
  // A scheduled future material remains closed until this enrollment completes.
  assert.equal((await f.request('/api/lessons/lesson-python',{cookie:student})).data.lesson.content,null);
  assert.equal((await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:1,comment:'Недопустимая оценка'})).status,400);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM course_completions').get().n,0);
  const completed=await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Освоил курс'});assert.equal(completed.status,200);
  assert.equal(completed.data.certificate.number,null);assert.equal(completed.data.certificate.status,'pending');
  const after=(await f.request('/api/lessons/lesson-python',{cookie:student})).data.lesson;
  assert.equal(after.materialsLocked,false);assert.equal(typeof after.content,'string');assert.ok(!('teacherNotes' in after));
  const submit=await f.post('/api/assignments/assignment-python/submissions','student',{answer:'Последняя домашняя работа',idempotencyKey:'last-homework'});assert.equal(submit.status,200);
  assert.equal((await f.request('/api/certificates',{cookie:f.cookies.parent2})).data.certificates.length,0);
  const other=(await f.request('/api/lessons',{cookie:f.cookies.parent2})).data.lessons.find(l=>l.id==='lesson-private');assert.equal(other.materialsLocked,true);
});

test('certificate numbering increments once per distinct issuance and starts a new yearly sequence',async(t)=>{
  const f=await fixture(t);
  const python=(await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Python'})).data.certificate;
  const web=(await f.post('/api/enrollments/student-1/web/complete','teacher',{grade:4,comment:'Веб'})).data.certificate;
  const first=(await f.post(`/api/certificates/${python.id}/issue`,'admin',{}));assert.equal(first.status,200);assert.equal(first.data.certificate.number,'MK-2031-000001');
  assert.equal((await f.post(`/api/certificates/${python.id}/issue`,'admin',{})).data.certificate.number,'MK-2031-000001');
  f.setNow('2032-01-01T01:00:00.000Z');
  const second=await f.post(`/api/certificates/${web.id}/issue`,'admin',{});assert.equal(second.status,200);assert.equal(second.data.certificate.number,'MK-2032-000001');
  const replacement=(await f.post(`/api/certificates/${web.id}/reissue`,'admin',{reason:'Повторный выпуск документа'})).data.certificate;
  assert.equal((await f.post(`/api/certificates/${replacement.id}/issue`,'admin',{})).data.certificate.number,'MK-2032-000002');
  assert.deepEqual(f.db.prepare('SELECT year,last_number FROM certificate_sequences ORDER BY year').all().map(r=>({...r})),[{year:2031,last_number:1},{year:2032,last_number:2}]);
});

test('unsupported certificate glyph cannot consume a number or leave an issued record without a usable PDF',async(t)=>{
  const f=await fixture(t);
  f.db.prepare("UPDATE users SET name='Ученик 🦄' WHERE id='student-1'").run();
  const result=await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Освоил программу'});assert.equal(result.status,200);
  const certificate=result.data.certificate;
  const failed=await f.post(`/api/certificates/${certificate.id}/issue`,'admin',{});assert.equal(failed.status,400);assert.match(failed.data.error,/символы|шрифте/);
  const row=f.db.prepare('SELECT status,number,issued_at FROM certificates WHERE id=?').get(certificate.id);
  assert.equal(row.status,'pending');assert.equal(row.number,null);assert.equal(row.issued_at,null);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM certificate_sequences').get().n,0);
});

test('database prevents mutation of completion and issued snapshots; teacher enrollment list is primary scoped',async(t)=>{
  const f=await fixture(t);
  const enrollments=(await f.request('/api/enrollments',{cookie:f.cookies.teacher}));assert.equal(enrollments.status,200);assert.ok(enrollments.data.enrollments.every(e=>e.teacherId==='teacher-1'));assert.ok(!enrollments.data.enrollments.some(e=>e.studentId==='student-2'));
  assert.equal((await f.request('/api/enrollments',{cookie:f.cookies.parent})).status,403);
  const complete=await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Итог'});assert.equal(complete.status,200);
  const certificate=complete.data.certificate,completion=complete.data.completion;
  await f.post(`/api/certificates/${certificate.id}/issue`,'admin',{});
  assert.throws(()=>f.db.prepare('UPDATE course_completions SET grade=4 WHERE id=?').run(completion.id),/immutable/);
  assert.throws(()=>f.db.prepare('DELETE FROM course_completions WHERE id=?').run(completion.id),/immutable/);
  assert.throws(()=>f.db.prepare('UPDATE certificates SET student_name=? WHERE id=?').run('Другой ученик',certificate.id),/immutable/);
  assert.throws(()=>f.db.prepare('UPDATE certificates SET number=? WHERE id=?').run('MK-FAKE',certificate.id),/immutable/);
  assert.throws(()=>f.db.prepare('DELETE FROM certificates WHERE id=?').run(certificate.id),/immutable/);
  await f.post(`/api/certificates/${certificate.id}/revoke`,'admin',{reason:'Проверка истории'});
  assert.throws(()=>f.db.prepare("UPDATE certificates SET status='issued' WHERE id=?").run(certificate.id),/cannot be restored/);
});
