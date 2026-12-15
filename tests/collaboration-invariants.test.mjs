import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Y from 'yjs';
import { collaborationFixture, eventually } from '../scripts/collaboration-smoke.mjs';

async function fixture(t,options){const f=await collaborationFixture(options);t.after(()=>f.close());return f;}
function editOffline(doc,value,index=0){const vector=Y.encodeStateVector(doc);doc.getText('code').insert(index,value);return Buffer.from(Y.encodeStateAsUpdate(doc,vector)).toString('base64');}

test('real concurrent Yjs writers converge without losing either edit and acknowledgements expose committed REST state',async t=>{
  const f=await fixture(t),student=await f.join('student'),teacher=await f.join('teacher');
  const a=editOffline(student.doc,'# student\n'),b=editOffline(teacher.doc,'# teacher\n');
  student.send({type:'update',update:a,id:'concurrent-student'});teacher.send({type:'update',update:b,id:'concurrent-teacher'});
  await Promise.all([student.wait(m=>m.type==='ack'&&m.id==='concurrent-student'),teacher.wait(m=>m.type==='ack'&&m.id==='concurrent-teacher')]);
  await eventually(()=>student.text.toString()===teacher.text.toString());
  const result=student.text.toString();assert.ok(result.includes('# student\n'));assert.ok(result.includes('# teacher\n'));
  assert.equal((await f.request('/projects/project-1','student')).data.project.code,result);
});

test('acknowledged code survives closing and reopening the database; an offline edit merges with intervening edits',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'school-collab-')),dbPath=join(dir,'school.sqlite');let f;
  try{
    f=await collaborationFixture({dbPath});let student=await f.join('student');
    const offline=new Y.Doc();Y.applyUpdate(offline,Y.encodeStateAsUpdate(student.doc));
    const local=editOffline(offline,'# offline\n');student.close();
    const teacher=await f.join('teacher');await teacher.update(text=>text.insert(0,'# online\n'),'persist-before-restart');
    const saved=teacher.text.toString();await f.close();f=null;
    f=await collaborationFixture({dbPath});student=await f.join('student');assert.equal(student.text.toString(),saved);
    Y.applyUpdate(student.doc,Buffer.from(local,'base64'));student.send({type:'update',update:local,id:'reconnected-offline'});await student.wait(m=>m.type==='ack'&&m.id==='reconnected-offline');
    // The local disconnected document also receives the authoritative server state.
    Y.applyUpdate(offline,Y.encodeStateAsUpdate(student.doc));
    await eventually(()=>student.text.toString().includes('# offline\n'));
    assert.ok(student.text.toString().includes('# online\n'));assert.equal(student.text.toString(),offline.getText('code').toString());
    assert.equal((await f.request('/projects/project-1','student')).data.project.code,student.text.toString());offline.destroy();
  }finally{if(f)await f.close();rmSync(dir,{recursive:true,force:true});}
});

test('collaboration rejects parent, unrelated family, wrong teacher, absent session and cross-site sockets',async t=>{
  const f=await fixture(t);
  for(const account of ['parent','parent2','student2','teacher2']){const client=await f.connect(account);assert.equal((await client.waitClosed()).status,403,account);assert.equal(client.messages.some(m=>m.type==='init'),false);}
  for(const options of [{cookie:''},{cookie:'school_session=made-up-session'},{origin:'https://attacker.example'}]){const client=await f.connect('student','project-1',options);await client.waitClosed();assert.equal(client.messages.some(m=>m.type==='init'),false);}
});

test('presence is server-owned and cannot impersonate another account or leak into another project',async t=>{
  const f=await fixture(t),student=await f.join('student'),teacher=await f.join('teacher');
  student.send({type:'awareness',user:{id:'admin-1',name:'Поддельный администратор'},connectionId:teacher.init.connectionId,cursor:{anchor:2,head:4}});
  const presence=await teacher.wait(m=>m.type==='presence'&&m.peers.some(p=>p.user?.id==='student-1'&&p.cursor?.head===4));
  const person=presence.peers.find(p=>p.user.id==='student-1');assert.equal(person.user.name,'Саша Морозов');assert.notEqual(person.connectionId,teacher.init.connectionId);assert.ok(!JSON.stringify(presence).includes('Поддельный'));
  const own=await f.request('/projects','student2',{title:'Private second family',language:'python',code:'secret = 2'});assert.equal(own.status,201);
  const other=await f.join('student2',own.data.project.id);assert.ok(!JSON.stringify(other.init.peers).includes('student-1'));
});

test('blocking a connected account rejects subsequent writes and never acknowledges the forbidden edit',async t=>{
  const f=await fixture(t),student=await f.join('student');const original=student.text.toString();
  assert.equal((await f.request('/users/student-1/block','admin',{blocked:true})).status,200);
  if(!student.closed){student.send({type:'update',id:'blocked-write',update:editOffline(student.doc,'# forbidden\n')});}
  assert.equal((await student.waitClosed()).code,1008);assert.ok(!student.messages.some(m=>m.type==='ack'&&m.id==='blocked-write'));
  assert.equal((await f.request('/projects/project-1','admin')).data.project.code,original);
});

