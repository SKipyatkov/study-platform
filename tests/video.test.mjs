import {randomBytes as testBytes} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenVerifier, TrackSource } from 'livekit-server-sdk';
import { createApp } from '../server/app.mjs';
import { DEMO_PASSWORD, openDatabase } from '../server/db.mjs';
import { readVideoConfig, roomNameForLesson } from '../server/video.mjs';

const config={LIVEKIT_URL:'ws://127.0.0.1:7880',LIVEKIT_API_URL:'http://127.0.0.1:7880',LIVEKIT_API_KEY:testBytes(20).toString('hex'),LIVEKIT_API_SECRET:testBytes(20).toString('hex'),LIVEKIT_AUTO_CREATE_DISABLED:'1'};
function fakeClient() {
  const rooms=new Map(),participants=new Map(),calls={create:[],remove:[],mute:[],participant:[]};
  return {rooms,participants,calls,async listParticipants(name){return participants.get(name)||[];},async removeParticipant(name,id){participants.set(name,(participants.get(name)||[]).filter(p=>p.identity!==id));},async createRoom(options){calls.create.push(options);rooms.set(options.name,options);return options;},async deleteRoom(name){calls.remove.push(name);rooms.delete(name);},async listRooms(){return [...rooms.values()];},async getParticipant(room,identity){calls.participant.push({room,identity});return {identity,tracks:[{sid:'TR_microphone',source:TrackSource.MICROPHONE},{sid:'TR_camera',source:TrackSource.CAMERA}]};},async mutePublishedTrack(...args){calls.mute.push(args);return {sid:args[2],muted:true};}};
}
async function fixture(t,options={}) {
  const client=options.client||fakeClient(),app=createApp({dbPath:':memory:',demo:true,videoConfig:options.config??config,videoClient:client});
  t.after(()=>{app.video.stopSweep();app.db.close();});
  const request=async(path,{method='GET',cookie='',body}={})=>{
    const req=Readable.from(body===undefined?[]:[JSON.stringify(body)]);
    Object.assign(req,{url:path,method,socket:{remoteAddress:'127.0.0.1'},headers:{host:'localhost',cookie,...(body===undefined?{}:{'content-type':'application/json'})}});
    const headers={};let status,result;
    const res={setHeader:(k,v)=>{headers[k.toLowerCase()]=v;},writeHead:(s,h={})=>{status=s;for(const [k,v] of Object.entries(h))headers[k.toLowerCase()]=v;},end:data=>{result=data;}};
    await app.handler(req,res);return {status,headers,data:JSON.parse(result)};
  };
  const cookies={};for(const login of ['admin','teacher','teacher2','student','student2','parent','parent2']) {const r=await request('/api/login',{method:'POST',body:{login,password:DEMO_PASSWORD}});assert.equal(r.status,200);cookies[login]=r.headers['set-cookie'].split(';')[0];}
  const post=(path,account,body={})=>request(path,{method:'POST',cookie:cookies[account],body});
  const start=()=>post('/api/lessons/lesson-python/start','teacher');
  const complete=()=>post('/api/lessons/lesson-python/complete','teacher',{attendance:[{studentId:'student-1',status:'present'}]});
  return {...app,client,request,post,cookies,start,complete};
}
const videoPath='/api/lessons/lesson-python/video';

test('video configuration fails closed without self-host hardening or safe fixed URLs',()=>{
  assert.equal(readVideoConfig({}).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_AUTO_CREATE_DISABLED:''}).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_URL:'ws://school.example'}).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_URL:'wss://secret:password@school.example'}).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_URL:'wss://school.example?token=secret'}).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_URL:'wss://project.livekit.cloud'}).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_API_SECRET:'short'}).configured,false);
  assert.equal(readVideoConfig(config,true).configured,false);
  assert.equal(readVideoConfig({...config,LIVEKIT_URL:'wss://video.school.example'},true).configured,true);
});

test('video status contains no credentials and token admission checks role, membership, active enrollment and lesson state',async(t)=>{
  const f=await fixture(t);
  const waiting=await f.request(videoPath+'/status',{cookie:f.cookies.student});assert.equal(waiting.status,200);assert.equal(waiting.data.state,'waiting_for_teacher');assert.equal(waiting.data.canJoin,false);
  for(const secret of [config.LIVEKIT_API_SECRET,config.LIVEKIT_API_KEY,config.LIVEKIT_URL])assert.ok(!JSON.stringify(waiting.data).includes(secret));
  assert.equal((await f.post(videoPath+'/token','student')).status,409);
  assert.equal((await f.post(videoPath+'/token','parent')).status,403);
  for(const account of ['parent2','student2','teacher2'])assert.equal((await f.post(videoPath+'/token',account)).status,404);
  assert.equal(f.client.calls.create.length,0);
  await f.start();
  const parentStatus=await f.request(videoPath+'/status',{cookie:f.cookies.parent});assert.equal(parentStatus.status,200);assert.equal(parentStatus.data.canJoin,false);
  f.db.prepare("UPDATE enrollments SET status='completed' WHERE student_id='student-1' AND course_id='python'").run();
  assert.equal((await f.post(videoPath+'/token','student')).status,403);
  f.db.prepare("DELETE FROM enrollments WHERE student_id='student-1' AND course_id='python'").run();
  assert.equal((await f.post(videoPath+'/token','student')).status,403);
  assert.equal(f.client.calls.create.length,0);
});

