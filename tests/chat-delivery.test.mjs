import test from 'node:test';
import assert from 'node:assert/strict';
import {collaborationFixture} from '../scripts/collaboration-smoke.mjs';

test('chat replies stay in scope, retries converge and read position never skips a newer message',async t=>{
  const f=await collaborationFixture();
  t.after(()=>f.close());
  const path='/conversations/chat-student/messages';
  const first=(await f.request(path,'student')).data.messages[0];
  const payload={text:'Ответ',replyToId:first.id,idempotencyKey:'reply-1'};
  const [a,b]=await Promise.all([f.request(path,'student',payload),f.request(path,'student',payload)]);
  assert.equal(a.status,201);
  assert.equal(a.data.message.id,b.data.message.id);
  assert.equal(a.data.message.replyTo.text,first.text);
  assert.equal((await f.request('/conversations/chat-group/messages','student',{text:'x',replyToId:first.id})).status,404);
  assert.equal((await f.request(path,'student',{...payload,text:'changed'})).status,409);
  const later=await f.request(path,'student',{text:'Ещё один вопрос'});
  for(const messageId of [a.data.message.id,first.id])
    assert.equal((await f.request('/conversations/chat-student/read','teacher',{messageId})).status,200);
  const messages=(await f.request(path,'student')).data.messages;
  assert.equal(messages.at(-1).id,later.data.message.id);
  assert.equal(messages.at(-1).readBy.length,0);
  assert.equal(messages.at(-2).readBy.length,1);
});

test('file access follows membership and reported messages survive deletion only in moderation',async t=>{
  const f=await collaborationFixture();
  t.after(()=>f.close());
  const path='/conversations/chat-student/messages';
  const attachment={name:'task.txt',data:Buffer.from('Example').toString('base64')};
  const sent=await f.request(path,'student',{text:'',attachment});
  assert.equal(sent.status,201);
  const item=path+'/'+sent.data.message.id;
  assert.equal((await f.request(item+'/file','parent')).status,404);
  assert.equal((await f.request(item,'student',{text:'Изменено'},'PATCH')).status,200);
  assert.equal((await f.request(item+'/report','teacher',{reason:'Проверить'})).status,200);
  assert.equal((await f.request(item,'student',{},'DELETE')).status,200);
  assert.equal((await f.request(item+'/file','student')).status,404);
  assert.equal((await f.request('/chat/reports','student')).status,403);
  const report=(await f.request('/chat/reports','admin')).data.reports[0];
  assert.equal(report.text,'Изменено');
  assert.equal(report.attachment.name,'task.txt');
  assert.equal((await f.request('/chat/mutes/student-1','admin',{minutes:10,reason:'Проверка'})).status,200);
  assert.equal((await f.request(path,'student',{text:'test'})).status,403);
});
