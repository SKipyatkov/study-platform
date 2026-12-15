import { createHash } from 'node:crypto';
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { transaction } from './db.mjs';

export const VIDEO_ROOM_PREFIX='mk-lesson-';
export const VIDEO_TOKEN_TTL=60;
export const roomNameForLesson=(id,version=0)=>VIDEO_ROOM_PREFIX+createHash('sha256').update(version===0?id:`${id}:v${version}`).digest('hex');

export function readVideoConfig(env={},production=false) {
  try {
    if(!env.LIVEKIT_URL||!env.LIVEKIT_API_KEY||!env.LIVEKIT_API_SECRET) return {configured:false,reason:'Видеосервер школы не настроен'};
    if(env.LIVEKIT_AUTO_CREATE_DISABLED!=='1') return {configured:false,reason:'Не подтверждено отключение автоматического создания видеокомнат'};
    const signal=new URL(env.LIVEKIT_URL),api=new URL(env.LIVEKIT_API_URL||env.LIVEKIT_URL.replace(/^ws/,'http'));
    const loopback=['localhost','127.0.0.1','[::1]'].includes(signal.hostname);
    if(!['wss:','ws:'].includes(signal.protocol)||(!loopback&&signal.protocol!=='wss:')||(production&&signal.protocol!=='wss:')) throw new Error();
    if(!['https:','http:'].includes(api.protocol)) throw new Error();
    for(const u of [signal,api]) if(u.username||u.password||u.search||u.hash||!/^[A-Za-z0-9.:[\]-]+$/.test(u.hostname)||!['','/'].includes(u.pathname)||u.hostname==='livekit.cloud'||u.hostname.endsWith('.livekit.cloud')) throw new Error();
    if(typeof env.LIVEKIT_API_KEY!=='string'||!/^[A-Za-z0-9_-]{3,128}$/.test(env.LIVEKIT_API_KEY)||typeof env.LIVEKIT_API_SECRET!=='string'||env.LIVEKIT_API_SECRET.length<32) throw new Error();
    return {configured:true,serverUrl:signal.origin,apiUrl:api.origin,key:env.LIVEKIT_API_KEY,secret:env.LIVEKIT_API_SECRET};
  } catch {return {configured:false,reason:'Некорректная конфигурация видеосервера школы'};}
}

