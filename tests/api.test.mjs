import {randomBytes as testBytes} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.mjs';
import { openDatabase, DEMO_PASSWORD } from '../server/db.mjs';

async function fixture(t,options={}) {
  const app=createApp({dbPath:':memory:',demo:true,...options});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${app.server.address().port}`;
  t.after(async()=>{await new Promise(resolve=>app.server.close(resolve));app.db.close();});
  const request=async(path,{method='GET',cookie,body,origin:customOrigin,headers={}}={})=>{
    const response=await fetch(origin+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...(method!=='GET'?{Origin:customOrigin||origin}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0],headers:response.headers};
  };
  const login=async(login)=>{const r=await request('/api/login',{method:'POST',body:{login,password:DEMO_PASSWORD}});assert.equal(r.status,200);return r.cookie;};
  return {...app,request,login,origin};
}

test('normal database has no demo accounts and enforces foreign keys',()=>{
  const db=openDatabase();assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,0);assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);db.close();
});
test('login creates HttpOnly SameSite session; logout, expiry, reset and blocking revoke access',async(t)=>{
  const f=await fixture(t);
  const r=await f.request('/api/login',{method:'POST',body:{login:'student',password:DEMO_PASSWORD}});
  assert.match(r.headers.get('set-cookie'),/HttpOnly/);assert.match(r.headers.get('set-cookie'),/SameSite=Strict/);
  assert.equal((await f.request('/api/me',{cookie:r.cookie})).data.user.id,'student-1');
  assert.equal((await f.request('/api/lessons')).status,401);
  assert.equal((await f.request('/api/login',{method:'POST',body:{login:'student',password:'wrong'}})).status,401);
  await f.request('/api/logout',{method:'POST',cookie:r.cookie});assert.equal((await f.request('/api/me',{cookie:r.cookie})).data.user,null);
  const expired=await f.login('student');f.db.prepare('UPDATE sessions SET expires_at=0').run();assert.equal((await f.request('/api/me',{cookie:expired})).data.user,null);
  const student=await f.login('student'),admin=await f.login('admin');
  assert.equal((await f.request('/api/users/student-1/password',{method:'POST',cookie:admin,body:{password:testBytes(20).toString('hex')}})).status,200);
  assert.equal((await f.request('/api/me',{cookie:student})).data.user,null);
  const other=await f.login('student2');
  await f.request('/api/users/student-2/block',{method:'POST',cookie:admin,body:{blocked:true}});
  assert.equal((await f.request('/api/lessons',{cookie:other})).status,401);
});
test('server object authorization isolates families, role operations and hidden material',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),parent=await f.login('parent'),teacher=await f.login('teacher');
  const lessons=(await f.request('/api/lessons',{cookie:student})).data.lessons;
  assert.ok(lessons.length);assert.ok(!lessons.some(l=>l.id==='lesson-private'));
  assert.ok(lessons.every(l=>l.content===null && !('teacherNotes' in l)));
  for(const cookie of [student,parent,teacher]) {
    assert.equal((await f.request('/api/lessons/lesson-private',{cookie})).status,404);
    assert.equal((await f.request('/api/assignments/assignment-private',{cookie})).status,404);
    assert.equal((await f.request('/api/conversations/chat-private/messages',{cookie})).status,404);
  }
  assert.equal((await f.request('/api/users',{cookie:teacher})).status,403);
  assert.equal((await f.request('/api/ledger',{cookie:student})).status,403);
  assert.equal((await f.request('/api/conversations/chat-student/messages',{cookie:parent})).status,404);
  assert.equal((await f.request('/api/conversations/chat-group/messages',{cookie:parent})).status,404);
  assert.equal((await f.request('/api/conversations/chat-parent/messages',{cookie:parent})).status,200);
  assert.equal((await f.request('/api/assignments/assignment-python/submissions',{method:'POST',cookie:parent,body:{answer:'parent answer',idempotencyKey:'bad'}})).status,403);
  assert.equal((await f.request('/api/lessons/lesson-python/start',{method:'POST',cookie:student})).status,403);
  const assignments=JSON.stringify((await f.request('/api/assignments',{cookie:student})).data);
  assert.ok(!assignments.includes('hidden_tests'));assert.ok(!assignments.includes('Преподавательский ответ'));assert.ok(!assignments.includes('expected'));
});
test('cross-site and foreign Origin mutations fail, including login',async(t)=>{
  const f=await fixture(t),cookie=await f.login('student');
  assert.equal((await f.request('/api/login',{method:'POST',origin:'https://attacker.example',body:{login:'student',password:DEMO_PASSWORD}})).status,403);
  assert.equal((await f.request('/api/logout',{method:'POST',cookie,headers:{'sec-fetch-site':'cross-site'}})).status,403);
  assert.equal((await f.request('/api/me',{cookie})).data.user.id,'student-1');
});
test('payment and reversal are atomic, scoped and idempotent; negative balance is preserved',async(t)=>{
  const f=await fixture(t),admin=await f.login('admin'),teacher=await f.login('teacher'),parent=await f.login('parent');
  // Append-only opening adjustment models existing debt; no UPDATE of history.
  f.db.prepare('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('debt','student-1','python','adjustment',-10,0,'admin-1','Opening debt',null,null,'debt',new Date().toISOString());
  const body={studentId:'student-1',courseId:'python',amount:960000,lessons:8,idempotencyKey:'pay-1'};
  assert.equal((await f.request('/api/payments',{method:'POST',cookie:teacher,body})).status,403);
  const first=await f.request('/api/payments',{method:'POST',cookie:admin,body});assert.equal(first.status,200);assert.equal(first.data.balance,6);
  const repeat=await f.request('/api/payments',{method:'POST',cookie:admin,body});assert.deepEqual(first.data,repeat.data);
  assert.equal((await f.request('/api/payments',{method:'POST',cookie:admin,body:{...body,lessons:9}})).status,409);
  assert.equal((await f.request('/api/payments',{method:'POST',cookie:admin,body:{...body,amount:1.5,idempotencyKey:'fraction'}})).status,400);
  const reverseBody={reason:'Ошибочная запись',idempotencyKey:'reverse-1'};
  const reversal=await f.request(`/api/ledger/${first.data.entry.id}/reverse`,{method:'POST',cookie:admin,body:reverseBody});assert.equal(reversal.data.balance,-2);
  assert.deepEqual((await f.request(`/api/ledger/${first.data.entry.id}/reverse`,{method:'POST',cookie:admin,body:reverseBody})).data,reversal.data);
  assert.equal((await f.request(`/api/ledger/${first.data.entry.id}/reverse`,{method:'POST',cookie:admin,body:{...reverseBody,idempotencyKey:'reverse-2'}})).status,409);
  const entries=(await f.request('/api/ledger',{cookie:parent})).data.entries;assert.ok(entries.every(e=>e.studentId==='student-1'));assert.equal(entries.filter(e=>e.id===first.data.entry.id).length,1);
  assert.throws(()=>f.db.prepare("UPDATE ledger SET lessons=999 WHERE id='debt'").run(),/append-only/);
  assert.throws(()=>f.db.prepare("DELETE FROM ledger WHERE id='debt'").run(),/append-only/);
});
test('lesson completion requires full attendance, charges exactly once and assigns homework only to present',async(t)=>{
  const f=await fixture(t),teacher=await f.login('teacher'),admin=await f.login('admin');
  const request=(suffix,body)=>f.request(`/api/lessons/lesson-python/${suffix}`,{method:'POST',cookie:teacher,...(body?{body}:{})});
  assert.equal((await request('complete',{attendance:[{studentId:'student-1',status:'present'}]})).status,409);
  assert.equal((await request('start')).status,200);
  assert.equal((await request('complete',{attendance:[]})).status,400);
  f.db.prepare('INSERT INTO assignment_templates(id,course_id,lesson_id,title,description) VALUES(?,?,?,?,?)').run('lesson-template','python','lesson-python','Назначаемая работа','Условие');
  const body={attendance:[{studentId:'student-1',status:'present'}]};
  assert.equal((await request('complete',body)).status,200);
  assert.equal((await request('complete',body)).status,200);
  assert.equal((await request('complete',{attendance:[{studentId:'student-1',status:'absent'}]})).status,409);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM ledger WHERE lesson_id='lesson-python'").get().n,1);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM assignments WHERE template_id='lesson-template'").get().n,1);
  assert.equal((await f.request('/api/payroll',{cookie:teacher})).status,403);
  assert.equal((await f.request('/api/payroll',{cookie:admin})).data.entries[0].amount,120000);
  await f.request('/api/lessons/lesson-web/start',{method:'POST',cookie:teacher});
  await f.request('/api/lessons/lesson-web/complete',{method:'POST',cookie:teacher,body:{attendance:[{studentId:'student-1',status:'absent'}]}});
  assert.equal((await f.request('/api/payroll',{cookie:admin})).data.entries.length,1);
});
test('homework snapshots are immutable, bounded, idempotent and reviewed by primary teacher',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),teacher=await f.login('teacher'),otherTeacher=await f.login('teacher2'),parent=await f.login('parent');
  const submit=(answer,key)=>f.request('/api/assignments/assignment-python/submissions',{method:'POST',cookie:student,body:{answer,idempotencyKey:key}});
  const first=await submit('print(15)','attempt-1');assert.equal(first.status,200);
  assert.deepEqual((await submit('print(15)','attempt-1')).data,first.data);
  assert.equal((await submit('print(16)','attempt-1')).status,409);
  f.db.prepare("UPDATE assignment_templates SET description='Новое условие',version=2 WHERE id='template-assignment-python'").run();
  const second=await submit('print(20)','attempt-2');assert.equal(second.status,200);assert.equal(second.data.submission.snapshot.version,2);
  const snapshot=(await f.request('/api/assignments/assignment-python',{cookie:student})).data.assignment.submissions.find(s=>s.id===first.data.submission.id).snapshot;
  assert.equal(snapshot.version,1);assert.notEqual(snapshot.description,'Новое условие');assert.ok(!('hiddenTests' in snapshot));
  const url=`/api/submissions/${first.data.submission.id}/review`;
  assert.equal((await f.request(url,{method:'POST',cookie:parent,body:{grade:5,comment:'Молодец'}})).status,403);
  assert.equal((await f.request(url,{method:'POST',cookie:otherTeacher,body:{grade:5,comment:'Молодец'}})).status,404);
  assert.equal((await f.request(url,{method:'POST',cookie:teacher,body:{grade:6,comment:'Молодец'}})).status,400);
  assert.equal((await f.request(url,{method:'POST',cookie:teacher,body:{grade:5,comment:'Отличная работа'}})).data.submission.grade,5);
  assert.equal((await f.request(url,{method:'POST',cookie:teacher,body:{grade:4,comment:'Изменение'}})).status,409);
  assert.throws(()=>f.db.prepare('UPDATE submissions SET answer=? WHERE id=?').run('changed',first.data.submission.id),/immutable/);
  await submit('third','attempt-3');assert.equal((await submit('fourth','attempt-4')).status,409);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM submissions').get().n,3);
});
test('deadline closes submissions and primary teacher can reopen with audit',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),teacher=await f.login('teacher');
  f.db.prepare("UPDATE assignments SET due_at='2020-01-01T00:00:00.000Z' WHERE id='assignment-python'").run();
  assert.equal((await f.request('/api/assignments/assignment-python/submissions',{method:'POST',cookie:student,body:{answer:'late',idempotencyKey:'late'}})).status,409);
  const settings=await f.request('/api/assignments/assignment-python/settings',{method:'PATCH',cookie:teacher,body:{dueAt:new Date(Date.now()+86400000).toISOString(),extraAttempts:1}});assert.equal(settings.status,200);
  assert.equal((await f.request('/api/assignments/assignment-python/submissions',{method:'POST',cookie:student,body:{answer:'reopened',idempotencyKey:'late'}})).status,200);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit WHERE action='assignment.settings'").get().n,1);
});
test('project version restore retains history and family cannot edit child work',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),parent=await f.login('parent'),other=await f.login('student2');
  assert.equal((await f.request('/api/projects/project-1',{cookie:other})).status,404);
  assert.equal((await f.request('/api/projects/project-1',{method:'PUT',cookie:parent,body:{code:'bad'}})).status,404);
  const original=(await f.request('/api/projects/project-1',{cookie:student})).data.project.code;
  assert.equal((await f.request('/api/projects/project-1',{method:'PUT',cookie:student,body:{code:'print(42)'}})).status,200);
  const versions=(await f.request('/api/projects/project-1/versions',{cookie:student})).data.versions;assert.equal(versions[0].code,original);
  const restored=await f.request('/api/projects/project-1/restore',{method:'POST',cookie:student,body:{versionId:versions[0].id}});assert.equal(restored.data.project.code,original);
  assert.equal((await f.request('/api/projects/project-1/versions',{cookie:student})).data.versions.length,2);
});
test('chat membership authorizes writes and read receipts; archived chats are read-only',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),parent=await f.login('parent');
  assert.equal((await f.request('/api/conversations/chat-student/messages',{method:'POST',cookie:parent,body:{text:'forbidden'}})).status,404);
  const sent=await f.request('/api/conversations/chat-student/messages',{method:'POST',cookie:student,body:{text:'Вопрос по Python'}});assert.equal(sent.status,201);assert.equal(sent.data.message.authorId,'student-1');
  assert.equal((await f.request('/api/conversations/chat-student/read',{method:'POST',cookie:student})).status,200);
  assert.ok(f.db.prepare("SELECT read_at FROM conversation_members WHERE conversation_id='chat-student' AND user_id='student-1'").get().read_at);
  f.db.prepare("UPDATE conversations SET archived=1 WHERE id='chat-student'").run();
  assert.equal((await f.request('/api/conversations/chat-student/messages',{method:'POST',cookie:student,body:{text:'new'}})).status,409);
});

test('course progress, attendance and child roster exclude foreign family even inside a shared group',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),parent=await f.login('parent');
  f.db.prepare("UPDATE lessons SET status='completed' WHERE id='lesson-private'").run();
  for(const cookie of [student,parent]) {
    const python=(await f.request('/api/courses',{cookie})).data.courses.find(c=>c.id==='python');assert.equal(python.completedLessons,0);assert.equal(python.progress,0);
  }
  f.db.prepare("INSERT INTO lesson_students VALUES('lesson-python','student-2')").run();
  f.db.prepare("INSERT INTO attendance VALUES('lesson-python','student-1','present')").run();
  f.db.prepare("INSERT INTO attendance VALUES('lesson-python','student-2','absent')").run();
  for(const cookie of [student,parent]) {
    const lesson=(await f.request('/api/lessons/lesson-python',{cookie})).data.lesson;
    assert.deepEqual(lesson.students.map(s=>s.id),['student-1']);assert.deepEqual(lesson.attendance.map(a=>a.studentId),['student-1']);
  }
});

test('HTML preview has opaque sandbox CSP and cannot be fetched by foreign students',async(t)=>{
  const f=await fixture(t),student=await f.login('student'),other=await f.login('student2');
  const project=await f.request('/api/projects',{method:'POST',cookie:student,body:{title:'Сайт',language:'html',code:'<h1>Привет</h1><script>document.body.dataset.ran=1</script>'}});
  assert.equal(project.status,201);
  const response=await fetch(f.origin+`/api/projects/${project.data.project.id}/preview`,{headers:{Cookie:student}});
  assert.equal(response.status,200);assert.match(response.headers.get('content-security-policy'),/sandbox allow-scripts;/);assert.ok(!response.headers.get('content-security-policy').includes('allow-same-origin'));assert.match(response.headers.get('content-security-policy'),/connect-src 'none'/);
  assert.match(await response.text(),/<h1>Привет/);
  assert.equal((await f.request(`/api/projects/${project.data.project.id}/preview`,{cookie:other})).status,404);
});

test('admin authors course, enrolls students and schedules UTC lessons without teacher/student overlaps',async(t)=>{
  const f=await fixture(t),admin=await f.login('admin'),teacher=await f.login('teacher');
  const createCourse={id:'new-course',title:'Новый курс',description:'Учебная программа',language:'python',totalLessons:16};
  assert.equal((await f.request('/api/courses',{method:'POST',cookie:teacher,body:createCourse})).status,403);
  assert.equal((await f.request('/api/courses',{method:'POST',cookie:admin,body:createCourse})).status,201);
  assert.equal((await f.request('/api/courses/new-course',{method:'PATCH',cookie:admin,body:{title:'Новая программа'}})).data.course.title,'Новая программа');
  for(const studentId of ['student-1','student-2']) assert.equal((await f.request('/api/enrollments',{method:'POST',cookie:admin,body:{studentId,courseId:'new-course',teacherId:'teacher-1',groupName:'Новая группа'}})).status,201);
  const body={courseId:'new-course',teacherId:'teacher-1',title:'Первый урок',groupName:'Новая группа',startAt:'2030-01-10T15:00:00+06:00',studentIds:['student-1']};
  const first=await f.request('/api/lessons',{method:'POST',cookie:admin,body});assert.equal(first.status,201);assert.equal(first.data.lesson.startAt,'2030-01-10T09:00:00.000Z');assert.equal(first.data.lesson.duration,60);
  assert.equal((await f.request('/api/lessons',{method:'POST',cookie:admin,body:{...body,startAt:'2030-01-10T15:30:00+06:00',studentIds:['student-2']}})).status,409);
  assert.equal((await f.request('/api/lessons',{method:'POST',cookie:admin,body:{...body,teacherId:'teacher-2',startAt:'2030-01-10T15:30:00+06:00'}})).status,409);
  assert.equal((await f.request('/api/lessons',{method:'POST',cookie:admin,body:{...body,startAt:'2030-01-10T16:00:00+06:00'}})).status,201);
  assert.equal((await f.request('/api/lessons',{method:'POST',cookie:admin,body:{...body,startAt:'2030-01-10T18:00:00'}})).status,400);
  assert.equal((await f.request('/api/lessons',{method:'POST',cookie:admin,body:{...body,startAt:'2030-01-11T15:00:00Z',duration:30}})).status,400);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM lessons WHERE course_id='new-course'").get().n,2);
});

test('admin-authored lesson template is assigned to present students, answers stay hidden and revisions preserve submission version',async(t)=>{
  const f=await fixture(t),admin=await f.login('admin'),teacher=await f.login('teacher'),student=await f.login('student');
  const template={courseId:'python',lessonId:'lesson-python',title:'Условия',description:'Напиши проверку возраста',hiddenTests:[{input:12,expected:true}],teacherAnswer:'secret answer'};
  assert.equal((await f.request('/api/assignment-templates',{method:'POST',cookie:teacher,body:template})).status,403);
  const created=await f.request('/api/assignment-templates',{method:'POST',cookie:admin,body:template});assert.equal(created.status,201);
  await f.request('/api/lessons/lesson-python/start',{method:'POST',cookie:teacher});
  await f.request('/api/lessons/lesson-python/complete',{method:'POST',cookie:teacher,body:{attendance:[{studentId:'student-1',status:'present'}]}});
  const assignment=f.db.prepare('SELECT id FROM assignments WHERE template_id=?').get(created.data.template.id);
  assert.ok(assignment);
  const submitted=await f.request(`/api/assignments/${assignment.id}/submissions`,{method:'POST',cookie:student,body:{answer:'code',idempotencyKey:'new-template'}});assert.equal(submitted.status,200);
  assert.equal((await f.request(`/api/assignment-templates/${created.data.template.id}`,{method:'PATCH',cookie:admin,body:{description:'Новое описание'}})).data.template.version,2);
  const result=await f.request(`/api/assignments/${assignment.id}`,{cookie:student});assert.equal(result.data.assignment.version,2);assert.equal(result.data.assignment.submissions[0].snapshot.version,1);assert.ok(!JSON.stringify(result.data).includes('secret answer'));assert.ok(!JSON.stringify(result.data).includes('expected'));
});

test('JavaScript preview closes scripts as HTML and displays console output using textContent',async(t)=>{
  const f=await fixture(t),student=await f.login('student');
  const code='console.log("Привет", {answer: 42});\nconsole.log("</script><img src=x>");';
  const project=await f.request('/api/projects',{method:'POST',cookie:student,body:{title:'JavaScript',language:'javascript',code}});
  const response=await fetch(f.origin+`/api/projects/${project.data.project.id}/preview`,{headers:{Cookie:student}});
  assert.equal(response.status,200);
  const html=await response.text();
  assert.equal((html.match(/<script>/g)||[]).length,2);
  assert.equal((html.match(/<\/script>/g)||[]).length,2);
  assert.match(html,/console\.log\("Привет", \{answer: 42\}\);/);
  assert.ok(html.includes('console.log("<\\/script><img src=x>");'));
  assert.ok(html.includes('output.textContent +='));
  assert.ok(!html.includes('innerHTML'));
  assert.match(html,/\n<\/script>\n<\/body><\/html>$/);
  assert.match(response.headers.get('content-security-policy'),/sandbox allow-scripts;/);
});

test('pending timely cancellation conflicts with present attendance until audited correction, then reverses once',async(t)=>{
  const now=Date.parse('2032-01-01T09:00:00.000Z'),f=await fixture(t,{now:()=>now});
  const admin=await f.login('admin'),teacher=await f.login('teacher'),parent=await f.login('parent');
  const created=await f.request('/api/lessons',{method:'POST',cookie:admin,body:{courseId:'python',teacherId:'teacher-1',title:'Спорная отметка',groupName:'Python · ПТ-17',format:'group',studentIds:['student-1'],startAt:'2032-01-03T09:00:00.000Z'}});assert.equal(created.status,201);
  const id=created.data.lesson.id;
  const cancel=await f.request(`/api/lessons/${id}/cancellation-requests`,{method:'POST',cookie:parent,body:{studentId:'student-1',reason:'Предупредили заранее'}});assert.equal(cancel.status,201);
  await f.request(`/api/lessons/${id}/start`,{method:'POST',cookie:teacher});
  await f.request(`/api/lessons/${id}/complete`,{method:'POST',cookie:teacher,body:{attendance:[{studentId:'student-1',status:'present'}]}});
  const decision=`/api/cancellation-requests/${cancel.data.request.id}/decision`,body={decision:'approved',reason:'Проверены сведения'};
  assert.equal((await f.request(decision,{method:'POST',cookie:admin,body})).status,409);
  assert.equal(f.db.prepare('SELECT status FROM cancellation_requests WHERE id=?').get(cancel.data.request.id).status,'pending');
  const correction=await f.request(`/api/lessons/${id}/attendance-corrections`,{method:'POST',cookie:admin,body:{attendance:[{studentId:'student-1',status:'absent'}],reason:'Ошибка учёта',idempotencyKey:'fix-before-approve'}});assert.equal(correction.status,200);
  assert.equal((await f.request(decision,{method:'POST',cookie:admin,body})).status,200);
  assert.equal((await f.request(decision,{method:'POST',cookie:admin,body})).status,200);
  assert.equal(f.db.prepare('SELECT SUM(lessons) AS n FROM ledger WHERE lesson_id=?').get(id).n,0);
  assert.equal(f.db.prepare('SELECT SUM(amount) AS n FROM payroll WHERE lesson_id=?').get(id).n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM makeups WHERE source_lesson_id=?').get(id).n,1);
});

test('new cancellation requests and admin rescheduling stop after actual start; scheduled-time cutoff uses server clock',async(t)=>{
  let now=Date.parse('2032-01-01T09:00:00.000Z');const f=await fixture(t,{now:()=>now}),parent=await f.login('parent'),admin=await f.login('admin'),teacher=await f.login('teacher');
  const starts='2032-01-01T11:00:00.000Z';
  now=Date.parse(starts);
  assert.equal((await f.request('/api/lessons/lesson-python/cancellation-requests',{method:'POST',cookie:parent,body:{studentId:'student-1',reason:'Опоздали'}})).status,409);
  now=Date.parse('2032-01-01T10:00:00.000Z');
  assert.equal((await f.request('/api/lessons/lesson-python/start',{method:'POST',cookie:teacher})).status,200);
  assert.equal((await f.request('/api/lessons/lesson-python/cancellation-requests',{method:'POST',cookie:parent,body:{studentId:'student-1',reason:'Уже начато'}})).status,409);
  assert.equal((await f.request('/api/lessons/lesson-python/school-cancel',{method:'POST',cookie:admin,body:{reason:'Поздно отменять'}})).status,409);
  assert.equal((await f.request('/api/lessons/lesson-python/reschedule',{method:'POST',cookie:admin,body:{startAt:'2032-01-05T09:00:00Z',reason:'Поздно переносить'}})).status,409);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM cancellation_requests').get().n,0);
});

test('makeup assigns missed homework and routes review to primary teacher while payroll uses frozen actual-teacher rate',async(t)=>{
  const now=Date.parse('2032-01-01T09:00:00Z'),f=await fixture(t,{now:()=>now}),admin=await f.login('admin'),teacher=await f.login('teacher'),substitute=await f.login('teacher2'),parent=await f.login('parent'),student=await f.login('student');
  const source=(await f.request('/api/lessons',{method:'POST',cookie:admin,body:{courseId:'python',teacherId:'teacher-1',title:'Пропущенная тема',groupName:'Python · ПТ-17',format:'group',studentIds:['student-1'],startAt:'2032-01-03T09:00:00Z'}})).data.lesson;
  const template=(await f.request('/api/assignment-templates',{method:'POST',cookie:admin,body:{courseId:'python',lessonId:source.id,title:'Пропущенная практика',description:'Учебное условие'}})).data.template;
  const request=(await f.request(`/api/lessons/${source.id}/cancellation-requests`,{method:'POST',cookie:parent,body:{studentId:'student-1',reason:'Причина семьи'}})).data.request;
  await f.request(`/api/cancellation-requests/${request.id}/decision`,{method:'POST',cookie:admin,body:{decision:'approved',reason:'Подтверждено'}});
  await f.request(`/api/lessons/${source.id}/start`,{method:'POST',cookie:teacher});
  await f.request(`/api/lessons/${source.id}/complete`,{method:'POST',cookie:teacher,body:{attendance:[{studentId:'student-1',status:'absent'}]}});
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM assignments WHERE template_id=?').get(template.id).n,0);
  const m=(await f.request('/api/makeups',{cookie:admin})).data.makeups[0];
  const makeup=(await f.request(`/api/makeups/${m.id}/schedule`,{method:'POST',cookie:admin,body:{teacherId:'teacher-2',startAt:'2032-01-04T09:00:00Z'}})).data.lesson;
  await f.request(`/api/lessons/${makeup.id}/start`,{method:'POST',cookie:substitute});
  await f.request(`/api/lessons/${makeup.id}/complete`,{method:'POST',cookie:substitute,body:{attendance:[{studentId:'student-1',status:'present'}]}});
  const assignment=f.db.prepare('SELECT id FROM assignments WHERE template_id=?').get(template.id);assert.ok(assignment);
  const submitted=await f.request(`/api/assignments/${assignment.id}/submissions`,{method:'POST',cookie:student,body:{answer:'Решение',idempotencyKey:'makeup-submission'}});assert.equal(submitted.status,200);
  const review=`/api/submissions/${submitted.data.submission.id}/review`;
  assert.equal((await f.request(review,{method:'POST',cookie:substitute,body:{grade:5,comment:'Не мой основной ученик'}})).status,404);
  assert.equal((await f.request(review,{method:'POST',cookie:teacher,body:{grade:5,comment:'Проверено основным преподавателем'}})).status,200);
  f.db.prepare("UPDATE teacher_rates SET amount=999999 WHERE teacher_id='teacher-2'").run();
  for(const [status,key] of [['absent','makeup-absent'],['present','makeup-present']]) {
    assert.equal((await f.request(`/api/lessons/${makeup.id}/attendance-corrections`,{method:'POST',cookie:admin,body:{attendance:[{studentId:'student-1',status}],reason:'Уточнение учёта',idempotencyKey:key}})).status,200);
  }
  assert.equal(f.db.prepare('SELECT SUM(amount) AS n FROM payroll WHERE lesson_id=?').get(makeup.id).n,100000);
  assert.equal(f.db.prepare('SELECT SUM(lessons) AS n FROM ledger WHERE lesson_id=?').get(makeup.id).n,-1);
});

test('concurrent completion retries return one consistent attendance/debit/payroll result',async(t)=>{
  const f=await fixture(t),teacher=await f.login('teacher');
  await f.request('/api/lessons/lesson-python/start',{method:'POST',cookie:teacher});
  const requests=await Promise.all(Array.from({length:5},()=>f.request('/api/lessons/lesson-python/complete',{method:'POST',cookie:teacher,body:{attendance:[{studentId:'student-1',status:'present'}]}})));
  assert.ok(requests.every(r=>r.status===200),JSON.stringify(requests));
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM ledger WHERE lesson_id='lesson-python'").get().n,1);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM payroll WHERE lesson_id='lesson-python'").get().n,1);
});
