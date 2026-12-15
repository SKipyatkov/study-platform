import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { RoomServiceClient } from 'livekit-server-sdk';
import { createApp } from '../server/app.mjs';
import { DEMO_PASSWORD } from '../server/db.mjs';
import { roomNameForLesson } from '../server/video.mjs';

// Uses an isolated database and the local video server; never modifies school data.
const config = Object.fromEntries((await readFile(new URL('../infra/livekit/local/runtime.env', import.meta.url), 'utf8')).trim().split('\n').filter(line => line && !line.startsWith('#')).map(line => {const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)];}));
assert.equal(config.LIVEKIT_URL, 'ws://127.0.0.1:7880');
assert.equal(config.LIVEKIT_API_URL, 'http://127.0.0.1:7880');
assert.equal(config.LIVEKIT_AUTO_CREATE_DISABLED, '1');
const client = new RoomServiceClient(config.LIVEKIT_API_URL, config.LIVEKIT_API_KEY, config.LIVEKIT_API_SECRET);
const lessonId = `smoke-${randomUUID()}`;
const expectedRoom = roomNameForLesson(lessonId);
const ownedRooms = new Set([expectedRoom]);
// Limit the temporary app's cleanup worker to its own room, even if another
// instance is teaching on this same local video server during the smoke run.
const scopedClient = {
  createRoom: options => {assert.equal(JSON.parse(options.metadata).schoolLessonId, lessonId); ownedRooms.add(options.name); return client.createRoom(options);},
  deleteRoom: name => {assert.ok(ownedRooms.has(name)); return client.deleteRoom(name);},
  listRooms: () => client.listRooms([...ownedRooms]),
  listParticipants: name => {assert.ok(ownedRooms.has(name)); return client.listParticipants(name);},
};
const app = createApp({dbPath: ':memory:', demo: true, videoConfig: config, videoClient: scopedClient});
app.db.prepare("INSERT INTO lessons(id,course_id,teacher_id,title,starts_at,group_name,content,teacher_notes,format) SELECT ?,course_id,teacher_id,title,starts_at,group_name,content,teacher_notes,format FROM lessons WHERE id='lesson-python'").run(lessonId);
app.db.prepare("INSERT INTO lesson_students(lesson_id,student_id) SELECT ?,student_id FROM lesson_students WHERE lesson_id='lesson-python'").run(lessonId);
await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${app.server.address().port}`;
const cookies = {};
async function request(path, role, body) {
  const response = await fetch(base + '/api' + path, {method: body === undefined ? 'GET' : 'POST', headers: {origin: base, ...(cookies[role] ? {cookie: cookies[role]} : {}), 'content-type': 'application/json'}, ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: AbortSignal.timeout(12000)});
  const data = await response.json();
  if (path === '/login') cookies[role] = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  return {status: response.status, data};
}
let room;
function signalConnect(token) {
  return new Promise(resolve => {
    const query = new URLSearchParams({access_token: token, auto_subscribe: '0', protocol: '15', sdk: 'js', version: '2.25.0'});
    const socket = new WebSocket(`${config.LIVEKIT_URL}/rtc?${query}`);
    let done = false;
    const finish = connected => {if(done)return;done=true;clearTimeout(timer);socket.close();resolve(connected);};
    const timer = setTimeout(() => finish(false), 5000);
    socket.addEventListener('open', () => finish(true));
    socket.addEventListener('error', () => finish(false));
    socket.addEventListener('close', () => finish(false));
  });
}
try {
  for (const role of ['admin', 'teacher', 'student', 'parent', 'teacher2']) assert.equal((await request('/login', role, {login: role, password: DEMO_PASSWORD})).status, 200);
  assert.equal((await request(`/lessons/${lessonId}/video/token`, 'student', {})).status, 409);
  assert.equal((await request(`/lessons/${lessonId}/video/token`, 'parent', {})).status, 403);
  assert.equal((await request(`/lessons/${lessonId}/video/token`, 'teacher2', {})).status, 404);
  assert.equal((await request(`/lessons/${lessonId}/start`, 'teacher', {})).status, 200);
  let cachedStudentToken;
  for (const role of ['teacher', 'student']) {
    const join = await request(`/lessons/${lessonId}/video/token`, role, {});
    assert.equal(join.status, 200);
    const claims = JSON.parse(Buffer.from(join.data.token.split('.')[1], 'base64url').toString());
    assert.equal(claims.video.roomJoin, true);
    assert.ok(!claims.video.roomAdmin && !claims.video.roomCreate);
    assert.ok(claims.exp - claims.nbf <= 65);
    assert.equal(join.data.serverUrl, config.LIVEKIT_URL);
    room = join.data.roomName;
    if(role === 'student') cachedStudentToken = join.data.token;
  }
  assert.equal((await client.listRooms([room])).length, 1);
  assert.equal(await signalConnect(cachedStudentToken), true);
  const blocked = await request('/users/student-1/block', 'admin', {blocked: true});
  assert.equal(blocked.status, 200);
  assert.equal((await client.listRooms([room])).length, 0, 'Blocking rotates and closes the old room even for a disconnected participant');
  const rejoin = await request(`/lessons/${lessonId}/video/token`, 'teacher', {});
  assert.equal(rejoin.status, 200);
  assert.notEqual(rejoin.data.roomName, room);
  room = rejoin.data.roomName;
  assert.equal(await signalConnect(cachedStudentToken), false, 'Cached blocked student token must not join or recreate either room');
  assert.equal(await signalConnect(rejoin.data.token), true, 'Authorized teacher can rejoin the replacement room');
  assert.equal((await request(`/lessons/${lessonId}/video/token`, 'student', {})).status, 401);
  const students = app.db.prepare('SELECT student_id FROM lesson_students WHERE lesson_id=?').all(lessonId);
  const complete = await request(`/lessons/${lessonId}/complete`, 'teacher', {attendance: students.map(s => ({studentId: s.student_id, status: 'present'}))});
  assert.equal(complete.status, 200);
  assert.equal(complete.data.videoCleanup.status, 'closed');
  assert.equal((await client.listRooms([room])).length, 0);
  assert.equal((await request(`/lessons/${lessonId}/video/token`, 'teacher', {})).status, 409);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM ledger WHERE lesson_id=?').get(lessonId).n, students.length);
  console.log(JSON.stringify({status: 'passed', isolatedDatabase: true, beforeStartDenied: true, familyAndTeacherAcl: true, signedLessonTokens: true, roomCreated: true, blockedCachedTokenDeniedAfterRotation: true, authorizedRejoin: true, completionDeletedRoom: true, afterCompletionDenied: true, mediaVerified: false}));
} finally {
  for(const name of ownedRooms) {try {await client.deleteRoom(name);} catch { /* Already deleted. */ }}
  await new Promise(resolve => app.server.close(resolve));
  app.db.close();
}
