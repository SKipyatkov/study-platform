import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { whiteboardFixture, operation, rectangle } from '../scripts/whiteboard-smoke.mjs';
import { createDatabaseBackup, restoreDatabaseBackup } from '../scripts/database-backup.mjs';

async function fixture(t,options){const f=await whiteboardFixture(options);t.after(()=>f.close());return f;}
async function start(f){assert.equal((await f.start()).status,200);}
async function add(f,account='teacher',element=rectangle()){const r=await f.op(account,operation('add',{element}));assert.equal(r.status,200);return r;}

test('board classroom admission separates staff, students, parents and unrelated groups; drawing needs teacher start',async t=>{
  const f=await fixture(t);
  for(const account of ['parent','parent2','student2','teacher2']){const r=await f.board(account);assert.equal(r.status,404,account);assert.equal(r.data.board,undefined);}
  const waiting=await f.board('student');assert.equal(waiting.status,403);assert.equal(waiting.data.board,undefined);
  assert.ok([403,409].includes((await f.op('student',operation('add',{element:rectangle()}))).status));
  await start(f);
  assert.equal((await f.board('teacher')).data.board.canModerate,true);
  assert.equal((await f.board('student')).data.board.canDraw,false);
  const policy=await f.op('teacher',operation('policy',{studentsCanDraw:true}));assert.equal(policy.status,200);
  assert.equal((await f.board('student')).data.board.canDraw,true);
  await add(f,'student');
  assert.equal((await f.op('student',operation('policy',{studentsCanDraw:false}))).status,403);
  assert.equal((await f.op('teacher',operation('policy',{studentsCanDraw:false}))).status,200);
  assert.equal((await f.op('student',operation('add',{element:rectangle()}))).status,403);
});

test('concurrent adds preserve all objects; identical operation retries do not duplicate or silently change content',async t=>{
  const f=await fixture(t);await start(f);
  const requests=Array.from({length:12},(_,i)=>operation('add',{element:rectangle(10+i*20)}));
  const results=await Promise.all(requests.map(body=>f.op('teacher',body)));for(const r of results)assert.equal(r.status,200);
  let board=(await f.board()).data.board;assert.equal(board.elements.length,12);assert.equal(new Set(board.elements.map(e=>e.id)).size,12);
  const first=await f.op('teacher',requests[0]);assert.equal(first.status,200);assert.equal(first.data.operation.id,results[0].data.operation.id);
  assert.equal((await f.op('teacher',{...requests[0],element:rectangle(888)})).status,409);
  board=(await f.board()).data.board;assert.equal(board.elements.length,12);
});

test('clear requires explicit confirmation and a current revision, preserving newer peer work on a stale request',async t=>{
  const f=await fixture(t);await start(f);await add(f);
  const stale=(await f.board()).data.board.revision;await add(f,'teacher',rectangle(200));
  assert.ok([400,409].includes((await f.op('teacher',operation('clear',{expectedRevision:stale}))).status));
  assert.equal((await f.op('teacher',operation('clear',{confirm:true,expectedRevision:stale}))).status,409);
  const board=(await f.board()).data.board;assert.equal(board.elements.length,2);
  const clear=await f.op('teacher',operation('clear',{confirm:true,expectedRevision:board.revision}));assert.equal(clear.status,200);assert.equal(clear.data.board.elements.length,0);
});

test('board validates geometry and stores plain text without accepting executable element types or author impersonation',async t=>{
  const f=await fixture(t);await start(f);
  const invalid=[{...rectangle(),x:Infinity},{...rectangle(),w:-1},{...rectangle(),color:'url(javascript:alert(1))'},{kind:'script',text:'alert(1)'},{kind:'stroke',color:'#123456',width:2,points:[{x:NaN,y:1}]},{...rectangle(),width:999},{...rectangle(),x:99999}];
  for(const element of invalid){const r=await f.op('teacher',operation('add',{element}));assert.equal(r.status,400,JSON.stringify(element));}
  const text='<img src=x onerror=alert(1)><script>alert(2)</script>';
  const result=await add(f,'teacher',{kind:'text',x:10,y:15,color:'#112233',width:2,text,authorId:'admin-1',userId:'admin-1'});
  const element=result.data.board.elements[0];assert.equal(element.text,text);assert.ok(!['admin-1'].includes(element.authorId||element.userId));
  assert.equal((await f.board()).data.board.elements.length,1);
});

test('student erase and undo cannot alter another author; staff can erase then undo without discarding other marks',async t=>{
  const f=await fixture(t);await start(f);await f.op('teacher',operation('policy',{studentsCanDraw:true}));
  const teacher=(await add(f)).data.board.elements[0];
  let board=(await add(f,'student',rectangle(200))).data.board;const own=board.elements.find(e=>e.authorId==='student-1');assert.ok(own);
  assert.equal((await f.op('student',operation('erase',{elementId:teacher.id}))).status,403);
  assert.equal((await f.op('student',operation('undo'))).status,200);
  board=(await f.board()).data.board;assert.deepEqual(board.elements.map(e=>e.id),[teacher.id]);
  const third=(await add(f,'student',rectangle(350))).data.board.elements.find(e=>e.authorId==='student-1');
  assert.equal((await f.op('teacher',operation('erase',{elementId:third.id}))).status,200);
  assert.equal((await f.op('teacher',operation('undo'))).status,200);
  board=(await f.board()).data.board;assert.equal(board.elements.length,2);assert.ok(board.elements.some(e=>e.id===third.id));assert.ok(board.elements.some(e=>e.id===teacher.id));
});