/** Authentication and lesson state remain in SQLite, never participant metadata. */
export function createVideo(d) {
  const {db,one,all,run,ensure,textField,body,send,isAdmin,lessonById,refreshUser,audit,production}=d;
  const config=readVideoConfig(d.config??process.env,production);
  const client=config.configured?(d.client||new RoomServiceClient(config.apiUrl,config.key,config.secret,{requestTimeout:4,failover:false})):null;
  let timer=null,sweeping=false;
  const currentUser=req=>{const user=refreshUser(req);ensure(user,401,'Сессия завершена');return user;};
  function access(user,id,{join=false,moderate=false}={}) {
    const lesson=lessonById(user,id);
    if(join||moderate) {
      ensure(user.role!=='parent',403,'Родитель не входит в учебную видеокомнату');
      const teacher=user.role==='teacher'&&lesson.teacher_id===user.id;
      const student=user.role==='student'&&one('SELECT 1 FROM lesson_students WHERE lesson_id=? AND student_id=?',lesson.id,user.id);
      ensure(isAdmin(user)||teacher||(!moderate&&student),403,'Нет права участия в видеозанятии');
      if(student) ensure(participantAuthorized(user.id,lesson),403,'Нет действующего зачисления или участие отменено');
      ensure(lesson.status==='in_progress',409,'Видеокомната доступна только после начала и до завершения занятия');
    }
    return lesson;
  }
  function status(user,lesson) {
    const state=!config.configured?'not_configured':lesson.status==='in_progress'?'ready':lesson.status==='scheduled'?'waiting_for_teacher':'closed';
    let canJoin=false,reason=config.reason||'Нажмите «Подключиться» для входа в видеозанятие';
    if(config.configured) {
      if(user.role==='parent')reason='Родитель не входит в учебную видеокомнату';
      else if(state==='waiting_for_teacher')reason='Преподаватель ещё не начал занятие';
      else if(state==='closed')reason='Занятие завершено или отменено';
      else {try {access(user,lesson.id,{join:true});canJoin=true;}catch{reason='Нет права участия в этом видеозанятии';}}
    }
    return {configured:config.configured,state,canJoin,canModerate:canJoin&&(isAdmin(user)||(user.role==='teacher'&&lesson.teacher_id===user.id)),reason,recordingAvailable:false};
  }
  const currentVersion=id=>one('SELECT version FROM video_room_versions WHERE lesson_id=?',id)?.version||0;
  const currentRoom=id=>roomNameForLesson(id,currentVersion(id));
  function roomLesson(room) {
    try {
      const data=JSON.parse(room.metadata||'{}'),id=data.schoolLessonId,version=data.version??0;
      if(typeof id==='string'&&id.length<=100&&Number.isSafeInteger(version)&&version>=0&&roomNameForLesson(id,version)===room.name)return {id,version};
    }catch{}
    return null;
  }
  function rotateVersions(ids,expectedVersion=null) {
    return transaction(db,()=>{
      const rotated=[];
      for(const id of new Set(ids)) {
        if(!one("SELECT 1 FROM lessons WHERE id=? AND status='in_progress'",id))continue;
        const previous=currentVersion(id);
        if(expectedVersion!==null&&previous!==expectedVersion)continue;
        const version=one('INSERT INTO video_room_versions(lesson_id,version) VALUES(?,1) ON CONFLICT(lesson_id) DO UPDATE SET version=version+1 RETURNING version',id).version;
        rotated.push({id,version,oldRoom:roomNameForLesson(id,previous)});
      }
      return rotated;
    });
  }
  async function deleteName(name) {
    try{await client.deleteRoom(name);return {status:'closed'};}
    catch(error){if(error.code==='not_found'||error.status===404)return {status:'closed'};return {status:'pending',reason:'Закрытие видеокомнаты будет повторено'};}
  }
  async function closeLesson(id) {
    if(!client)return {status:'not_configured'};
    const names=new Set([currentRoom(id)]);let pending=false;
    try{for(const room of await client.listRooms()){if(room.name?.startsWith(VIDEO_ROOM_PREFIX)&&roomLesson(room)?.id===id)names.add(room.name);}}
    catch{pending=true;}
    for(const name of names)if((await deleteName(name)).status==='pending')pending=true;
    return pending?{status:'pending',reason:'Занятие сохранено; закрытие видеокомнаты будет повторено'}:{status:'closed'};
  }
  function participantAuthorized(identity,lesson) {
    const user=one('SELECT * FROM users WHERE id=? AND blocked=0',identity);
    if(!user)return false;
    if(user.role==='admin')return true;
    if(user.role==='teacher')return user.id===lesson.teacher_id;
    if(user.role!=='student')return false;
    if(!one("SELECT 1 FROM lesson_students ls JOIN enrollments e ON e.student_id=ls.student_id AND e.course_id=? WHERE ls.lesson_id=? AND ls.student_id=? AND e.status='active'",lesson.course_id,lesson.id,user.id))return false;
    return !!lesson.is_makeup||!one("SELECT 1 FROM cancellation_requests WHERE lesson_id=? AND student_id=? AND status='approved' AND timely=1",lesson.id,user.id);
  }
  async function enforceLesson(id,targetIdentity=null) {
    if(!client)return {status:'not_configured',removed:0};
    let lesson=one('SELECT * FROM lessons WHERE id=?',id);
    if(!lesson||lesson.status!=='in_progress')return closeLesson(id);
    if(typeof client.listParticipants!=='function')return {status:'enforced',removed:0};
    const version=currentVersion(id),room=roomNameForLesson(id,version);
    try {
      const participants=await client.listParticipants(room);
      lesson=one('SELECT * FROM lessons WHERE id=?',id);
      if(!lesson||lesson.status!=='in_progress')return closeLesson(id);
      if(currentVersion(id)!==version)return deleteName(room);
      const invalid=participants.filter(p=>(!targetIdentity||p.identity===targetIdentity)&&!participantAuthorized(p.identity,lesson));
      if(!invalid.length)return {status:'enforced',removed:0};
      // Self-hosted LiveKit does not revoke cached JWTs on RemoveParticipant.
      // Invalidate the whole room namespace before network I/O, then delete it.
      // Allowed participants rejoin under a new, server-authorized room token.
      const rotated=rotateVersions([id],version);
      if(!rotated.length)return {status:'enforced',removed:0};
      const result=await deleteName(room);
      return {status:result.status==='closed'?'enforced':'pending',removed:invalid.length,rotated:true};
    }catch(error){if(error.code==='not_found'||error.status===404)return {status:'enforced',removed:0};return {status:'pending',removed:0,reason:'Проверка доступа участников будет повторена'};}
  }
  async function reconcileLesson(id,{rotate=false}={}) {
    if(!one("SELECT 1 FROM lessons WHERE id=? AND status='in_progress'",id))return closeLesson(id);
    if(!rotate)return enforceLesson(id);
    const rotated=rotateVersions([id]);
    if(!client)return {status:'not_configured',rotated:rotated.length};
    let pending=false;for(const item of rotated)if((await deleteName(item.oldRoom)).status==='pending')pending=true;
    return {status:pending?'pending':'enforced',rotated:rotated.length};
  }
  async function reconcileUser(identity,courseId=null,{rotate=true}={}) {
    // This synchronous transaction runs before the first await. Revoke a room
    // generation even when the revoked participant is currently offline.
    const target=one('SELECT role FROM users WHERE id=?',identity);
    const relevant=all("SELECT l.id FROM lessons l WHERE l.status='in_progress' AND (? IS NULL OR l.course_id=?) AND (?='admin' OR l.teacher_id=? OR EXISTS(SELECT 1 FROM lesson_students ls WHERE ls.lesson_id=l.id AND ls.student_id=?))",courseId,courseId,target?.role||'',identity,identity).map(l=>l.id);
    const rotated=rotate?rotateVersions(relevant):[];
    if(!client)return {status:'not_configured',rotated:rotated.length};
    let pending=false;
    for(const item of rotated)if((await deleteName(item.oldRoom)).status==='pending')pending=true;
    try {
      for(const room of (await client.listRooms()).filter(r=>r.name?.startsWith(VIDEO_ROOM_PREFIX)).slice(0,100)) {
        const ref=roomLesson(room);if(!ref||!relevant.includes(ref.id))continue;
        if(ref.version!==currentVersion(ref.id)) {if((await deleteName(room.name)).status==='pending')pending=true;}
      }
    }catch{pending=true;}
    return {status:pending?'pending':'enforced',rotated:rotated.length};
  }
  async function sweepClosedRooms() {
    if(!client||sweeping)return {checked:0,closed:0,pending:0};
    sweeping=true;const result={checked:0,closed:0,pending:0};
    try {
      const rooms=await client.listRooms();
      for(const room of rooms.filter(r=>r.name?.startsWith(VIDEO_ROOM_PREFIX)).slice(0,100)) {
        result.checked++;
        const ref=roomLesson(room),live=ref&&one("SELECT 1 FROM lessons WHERE id=? AND status='in_progress'",ref.id);
        if(live&&ref.version===currentVersion(ref.id)) {
          const activeResult=await enforceLesson(ref.id);if(activeResult.status==='pending')result.pending++;if(activeResult.rotated)result.closed++;continue;
        }
        if((await deleteName(room.name)).status==='pending')result.pending++;else result.closed++;
      }
    }catch{result.pending++;}finally{sweeping=false;}
    return result;
  }
  function startSweep() {
    if(!client||timer)return;
    void sweepClosedRooms();
    timer=setInterval(()=>{void sweepClosedRooms();},30000);timer.unref();
  }
  function stopSweep(){if(timer)clearInterval(timer);timer=null;}
  async function route(req,res,user,path,method) {
    const match=path.match(/^\/api\/lessons\/([^/]+)\/video\/(status|token|mute)$/);if(!match)return false;
    const id=match[1],action=match[2];
    if(action==='status'&&method==='GET') {const lesson=access(user,id);send(res,200,status(user,lesson));return true;}
    if(action==='token'&&method==='POST') {
      access(user,id,{join:true});await body(req);
      let fresh=currentUser(req),lesson=access(fresh,id,{join:true});ensure(config.configured,503,config.reason||'Видеосервер школы не настроен');
      const version=currentVersion(id),roomName=roomNameForLesson(id,version);
      try{await client.createRoom({name:roomName,metadata:JSON.stringify({schoolLessonId:id,version}),emptyTimeout:120,departureTimeout:30,maxParticipants:9});}
      catch{ensure(false,503,'Видеосервер школы недоступен');}
      try {
        fresh=currentUser(req);lesson=access(fresh,id,{join:true});ensure(currentVersion(id)===version,409,'Видеокомната обновлена; подключитесь повторно');
        const at=new AccessToken(config.key,config.secret,{identity:fresh.id,name:fresh.name,ttl:VIDEO_TOKEN_TTL});
        at.addGrant({room:roomName,roomJoin:true,roomCreate:false,roomList:false,roomAdmin:false,roomRecord:false,ingressAdmin:false,canSubscribe:true,canPublish:true,canPublishData:true,canPublishSources:[TrackSource.CAMERA,TrackSource.MICROPHONE,TrackSource.SCREEN_SHARE,TrackSource.SCREEN_SHARE_AUDIO],canUpdateOwnMetadata:true});
        const token=await at.toJwt();
        fresh=currentUser(req);access(fresh,id,{join:true});ensure(currentVersion(id)===version,409,'Видеокомната обновлена; подключитесь повторно');
        const payload=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8'));
        audit(fresh,'video.token',id); // Never log the token or credentials.
        send(res,200,{token,serverUrl:config.serverUrl,roomName,identity:fresh.id,expiresAt:new Date(payload.exp*1000).toISOString(),expiresIn:VIDEO_TOKEN_TTL});return true;
      }catch(error) {
        if(!one("SELECT 1 FROM lessons WHERE id=? AND status='in_progress'",id)||currentVersion(id)!==version)await deleteName(roomName);
        throw error;
      }
    }
    if(action==='mute'&&method==='POST') {
      access(user,id,{moderate:true});const b=await body(req),studentId=textField(b.studentId,100),trackSid=textField(b.trackSid,120);
      ensure(b.muted===true,400,'Удалённое включение микрофона запрещено');
      ensure(config.configured,503,config.reason||'Видеосервер школы не настроен');
      const check=()=>{
        const actor=currentUser(req),lesson=access(actor,id,{moderate:true});
        ensure(one("SELECT 1 FROM lesson_students ls JOIN enrollments e ON e.student_id=ls.student_id AND e.course_id=? JOIN users u ON u.id=ls.student_id WHERE ls.lesson_id=? AND ls.student_id=? AND e.status='active' AND u.role='student' AND u.blocked=0",lesson.course_id,id,studentId),404,'Ученик не участвует в видеозанятии');
        return actor;
      };
      check();const version=currentVersion(id),room=currentRoom(id);let participant;
      try{participant=await client.getParticipant(room,studentId);}catch(error){ensure(false,error.code==='not_found'||error.status===404?409:503,'Участник видеозанятия недоступен');}
      check();ensure(currentVersion(id)===version,409,'Видеокомната обновлена; подключитесь повторно');
      const track=participant.tracks?.find(t=>t.sid===trackSid);
      ensure(track&&(track.source===TrackSource.MICROPHONE||track.source==='microphone'),400,'Можно отключить только опубликованный микрофон выбранного ученика');
      try{await client.mutePublishedTrack(room,studentId,trackSid,true);}catch{ensure(false,503,'Не удалось отключить микрофон участника');}
      const actor=check();ensure(currentVersion(id)===version,409,'Видеокомната обновлена; подключитесь повторно');audit(actor,'video.mute',id,{studentId,trackSid});send(res,200,{ok:true});return true;
    }
    return false;
  }
  return {route,closeLesson,enforceLesson,reconcileLesson,reconcileUser,sweepClosedRooms,startSweep,stopSweep,configured:config.configured,status,cspSources:config.configured?[config.serverUrl,config.serverUrl.replace(/^ws/,'http')]:[]};
}