test('official SDK JWT is short-lived, room-bound and least-privilege for every classroom role',async(t)=>{
  const f=await fixture(t);await f.start();
  for(const account of ['student','teacher','admin']) {
    const result=await f.post(videoPath+'/token',account);assert.equal(result.status,200);assert.equal(result.headers['cache-control'],'no-store');
    const {token,serverUrl,roomName,identity,expiresAt,expiresIn}=result.data;
    assert.equal(serverUrl,config.LIVEKIT_URL);assert.equal(roomName,roomNameForLesson('lesson-python'));assert.equal(expiresIn,60);
    const claims=await new TokenVerifier(config.LIVEKIT_API_KEY,config.LIVEKIT_API_SECRET).verify(token,0);
    assert.equal(claims.sub,identity);assert.equal(claims.video.room,roomName);assert.equal(claims.exp-claims.nbf,60);assert.equal(Date.parse(expiresAt),claims.exp*1000);
    assert.deepEqual(claims.video.canPublishSources,['camera','microphone','screen_share','screen_share_audio']);
    for(const grant of ['roomAdmin','roomCreate','roomList','roomRecord','ingressAdmin'])assert.equal(claims.video[grant],false);
    for(const grant of ['roomJoin','canSubscribe','canPublish','canPublishData','canUpdateOwnMetadata'])assert.equal(claims.video[grant],true);
    await assert.rejects(()=>new TokenVerifier(config.LIVEKIT_API_KEY,'wrong-secret-value-for-signature-test').verify(token));
    assert.ok(!JSON.stringify(f.db.prepare("SELECT * FROM audit WHERE action='video.token'").all()).includes(token));
  }
  assert.equal(f.client.calls.create[0].maxParticipants,9);
  assert.deepEqual(JSON.parse(f.client.calls.create[0].metadata),{schoolLessonId:'lesson-python',version:0});
});

test('configuration and network errors do not expose SDK details, credentials or issue a token',async(t)=>{
  const f=await fixture(t,{config:{}});await f.start();
  assert.equal((await f.post(videoPath+'/token','student')).status,503);
  const g=await fixture(t);await g.start();g.client.createRoom=async()=>{throw new Error('secret-network-detail '+config.LIVEKIT_API_SECRET);};
  const result=await g.post(videoPath+'/token','student');assert.equal(result.status,503);assert.ok(!JSON.stringify(result.data).includes('secret-network-detail'));assert.ok(!JSON.stringify(result.data).includes(config.LIVEKIT_API_SECRET));
});

test('in-flight room creation cannot issue a token after lesson completion or logout',async(t)=>{
  const f=await fixture(t);await f.start();let ready,release;
  const entered=new Promise(resolve=>{ready=resolve;}),barrier=new Promise(resolve=>{release=resolve;});
  f.client.createRoom=async(options)=>{ready();await barrier;f.client.rooms.set(options.name,options);return options;};
  const pending=f.post(videoPath+'/token','student');await entered;
  assert.equal((await f.complete()).status,200);release();
  assert.equal((await pending).status,409);assert.equal(f.client.rooms.size,0);
  assert.equal((await f.post(videoPath+'/token','student')).status,409);
  const g=await fixture(t);await g.start();let entered2,release2;
  const seen=new Promise(resolve=>{entered2=resolve;}),held=new Promise(resolve=>{release2=resolve;});
  g.client.createRoom=async(options)=>{entered2();await held;return options;};
  const token=g.post(videoPath+'/token','student');await seen;
  await g.post('/api/logout','student');release2();assert.equal((await token).status,401);
});

test('failed video cleanup cannot roll back lesson accounting and idempotent completion retries close the room',async(t)=>{
  const f=await fixture(t);await f.start();await f.post(videoPath+'/token','student');
  const original=f.client.deleteRoom.bind(f.client);f.client.deleteRoom=async()=>{throw new Error('offline');};
  const result=await f.complete();assert.equal(result.status,200);assert.equal(result.data.videoCleanup.status,'pending');
  assert.equal(f.db.prepare("SELECT status FROM lessons WHERE id='lesson-python'").get().status,'completed');
  assert.equal(f.db.prepare("SELECT SUM(lessons) AS n FROM ledger WHERE lesson_id='lesson-python'").get().n,-1);
  f.client.deleteRoom=original;const retry=await f.complete();assert.equal(retry.status,200);assert.equal(retry.data.videoCleanup.status,'closed');assert.equal(f.client.rooms.size,0);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM ledger WHERE lesson_id='lesson-python'").get().n,1);
});