test('blocked students cannot use a cached session to draw or read and completed lessons remain readable but immutable',async t=>{
  const f=await fixture(t);await start(f);await f.op('teacher',operation('policy',{studentsCanDraw:true}));await add(f,'student');
  const before=(await f.board()).data.board;
  assert.equal((await f.request('/users/student-1/block','admin',{blocked:true})).status,200);
  assert.equal((await f.board('student')).status,401);assert.equal((await f.op('student',operation('add',{element:rectangle()}))).status,401);
  assert.equal((await f.request('/lessons/lesson-python/complete','teacher',{attendance:[{studentId:'student-1',status:'present'}]})).status,200);
  const after=await f.board();assert.equal(after.status,200);assert.equal(after.data.board.readOnly,true);assert.deepEqual(after.data.board.elements,before.elements);
  assert.equal((await f.op('teacher',operation('add',{element:rectangle()}))).status,409);
});

test('completed enrollment removes drawing rights immediately while preserving the student lesson history',async t=>{
  const f=await fixture(t);await start(f);await f.op('teacher',operation('policy',{studentsCanDraw:true}));await add(f,'student');
  assert.equal((await f.request('/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Итог'})).status,200);
  const board=await f.board('student');assert.equal(board.status,200);assert.equal(board.data.board.canDraw,false);
  assert.equal((await f.op('student',operation('add',{element:rectangle()}))).status,403);
  assert.equal(board.data.board.elements.length,1);
});

test('whiteboard scene, history and operation deduplication survive restart and an online SQLite backup/restore',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'school-board-')),dbPath=join(dir,'school.sqlite');let f;
  try{
    f=await whiteboardFixture({dbPath});await start(f);const op=operation('add',{element:rectangle()});const added=await f.op('teacher',op);assert.equal(added.status,200);
    const expected=added.data.board;
    const snapshot=await createDatabaseBackup(dbPath,join(dir,'backups'));
    const restored=join(dir,'restored.sqlite');await restoreDatabaseBackup(snapshot.directory,restored);
    await f.close();f=null;f=await whiteboardFixture({dbPath:restored});
    const board=(await f.board()).data.board;assert.deepEqual(board.elements,expected.elements);assert.equal(board.revision,expected.revision);
    const retry=await f.op('teacher',op);assert.equal(retry.status,200);assert.equal(retry.data.board.elements.length,1);assert.equal(retry.data.operation.id,added.data.operation.id);
    assert.equal((await f.op('teacher',operation('undo'))).status,200);assert.equal((await f.board()).data.board.elements.length,0);
  }finally{if(f)await f.close();rmSync(dir,{recursive:true,force:true});}
});

test('schema 5 migration preserves existing projects and school records while adding an empty lesson board',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'school-board-migration-')),dbPath=join(dir,'school.sqlite');let f;
  try{
    f=await whiteboardFixture({dbPath});const original=(await f.request('/projects/project-1','student')).data.project.code;
    const count=f.db.prepare('SELECT count(*) AS n FROM ledger').get().n;
    f.db.exec('DROP TABLE whiteboard_operations; DROP TABLE lesson_whiteboards; PRAGMA user_version=5');
    await f.close();f=null;f=await whiteboardFixture({dbPath});
    assert.equal(f.db.prepare('PRAGMA user_version').get().user_version,12);
    assert.equal((await f.request('/projects/project-1','student')).data.project.code,original);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM ledger').get().n,count);
    assert.deepEqual((await f.board('teacher')).data.board.elements,[]);assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{if(f)await f.close();rmSync(dir,{recursive:true,force:true});}
});

test('approved timely cancellation revokes drawing, whereas a late cancellation notice does not grant a free exclusion',async t=>{
  const f=await fixture(t);await f.request('/lessons/lesson-python/reschedule','admin',{startAt:new Date(Date.now()+48*3600000).toISOString(),reason:'Своевременное предупреждение'});
  const request=await f.request('/lessons/lesson-python/cancellation-requests','parent',{studentId:'student-1',reason:'Не сможем прийти'});assert.equal(request.status,201);assert.equal(request.data.request.timely,true);
  await start(f);await f.op('teacher',operation('policy',{studentsCanDraw:true}));await add(f,'student');
  assert.equal((await f.request(`/cancellation-requests/${request.data.request.id}/decision`,'admin',{decision:'approved',reason:'Подтверждено'})).status,200);
  assert.equal((await f.board('student')).data.board.canDraw,false);assert.equal((await f.op('student',operation('add',{element:rectangle()}))).status,403);
  const g=await fixture(t);const late=await g.request('/lessons/lesson-python/cancellation-requests','parent',{studentId:'student-1',reason:'Позднее предупреждение'});assert.equal(late.status,201);assert.equal(late.data.request.timely,false);
  await start(g);await g.op('teacher',operation('policy',{studentsCanDraw:true}));
  assert.equal((await g.request(`/cancellation-requests/${late.data.request.id}/decision`,'admin',{decision:'approved',reason:'Уведомление принято'})).status,200);
  assert.equal((await g.board('student')).data.board.canDraw,true);await add(g,'student');
});
