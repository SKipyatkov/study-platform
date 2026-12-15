import { randomUUID } from 'node:crypto';
import { transaction } from './db.mjs';
const uid=()=>randomUUID();
export function createSchool(d) {
  const {db,one,all,run,ensure,textField,body,send,isAdmin,requireAdmin,studentAccess,lessonAccess,lessonById,lessonDTO,audit,idempotent,nowMs,timestamp}=d;
  const requiredStudent=(lessonId,studentId)=>ensure(one('SELECT 1 FROM lesson_students WHERE lesson_id=? AND student_id=?',lessonId,studentId),404,'Ученик не участвует в занятии');
  const requestDTO=r=>({id:r.id,lessonId:r.lesson_id,studentId:r.student_id,studentName:one('SELECT name FROM users WHERE id=?',r.student_id).name,submittedAt:r.submitted_at,originalStartAt:r.original_start_at,timely:!!r.timely,status:r.status,reason:r.reason,decisionReason:r.decision_reason,decidedAt:r.decided_at});
  const makeupDTO=m=>({id:m.id,studentId:m.student_id,studentName:one('SELECT name FROM users WHERE id=?',m.student_id).name,courseId:m.course_id,courseTitle:one('SELECT title FROM courses WHERE id=?',m.course_id).title,sourceLessonId:m.source_lesson_id,status:m.status, outcome:m.status==='completed'?(one('SELECT status FROM attendance WHERE lesson_id=? AND student_id=?',m.lesson_id,m.student_id)?.status==='absent'?'missed':'attended'):null,lessonId:m.lesson_id,createdAt:m.created_at});
  function approvedTimely(lessonId,studentId) {return !!one("SELECT 1 FROM cancellation_requests WHERE lesson_id=? AND student_id=? AND status='approved' AND timely=1",lessonId,studentId);}
  function shouldCharge(lesson,studentId) {return !!lesson.is_makeup||!approvedTimely(lesson.id,studentId);}
  function validateAttendance(lesson,attendance,checkCancellation=true) {
    const expected=all('SELECT student_id FROM lesson_students WHERE lesson_id=? ORDER BY student_id',lesson.id).map(s=>s.student_id);
    ensure(Array.isArray(attendance)&&attendance.every(a=>a&&typeof a.studentId==='string'&&['present','absent'].includes(a.status)),400,'Заполните посещаемость');
    ensure(JSON.stringify(expected)===JSON.stringify(attendance.map(a=>a.studentId).sort()),400,'Отметьте всех учеников без повторов');
    for(const a of attendance) if(checkCancellation&&!lesson.is_makeup && approvedTimely(lesson.id,a.studentId)) ensure(a.status==='absent',409,'У ученика одобрена своевременная отмена; отметка присутствия конфликтует с решением');
    return [...attendance].sort((a,b)=>a.studentId.localeCompare(b.studentId)).map(({studentId,status})=>({studentId,status}));
  }
  function activeDebit(lessonId,studentId) {
    return one("SELECT e.* FROM ledger e WHERE e.lesson_id=? AND e.student_id=? AND e.lessons<0 AND e.type<>'reversal' AND NOT EXISTS(SELECT 1 FROM ledger r WHERE r.reverses_id=e.id) ORDER BY e.created_at DESC,e.rowid DESC LIMIT 1",lessonId,studentId);
  }
  function reverseDebit(user,entry,reason,eventKey) {
    if(!entry) return;
    run('INSERT INTO ledger(id,student_id,course_id,type,lessons,amount,author_id,reason,lesson_id,reverses_id,event_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',uid(),entry.student_id,entry.course_id,'reversal',-entry.lessons,-entry.amount,user.id,reason,entry.lesson_id,entry.id,eventKey,timestamp());
  }
  function assertConflictFree({id,teacherId,studentIds,startAt}) {
    const start=Date.parse(startAt),end=start+3600000;
    for(const other of all("SELECT * FROM lessons WHERE status<>'cancelled'")) {
      if(other.id===id) continue;
      const os=Date.parse(other.starts_at),oe=os+other.duration*60000;
      if(start<oe&&end>os) ensure(other.teacher_id!==teacherId&&!all('SELECT student_id FROM lesson_students WHERE lesson_id=?',other.id).some(s=>studentIds.includes(s.student_id)),409,'У преподавателя или ученика уже есть занятие в это время');
    }
  }
  function parseStart(value) {
    ensure(typeof value==='string'&&/(?:Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value)),400,'Время урока должно содержать часовой пояс');
    return new Date(value).toISOString();
  }
  function updateDeadlines(lesson) {
    for(const {student_id:studentId} of all('SELECT student_id FROM lesson_students WHERE lesson_id=?',lesson.id)) {
      const assignments=all(`SELECT a.id,t.lesson_id FROM assignments a JOIN assignment_templates t ON t.id=a.template_id WHERE a.student_id=? AND t.course_id=? AND t.lesson_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM submissions s WHERE s.assignment_id=a.id) AND NOT EXISTS(SELECT 1 FROM team_assignment_members tm WHERE tm.assignment_id=a.id)`,studentId,lesson.course_id);
      for(const a of assignments) {
        const source=one('SELECT * FROM lessons WHERE id=?',a.lesson_id);
        const makeup=one("SELECT l.* FROM makeups m JOIN lessons l ON l.id=m.lesson_id JOIN attendance at ON at.lesson_id=l.id AND at.student_id=m.student_id WHERE m.source_lesson_id=? AND m.student_id=? AND m.status='completed' AND at.status='present'",source.id,studentId);
        const anchor=makeup||source;
        const next=one("SELECT l.starts_at FROM lessons l JOIN lesson_students ls ON ls.lesson_id=l.id WHERE l.course_id=? AND l.group_name=? AND ls.student_id=? AND l.id<>? AND l.starts_at>? AND l.status<>'cancelled' AND l.is_makeup=0 ORDER BY l.starts_at LIMIT 1",source.course_id,source.group_name,studentId,source.id,anchor.starts_at);
        const due=next?.starts_at||new Date(Date.parse(anchor.completed_at||anchor.starts_at)+7*86400000).toISOString();
        run('UPDATE assignments SET due_at=?,settings_revision=settings_revision+1 WHERE id=?',due,a.id);
      }
    }
  }
  async function route(req,res,user,path,method) {
    let match;
    if(path==='/api/students'&&method==='GET') {send(res,200,{students:all("SELECT id,name FROM users WHERE role='student'").filter(s=>studentAccess(user,s.id))});return true;}
    if(path==='/api/cancellation-requests'&&method==='GET') {send(res,200,{requests:all('SELECT * FROM cancellation_requests ORDER BY submitted_at DESC').filter(r=>studentAccess(user,r.student_id)).map(requestDTO)});return true;}
    match=path.match(/^\/api\/lessons\/([^/]+)\/cancellation-requests$/);
    if(match&&method==='POST') {
      const lesson=lessonById(user,match[1]);ensure(user.role==='student'||user.role==='parent',403,'Запрос подаёт ученик или родитель');const b=await body(req),studentId=textField(b.studentId,100),reason=textField(b.reason,2000);
      ensure(studentAccess(user,studentId),404,'Ученик не найден');requiredStudent(lesson.id,studentId);
      // A retry returns the original submittedAt even if the original lesson ended.
      const previous=one('SELECT * FROM cancellation_requests WHERE lesson_id=? AND student_id=?',lesson.id,studentId);
      if(previous) {send(res,200,{request:requestDTO(previous)});return true;}
      ensure(lesson.status==='scheduled'&&nowMs()<Date.parse(lesson.starts_at),409,'Новый запрос после начала занятия недоступен');
      const id=uid(),submittedAt=timestamp(),timely=Date.parse(lesson.starts_at)-Date.parse(submittedAt)>=24*3600000;
      transaction(db,()=>{const current=lessonById(user,lesson.id);ensure(current.status==='scheduled'&&nowMs()<Date.parse(current.starts_at),409,'Новый запрос после начала занятия недоступен');ensure(!one('SELECT 1 FROM cancellation_requests WHERE lesson_id=? AND student_id=?',lesson.id,studentId),409,'Запрос уже создан');run('INSERT INTO cancellation_requests(id,lesson_id,student_id,submitted_by,submitted_at,original_start_at,timely,reason) VALUES(?,?,?,?,?,?,?,?)',id,lesson.id,studentId,user.id,submittedAt,lesson.starts_at,timely?1:0,reason);audit(user,'cancellation.request',id,{lessonId:lesson.id,studentId,timely});});
      send(res,201,{request:requestDTO(one('SELECT * FROM cancellation_requests WHERE id=?',id))});return true;
    }
    match=path.match(/^\/api\/cancellation-requests\/([^/]+)\/decision$/);
    if(match&&method==='POST') {
      requireAdmin(user);const r=one('SELECT * FROM cancellation_requests WHERE id=?',match[1]);ensure(r,404,'Запрос не найден');const b=await body(req),reason=textField(b.reason,2000);ensure(['approved','rejected'].includes(b.decision));
      if(r.status!=='pending') {ensure(r.status===b.decision&&r.decision_reason===reason,409,'По запросу уже принято другое решение');send(res,200,{request:requestDTO(r)});return true;}
      const lesson=lessonById(user,r.lesson_id);
      transaction(db,()=>{
        ensure(one('SELECT status FROM cancellation_requests WHERE id=?',r.id).status==='pending',409,'По запросу уже принято решение');
        if(b.decision==='approved'&&r.timely&&!lesson.is_makeup) {
          const attendance=one('SELECT status FROM attendance WHERE lesson_id=? AND student_id=?',lesson.id,r.student_id);
          ensure(attendance?.status!=='present',409,'Ученик отмечен присутствовавшим; сначала исправьте посещаемость');
          if(lesson.status==='completed') reverseDebit(user,activeDebit(lesson.id,r.student_id),reason,`cancellation:${r.id}:reversal`);
          if(lesson.format==='individual'&&lesson.status!=='completed'&&lesson.status!=='cancelled') {run("UPDATE lessons SET status='cancelled' WHERE id=?",lesson.id);updateDeadlines(lesson);}
          if(lesson.format==='group'&&lesson.status!=='cancelled') run("INSERT OR IGNORE INTO makeups(id,source_lesson_id,student_id,course_id,request_id,status,created_at) VALUES(?,?,?,?,?,'available',?)",uid(),lesson.id,r.student_id,lesson.course_id,r.id,timestamp());
        }
        run('UPDATE cancellation_requests SET status=?,decision_reason=?,decided_by=?,decided_at=? WHERE id=?',b.decision,reason,user.id,timestamp(),r.id);
        audit(user,'cancellation.decision',r.id,{decision:b.decision,reason});
      });
      const videoAccess=b.decision==='approved'&&d.afterLessonStateChange?await d.afterLessonStateChange(lesson.id,{rotate:!!r.timely&&!lesson.is_makeup}):undefined;
      send(res,200,{request:requestDTO(one('SELECT * FROM cancellation_requests WHERE id=?',r.id)),...(videoAccess?{videoAccess}:{})});return true;
    }
    match=path.match(/^\/api\/lessons\/([^/]+)\/school-cancel$/);
    if(match&&method==='POST') {
      requireAdmin(user);const lesson=lessonById(user,match[1]);const b=await body(req),reason=textField(b.reason,2000);
      if(lesson.status==='cancelled') {send(res,200,{lesson:lessonDTO(user,lesson)});return true;}
      ensure(lesson.status==='scheduled',409,'Школьная отмена начатого или завершённого урока недоступна');
      transaction(db,()=>{
        ensure(lessonById(user,lesson.id).status==='scheduled',409,'Урок уже начат или завершён');
        run("UPDATE lessons SET status='cancelled' WHERE id=?",lesson.id);
        if(lesson.is_makeup) run("UPDATE makeups SET status='available',lesson_id=NULL WHERE id=? AND lesson_id=? AND status='scheduled'",lesson.entitlement_id,lesson.id);
        updateDeadlines(lesson);audit(user,'lesson.school_cancel',lesson.id,{reason});
      });
      const videoCleanup=d.afterLessonStateChange?await d.afterLessonStateChange(lesson.id):undefined;
      send(res,200,{lesson:lessonDTO(user,lessonById(user,lesson.id)),...(videoCleanup?{videoCleanup}:{})});return true;
    }
    if(path==='/api/makeups'&&method==='GET') {send(res,200,{makeups:all('SELECT * FROM makeups ORDER BY created_at DESC').filter(m=>studentAccess(user,m.student_id)).map(makeupDTO)});return true;}
    match=path.match(/^\/api\/makeups\/([^/]+)\/schedule$/);
    if(match&&method==='POST') {
      requireAdmin(user);const m=one('SELECT * FROM makeups WHERE id=?',match[1]);ensure(m,404,'Отработка не найдена');const b=await body(req),teacherId=textField(b.teacherId,100),startAt=parseStart(b.startAt);
      const source=one('SELECT * FROM lessons WHERE id=?',m.source_lesson_id),title=textField(b.title||`Отработка: ${source.title}`,200);
      ensure(one("SELECT 1 FROM users u JOIN enrollments e ON e.teacher_id=u.id WHERE u.id=? AND u.role='teacher' AND u.blocked=0 AND e.course_id=?",teacherId,m.course_id),400,'Выберите преподавателя этого курса');
      if(m.status==='scheduled') {const existing=one('SELECT * FROM lessons WHERE id=?',m.lesson_id);ensure(existing.teacher_id===teacherId&&existing.starts_at===startAt&&existing.title===title,409,'Отработка уже назначена');send(res,200,{makeup:makeupDTO(m),lesson:lessonDTO(user,existing)});return true;}
      ensure(m.status==='available',409,'Отработка уже проведена');ensure(startAt>timestamp(),400,'Выберите будущее время отработки');
      const id=uid();transaction(db,()=>{
        ensure(one('SELECT status FROM makeups WHERE id=?',m.id).status==='available',409,'Отработка уже назначена или проведена');
        assertConflictFree({teacherId,studentIds:[m.student_id],startAt});
        run("INSERT INTO lessons(id,course_id,teacher_id,title,starts_at,group_name,content,teacher_notes,format,is_makeup,entitlement_id) VALUES(?,?,?,?,?,?,?,?, 'individual',1,?)",id,m.course_id,teacherId,title,startAt,source.group_name,source.content,source.teacher_notes,m.id);
        run('INSERT INTO lesson_students VALUES(?,?)',id,m.student_id);
        run("UPDATE makeups SET status='scheduled',lesson_id=? WHERE id=?",id,m.id);audit(user,'makeup.schedule',m.id,{lessonId:id,teacherId,startAt});
      });send(res,201,{makeup:makeupDTO(one('SELECT * FROM makeups WHERE id=?',m.id)),lesson:lessonDTO(user,lessonById(user,id))});return true;
    }
    match=path.match(/^\/api\/lessons\/([^/]+)\/reschedule$/);
    if(match&&method==='POST') {
      requireAdmin(user);const lesson=lessonById(user,match[1]);const b=await body(req),startAt=parseStart(b.startAt),reason=textField(b.reason,2000);
      ensure(lesson.status==='scheduled',409,'Перенести можно только не начатое занятие');ensure(startAt>timestamp(),400,'Выберите будущее время');
      transaction(db,()=>{
        ensure(lessonById(user,lesson.id).status==='scheduled',409,'Урок уже начат или завершён');
        assertConflictFree({id:lesson.id,teacherId:lesson.teacher_id,studentIds:all('SELECT student_id FROM lesson_students WHERE lesson_id=?',lesson.id).map(s=>s.student_id),startAt});
        run('UPDATE lessons SET starts_at=? WHERE id=?',startAt,lesson.id);updateDeadlines({...lesson,starts_at:startAt});audit(user,'lesson.reschedule',lesson.id,{reason,previousStartAt:lesson.starts_at,startAt});
      });send(res,200,{lesson:lessonDTO(user,lessonById(user,lesson.id))});return true;
    }
    if(path==='/api/journal'&&method==='GET') {
      const rows=[];
      for(const l of all('SELECT * FROM lessons ORDER BY starts_at DESC')) {
        if(!lessonAccess(user,l))continue;
        for(const s of all('SELECT u.id,u.name FROM lesson_students ls JOIN users u ON u.id=ls.student_id WHERE ls.lesson_id=?',l.id)) {
          if(!isAdmin(user)&&user.role!=='teacher'&&!studentAccess(user,s.id))continue;
          const j=one('SELECT * FROM lesson_journal WHERE lesson_id=? AND student_id=?',l.id,s.id);
          rows.push({lessonId:l.id,studentId:s.id,studentName:s.name,courseId:l.course_id,courseTitle:one('SELECT title FROM courses WHERE id=?',l.course_id).title,title:l.title,startAt:l.starts_at,status:l.status,attendance:one('SELECT status FROM attendance WHERE lesson_id=? AND student_id=?',l.id,s.id)?.status||null,grade:j?.grade??null,comment:j?.comment||'',...((isAdmin(user)||user.role==='teacher')?{privateNote:j?.private_note||''}:{})});
        }
      }send(res,200,{rows});return true;
    }
    match=path.match(/^\/api\/lessons\/([^/]+)\/journal\/([^/]+)$/);
    if(match&&method==='PUT') {
      const lesson=lessonById(user,match[1],true),studentId=match[2];requiredStudent(lesson.id,studentId);const b=await body(req);
      ensure(b.attendance===undefined,400,'Посещаемость меняет администратор отдельной коррекцией');
      const previous=one('SELECT * FROM lesson_journal WHERE lesson_id=? AND student_id=?',lesson.id,studentId),grade=b.grade===undefined?(previous?.grade??null):b.grade;
      ensure(grade===null||(Number.isInteger(grade)&&grade>=2&&grade<=5),400,'Оценка от 2 до 5');const comment=b.comment===undefined?(previous?.comment||''):textField(b.comment,10000,0),note=b.privateNote===undefined?(previous?.private_note||''):textField(b.privateNote,10000,0);
      transaction(db,()=>{run('INSERT INTO lesson_journal VALUES(?,?,?,?,?,?,?) ON CONFLICT(lesson_id,student_id) DO UPDATE SET grade=excluded.grade,comment=excluded.comment,private_note=excluded.private_note,author_id=excluded.author_id,updated_at=excluded.updated_at',lesson.id,studentId,grade,comment,note,user.id,timestamp());audit(user,'journal.update',`${lesson.id}:${studentId}`,{grade});});send(res,200,{ok:true});return true;
    }
    match=path.match(/^\/api\/lessons\/([^/]+)\/attendance-corrections$/);
    if(match&&method==='POST') {
      requireAdmin(user);const lesson=lessonById(user,match[1]),b=await body(req),reason=textField(b.reason,2000),attendance=validateAttendance(lesson,b.attendance,false);
      ensure(lesson.status==='completed',409,'Коррекция доступна только после завершения');
      const result=idempotent(`attendance:${lesson.id}`,b.idempotencyKey||req.headers['idempotency-key'],{attendance,reason},()=>{
        validateAttendance(lesson,attendance);
        const before=all('SELECT student_id AS studentId,status FROM attendance WHERE lesson_id=? ORDER BY student_id',lesson.id),id=uid();
        ensure(JSON.stringify(before)!==JSON.stringify(attendance),409,'Посещаемость не изменилась');
        for(const a of attendance) {
          const old=before.find(v=>v.studentId===a.studentId);if(old.status===a.status)continue;
          const debit=activeDebit(lesson.id,a.studentId);reverseDebit(user,debit,reason,`correction:${id}:reverse:${a.studentId}`);
          if(shouldCharge(lesson,a.studentId))run('INSERT INTO ledger(id,student_id,course_id,type,lessons,amount,author_id,reason,lesson_id,event_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',uid(),a.studentId,lesson.course_id,'lesson',-1,0,user.id,reason,lesson.id,`correction:${id}:charge:${a.studentId}`,timestamp());
          run('UPDATE attendance SET status=? WHERE lesson_id=? AND student_id=?',a.status,lesson.id,a.studentId);
          d.rewards.attendance(lesson.id,a.studentId,a.status==='present');
          if(a.status==='present') d.assignHomework(lesson,a.studentId);
        }
        const oldPayroll=one('SELECT p.* FROM payroll p WHERE p.lesson_id=? AND p.amount>=0 AND p.reverses_id IS NULL AND NOT EXISTS(SELECT 1 FROM payroll r WHERE r.reverses_id=p.id) ORDER BY p.rowid DESC LIMIT 1',lesson.id);
        if(oldPayroll) run('INSERT INTO payroll(id,lesson_id,teacher_id,amount,event_key,created_at,reverses_id) VALUES(?,?,?,?,?,?,?)',uid(),lesson.id,lesson.teacher_id,-oldPayroll.amount,`correction:${id}:payroll-reverse`,timestamp(),oldPayroll.id);
        if(attendance.some(a=>a.status==='present')) run('INSERT INTO payroll(id,lesson_id,teacher_id,amount,event_key,created_at) VALUES(?,?,?,?,?,?)',uid(),lesson.id,lesson.teacher_id,lesson.rate_snapshot??oldPayroll?.amount??one('SELECT amount FROM teacher_rates WHERE teacher_id=?',lesson.teacher_id)?.amount??0,`correction:${id}:payroll`,timestamp());
        run('INSERT INTO attendance_corrections VALUES(?,?,?,?,?,?,?)',id,lesson.id,user.id,reason,JSON.stringify(before),JSON.stringify(attendance),timestamp());audit(user,'attendance.correct',lesson.id,{correctionId:id,reason,before,attendance});
        return {lesson:lessonDTO(user,lessonById(user,lesson.id)),correctionId:id};
      });send(res,200,result);return true;
    }
    return false;
  }
  return {route,shouldCharge,validateAttendance,assertConflictFree,updateDeadlines};
}