test('restart-style cleanup inspects only live platform rooms and preserves active and foreign rooms',async(t)=>{
  const f=await fixture(t);await f.start();await f.post(videoPath+'/token','student');
  const active=roomNameForLesson('lesson-python'),closed=roomNameForLesson('lesson-web');
  f.client.rooms.set(closed,{name:closed,metadata:JSON.stringify({schoolLessonId:'lesson-web'})});
  f.client.rooms.set('foreign-room',{name:'foreign-room',metadata:'{}'});
  const result=await f.video.sweepClosedRooms();assert.equal(result.checked,2);assert.equal(result.closed,1);assert.ok(f.client.rooms.has(active));assert.ok(f.client.rooms.has('foreign-room'));assert.ok(!f.client.rooms.has(closed));
});

test('teacher moderation mutes only the selected student microphone and never remotely unmutes',async(t)=>{
  const f=await fixture(t);await f.start();const data={studentId:'student-1',trackSid:'TR_microphone',muted:true};
  for(const account of ['student','parent'])assert.equal((await f.post(videoPath+'/mute',account,data)).status,403);
  assert.equal((await f.post(videoPath+'/mute','teacher2',data)).status,404);
  assert.equal((await f.post(videoPath+'/mute','teacher',{...data,studentId:'student-2'})).status,404);
  assert.equal((await f.post(videoPath+'/mute','teacher',{...data,muted:false})).status,400);
  assert.equal((await f.post(videoPath+'/mute','teacher',{...data,trackSid:'TR_camera'})).status,400);
  assert.equal((await f.post(videoPath+'/mute','teacher',data)).status,200);
  assert.deepEqual(f.client.calls.mute,[[roomNameForLesson('lesson-python'),'student-1','TR_microphone',true]]);
  await f.complete();assert.equal((await f.post(videoPath+'/mute','teacher',data)).status,409);
});

test('blocking an offline token holder rotates durably before network I/O and repeats do not rotate again',async(t)=>{
  const f=await fixture(t);await f.start();
  const oldToken=(await f.post(videoPath+'/token','student')).data.token,oldClaims=await new TokenVerifier(config.LIVEKIT_API_KEY,config.LIVEKIT_API_SECRET).verify(oldToken);
  // No participant is currently connected: membership revocation still changes
  // the room generation, since a cached JWT could otherwise rejoin it later.
  const previous=f.client.deleteRoom.bind(f.client);let observedVersion;
  f.client.deleteRoom=async name=>{observedVersion=f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get()?.version;return previous(name);};
  const blocked=await f.post('/api/users/student-1/block','admin',{blocked:true});assert.equal(blocked.status,200);assert.equal(observedVersion,1);assert.equal(blocked.data.videoAccess.status,'enforced');assert.ok(!f.client.rooms.has(oldClaims.video.room));
  await f.post('/api/users/student-1/block','admin',{blocked:true});assert.equal(f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get().version,1);
  const teacher=await f.post(videoPath+'/token','teacher');assert.equal(teacher.status,200);assert.notEqual(teacher.data.roomName,oldClaims.video.room);assert.equal(teacher.data.roomName,roomNameForLesson('lesson-python',1));
  assert.equal((await f.post(videoPath+'/token','student')).status,401);
});

