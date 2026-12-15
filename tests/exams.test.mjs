import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {collaborationFixture} from '../scripts/collaboration-smoke.mjs';

const path='/exams';
const start='/exams/exam-demo/start';
async function school(t){
  const f=await collaborationFixture();
  t.after(()=>f.close());
  return f;
}
function ok(r){
  assert.equal(r.status,200,JSON.stringify(r.data.error));
  return r.data;
}
test('AC29 exam persists across sessions, revokes live and new sockets, withholds results until teacher grading',async t=>{
  const f=await school(t);
  const c=await f.join('student');
  const req=f.request;
  const before=ok(await req(path,'student'));
  assert.equal(before.exams[0].questions,undefined);
  assert.equal((await req(path,'parent')).status,403);
  const list=ok(await req(start,'student',{}));
  const [a]=list.attempts;
  assert.equal(a.id,list.activeId);
  assert.equal((await c.waitClosed()).code,1008);
  assert.equal((await(await f.connect('student')).waitClosed()).status,403);
  for(const endpoint of ['/courses','/lessons','/conversations','/notifications','/projects','/ai']){
    assert.equal((await req(endpoint,'student')).status,403,endpoint);
  }
  assert.equal((await req('/conversations/chat-group/messages','student',{text:'x'})).status,403);
  assert.equal(ok(await req('/me','student')).activeExamId,a.id);
  assert.equal(ok(await req(path,'student2')).attempts.length,0);
  assert.equal((await req(start,'student',{})).status,409);
  const answers={short:{text:' 11 '},code:{text:'print(sum(map(int,input())))'}};
  const base='/exams/'+a.id;
  assert.equal((await req(base+'/save','student2',{answers})).status,403);
  ok(await req(base+'/save','student',{answers,revision:0}));
  assert.equal((await req(base+'/save','student',{answers:{short:{text:'9'}},revision:0})).status,409);
  const fresh=ok(await req(path,'student')).attempts[0];
  assert.equal(fresh.endsAt,a.endsAt);
  assert.deepEqual(fresh.answers,answers);
  assert.equal(fresh.questions[0].answer,undefined);
  f.db.prepare('UPDATE exam_attempts SET ends_at=? WHERE id=?').run(new Date(Date.now()-1000).toISOString(),a.id);
  assert.equal((await req(base+'/submit','student',{answers:{short:{text:'9'}}})).status,409);
  const pending=ok(await req(path,'student')).attempts[0];
  assert.equal(pending.status,'pending');
  assert.equal(pending.answers.short.text,' 11 ');
  for(const key of ['score','grades'])assert.equal(pending[key],undefined);
  assert.equal(pending.questions[0].explanation,undefined);
  ok(await req('/conversations','student'));
  const grades={code:{points:1,comment:'Учти отрицательные числа.'},short:{points:0}};
  assert.equal((await req(base+'/grade','teacher2',{grades})).status,403);
  assert.equal((await req(base+'/grade','teacher',{grades:{}})).status,400);
  ok(await req(base+'/grade','teacher',{grades}));
  const result=ok(await req(path,'student')).attempts[0];
  assert.equal(result.score,2);
  assert.equal(result.maxScore,3);
  assert.equal(result.questions[0].answer,'11');
  assert.equal((await req(start,'student',{})).status,409);
});

test('exam publication, unique random sampling and automatic scoring use fixed questions and answers',async t=>{
  const {request:req,db}=await school(t);
  const variant={title:'Выборка',kind:'ЕГЭ',courseId:'python',opensAt:new Date(Date.now()-1000).toISOString(),
    closesAt:new Date(Date.now()+3600000).toISOString(),duration:5,count:2,
    questions:[1,2,3].map(n=>({type:'short',points:2,prompt:'Квадрат '+n,answer:String(n*n)}))};
  assert.equal((await req(path,'teacher',variant)).status,403);
  assert.equal((await req(path,'admin',{...variant,questions:[variant.questions[0],variant.questions[0]]})).status,400);
  const {id}=ok(await req(path,'admin',variant)).exams[0];
  const a=ok(await req(path+'/'+id+'/start','student',{})).attempts[0];
  const selected=new Set(a.questions.map(q=>q.id));
  assert.equal(selected.size,2);
  const row=db.prepare('SELECT * FROM exam_attempts WHERE id=?').get(a.id);
  assert.ok(row.seed);
  const answers=Object.fromEntries(JSON.parse(row.questions).map(q=>[q.id,{text:q.answer}]));
  db.prepare("UPDATE exams SET questions='[]' WHERE id=?").run(id);
  const result=ok(await req(path+'/'+a.id+'/submit','student',{answers})).attempts[0];
  assert.equal(result.status,'graded');
  assert.equal(result.score,4);
});

test('only the lesson teacher can override a start window, files remain scoped to the attempt',async t=>{
  const {request:req}=await school(t);
  const file={name:'task.txt',data:Buffer.from('test').toString('base64')};
  const question={type:'file',prompt:'Обработайте файл',points:2,attachment:file};
  const variant={title:'Файлы',kind:'ЕГЭ',courseId:'python',duration:10,opensAt:'2090-01-01',closesAt:'2091-01-01',questions:[question]};
  const {id}=ok(await req(path,'admin',variant)).exams[0];
  const launch=path+'/'+id+'/start';
  const student={studentId:'student-1'};
  assert.equal((await req(launch,'student',{})).status,403);
  assert.equal((await req(launch,'teacher',student)).status,403);
  ok(await req('/lessons/lesson-python/start','teacher',{}));
  assert.equal((await req(launch,'teacher2',student)).status,403);
  ok(await req(launch,'teacher',student));
  const [a]=ok(await req(path,'student')).attempts;
  const q=a.questions[0];
  assert.deepEqual(q.attachment,file);
  const submit=file=>req(path+'/'+a.id+'/submit','student',{answers:{[q.id]:{file}}});
  assert.equal((await submit({...file,name:'../test'})).status,400);
  assert.equal(ok(await submit(file)).attempts[0].status,'pending');
  assert.equal(ok(await req(path,'teacher2')).attempts.length,0);
  assert.deepEqual(ok(await req(path,'teacher')).attempts[0].answers[q.id].file,file);
});

test('exam clock, last saved response and grade queue survive a complete server restart without a browser',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'school-exam-'));
  const options={dbPath:join(dir,'test.sqlite')};
  let f;
  t.after(async()=>{
    if(f)await f.close();
    await rm(dir,{recursive:true,force:true});
  });
  f=await collaborationFixture(options);
  const a=ok(await f.request(start,'student',{})).attempts[0];
  ok(await f.request(path+'/'+a.id+'/save','student',{answers:{short:{text:'11'}}}));
  await f.close();f=null;
  f=await collaborationFixture(options);
  const restored=ok(await f.request(path,'student')).attempts[0];
  assert.equal(restored.endsAt,a.endsAt);
  assert.equal(restored.answers.short.text,'11');
  f.db.prepare('UPDATE exam_attempts SET ends_at=?').run(new Date(Date.now()-1000).toISOString());
  await f.close();f=null;
  f=await collaborationFixture(options);
  const expired=ok(await f.request(path,'teacher')).attempts[0];
  assert.equal(expired.status,'pending');
  assert.equal(expired.grades.short.points,1);
});