test('REST saves and restores cannot silently overwrite a document changed through WebSocket',async t=>{
  const f=await fixture(t),student=await f.join('student');
  const initial=(await f.request('/projects/project-1','student')).data.project;
  assert.equal((await f.request('/projects/project-1','student',{code:'stale overwrite'},'PUT')).status,409);
  const first=await f.request('/projects/project-1','student',{code:'first REST version',expectedRevision:initial.revision},'PUT');assert.equal(first.status,200);
  await eventually(()=>student.text.toString()==='first REST version');
  const versions=(await f.request('/projects/project-1/versions','student')).data.versions;assert.ok(versions.length);
  const outdated=first.data.project.revision;
  await student.update(text=>text.insert(text.length,'\n# newer shared edit'),'newer-shared-edit');
  assert.equal((await f.request('/projects/project-1','student',{code:'stale PUT',expectedRevision:outdated},'PUT')).status,409);
  assert.equal((await f.request('/projects/project-1/restore','student',{versionId:versions[0].id,expectedRevision:outdated})).status,409);
  assert.ok((await f.request('/projects/project-1','student')).data.project.code.includes('# newer shared edit'));
});

test('team admission enforces one group, permits three coauthors outside class, and membership revocation closes a live socket',async t=>{
  const f=await fixture(t),payload={title:'Shared Python',language:'python',code:'print("team")',lessonId:'lesson-python',memberIds:['student-1','student-2']};
  // Student 2 initially belongs to another teacher/group and cannot be invited by ID.
  assert.equal((await f.request('/projects','teacher',payload)).status,400);
  assert.equal((await f.request('/projects','teacher2',payload)).status,404);
  assert.equal((await f.request('/projects','student',payload)).status,403);
  f.db.prepare("UPDATE enrollments SET teacher_id='teacher-1',group_name='Python · ПТ-17' WHERE student_id='student-2' AND course_id='python'").run();
  f.db.prepare("INSERT INTO lesson_students VALUES('lesson-python','student-2')").run();
  const created=await f.request('/projects','teacher',payload);assert.equal(created.status,201);const id=created.data.project.id;
  const [a,b,c]=await Promise.all([f.join('student',id),f.join('student2',id),f.join('teacher',id)]);
  await b.update(text=>text.insert(0,'# second member\n'),'team-second-member');
  await eventually(()=>a.text.toString()===b.text.toString()&&b.text.toString()===c.text.toString());
  assert.ok(a.text.toString().includes('# second member'));
  f.db.prepare('UPDATE project_members SET active=0 WHERE project_id=? AND student_id=?').run(id,'student-2');
  assert.equal((await b.waitClosed()).code,1008);
  assert.equal((await f.request(`/projects/${id}`,'student2')).status,404);
  const outsider=await f.connect('student2',id);assert.equal((await outsider.waitClosed()).status,403);
  await a.update(text=>text.insert(0,'# retained member\n'),'team-retained-member');
  await eventually(()=>c.text.toString().includes('# retained member'));
});

test('completed enrollment makes its team member read-only without disabling the active teammate',async t=>{
  const f=await fixture(t);
  f.db.prepare("UPDATE enrollments SET teacher_id='teacher-1',group_name='Python · ПТ-17' WHERE student_id='student-2' AND course_id='python'").run();
  f.db.prepare("INSERT INTO lesson_students VALUES('lesson-python','student-2')").run();
  const result=await f.request('/projects','teacher',{title:'Course closing team',language:'python',code:'before completion',lessonId:'lesson-python',memberIds:['student-1','student-2']});assert.equal(result.status,201);const id=result.data.project.id;
  const member=await f.join('student',id),active=await f.join('student2',id);
  const completed=await f.request('/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Итог курса'});assert.equal(completed.status,200);
  const readonly=await f.join('student',id);assert.equal(readonly.init.readOnly,true);
  member.send({type:'update',id:'completed-write',update:editOffline(member.doc,'forbidden')});assert.equal((await member.waitClosed()).code,1008);
  assert.ok(!member.messages.some(m=>m.type==='ack'&&m.id==='completed-write'));
  await active.update(text=>text.insert(0,'# active teammate\n'),'active-after-completion');
  await eventually(()=>readonly.text.toString().includes('# active teammate'));
  assert.ok(!(await f.request(`/projects/${id}`,'teacher')).data.project.code.includes('forbidden'));
});

test('logout revokes an idle WebSocket even without another message',async t=>{
  const f=await fixture(t),student=await f.join('student');
  assert.equal((await f.request('/logout','student',{})).status,200);
  assert.equal((await student.waitClosed()).code,1008);
});

test('invalid CRDT structures and oversized code cannot poison the authoritative document',async t=>{
  const f=await fixture(t),original=(await f.request('/projects/project-1','student')).data.project.code;
  for(const build of [doc=>doc.getMap('privateSecrets').set('role','admin'),doc=>doc.getText('code').insert(0,'x'.repeat(100001))]){
    const student=await f.join('student'),vector=Y.encodeStateVector(student.doc);build(student.doc);
    student.send({type:'update',id:'invalid-payload',update:Buffer.from(Y.encodeStateAsUpdate(student.doc,vector)).toString('base64')});
    assert.equal((await student.waitClosed()).code,1008);assert.ok(!student.messages.some(m=>m.type==='ack'&&m.id==='invalid-payload'));
    assert.equal((await f.request('/projects/project-1','student')).data.project.code,original);
  }
  const clean=await f.join('student');assert.equal(clean.text.toString(),original);assert.equal(clean.doc.share.size,1);
});