test('course completion rotates only relevant ongoing lessons and surviving participants rejoin under a new room',async(t)=>{
  const f=await fixture(t);await f.start();await f.post('/api/lessons/lesson-web/start','teacher');
  const previous=(await f.post(videoPath+'/token','student')).data.roomName;
  const done=await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Курс завершён'});assert.equal(done.status,200);assert.equal(done.data.videoAccess.rotated,1);
  assert.equal(f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get().version,1);
  assert.equal(f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-web'").get(),undefined);
  await f.post('/api/enrollments/student-1/python/complete','teacher',{grade:5,comment:'Курс завершён'});assert.equal(f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get().version,1);
  assert.equal((await f.post(videoPath+'/token','student')).status,403);
  assert.notEqual((await f.post(videoPath+'/token','teacher')).data.roomName,previous);
  assert.equal((await f.post('/api/lessons/lesson-web/video/token','student')).status,200);
});

test('failed revocation cleanup is retried from durable version state while stale in-flight token creation is denied',async(t)=>{
  const f=await fixture(t);await f.start();const old=(await f.post(videoPath+'/token','student')).data.roomName;
  const remove=f.client.deleteRoom.bind(f.client);f.client.deleteRoom=async()=>{throw new Error('network offline');};
  const result=await f.post('/api/users/student-1/block','admin',{blocked:true});assert.equal(result.status,200);assert.equal(result.data.videoAccess.status,'pending');assert.ok(f.client.rooms.has(old));
  assert.equal(f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get().version,1);
  f.client.deleteRoom=remove;await f.video.sweepClosedRooms();assert.ok(!f.client.rooms.has(old));
  const teacher=(await f.post(videoPath+'/token','teacher')).data;assert.equal(teacher.roomName,roomNameForLesson('lesson-python',1));
  const g=await fixture(t);await g.start();let seen,release;
  const entered=new Promise(r=>{seen=r;}),barrier=new Promise(r=>{release=r;});
  g.client.createRoom=async options=>{seen();await barrier;g.client.rooms.set(options.name,options);return options;};
  const inflight=g.post(videoPath+'/token','teacher');await entered;
  await g.post('/api/users/student-1/block','admin',{blocked:true});release();
  assert.equal((await inflight).status,409);assert.ok(!g.client.rooms.has(roomNameForLesson('lesson-python',0)));
});

test('active room audit rotates when authorization changed outside the API and preserves foreign rooms',async(t)=>{
  const f=await fixture(t);await f.start();const room=(await f.post(videoPath+'/token','teacher')).data.roomName;
  f.client.participants.set(room,[{identity:'student-1'},{identity:'teacher-1'},{identity:'parent-1'}]);
  f.client.rooms.set('unrelated',{name:'unrelated',metadata:'{}'});
  const result=await f.video.sweepClosedRooms();assert.equal(result.closed,1);assert.ok(!f.client.rooms.has(room));assert.ok(f.client.rooms.has('unrelated'));
  assert.equal(f.db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get().version,1);
});

test('approving timely group cancellation rotates an offline cached-token holder but makeup notice does not revoke',async(t)=>{
  const f=await fixture(t);
  // The seeded lesson is only two hours away; move it beyond the 24h boundary.
  const future=new Date(Date.now()+48*3600000).toISOString();
  assert.equal((await f.post('/api/lessons/lesson-python/reschedule','admin',{startAt:future,reason:'Тест своевременного запроса'})).status,200);
  const cancellation=await f.post('/api/lessons/lesson-python/cancellation-requests','parent',{studentId:'student-1',reason:'Предупредили заранее'});assert.equal(cancellation.status,201);assert.equal(cancellation.data.request.timely,true);
  await f.start();const old=(await f.post(videoPath+'/token','student')).data.roomName;
  const approved=await f.post(`/api/cancellation-requests/${cancellation.data.request.id}/decision`,'admin',{decision:'approved',reason:'Подтверждено'});assert.equal(approved.status,200);assert.equal(approved.data.videoAccess.rotated,1);
  assert.ok(!f.client.rooms.has(old));assert.equal((await f.post(videoPath+'/token','student')).status,403);
  assert.equal((await f.post(videoPath+'/token','teacher')).data.roomName,roomNameForLesson('lesson-python',1));
});

test('administrator password reset rotates a cached video room and revokes the old HTTP session',async(t)=>{
  const f=await fixture(t);await f.start();
  const old=(await f.post(videoPath+'/token','student')).data.roomName;
  const reset=await f.post('/api/users/student-1/password','admin',{password:testBytes(20).toString('hex')});
  assert.equal(reset.status,200);assert.equal(reset.data.videoAccess.rotated,1);
  assert.ok(!f.client.rooms.has(old));
  assert.equal((await f.post(videoPath+'/token','student')).status,401);
  const teacher=await f.post(videoPath+'/token','teacher');assert.equal(teacher.status,200);
  assert.equal(teacher.data.roomName,roomNameForLesson('lesson-python',1));
});

test('v3 migration preserves school records and persisted video generations survive reopening',()=>{
  const directory=mkdtempSync(join(tmpdir(),'school-video-migration-'));
  const path=join(directory,'platform.sqlite');let db;
  try {
    const app=createApp({dbPath:path,demo:true,videoConfig:{}});db=app.db;
    const users=db.prepare('SELECT count(*) AS n FROM users').get().n;
    // Removing the sole v4 table leaves the genuine v3 table layout.
    db.exec('DROP TABLE video_room_versions; PRAGMA user_version=3');db.close();db=null;
    db=openDatabase(path);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,12);
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,users);
    db.prepare('INSERT INTO video_room_versions VALUES(?,?)').run('lesson-python',7);
    db.close();db=null;db=openDatabase(path);
    assert.equal(db.prepare("SELECT version FROM video_room_versions WHERE lesson_id='lesson-python'").get().version,7);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
  } finally {if(db)db.close();rmSync(directory,{recursive:true,force:true});}
});
