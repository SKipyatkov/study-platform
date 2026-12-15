import {createExams} from './exams.mjs';
import {createChat} from './chat.mjs';
import { createNotifications } from './notifications.mjs';
import { createModules } from './modules.mjs';
import { createRewards } from './rewards.mjs';
import { createServer } from 'node:http';
import { javascriptPreview } from './preview.mjs';
import { createSchool } from './school.mjs';
import { createCompletion } from './completion.mjs';
import { createWhiteboard } from './whiteboard.mjs';
import { createCollaboration } from './collaboration.mjs';
import { createVideo } from './video.mjs';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { openDatabase, seedDemo, checkPassword, hashPassword, transaction } from './db.mjs';

const uid = () => randomUUID();
const timestamp = () => new Date().toISOString();
const digest = (text) => createHash('sha256').update(text).digest('hex');
class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }
const fail = (status, message) => { throw new ApiError(status, message); };
const ensure = (condition, status = 400, message = 'Некорректные данные') => { if (!condition) fail(status, message); };
const textField = (value, max = 10000, min = 1) => { ensure(typeof value === 'string' && value.trim().length >= min && value.length <= max); return value.trim(); };
const money = (value) => { ensure(Number.isSafeInteger(value) && value > 0 && value <= 100_000_000_00, 400, 'Сумма должна быть положительным целым числом копеек'); return value; };
export function createApp(options = {}) {
  const nowMs = options.now || Date.now;
  const timestamp = () => new Date(nowMs()).toISOString();
  const db = options.db || openDatabase(options.dbPath || process.env.DB_PATH || 'data/platform.sqlite');
  const demo = options.demo ?? process.env.DEMO_MODE === '1';
  db.function('school_now',timestamp);
  if (demo) seedDemo(db,new Date(nowMs()),options.demoPassword);
  const production = options.production ?? process.env.NODE_ENV === 'production';
  const configuredOrigin = options.origin || process.env.APP_ORIGIN;
  const staticRoot = resolve(options.staticRoot || 'frontend/dist');
  const attempts = new Map();
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const publicUser = (user) => ({ id:user.id, login:user.login, name:user.name, role:user.role, timezone:user.timezone, blocked:!!user.blocked });
  const audit = (user, action, id, details = {}) => run('INSERT INTO audit VALUES(?,?,?,?,?,?)', uid(),user.id,action,id,JSON.stringify(details),timestamp());
  const isAdmin = (user) => user.role === 'admin';
  const requireAdmin = (user) => ensure(isAdmin(user),403,'Доступ только для администратора');
  function studentAccess(user, studentId) {
    if (isAdmin(user) || user.id === studentId) return true;
    if (user.role === 'parent') return !!one("SELECT 1 FROM users WHERE id=? AND role='student' AND family_id=? AND family_id IS NOT NULL",studentId,user.family_id);
    if (user.role === 'teacher') return !!one('SELECT 1 FROM enrollments WHERE student_id=? AND teacher_id=?',studentId,user.id);
    return false;
  }
  const students = (user) => all("SELECT * FROM users WHERE role='student'").filter(s => studentAccess(user,s.id));
  function enrollmentAccess(user, courseId) {
    if (isAdmin(user)) return true;
    return all('SELECT student_id FROM enrollments WHERE course_id=?',courseId).some(e => studentAccess(user,e.student_id));
  }
  function lessonAccess(user, lesson) {
    if (isAdmin(user) || (user.role === 'teacher' && lesson.teacher_id === user.id)) return true;
    if (user.role === 'teacher') return false;
    return all('SELECT student_id FROM lesson_students WHERE lesson_id=?',lesson.id).some(s => studentAccess(user,s.student_id));
  }
  function lessonById(user,id,write = false) {
    const lesson = one('SELECT * FROM lessons WHERE id=?',id);
    ensure(lesson && lessonAccess(user,lesson),404,'Занятие не найдено');
    if (write) ensure(isAdmin(user) || (user.role === 'teacher' && lesson.teacher_id === user.id),403,'Управлять занятием может назначенный преподаватель');
    return lesson;
  }
  const balance = (studentId,courseId) => one('SELECT COALESCE(SUM(lessons),0) AS n FROM ledger WHERE student_id=? AND course_id=?',studentId,courseId).n;
  function courseDTO(user,c) {
    const enrollments = all('SELECT e.*,u.name AS teacher_name FROM enrollments e JOIN users u ON u.id=e.teacher_id WHERE course_id=?',c.id).filter(e => studentAccess(user,e.student_id));
    const eligibleStudents = new Set(enrollments.map(e=>e.student_id));
    const completed = all("SELECT DISTINCT l.id,ls.student_id FROM lessons l JOIN lesson_students ls ON ls.lesson_id=l.id WHERE l.course_id=? AND l.status='completed'",c.id).filter(l=>isAdmin(user)||eligibleStudents.has(l.student_id));
    const completedCount = new Set(completed.map(l=>l.id)).size;
    const perStudent=enrollments.map(e=>{const count=new Set(completed.filter(l=>l.student_id===e.student_id).map(l=>l.id)).size;const completion=one('SELECT grade,completed_at FROM course_completions WHERE student_id=? AND course_id=?',e.student_id,c.id);return {studentId:e.student_id,status:e.status,completed:e.status==='completed',finalGrade:completion?.grade??null,completedAt:completion?.completed_at??null,completedLessons:count,progress:Math.round(count/c.total_lessons*100),balance:balance(e.student_id,c.id),teacherName:e.teacher_name,group:e.group_name};});
    return {id:c.id,perStudent,title:c.title,description:c.description,color:c.color,icon:c.icon,language:c.language,age:c.age,totalLessons:c.total_lessons,completedLessons:completedCount,progress:Math.round(completedCount/c.total_lessons*100),teacherName:enrollments[0]?.teacher_name || '',group:enrollments[0]?.group_name || '',balance:enrollments.length ? balance(enrollments[0].student_id,c.id) : 0};
  }
  function lessonDTO(user,l) {
    const participants = all('SELECT u.id,u.name FROM lesson_students ls JOIN users u ON u.id=ls.student_id WHERE ls.lesson_id=?',l.id).filter(s=>isAdmin(user)||user.role==='teacher'||studentAccess(user,s.id));
    const educational = isAdmin(user) || user.role === 'teacher' || Date.parse(l.starts_at) <= nowMs() || participants.some(p=>one("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='completed'",p.id,l.course_id));
    return {id:l.id,title:l.title,courseId:l.course_id,courseTitle:one('SELECT title FROM courses WHERE id=?',l.course_id).title,teacherId:l.teacher_id,teacherName:one('SELECT name FROM users WHERE id=?',l.teacher_id).name,startAt:l.starts_at,startsAt:l.starts_at,date:l.starts_at,duration:l.duration,status:l.status,format:l.format,isMakeup:!!l.is_makeup,entitlementId:l.entitlement_id,group:l.group_name,students:participants,attendance:all('SELECT student_id AS studentId,status FROM attendance WHERE lesson_id=?',l.id).filter(a=>isAdmin(user)||user.role==='teacher'||studentAccess(user,a.studentId)),content:educational ? l.content : null,materialsLocked:!educational,...((isAdmin(user)||user.role==='teacher') ? {teacherNotes:l.teacher_notes} : {})};
  }
  function assignmentById(user,id) {
    const a = one('SELECT a.*,t.course_id,t.lesson_id,t.title,t.description,t.version,t.max_attempts,t.hidden_tests,t.teacher_answer FROM assignments a JOIN assignment_templates t ON t.id=a.template_id WHERE a.id=?',id);
    ensure(a && studentAccess(user,a.student_id),404,'Задание не найдено');
    return a;
  }
  function submissionDTO(s) {
    const snapshot = JSON.parse(s.snapshot);
    const reviewHistory=all('SELECT r.*,u.name AS teacher_name FROM review_history r JOIN users u ON u.id=r.teacher_id WHERE submission_id=? ORDER BY r.rowid',s.id).map(r=>({id:r.id,grade:r.grade,comment:r.comment,outcome:r.outcome,teacherId:r.teacher_id,teacherName:r.teacher_name,createdAt:r.created_at,replacesReviewId:r.replaces_review_id,reason:r.reason}));
    const review=reviewHistory.at(-1),teamAttempt=one('SELECT snapshot FROM team_attempts WHERE submission_id=?',s.id);
    return {id:s.id,assignmentId:s.assignment_id,studentId:s.student_id,answer:s.answer,createdAt:s.created_at,snapshot:{title:snapshot.title,description:snapshot.description,version:snapshot.version},grade:review?.grade ?? null,comment:review?.comment || '',reviewedAt:review?.createdAt || null,reviewId:review?.id??null,outcome:review?.outcome??null,reviewHistory,...(teamAttempt?{teamSnapshot:JSON.parse(teamAttempt.snapshot)}:{})};
  }
  function assignmentDTO(user,a) {
    const team=teamForAssignment(a.id);
    if(team)a={...a,due_at:team.due_at,max_attempts:team.max_attempts,extra_attempts:team.extra_attempts,settings_revision:team.settings_revision};
    const submissions = (team?all('SELECT s.* FROM team_attempts t JOIN submissions s ON s.id=t.submission_id WHERE t.team_id=? ORDER BY t.attempt DESC',team.id):all('SELECT * FROM submissions WHERE assignment_id=? ORDER BY created_at DESC,rowid DESC',a.id)).map(row=>({...submissionDTO(row),assignmentId:a.id,studentId:a.student_id}));
    const last = submissions[0],remainingAttempts=Math.max(0,a.max_attempts+a.extra_attempts-submissions.length),overdue=Date.parse(a.due_at)<nowMs();
    const submissionClosedReason=team&&teamSubmissionClosedReason(team)|| (overdue?'Срок сдачи истёк':!remainingAttempts?'Попытки закончились':null);
    let canManage=false;try{if(team)teamManagement(user,team);else homeworkTeacher(user,a);canManage=true;}catch(e){if(!(e instanceof ApiError))throw e;}
    return {...(team?{team:teamDTO(team)}:{}),canManage,id:a.id,title:a.title,description:a.description,version:a.version,courseId:a.course_id,courseTitle:one('SELECT title FROM courses WHERE id=?',a.course_id).title,studentId:a.student_id,studentName:one('SELECT name FROM users WHERE id=?',a.student_id).name,dueAt:a.due_at,status:last?.outcome==='needs_revision'?'needs_revision':last?.grade?'reviewed':last?'submitted':'assigned',outcome:last?.outcome??null,overdue,attempts:submissions.length,maxAttempts:a.max_attempts+a.extra_attempts,baseMaxAttempts:a.max_attempts,extraAttempts:a.extra_attempts,remainingAttempts,settingsRevision:a.settings_revision,canSubmit:user.role==='student'&&a.student_id===user.id&&!submissionClosedReason,submissionClosedReason,grade:last?.grade??null,teacherComment:last?.comment||'',submissions};
  }
  function freshHomeworkUser(req) {const current=sessionUser(req);ensure(current,401,'Сессия истекла');return current;}
  function homeworkTeacher(user,a) {
    const e=one('SELECT teacher_id FROM enrollments WHERE student_id=? AND course_id=?',a.student_id,a.course_id);
    ensure(isAdmin(user)||(user.role==='teacher'&&e?.teacher_id===user.id),403,'Доступ только основному преподавателю');
  }
  const teamForAssignment=id=>one('SELECT t.* FROM team_assignments t JOIN team_assignment_members m ON m.team_id=t.id WHERE m.assignment_id=?',id);
  function teamDTO(team) {
    const p=one('SELECT title FROM projects WHERE id=?',team.project_id);
    return {id:team.id,projectId:team.project_id,projectTitle:p.title,members:all('SELECT student_id AS id,student_name AS name FROM team_assignment_members WHERE team_id=? ORDER BY student_id',team.id),expectedAttempt:one('SELECT count(*) n FROM team_attempts WHERE team_id=?',team.id).n+1,projectRevision:one('SELECT revision FROM project_documents WHERE project_id=?',team.project_id)?.revision??0};
  }
  function teamSubmissionClosedReason(team) {
    const bound=all('SELECT student_id FROM team_assignment_members WHERE team_id=? ORDER BY student_id',team.id);
    const active=all('SELECT student_id FROM project_members WHERE project_id=? AND active=1 ORDER BY student_id',team.project_id);
    if(JSON.stringify(bound)!==JSON.stringify(active))return 'Состав команды изменился. Новая сдача недоступна';
    for(const row of bound)if(!one("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND group_name=? AND teacher_id=? AND status IN ('active','completed')",row.student_id,team.course_id,team.group_name,team.teacher_id))return 'Состав учебной группы изменился. Новая сдача недоступна';
    return null;
  }
  function teamManagement(user,team) {
    const members=all('SELECT assignment_id FROM team_assignment_members WHERE team_id=?',team.id);
    ensure(isAdmin(user)||user.role==='teacher'&&team.teacher_id===user.id,403,'Управлять командным заданием может основной преподаватель');
    for(const m of members)homeworkTeacher(user,assignmentById(user,m.assignment_id));
  }
  function teamCandidate(user,a,projectId) {
    homeworkTeacher(user,a);
    const p=one('SELECT p.*,t.course_id,t.group_name FROM projects p JOIN project_teams t ON t.project_id=p.id WHERE p.id=?',projectId);
    ensure(p&&p.course_id===a.course_id,404,'Командный проект не найден');
    ensure(!one('SELECT 1 FROM team_assignments WHERE project_id=?',p.id),409,'Проект уже связан с заданием');
    const roster=all('SELECT m.student_id,u.name FROM project_members m JOIN users u ON u.id=m.student_id WHERE m.project_id=? AND m.active=1 ORDER BY m.student_id',p.id);
    ensure(roster.length>=2&&roster.length<=12&&roster.some(m=>m.student_id===a.student_id),409,'Задание должно принадлежать участнику команды');
    const assignments=[];let teacherId;
    for(const member of roster){
      const e=one("SELECT * FROM enrollments WHERE student_id=? AND course_id=? AND group_name=? AND status='active'",member.student_id,p.course_id,p.group_name);
      ensure(e&&(!teacherId||teacherId===e.teacher_id),409,'Нужна одна активная группа с одним основным преподавателем');teacherId=e.teacher_id;
      ensure(isAdmin(user)||teacherId===user.id,403,'Доступ только основному преподавателю команды');
      const assigned=one('SELECT * FROM assignments WHERE student_id=? AND template_id=?',member.student_id,a.template_id);
      ensure(assigned&&!teamForAssignment(assigned.id),409,'Каждому участнику необходимо отдельное ещё не связанное назначение этого задания');
      ensure(!one('SELECT 1 FROM submissions WHERE assignment_id=?',assigned.id),409,'Личные сдачи уже существуют; объединение запрещено');
      assignments.push({...assigned,name:member.name});
    }
    return {project:p,assignments,teacherId};
  }
  function conversationById(user,id) {
    const c = one('SELECT * FROM conversations WHERE id=?',id);
    ensure(c && (isAdmin(user)||one('SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=?',id,user.id)),404,'Чат не найден');
    return c;
  }
  const messageDTO = (m,user) => ({...chat.metadata(m,user),id:m.id,conversationId:m.conversation_id,authorId:m.author_id,senderId:m.author_id,authorName:one('SELECT name FROM users WHERE id=?',m.author_id).name,text:m.text,createdAt:m.created_at,
    replyTo:one(`SELECT p.id,p.text,u.name AS authorName FROM message_replies r JOIN messages p ON p.id=r.reply_to_id
      JOIN users u ON u.id=p.author_id WHERE r.message_id=? AND p.conversation_id=?`,m.id,m.conversation_id)??null,
    readBy:all(`SELECT u.name FROM conversation_members cm JOIN users u ON cm.user_id=u.id
      WHERE cm.conversation_id=? AND cm.user_id<>? AND cm.read_at>=? ORDER BY u.name`,m.conversation_id,m.author_id,m.created_at).map(r=>r.name)
  });
  function ledgerDTO(e) {
    return {id:e.id,studentId:e.student_id,studentName:one('SELECT name FROM users WHERE id=?',e.student_id).name,courseId:e.course_id,courseTitle:one('SELECT title FROM courses WHERE id=?',e.course_id).title,type:e.type,lessons:e.lessons,amount:e.amount,authorId:e.author_id,reason:e.reason,lessonId:e.lesson_id,reversesId:e.reverses_id,createdAt:e.created_at};
  }
  function idempotent(scope,key,payload,fn) {
    key = textField(key,160);
    const fingerprint = digest(JSON.stringify(payload));
    return transaction(db, () => {
      const existing = one('SELECT * FROM idempotency WHERE scope=? AND key=?',scope,key);
      if (existing) { ensure(existing.fingerprint === fingerprint,409,'Ключ повтора уже использован для других данных'); return JSON.parse(existing.response); }
      const result = fn();
      run('INSERT INTO idempotency VALUES(?,?,?,?)',scope,key,fingerprint,JSON.stringify(result));
      return result;
    });
  }
  async function body(req,limit=256*1024) {
    ensure((req.headers['content-type'] || '').split(';')[0] === 'application/json',415,'Ожидается application/json');
    const chunks=[]; let bytes=0;
    for await (const chunk of req) { bytes+=Buffer.byteLength(chunk); ensure(bytes<=limit,413,'Слишком большой запрос'); chunks.push(typeof chunk==='string'?Buffer.from(chunk):chunk); }
    if(req.schoolStudent) exams.ensureUnlocked(req.schoolStudent);
    const data=Buffer.concat(chunks).toString('utf8');
    try { const parsed = JSON.parse(data || '{}'); ensure(parsed && typeof parsed==='object' && !Array.isArray(parsed)); return parsed; }
    catch(e) { if (e instanceof ApiError) throw e; fail(400,'Некорректный JSON'); }
  }
  const send = (res,status,data,extra={}) => {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...extra});res.end(JSON.stringify(data));};
  function assignHomework(lesson,studentId) {
    const sourceId=lesson.is_makeup?one('SELECT source_lesson_id FROM makeups WHERE id=?',lesson.entitlement_id)?.source_lesson_id:lesson.id;
    for(const t of all('SELECT * FROM assignment_templates WHERE lesson_id=?',sourceId)) {
      const next=one("SELECT l.starts_at FROM lessons l JOIN lesson_students ls ON ls.lesson_id=l.id WHERE l.course_id=? AND ls.student_id=? AND l.starts_at>? AND l.group_name=? AND l.is_makeup=0 AND l.status<>'cancelled' ORDER BY l.starts_at LIMIT 1",lesson.course_id,studentId,lesson.starts_at,lesson.group_name);
      const due=next?.starts_at || new Date(nowMs()+7*86400000).toISOString();
      run('INSERT OR IGNORE INTO assignments(id,template_id,student_id,due_at) VALUES(?,?,?,?)',uid(),t.id,studentId,due);
    }
  }
  function sessionUser(req) {
    const token=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('mk_session='))?.slice(11);
    return token?one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.blocked=0',digest(token),nowMs()):null;
  }
  const notifications=createNotifications({db,one,all,run,ensure,body,send,sessionUser,nowMs,timestamp,uid});
  const rewards=createRewards({db,one,all,run,ensure,uid,nowMs,timestamp,audit,isAdmin,body,send,textField,sessionUser,idempotent});
  const modules=createModules({db,one,all,ensure,run,body,send,sessionUser,audit,timestamp,rewards});
  const whiteboard=createWhiteboard({db,one,all,run,ensure,body,send,refreshUser:sessionUser,timestamp,nowMs});
  const exams=createExams({db,one,all,run,ensure,textField,nowMs,timestamp,send,body,uid,demo,sessionUser,audit,onStart:id=>collaboration.disconnectStudent(id)});
  const collaboration=createCollaboration({examLocked:exams.activeId,db,one,all,run,ensure,refreshUser:sessionUser,timestamp,configuredOrigin,production});
  const video=createVideo({db,one,all,run,ensure,textField,body,send,isAdmin,lessonById,refreshUser:sessionUser,audit,production,config:options.videoConfig,client:options.videoClient});
  const chat=createChat({db,one,all,run,ensure,textField,isAdmin,requireAdmin,uid,nowMs,timestamp,audit,body,send,freshUser:freshHomeworkUser,conversationById,readOnly:(u,c)=>completion.readOnly(u,c)});
  const completion=createCompletion({rewards,db,one,all,run,ensure,textField,body,send,isAdmin,requireAdmin,studentAccess,audit,timestamp,demo,refreshUser:sessionUser,onComplete:video.reconcileUser});
  const school=createSchool({rewards,db,one,all,run,ensure,textField,body,send,isAdmin,requireAdmin,studentAccess,lessonAccess,lessonById,lessonDTO,audit,idempotent,nowMs,timestamp,assignHomework,afterLessonStateChange:video.reconcileLesson});
  async function handler(req,res) {
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Referrer-Policy','same-origin');
    res.setHeader('Permissions-Policy','camera=(self), microphone=(self), display-capture=(self)');
    const path = new URL(req.url,'http://localhost').pathname;
    const method = req.method;
    try {
      const origin = req.headers.origin;
      const expectedOrigin = configuredOrigin || `${production ? 'https' : 'http'}://${req.headers.host}`;
      const allowed = origin === expectedOrigin || (!production && !configuredOrigin && ['http://localhost:5173','http://127.0.0.1:5173'].includes(origin));
      if (origin && allowed) {res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Access-Control-Allow-Credentials','true');res.setHeader('Vary','Origin');}
      if (method==='OPTIONS') { ensure(allowed,403,'Недопустимый источник запроса'); res.writeHead(204,{'Access-Control-Allow-Methods':'GET,POST,PUT,PATCH,OPTIONS','Access-Control-Allow-Headers':'Content-Type,Idempotency-Key'}); return res.end(); }
      if (!['GET','HEAD'].includes(method)) ensure((!origin || allowed) && req.headers['sec-fetch-site'] !== 'cross-site',403,'Недопустимый источник запроса');
      if (path==='/api/health') return send(res,200,{status:'ok',database:'ok',demo});
      if (!path.startsWith('/api/')) {
        ensure(method==='GET'||method==='HEAD',405,'Метод не поддерживается');
        let file = resolve(staticRoot,`.${decodeURIComponent(path)}`);
        ensure(file===staticRoot || file.startsWith(staticRoot+sep),404,'Не найдено');
        try { if (!(await stat(file)).isFile()) file=resolve(staticRoot,'index.html'); } catch { file=resolve(staticRoot,'index.html'); }
        try {
          const data=await readFile(file);
          const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
          res.setHeader('Content-Security-Policy',`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${video.cspSources.join(' ')}; frame-src 'self'; media-src 'self' blob:; worker-src 'self' blob:`);
          res.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream','Cache-Control':extname(file)==='.html'?'no-cache':'public,max-age=3600'}); return res.end(method==='HEAD'?undefined:data);
        } catch { return send(res,404,{error:'Интерфейс ещё не собран. Выполните npm run build.'}); }
      }
      if (path==='/api/login' && method==='POST') {
        const b=await body(req),login=textField(b.login,80),password=textField(b.password,256);
        const address=req.socket.remoteAddress;
        const now=nowMs();
        for(const [key,value] of attempts) if(now-value.since>60000) attempts.delete(key);
        const rateKey=`${address}`;
        const rate=attempts.get(rateKey)||{count:0,since:now}; rate.count++; attempts.set(rateKey,rate);
        ensure(rate.count<=20,429,'Слишком много попыток входа. Повторите через минуту');
        const user=one('SELECT * FROM users WHERE login=?',login);
        const valid=checkPassword(password,user?.password_hash || 'dummy:00'.padEnd(134,'0'));
        ensure(user && valid && !user.blocked,401,'Неверный логин или пароль');
        const token=randomBytes(32).toString('hex');
        run('DELETE FROM sessions WHERE expires_at<=?',now);
        run('INSERT INTO sessions VALUES(?,?,?)',digest(token),user.id,now+8*3600000);
        return send(res,200,{user:publicUser(user)},{'Set-Cookie':`mk_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${production?'; Secure':''}`});
      }
      const rawCookie = (req.headers.cookie || '').split(';').map(v=>v.trim()).find(v=>v.startsWith('mk_session='))?.slice(11);
      const user = sessionUser(req);
      if (path==='/api/me' && method==='GET') return send(res,200,{user:user?publicUser(user):null,demo,activeExamId:exams.activeId(user)});
      ensure(user,401,'Войдите в аккаунт');
      if(path==='/api/logout' && method==='POST') {run('DELETE FROM sessions WHERE token_hash=?',digest(rawCookie));return send(res,200,{ok:true},{'Set-Cookie':`mk_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${production?'; Secure':''}`});}
      if(path==='/api/exams'||path.startsWith('/api/exams/'))return await exams.route(req,res,user,path,method);
      if(user.role==='student'){
        exams.ensureUnlocked(user);
        req.schoolStudent=user;
      }
      if(await notifications.route(req,res,user,path,method)) return;
      if(await modules(req,res,user,path,method)) return;
      if(await rewards.route(req,res,user,path,method)) return;
      if(await whiteboard.route(req,res,user,path,method)) return;
      if(await video.route(req,res,user,path,method)) return;
      if(await completion.route(req,res,user,path,method)) return;
      if(await school.route(req,res,user,path,method)) return;
      if(path==='/api/courses' && method==='GET') return send(res,200,{courses:all('SELECT * FROM courses').filter(c=>enrollmentAccess(user,c.id)).map(c=>courseDTO(user,c))});
      if(path==='/api/lessons' && method==='GET') return send(res,200,{lessons:all('SELECT * FROM lessons ORDER BY starts_at').filter(l=>lessonAccess(user,l)).map(l=>lessonDTO(user,l))});
      let match=path.match(/^\/api\/lessons\/([^/]+)$/);
      if(match && method==='GET') return send(res,200,{lesson:lessonDTO(user,lessonById(user,match[1]))});
      match=path.match(/^\/api\/lessons\/([^/]+)\/(start|complete)$/);
      if(match && method==='POST') {
        let lesson=lessonById(user,match[1],true);
        if(match[2]==='start') {
          ensure(['scheduled','in_progress'].includes(lesson.status),409,'Занятие завершено или отменено');
          if(lesson.status==='scheduled') transaction(db,()=>{run("UPDATE lessons SET status='in_progress',started_at=? WHERE id=?",timestamp(),lesson.id);audit(user,'lesson.start',lesson.id);});
          return send(res,200,{lesson:lessonDTO(user,lessonById(user,lesson.id))});
        }
        const b=await body(req);
        lesson=lessonById(user,match[1],true);
        school.validateAttendance(lesson,b.attendance);
        ensure(Array.isArray(b.attendance),400,'Заполните посещаемость всех учеников');
        const members=all('SELECT student_id FROM lesson_students WHERE lesson_id=?',lesson.id).map(s=>s.student_id).sort();
        const supplied=b.attendance.map(a=>a?.studentId).sort();
        ensure(JSON.stringify(members)===JSON.stringify(supplied) && b.attendance.every(a=>['present','absent'].includes(a.status)),400,'Заполните посещаемость всех учеников без повторов');
        if(lesson.status==='completed') {
          const previous=all('SELECT student_id AS studentId,status FROM attendance WHERE lesson_id=? ORDER BY student_id',lesson.id);
          ensure(JSON.stringify(previous)===JSON.stringify([...b.attendance].sort((a,b)=>a.studentId.localeCompare(b.studentId)).map(({studentId,status})=>({studentId,status}))),409,'Посещаемость завершённого урока отличается');
          const videoCleanup=await video.closeLesson(lesson.id);
          return send(res,200,{lesson:lessonDTO(user,lesson),alreadyCompleted:true,videoCleanup});
        }
        ensure(lesson.status==='in_progress',409,'Сначала начните занятие');
        transaction(db,()=>{
          const current=lessonById(user,lesson.id,true);
          if(current.status==='completed') {
            const previous=all('SELECT student_id AS studentId,status FROM attendance WHERE lesson_id=? ORDER BY student_id',lesson.id);
            ensure(JSON.stringify(previous)===JSON.stringify(school.validateAttendance(current,b.attendance)),409,'Посещаемость завершённого урока отличается');
            return;
          }
          ensure(current.status==='in_progress',409,'Занятие уже отменено');
          for(const a of b.attendance) {
            run('INSERT INTO attendance VALUES(?,?,?)',lesson.id,a.studentId,a.status);
            rewards.attendance(lesson.id,a.studentId,a.status==='present');
            if(school.shouldCharge(lesson,a.studentId)) run('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',uid(),a.studentId,lesson.course_id,'lesson',-1,0,user.id,a.status==='present'?'Проведённое занятие':'Неявка на занятие',lesson.id,null,`lesson:${lesson.id}:${a.studentId}`,timestamp());
            if(a.status==='present') assignHomework(lesson,a.studentId);
          }
          if(b.attendance.some(a=>a.status==='present')) run('INSERT INTO payroll(id,lesson_id,teacher_id,amount,event_key,created_at) VALUES(?,?,?,?,?,?)',uid(),lesson.id,lesson.teacher_id,one('SELECT amount FROM teacher_rates WHERE teacher_id=?',lesson.teacher_id)?.amount||0,`lesson:${lesson.id}`,timestamp());
          run("UPDATE lessons SET status='completed',completed_at=?,rate_snapshot=? WHERE id=?",timestamp(),one('SELECT amount FROM teacher_rates WHERE teacher_id=?',lesson.teacher_id)?.amount||0,lesson.id);
          if(lesson.is_makeup) run("UPDATE makeups SET status='completed' WHERE id=? AND lesson_id=?",lesson.entitlement_id,lesson.id);
          audit(user,'lesson.complete',lesson.id,{attendance:b.attendance});
        });
        const videoCleanup=await video.closeLesson(lesson.id);
        return send(res,200,{lesson:lessonDTO(user,lessonById(user,lesson.id)),videoCleanup});
      }
      if(path==='/api/courses' && method==='POST') {
        requireAdmin(user);const b=await body(req),id=b.id===undefined?uid():textField(b.id,80);
        ensure(!one('SELECT 1 FROM courses WHERE id=?',id),409,'Курс с таким ID уже существует');
        const title=textField(b.title,160),description=textField(b.description||'',10000,0),language=textField(b.language||'text',30),age=textField(b.age||'',80,0),color=b.color||'#6366f1',icon=textField(b.icon||'📘',12),total=b.totalLessons??32;
        ensure(/^#[0-9a-fA-F]{6}$/.test(color)&&Number.isInteger(total)&&total>=1&&total<=1000);
        transaction(db,()=>{run('INSERT INTO courses VALUES(?,?,?,?,?,?,?,?)',id,title,description,color,icon,language,age,total);audit(user,'course.create',id);});
        return send(res,201,{course:courseDTO(user,one('SELECT * FROM courses WHERE id=?',id))});
      }
      match=path.match(/^\/api\/courses\/([^/]+)$/);
      if(match && method==='PATCH') {
        requireAdmin(user);const c=one('SELECT * FROM courses WHERE id=?',match[1]);ensure(c,404,'Курс не найден');const b=await body(req);
        const title=b.title===undefined?c.title:textField(b.title,160),description=b.description===undefined?c.description:textField(b.description,10000,0),color=b.color??c.color,icon=b.icon===undefined?c.icon:textField(b.icon,12),language=b.language===undefined?c.language:textField(b.language,30),age=b.age===undefined?c.age:textField(b.age,80,0),total=b.totalLessons??c.total_lessons;
        ensure(/^#[0-9a-fA-F]{6}$/.test(color)&&Number.isInteger(total)&&total>=1&&total<=1000);
        transaction(db,()=>{run('UPDATE courses SET title=?,description=?,color=?,icon=?,language=?,age=?,total_lessons=? WHERE id=?',title,description,color,icon,language,age,total,c.id);audit(user,'course.update',c.id);});
        return send(res,200,{course:courseDTO(user,one('SELECT * FROM courses WHERE id=?',c.id))});
      }
      if(path==='/api/enrollments'&&method==='GET') {ensure(isAdmin(user)||user.role==='teacher',403,'Доступ только сотрудникам');return send(res,200,{enrollments:all('SELECT e.student_id AS studentId,u.name AS studentName,e.course_id AS courseId,c.title AS courseTitle,e.teacher_id AS teacherId,t.name AS teacherName,e.group_name AS groupName,e.status FROM enrollments e JOIN users u ON u.id=e.student_id JOIN users t ON t.id=e.teacher_id JOIN courses c ON c.id=e.course_id').filter(e=>isAdmin(user)||e.teacherId===user.id)});}
      if(path==='/api/enrollments'&&method==='POST') {
        requireAdmin(user);const b=await body(req),studentId=textField(b.studentId,100),courseId=textField(b.courseId,100),teacherId=textField(b.teacherId,100),group=textField(b.groupName,100);
        ensure(one("SELECT 1 FROM users WHERE id=? AND role='student' AND blocked=0",studentId)&&one("SELECT 1 FROM users WHERE id=? AND role='teacher' AND blocked=0",teacherId)&&one('SELECT 1 FROM courses WHERE id=?',courseId),400,'Проверьте ученика, преподавателя и курс');
        ensure(!one('SELECT 1 FROM enrollments WHERE student_id=? AND course_id=?',studentId,courseId),409,'Ученик уже зачислен на курс');
        transaction(db,()=>{run('INSERT INTO enrollments(student_id,course_id,teacher_id,group_name) VALUES(?,?,?,?)',studentId,courseId,teacherId,group);audit(user,'enrollment.create',`${studentId}:${courseId}`);});
        return send(res,201,{enrollment:{studentId,courseId,teacherId,groupName:group,status:'active'}});
      }
      if(path==='/api/lessons'&&method==='POST') {
        requireAdmin(user);const b=await body(req),courseId=textField(b.courseId,100),teacherId=textField(b.teacherId,100),title=textField(b.title,200),group=textField(b.groupName,100),start=b.startAt??b.startsAt;
        ensure(typeof start==='string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(start) && Number.isFinite(Date.parse(start)),400,'Время урока должно содержать часовой пояс');
        ensure(b.duration===undefined||b.duration===60,400,'Продолжительность урока — 60 минут');
        const startsAt=new Date(start).toISOString(),startMs=Date.parse(startsAt),endMs=startMs+3600000;
        ensure(Array.isArray(b.studentIds)&&b.studentIds.length>=1&&b.studentIds.length<=8&&b.studentIds.every(v=>typeof v==='string')&&new Set(b.studentIds).size===b.studentIds.length,400,'Укажите от 1 до 8 учеников без повторов');
        const studentIds=[...b.studentIds],format=b.format??'group';
        ensure(['individual','group'].includes(format)&&(format!=='individual'||studentIds.length===1),400,'Индивидуальный формат требует одного ученика');
        ensure(one('SELECT 1 FROM courses WHERE id=?',courseId)&&one("SELECT 1 FROM users WHERE id=? AND role='teacher' AND blocked=0",teacherId),400,'Курс или преподаватель не найден');
        for(const studentId of studentIds) ensure(one("SELECT 1 FROM enrollments e JOIN users u ON u.id=e.student_id WHERE e.student_id=? AND e.course_id=? AND e.status='active' AND u.blocked=0",studentId,courseId),400,'Все ученики должны быть зачислены на курс');
        const content=textField(b.content||'',100000,0),notes=textField(b.teacherNotes||'',100000,0),id=uid();
        transaction(db,()=>{
          for(const existing of all("SELECT * FROM lessons WHERE status<>'cancelled'")) {
            const otherStart=Date.parse(existing.starts_at),otherEnd=otherStart+existing.duration*60000;
            if(startMs<otherEnd&&endMs>otherStart) {
              const collision=existing.teacher_id===teacherId || all('SELECT student_id FROM lesson_students WHERE lesson_id=?',existing.id).some(s=>studentIds.includes(s.student_id));
              ensure(!collision,409,'У преподавателя или ученика уже есть занятие в это время');
            }
          }
          run('INSERT INTO lessons(id,course_id,teacher_id,title,starts_at,group_name,content,teacher_notes,format) VALUES(?,?,?,?,?,?,?,?,?)',id,courseId,teacherId,title,startsAt,group,content,notes,format);
          for(const studentId of studentIds) run('INSERT INTO lesson_students VALUES(?,?)',id,studentId);
          audit(user,'lesson.create',id,{studentIds,startsAt});
        });return send(res,201,{lesson:lessonDTO(user,lessonById(user,id))});
      }
      if(path==='/api/assignment-templates'&&method==='POST') {
        requireAdmin(user);const b=await body(req),courseId=textField(b.courseId,100),title=textField(b.title,200),description=textField(b.description,100000),maxAttempts=b.maxAttempts??3;
        ensure(one('SELECT 1 FROM courses WHERE id=?',courseId),400,'Курс не найден');ensure(Number.isInteger(maxAttempts)&&maxAttempts>=1&&maxAttempts<=100,400,'Попытки от 1 до 100');
        const lessonId=b.lessonId===undefined?null:textField(b.lessonId,100);
        if(lessonId) ensure(one('SELECT 1 FROM lessons WHERE id=? AND course_id=?',lessonId,courseId),400,'Урок не принадлежит курсу');
        const hidden=JSON.stringify(b.hiddenTests??[]);ensure(Array.isArray(b.hiddenTests??[])&&hidden.length<=100000);const answer=textField(b.teacherAnswer||'',100000,0),id=uid();
        transaction(db,()=>{run('INSERT INTO assignment_templates VALUES(?,?,?,?,?,?,?,?,?)',id,courseId,lessonId,title,description,1,hidden,answer,maxAttempts);audit(user,'template.create',id);});
        return send(res,201,{template:{id,courseId,lessonId,title,description,version:1,maxAttempts}});
      }
      match=path.match(/^\/api\/assignment-templates\/([^/]+)$/);
      if(match&&method==='PATCH') {
        requireAdmin(user);const template=one('SELECT * FROM assignment_templates WHERE id=?',match[1]);ensure(template,404,'Шаблон задания не найден');const b=await body(req);
        const title=b.title===undefined?template.title:textField(b.title,200),description=b.description===undefined?template.description:textField(b.description,100000),max=b.maxAttempts??template.max_attempts;
        const hidden=b.hiddenTests===undefined?template.hidden_tests:JSON.stringify(b.hiddenTests),answer=b.teacherAnswer===undefined?template.teacher_answer:textField(b.teacherAnswer,100000,0);
        ensure(Number.isInteger(max)&&max>=1&&max<=100&&(b.hiddenTests===undefined||Array.isArray(b.hiddenTests))&&hidden.length<=100000);
        transaction(db,()=>{run('UPDATE assignment_templates SET title=?,description=?,version=version+1,max_attempts=?,hidden_tests=?,teacher_answer=? WHERE id=?',title,description,max,hidden,answer,template.id);audit(user,'template.update',template.id,{previousVersion:template.version});});
        return send(res,200,{template:{id:template.id,title,description,version:template.version+1,maxAttempts:max}});
      }
      match=path.match(/^\/api\/assignments\/([^/]+)\/team-projects$/);
      if(match&&method==='GET') {
        const a=assignmentById(user,match[1]);homeworkTeacher(user,a);
        const projects=[];
        for(const row of all('SELECT project_id FROM project_teams WHERE course_id=?',a.course_id)){
          try{const c=teamCandidate(user,a,row.project_id);projects.push({id:c.project.id,title:c.project.title,memberNames:c.assignments.map(m=>m.name)});}catch(e){if(!(e instanceof ApiError))throw e;}
        }
        return send(res,200,{projects});
      }
      match=path.match(/^\/api\/projects\/([^/]+)\/homework$/);
      if(match&&method==='POST'){
        ensure(isAdmin(user)||user.role==='teacher',403,'Командное задание назначает преподаватель');
        const b=await body(req),current=freshHomeworkUser(req);let selected;
        transaction(db,()=>{
          const a=assignmentById(current,textField(b.assignmentId,100));selected=a.id;
          const existing=teamForAssignment(a.id);
          if(existing){ensure(existing.project_id===match[1],409,'Задание уже связано с другой командой');teamManagement(current,existing);return;}
          const c=teamCandidate(current,a,match[1]),id=uid();
          const due=c.assignments.map(m=>m.due_at).sort()[0],extra=Math.min(...c.assignments.map(m=>m.extra_attempts));
          run('INSERT INTO team_assignments VALUES(?,?,?,?,?,?,?,?,?,?,?)',id,c.project.id,a.template_id,c.teacherId,a.course_id,c.project.group_name,due,a.max_attempts,extra,0,timestamp());
          for(const member of c.assignments)run('INSERT INTO team_assignment_members VALUES(?,?,?,?)',id,member.id,member.student_id,member.name);
          audit(current,'team.homework.bind',id,{projectId:c.project.id,assignmentIds:c.assignments.map(m=>m.id)});
        });
        return send(res,200,{assignment:assignmentDTO(current,assignmentById(current,selected))});
      }
      match=path.match(/^\/api\/team-assignments\/([^/]+)\/submissions$/);
      if(match&&method==='POST'){
        const b=await body(req),current=freshHomeworkUser(req);let result;
        transaction(db,()=>{
          const team=one('SELECT * FROM team_assignments WHERE id=?',match[1]);
          const member=team&&one('SELECT * FROM team_assignment_members WHERE team_id=? AND student_id=?',team.id,current.id);
          ensure(current.role==='student'&&member,404,'Командное задание не найдено');
          const a=assignmentById(current,member.assignment_id),project=one('SELECT * FROM projects WHERE id=?',team.project_id);
          ensure(collaboration.access(current,project),403,'Доступ к проекту изменился');
          const closedReason=teamSubmissionClosedReason(team);ensure(!closedReason,409,closedReason);
          ensure(Number.isInteger(b.expectedAttempt)&&b.expectedAttempt>0&&Number.isInteger(b.expectedRevision)&&b.expectedRevision>=0,400,'Укажите номер попытки и версию проекта');
          const old=one('SELECT * FROM team_attempts WHERE team_id=? AND attempt=?',team.id,b.expectedAttempt);
          if(old){ensure(old.project_revision===b.expectedRevision,409,'Команда уже сдала другую версию этой попытки');result={submission:{...submissionDTO(one('SELECT * FROM submissions WHERE id=?',old.submission_id)),assignmentId:a.id,studentId:current.id}};return;}
          ensure(b.expectedAttempt===one('SELECT count(*) n FROM team_attempts WHERE team_id=?',team.id).n+1,409,'Число попыток изменилось. Обновите задание');
          ensure(Date.parse(team.due_at)>=nowMs(),409,'Срок сдачи истёк');
          ensure(b.expectedAttempt<=team.max_attempts+team.extra_attempts,409,'Попытки закончились');
          const revision=one('SELECT revision FROM project_documents WHERE project_id=?',project.id)?.revision??0;
          ensure(revision===b.expectedRevision,409,'Проект изменился. Дождитесь сохранения и обновите задание');
          const roster=all('SELECT student_id AS id,student_name AS name FROM team_assignment_members WHERE team_id=? ORDER BY student_id',team.id);
          const snapshot={projectId:project.id,projectTitle:project.title,revision,language:project.language,members:roster};
          const id=uid();
          run('INSERT INTO submissions VALUES(?,?,?,?,?,?,?)',id,a.id,current.id,project.code,JSON.stringify({title:a.title,description:a.description,version:a.version,hiddenTests:JSON.parse(a.hidden_tests),teacherAnswer:a.teacher_answer}),timestamp(),`team:${team.id}:${b.expectedAttempt}`);
          run('INSERT INTO team_attempts VALUES(?,?,?,?,?)',team.id,b.expectedAttempt,id,revision,JSON.stringify(snapshot));
          audit(current,'team.homework.submit',id,{teamId:team.id,attempt:b.expectedAttempt,revision,members:roster.map(m=>m.id)});
          result={submission:submissionDTO(one('SELECT * FROM submissions WHERE id=?',id))};
        });return send(res,200,result);
      }
      if(path==='/api/assignments' && method==='GET') return send(res,200,{assignments:all('SELECT id,student_id FROM assignments').filter(a=>studentAccess(user,a.student_id)).map(a=>assignmentDTO(user,assignmentById(user,a.id)))});
      match=path.match(/^\/api\/assignments\/([^/]+)$/);
      if(match && method==='GET') return send(res,200,{assignment:assignmentDTO(user,assignmentById(user,match[1]))});
      match=path.match(/^\/api\/assignments\/([^/]+)\/submissions$/);
      if(match && method==='POST') {
        const initial=assignmentById(user,match[1]);
        ensure(user.role==='student' && initial.student_id===user.id,403,'Сдать работу может только сам ученик');
        const b=await body(req),answer=textField(b.answer,100000),current=freshHomeworkUser(req);
        const a=assignmentById(current,match[1]);ensure(!teamForAssignment(a.id),409,'Используйте общую командную сдачу');ensure(current.role==='student'&&a.student_id===current.id,403,'Доступ изменился');
        const result=idempotent(`submit:${current.id}`,b.idempotencyKey || req.headers['idempotency-key'],{assignmentId:a.id,answer},()=>{
          ensure(Date.parse(a.due_at)>=nowMs(),409,'Срок сдачи истёк');
          ensure(one('SELECT count(*) AS n FROM submissions WHERE assignment_id=?',a.id).n<a.max_attempts+a.extra_attempts,409,'Попытки закончились');
          const id=uid();
          run('INSERT INTO submissions VALUES(?,?,?,?,?,?,?)',id,a.id,current.id,answer,JSON.stringify({title:a.title,description:a.description,version:a.version,hiddenTests:JSON.parse(a.hidden_tests),teacherAnswer:a.teacher_answer}),timestamp(),b.idempotencyKey || req.headers['idempotency-key']);
          audit(current,'assignment.submit',id,{assignmentId:a.id,version:a.version});
          return {submission:submissionDTO(one('SELECT * FROM submissions WHERE id=?',id))};
        });
        return send(res,200,result);
      }
      match=path.match(/^\/api\/assignments\/([^/]+)\/settings$/);
      if(match && method==='PATCH') {
        homeworkTeacher(user,assignmentById(user,match[1]));
        const b=await body(req),current=freshHomeworkUser(req);
        transaction(db,()=>{
          let a=assignmentById(current,match[1]);homeworkTeacher(current,a);
          const team=teamForAssignment(a.id);if(team){teamManagement(current,team);a={...a,due_at:team.due_at,extra_attempts:team.extra_attempts,settings_revision:team.settings_revision};}
          const due=b.dueAt??a.due_at,extra=b.extraAttempts??a.extra_attempts;
          ensure(typeof due==='string'&&Number.isFinite(Date.parse(due))&&Number.isInteger(extra)&&extra>=0&&extra<=100);
          if(b.expectedSettingsRevision!==undefined)ensure(Number.isInteger(b.expectedSettingsRevision)&&b.expectedSettingsRevision===a.settings_revision,409,'Настройки изменились. Обновите задание');
          run(team?'UPDATE team_assignments SET due_at=?,extra_attempts=?,settings_revision=settings_revision+1 WHERE id=?':'UPDATE assignments SET due_at=?,extra_attempts=?,settings_revision=settings_revision+1 WHERE id=?',new Date(due).toISOString(),extra,team?.id??a.id);
          audit(current,'assignment.settings',a.id,{before:{dueAt:a.due_at,extraAttempts:a.extra_attempts},dueAt:new Date(due).toISOString(),extraAttempts:extra});
        });
        return send(res,200,{assignment:assignmentDTO(current,assignmentById(current,match[1]))});
      }
      match=path.match(/^\/api\/submissions\/([^/]+)\/review$/);
      if(match && method==='POST') {
        const s=one('SELECT * FROM submissions WHERE id=?',match[1]);ensure(s,404,'Работа не найдена');
        homeworkTeacher(user,assignmentById(user,s.assignment_id));
        const b=await body(req),current=freshHomeworkUser(req);
        ensure(Number.isInteger(b.grade)&&b.grade>=2&&b.grade<=5,400,'Оценка от 2 до 5');
        const comment=textField(b.comment||'',10000,0),outcome=b.outcome??'accepted';ensure(['accepted','needs_revision'].includes(outcome),400,'Некорректный результат проверки');
        transaction(db,()=>{
          const reviewedAssignment=assignmentById(current,s.assignment_id);homeworkTeacher(current,reviewedAssignment);const team=teamForAssignment(reviewedAssignment.id);if(team)teamManagement(current,team);
          const old=one('SELECT * FROM review_history WHERE submission_id=? ORDER BY rowid DESC LIMIT 1',s.id);
          const same=old&&old.grade===b.grade&&old.comment===comment&&old.outcome===outcome;
          if(old&&same&&(!b.replacesReviewId||old.replaces_review_id===b.replacesReviewId&&old.reason===b.reason))return;
          let reason='';
          if(old){ensure(b.replacesReviewId===old.id,409,'Работа уже проверена. Для исправления обновите историю проверки');reason=textField(b.reason,1000);}
          else ensure(!b.replacesReviewId,409,'Предыдущая проверка не найдена');
          const id=uid(),at=timestamp();
          run('INSERT INTO review_history VALUES(?,?,?,?,?,?,?,?,?)',id,s.id,current.id,b.grade,comment,at,outcome,old?.id??null,reason);
          if(outcome==='accepted') rewards.accepted(s.id);
          if(!old)run('INSERT INTO reviews VALUES(?,?,?,?,?,?)',id,s.id,current.id,b.grade,comment,at);
          audit(current,old?'submission.review.correct':'submission.review',s.id,{reviewId:id,replacesReviewId:old?.id??null,grade:b.grade,outcome,reason});
        });
        return send(res,200,{submission:submissionDTO(s)});
      }
      if(await chat.route(req,res,user,path,method))return;
      if(path==='/api/conversations' && method==='GET') {
        const conversations=all('SELECT * FROM conversations').filter(c=>isAdmin(user)||one('SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=?',c.id,user.id)).map(c=>{
          const last=one('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',c.id);
          const member=one('SELECT read_at FROM conversation_members WHERE conversation_id=? AND user_id=?',c.id,user.id);
          return {id:c.id,title:c.title,type:c.type,courseId:c.course_id,archived:!!c.archived,mutedUntil:chat.mutedUntil(user.id),readOnly:completion.readOnly(user,c),lastMessage:last?messageDTO(last,user):null,unreadCount:one('SELECT count(*) AS n FROM messages WHERE conversation_id=? AND author_id<>? AND created_at>?',c.id,user.id,member?.read_at||'').n,members:all('SELECT u.id,u.name,u.role FROM conversation_members m JOIN users u ON u.id=m.user_id WHERE m.conversation_id=?',c.id).map(person=>isAdmin(user)?{...person,mutedUntil:chat.mutedUntil(person.id)}:person)};
        });return send(res,200,{conversations});
      }
      match=path.match(/^\/api\/conversations\/([^/]+)\/(messages|read)$/);
      if(match) {
        const c=conversationById(user,match[1]);
        if(match[2]==='read' && method==='POST') {
          const b=req.headers['content-type']?await body(req):{};
          const current=freshHomeworkUser(req);
          conversationById(current,c.id);
          const last=b.messageId===undefined
            ? one('SELECT created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',c.id)
            : one('SELECT created_at FROM messages WHERE conversation_id=? AND id=?',c.id,textField(b.messageId,100));
          ensure(last||b.messageId===undefined,404,'Сообщение не найдено');
          if(last)run("UPDATE conversation_members SET read_at=max(coalesce(read_at,''),?) WHERE conversation_id=? AND user_id=?",last.created_at,c.id,current.id);
          return send(res,200,{ok:true});
        }
        if(match[2]==='messages' && method==='GET') return send(res,200,{messages:all('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 500',c.id).reverse().map(m=>messageDTO(m,user))});
        if(match[2]==='messages' && method==='POST') {
          const b=await body(req,3*1024*1024),current=freshHomeworkUser(req);
          chat.writable(current,conversationById(current,c.id));
          const file=chat.validateFile(b.attachment),text=textField(b.text??'',10000,file?0:1);
          const replyToId=b.replyToId==null?null:textField(b.replyToId,100);
          const result=idempotent('chat:'+current.id,b.idempotencyKey??uid(),{conversationId:c.id,text,replyToId,file:file?{name:file.name,hash:digest(file.data)}:undefined},()=>{
            if(replyToId)ensure(one('SELECT 1 FROM messages WHERE id=? AND conversation_id=?',replyToId,c.id),404,'Сообщение не найдено');
            const id=uid();
            const last=one('SELECT max(created_at) AS at FROM messages WHERE conversation_id=?',c.id);
            const at=new Date(Math.max(nowMs(),last.at?Date.parse(last.at)+1:0)).toISOString();
            run('INSERT INTO messages VALUES(?,?,?,?,?)',id,c.id,current.id,text,at);
            if(replyToId)run('INSERT INTO message_replies(message_id,reply_to_id) VALUES(?,?)',id,replyToId);
            if(file)run('INSERT INTO chat_files VALUES(?,?,?,?)',id,file.name,file.type,file.data);
            return {message:{id}};
          });
          return send(res,201,{message:messageDTO(one('SELECT * FROM messages WHERE id=?',result.message.id),current)});
        }
      }
      if(path==='/api/ledger' && method==='GET') {
        ensure(user.role!=='student',403,'Финансовый журнал доступен родителю и сотрудникам');
        const entries=all('SELECT * FROM ledger ORDER BY created_at DESC,rowid DESC').filter(e=>studentAccess(user,e.student_id)).map(ledgerDTO);
        const balances=all('SELECT e.student_id,e.course_id,u.name,c.title FROM enrollments e JOIN users u ON u.id=e.student_id JOIN courses c ON c.id=e.course_id').filter(e=>studentAccess(user,e.student_id)).map(e=>({studentId:e.student_id,studentName:e.name,courseId:e.course_id,courseTitle:e.title,balance:balance(e.student_id,e.course_id)}));
        return send(res,200,{entries,balances});
      }
      if(path==='/api/payments' && method==='POST') {
        requireAdmin(user);const b=await body(req),amount=money(b.amount);
        textField(b.studentId,100);textField(b.courseId,100);
        ensure(Number.isInteger(b.lessons)&&b.lessons>0&&b.lessons<=1000,400,'Укажите от 1 до 1000 занятий');
        ensure(one('SELECT 1 FROM enrollments WHERE student_id=? AND course_id=?',b.studentId,b.courseId),400,'Нет зачисления на курс');
        const reason=textField(b.reason||'Оплата абонемента',1000);
        const result=idempotent('payments',b.idempotencyKey || req.headers['idempotency-key'],{studentId:b.studentId,courseId:b.courseId,amount,lessons:b.lessons,reason},()=>{
          const id=uid();run('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',id,b.studentId,b.courseId,'payment',b.lessons,amount,user.id,reason,null,null,`payment:${id}`,timestamp());audit(user,'finance.payment',id);return {entry:ledgerDTO(one('SELECT * FROM ledger WHERE id=?',id)),balance:balance(b.studentId,b.courseId)};
        });return send(res,200,result);
      }
      match=path.match(/^\/api\/ledger\/([^/]+)\/reverse$/);
      if(match && method==='POST') {
        requireAdmin(user);const b=await body(req),reason=textField(b.reason,1000);
        const original=one('SELECT * FROM ledger WHERE id=?',match[1]);ensure(original,404,'Операция не найдена');ensure(original.type!=='reversal' && original.type!=='lesson',409,'Для урока требуется коррекция посещаемости');
        const result=idempotent('reversal',b.idempotencyKey || req.headers['idempotency-key'],{entryId:original.id,reason},()=>{
          ensure(!one('SELECT 1 FROM ledger WHERE reverses_id=?',original.id),409,'Операция уже отменена');
          const id=uid();run('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',id,original.student_id,original.course_id,'reversal',-original.lessons,-original.amount,user.id,reason,original.lesson_id,original.id,`reversal:${original.id}`,timestamp());audit(user,'finance.reverse',id,{reason,originalId:original.id});return {entry:ledgerDTO(one('SELECT * FROM ledger WHERE id=?',id)),balance:balance(original.student_id,original.course_id)};
        });return send(res,200,result);
      }
      if(path==='/api/payroll' && method==='GET') {requireAdmin(user);return send(res,200,{entries:all('SELECT p.id,p.lesson_id AS lessonId,p.teacher_id AS teacherId,u.name AS teacherName,p.amount,p.created_at AS createdAt FROM payroll p JOIN users u ON u.id=p.teacher_id ORDER BY p.created_at DESC')});}
      if(path==='/api/users' && method==='GET') {requireAdmin(user);return send(res,200,{users:all('SELECT * FROM users ORDER BY role,name').map(u=>({...publicUser(u),familyId:u.family_id}))});}
      if(path==='/api/users' && method==='POST') {
        requireAdmin(user);const b=await body(req),login=textField(b.login,80),name=textField(b.name,160),password=textField(b.password,256);
        ensure(/^[a-zA-Z0-9_.-]{3,80}$/.test(login)&&password.length>=12&&['student','parent','teacher','admin'].includes(b.role),400,'Проверьте логин, роль и пароль (минимум 12 символов)');
        ensure(!one('SELECT 1 FROM users WHERE login=?',login),409,'Логин уже занят');
        const id=uid();transaction(db,()=>{run('INSERT INTO users(id,login,password_hash,name,role,family_id,created_at) VALUES(?,?,?,?,?,?,?)',id,login,hashPassword(password),name,b.role,b.familyId?textField(b.familyId,100):null,timestamp());audit(user,'user.create',id);});
        return send(res,201,{user:publicUser(one('SELECT * FROM users WHERE id=?',id))});
      }
      match=path.match(/^\/api\/users\/([^/]+)\/(password|block)$/);
      if(match && method==='POST') {
        requireAdmin(user);const target=one('SELECT * FROM users WHERE id=?',match[1]);ensure(target,404,'Пользователь не найден');const b=await body(req);let blockedChanged=false;
        if(match[2]==='password') {const password=textField(b.password,256);ensure(password.length>=12,400,'Пароль не короче 12 символов');transaction(db,()=>{run('UPDATE users SET password_hash=? WHERE id=?',hashPassword(password),target.id);run('DELETE FROM sessions WHERE user_id=?',target.id);audit(user,'user.password.reset',target.id);});}
        else {ensure(typeof b.blocked==='boolean'&&target.id!==user.id,400,'Нельзя заблокировать самого себя');transaction(db,()=>{blockedChanged=b.blocked&&!one('SELECT blocked FROM users WHERE id=?',target.id).blocked;run('UPDATE users SET blocked=? WHERE id=?',b.blocked?1:0,target.id);run('DELETE FROM sessions WHERE user_id=?',target.id);audit(user,'user.block',target.id,{blocked:b.blocked});});}
        const videoAccess=match[2]==='password'||(match[2]==='block'&&b.blocked)?await video.reconcileUser(target.id,null,{rotate:match[2]==='password'||blockedChanged}):undefined;
        return send(res,200,{ok:true,...(videoAccess?{videoAccess}:{})});
      }
      const projectAccess=(project)=>collaboration.access(user,project,new URL(req.url,'http://localhost').searchParams.get('lessonId'));
      const projectDTO=p=>collaboration.dto(user,p);
      if(path==='/api/projects' && method==='GET') return send(res,200,{projects:all('SELECT * FROM projects ORDER BY updated_at DESC').filter(projectAccess).map(projectDTO)});
      if(path==='/api/projects' && method==='POST') {
        ensure(user.role==='student'||user.role==='teacher'||isAdmin(user),403,'Родитель не создаёт учебные проекты');const b=await body(req),title=textField(b.title,160),language=textField(b.language,30),code=typeof b.code==='string'?b.code:'';ensure(code.length<=100000);const id=uid();transaction(db,()=>{run('INSERT INTO projects VALUES(?,?,?,?,?,?)',id,user.id,title,language,code,timestamp());if(b.memberIds!==undefined)collaboration.createTeam(user,{id},b);else collaboration.bindPersonal(user,{id},b);});return send(res,201,{project:projectDTO(one('SELECT * FROM projects WHERE id=?',id))});
      }
      match=path.match(/^\/api\/projects\/([^/]+)(?:\/(versions|restore|preview))?$/);
      if(match) {
        const p=one('SELECT * FROM projects WHERE id=?',match[1]);ensure(projectAccess(p),404,'Проект не найден');
        if(!match[2]&&method==='GET') return send(res,200,{project:projectDTO(p)});
        if(match[2]==='preview'&&method==='GET') {
          ensure(['html','javascript','web'].includes(p.language),400,'Предпросмотр доступен для HTML/CSS/JavaScript');
          const html=p.language==='javascript'?javascriptPreview(p.code):p.code;
          res.setHeader('X-Frame-Options','SAMEORIGIN');
          res.setHeader('Content-Security-Policy',"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});return res.end(html);
        }
        if(match[2]==='versions'&&method==='GET') return send(res,200,{versions:all('SELECT id,code,created_at AS createdAt FROM project_versions WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 100',p.id)});
        if((!match[2]&&method==='PUT')||(match[2]==='restore'&&method==='POST')) {
          ensure(!collaboration.readOnly(user,p),403,'Завершённый курс доступен только для чтения');const b=await body(req);let code=b.code;
          if(match[2]==='restore') {const v=one('SELECT code FROM project_versions WHERE id=? AND project_id=?',b.versionId,p.id);ensure(v,404,'Версия не найдена');code=v.code;}
          ensure(typeof code==='string'&&code.length<=100000);const title=b.title===undefined?p.title:textField(b.title,160),language=b.language===undefined?p.language:textField(b.language,30);
          ensure(projectAccess(one('SELECT * FROM projects WHERE id=?',p.id))&&!collaboration.readOnly(sessionUser(req),p),403,'Доступ изменился');if(collaboration.hasDocument(p))collaboration.replace(one('SELECT * FROM projects WHERE id=?',p.id),code,title,language,b.expectedRevision);else transaction(db,()=>{run('INSERT INTO project_versions VALUES(?,?,?,?)',uid(),p.id,p.code,timestamp());run('UPDATE projects SET title=?,language=?,code=?,updated_at=? WHERE id=?',title,language,code,timestamp(),p.id);});return send(res,200,{project:projectDTO(one('SELECT * FROM projects WHERE id=?',p.id))});
        }
      }
      if(path==='/api/integrations'&&method==='GET') return send(res,200,{demo,integrations:[{id:'video',name:'Видеосвязь',status:video.configured?'configured_unverified':'not_configured',message:video.configured?'Настроен самостоятельный видеосервер; сетевые и нагрузочные испытания выполняются отдельно':'Требуется самостоятельное размещение и настройка видеосервера'},{id:'runner',name:'Запуск Python / C / C++',status:process.env.RUNNER_URL?'configured_unverified':'not_configured',message:'Изолированный сервер выполнения; готовность подтверждается нагрузочными и защитными испытаниями'},{id:'collaboration',name:'Совместное редактирование',status:'available',message:'Совместный редактор с сохранением изменений на сервере'},{id:'ai',name:'Локальный ИИ',status:'disabled',message:'Отключён; обращения к внешним моделям отсутствуют'}]});
      if(path==='/api/code/run'&&method==='POST') {
        ensure(user.role==='student'||user.role==='teacher'||isAdmin(user),403,'Доступ к редактору ограничен');
        ensure(process.env.RUNNER_URL&&process.env.RUNNER_TOKEN,503,'Изолированный сервер выполнения не настроен');
        const b=await body(req);ensure(['python','c','cpp'].includes(b.language)&&typeof b.code==='string'&&b.code.length<=50000&&typeof (b.stdin??'')==='string'&&(b.stdin??'').length<=10000);
        let result;try{result=await fetch(`${process.env.RUNNER_URL.replace(/\/$/,'')}/run`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${process.env.RUNNER_TOKEN}`},body:JSON.stringify({language:b.language,code:b.code,stdin:b.stdin||''}),signal:AbortSignal.timeout(50000)});}catch{fail(503,'Сервер выполнения недоступен');}
        ensure(result.ok,503,'Сервер выполнения отклонил запрос');return send(res,200,await result.json());
      }
      if(path==='/api/dashboard'&&method==='GET') {
        const visibleLessons=all('SELECT * FROM lessons ORDER BY starts_at').filter(l=>lessonAccess(user,l));
        const visibleAssignments=all('SELECT id,student_id FROM assignments').filter(a=>studentAccess(user,a.student_id)).map(a=>assignmentDTO(user,assignmentById(user,a.id)));
        const courses=all('SELECT * FROM courses').filter(c=>enrollmentAccess(user,c.id)).map(c=>courseDTO(user,c));
        const upcomingLessons=visibleLessons.filter(l=>!['completed','cancelled'].includes(l.status)).slice(0,5).map(l=>lessonDTO(user,l));
        const completed=visibleLessons.filter(l=>l.status==='completed').length;
        const stats={courses:courses.length,activeCourses:courses.filter(c=>c.perStudent.some(e=>e.status==='active')).length,lessons:completed,completedLessons:completed,homework:visibleAssignments.filter(a=>a.status==='assigned').length,pendingAssignments:visibleAssignments.filter(a=>a.status==='assigned').length,students:students(user).length,balance:courses.reduce((s,c)=>s+c.balance,0)};
        return send(res,200,{stats,courses,upcomingLessons,assignments:visibleAssignments.slice(0,4),recentActivity:[],demo,features:{video:video.configured,recordings:false,collaboration:true,runner:!!process.env.RUNNER_URL,ai:false,rewards:true,shop:'coming_soon'}});
      }
      fail(404,'API-маршрут не найден');
    } catch(error) {
      if(error.status) return send(res,error.status,{error:error.message});
      console.error('Request failed',method,path,error.message);
      return send(res,500,{error:'Внутренняя ошибка сервера'});
    }
  }
  const server=createServer(handler);
  collaboration.attach(server);
  const originalClose=server.close.bind(server);server.close=(...args)=>{collaboration.close();return originalClose(...args);};
  server.on('listening',exams.startSweep);
  server.on('close',exams.stopSweep);
  server.on('listening',()=>video.startSweep());
  server.on('close',()=>video.stopSweep());
  return {db,handler,server,video,collaboration,whiteboard};
}
