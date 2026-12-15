import assert from 'node:assert/strict';
import {teamHomeworkFixture} from './team-homework-smoke.mjs';

// A separate in-memory database for each demonstration.
import {localPassword, passwordFile} from '../server/demo-password.mjs';
const f = await teamHomeworkFixture({port: 3010, demoPassword:localPassword()});
console.log('Пароль тестовых аккаунтов хранится в ' + passwordFile);
try {
  f.db.prepare("UPDATE lessons SET starts_at=? WHERE id='lesson-python'").run(new Date(Date.now()+14*60000).toISOString());
  f.db.prepare("INSERT INTO conversation_members(conversation_id,user_id) VALUES('chat-group','student-2')").run();
  const binding=await f.request('/projects/'+f.projectId+'/homework','teacher',{assignmentId:'assignment-python'});
  assert.equal(binding.status,200);
  const team=binding.data.assignment.team;
  const submit=await f.request('/team-assignments/'+team.id+'/submissions','student',{expectedRevision:team.projectRevision,expectedAttempt:1});
  assert.equal(submit.status,200);
  const sent=await f.request('/conversations/chat-group/messages','teacher',{text:'Проверьте, как калькулятор работает с разными значениями возраста. Обсудим решение на уроке.'});
  assert.equal(sent.status,201);
  console.log('Демонстрация готова. Ученик — http://127.0.0.1:3010/   Преподаватель — http://localhost:3010/');
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,async()=>{await f.close();process.exit(0)});
} catch(error) {
  await f.close();
  throw error;
}
