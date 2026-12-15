import test from 'node:test';
import assert from 'node:assert/strict';
import { collaborationFixture } from '../scripts/collaboration-smoke.mjs';

test('notification preferences do not replay muted chat events and history rechecks membership',async t=>{
  const f=await collaborationFixture();t.after(()=>f.close());
  const get=async()=> (await f.request('/notifications','student')).data;
  const preference=message=>f.request('/notifications','student',{settings:{message}},'PATCH');
  const post=async text=>{const r=await f.request('/conversations/chat-student/messages','teacher',{text});assert.equal(r.status,201);return r.data.message.id};
  const before=(await get()).items.length;
  assert.equal((await preference(false)).status,200);
  await post('Скрыто');
  assert.equal((await preference(true)).status,200);
  assert.equal((await get()).items.length,before);
  const mid=await post('Доступно');
  const inbox=await get();
  assert.equal(inbox.items.length,before+1);
  assert.equal((await get()).items.length,before+1);
  const id=f.db.prepare('SELECT id FROM notifications WHERE subject=? AND user_id=?').get(mid,'student-1').id;
  await f.request('/notifications','parent',{readIds:[id]},'PATCH');
  assert.equal((await get()).items.find(i=>i.id===id).read,false);
  await f.request('/notifications','student',{readIds:[id]},'PATCH');
  assert.equal((await get()).items.find(i=>i.id===id).read,true);
  f.db.prepare("DELETE FROM conversation_members WHERE conversation_id='chat-student' AND user_id='student-1'").run();
  assert.ok(!(await get()).items.some(i=>i.id===id));
});

test('near-deadline assignments notify once and family reassignment hides old student events',async t=>{
  const f=await collaborationFixture();t.after(()=>f.close());
  f.db.prepare("UPDATE assignments SET due_at=? WHERE id='assignment-python'").run(new Date(Date.now()+3600000).toISOString());
  const list=async()=> (await f.request('/notifications','parent')).data.items.filter(i=>i.text.includes('Космический калькулятор'));
  assert.deepEqual((await list()).map(i=>i.type),['assignment']);
  f.db.prepare("UPDATE users SET family_id='new-family' WHERE id='student-1'").run();
  assert.deepEqual(await list(),[]);
});
