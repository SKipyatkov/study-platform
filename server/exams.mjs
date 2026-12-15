import {createHash} from 'node:crypto';
import {transaction} from './db.mjs';

const encode=JSON.stringify, parse=JSON.parse;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const sum=(values,key)=>values.reduce((total,x)=>total+x[key],0);
const iso=ms=>new Date(ms).toISOString();
const seedQuestions=[
  {id:'short',type:'short',points:1,prompt:'Запишите число 1011 из двоичной системы в десятичной системе.',answer:'11',explanation:'Сложите 8, 2 и 1.'},
  {id:'code',type:'code',points:2,prompt:'Напишите программу на Python, которая считывает целое число и выводит сумму его цифр без учёта знака.',explanation:'Можно взять абсолютное значение числа и складывать остатки от деления на 10.'}
];

export function createExams({db,one,all,run,ensure,textField,nowMs,timestamp,send,body,uid,demo,sessionUser,audit,onStart}){
  if(demo && one("SELECT 1 FROM courses WHERE id='python'") && !one("SELECT 1 FROM exams WHERE id='exam-demo'")){
    run("INSERT OR IGNORE INTO exams VALUES('exam-demo','python',?,'ОГЭ',15,?,?,?,2)",
      'Информатика. Тренировочный вариант',iso(nowMs()-86400000),iso(nowMs()+365*86400000),encode(seedQuestions));
  }
  function finish(a,submittedAt){
    const questions=parse(a.questions), answers=parse(a.answers), grades={};
    for(const q of questions.filter(q=>q.type==='short')){
      grades[q.id]={points:answers[q.id]?.text?.trim()===q.answer?q.points:0,comment:''};
    }
    const manual=questions.some(q=>q.type!=='short');
    run(`UPDATE exam_attempts SET status=?,submitted_at=?,graded_at=?,grades=?,revision=revision+1
         WHERE id=? AND status='active'`,manual?'pending':'graded',submittedAt,manual?null:submittedAt,encode(grades),a.id);
  }
  function sweep(){
    const now=timestamp();
    for(const a of all("SELECT * FROM exam_attempts WHERE status='active' AND ends_at<=?",now))finish(a,a.ends_at);
  }
  // The deadline applies even after a restart or if no browser is open.
  function activeId(u){
    if(u?.role!=='student')return null;
    const a=one("SELECT id,ends_at FROM exam_attempts WHERE student_id=? AND status='active'",u.id);
    if(!a)return null;
    if(a.ends_at>timestamp())return a.id;
    sweep();return null;
  }
  function ensureUnlocked(u){ensure(!activeId(u),403,'До окончания пробника доступен только экзамен');}

  function attachment(file){
    if(file==null)return undefined;
    const name=textField(file.name,150);
    ensure(!/[\x00-\x1f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/u.test(name)&&!['.','..'].includes(name));
    ensure(typeof file.data==='string'&&file.data.length>0);
    const bytes=Buffer.from(file.data,'base64');
    ensure(bytes.length<=524288,413,'Максимальный размер файла — 512 КиБ');
    ensure(bytes.toString('base64')===file.data);
    return {name,data:file.data};
  }
  function checkTotal(items,key){
    const size=items.reduce((n,item)=>n+(item[key]?Buffer.byteLength(item[key].data,'base64'):0),0);
    ensure(size<=1048576,413,'Общий размер файлов превышает 1 МиБ');
  }
  function publish(u,b){
    ensure(u.role==='admin',403,'Только администратор создаёт варианты');
    ensure(['ОГЭ','ЕГЭ'].includes(b.kind)&&Number.isInteger(b.duration)&&b.duration>=1&&b.duration<=360);
    ensure(one('SELECT 1 FROM courses WHERE id=?',textField(b.courseId,100)),404,'Курс не найден');
    const start=Date.parse(b.opensAt),end=Date.parse(b.closesAt);
    ensure(start<end,400,'Проверьте даты доступности');
    ensure(Array.isArray(b.questions)&&b.questions.length>0&&b.questions.length<=50);
    const prompts=new Set();
    const questions=b.questions.map(q=>{
      ensure(object(q)&&['short','code','file'].includes(q.type)&&Number.isInteger(q.points)&&q.points>=1&&q.points<=100);
      const prompt=textField(q.prompt);
      ensure(!prompts.has(prompt),400,'Вопросы не должны повторяться');prompts.add(prompt);
      return {id:uid(),prompt,type:q.type,points:q.points,attachment:attachment(q.attachment),
        answer:textField(q.answer??'',10000,q.type==='short'?1:0),explanation:textField(q.explanation??'',10000,0)};
    });
    checkTotal(questions,'attachment');
    const count=b.count??questions.length;
    ensure(Number.isInteger(count)&&count>0&&count<=questions.length);
    const id=uid();
    run('INSERT INTO exams VALUES(?,?,?,?,?,?,?,?,?)',id,b.courseId,textField(b.title,150),b.kind,b.duration,iso(start),iso(end),encode(questions),count);
    audit(u,'exam.publish',id,{count});
  }
  function lessonActive(teacher,course,student){
    return !!one(`SELECT 1 FROM lessons l JOIN lesson_students s ON s.lesson_id=l.id
      WHERE l.status='in_progress' AND l.teacher_id=? AND l.course_id=? AND s.student_id=?`,teacher,course,student);
  }
  function start(u,id,b){
    ensure(['teacher','student'].includes(u.role),403,'Запуск недоступен');
    const student=u.role==='student'?u.id:textField(b.studentId,100);
    const e=one('SELECT * FROM exams WHERE id=?',id);
    ensure(e,404,'Вариант не найден');
    const enrollment=one(`SELECT teacher_id FROM enrollments JOIN users ON users.id=student_id
      WHERE student_id=? AND course_id=? AND status='active' AND users.blocked=0`,student,e.course_id);
    ensure(enrollment,403,'Курс недоступен');
    const at=timestamp();
    if(u.role==='teacher')ensure(lessonActive(u.id,e.course_id,student),403,'Запуск доступен только на занятии с этим учеником');
    else ensure(e.opens_at<=at&&at<e.closes_at,403,'Вариант сейчас недоступен');
    ensure(!one("SELECT 1 FROM exam_attempts WHERE student_id=? AND (exam_id=? OR status='active')",student,id),409,'Попытка уже использована или идёт другой пробник');
    const seed=uid(),questions=parse(e.questions);
    if(e.count<questions.length){
      const order=q=>createHash('sha256').update(seed+q.id).digest('hex');
      questions.sort((a,b)=>order(a).localeCompare(order(b)));
    }
    const attempt=uid();
    run(`INSERT INTO exam_attempts(id,exam_id,student_id,teacher_id,started_at,ends_at,status,seed,questions)
      VALUES(?,?,?,?,?,?,'active',?,?)`,attempt,id,student,enrollment.teacher_id,at,iso(Date.parse(at)+e.duration*60000),seed,encode(questions.slice(0,e.count)));
    audit(u,'exam.start',attempt,{student,exam:id});
    return student;
  }
  function grade(u,a,b){
    ensure(u.role==='teacher'&&a.teacher_id===u.id,403,'Проверяет основной преподаватель');
    ensure(a.status==='pending',409,'Попытка не ожидает проверки');
    ensure(object(b.grades));
    const grades=parse(a.grades);
    for(const q of parse(a.questions).filter(q=>q.type!=='short')){
      const g=b.grades[q.id];
      ensure(object(g)&&Number.isInteger(g.points)&&g.points>=0&&g.points<=q.points,400,'Выставьте баллы за все ручные задания');
      grades[q.id]={points:g.points,comment:textField(g.comment??'',2000,0)};
    }
    run("UPDATE exam_attempts SET grades=?,status='graded',graded_at=? WHERE id=?",encode(grades),timestamp(),a.id);
    audit(u,'exam.grade',a.id,{});
  }
  function save(u,a,b,submit){
    ensure(a.student_id===u.id&&u.role==='student',403,'Чужая попытка');
    ensure(a.status==='active'&&a.ends_at>timestamp(),409,'Приём ответов завершён');
    ensure(b.revision===undefined||b.revision===a.revision,409,'Ответы изменены в другой вкладке. Обновите страницу');
    const answers=parse(a.answers),questions=parse(a.questions);
    ensure(object(b.answers??{}));
    for(const [id,value] of Object.entries(b.answers??{})){
      const q=questions.find(q=>q.id===id);
      ensure(q&&object(value)&&typeof (value.text??'')==='string'&&(value.text??'').length<=10000);
      ensure(q.type==='file'||value.file==null);
      answers[id]={text:value.text??'',file:attachment(value.file)};
    }
    checkTotal(Object.values(answers),'file');
    a.answers=encode(answers);
    const receivedAt=timestamp();
    ensure(a.ends_at>receivedAt,409,'Приём ответов завершён');
    run('UPDATE exam_attempts SET answers=?,revision=revision+1 WHERE id=?',a.answers,a.id);
    if(submit)finish(a,receivedAt);
  }
  function listing(u){
    const admin=u.role==='admin',teacher=u.role==='teacher',now=timestamp(),current=activeId(u);
    const students=teacher?all(`SELECT u.id,u.name,e.course_id AS courseId FROM enrollments e
      JOIN users u ON u.id=e.student_id WHERE e.status='active' AND u.blocked=0 AND
      (e.teacher_id=? OR EXISTS (SELECT 1 FROM lesson_students ls JOIN lessons l ON l.id=ls.lesson_id
      WHERE l.status='in_progress' AND l.teacher_id=? AND ls.student_id=e.student_id AND l.course_id=e.course_id))`,u.id,u.id)
      .map(s=>({...s,lessonActive:lessonActive(u.id,s.courseId,s.id)})):[];
    // Keep an old review accessible even after completion or a change of teacher.
    const history=admin?new Set():new Set(all(`SELECT DISTINCT e.course_id FROM exam_attempts a
      JOIN exams e ON e.id=a.exam_id WHERE ${teacher?'a.teacher_id':'a.student_id'}=?`,u.id).map(r=>r.course_id));
    const canSee=id=>admin||history.has(id)||(teacher?students.some(s=>s.courseId===id):
      !!one("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'",u.id,id));
    const courses=all('SELECT id,title FROM courses').filter(c=>canSee(c.id));
    const exams=current?[]:all('SELECT * FROM exams ORDER BY rowid DESC').filter(e=>{
      if(admin)return true;
      if(teacher&&students.some(s=>s.courseId===e.course_id))return true;
      if(!teacher&&one("SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'",u.id,e.course_id))return true;
      return history.has(e.course_id)&&one(`SELECT 1 FROM exam_attempts WHERE exam_id=? AND ${teacher?'teacher_id':'student_id'}=?`,e.id,u.id);
    }).map(e=>({
      id:e.id,title:e.title,kind:e.kind,courseId:e.course_id,duration:e.duration,opensAt:e.opens_at,closesAt:e.closes_at,count:e.count,
      available:e.opens_at<=now&&now<e.closes_at,questions:admin?parse(e.questions):undefined
    }));
    const filter=admin?'1=1':teacher?'a.teacher_id=?':current?'a.id=? AND a.student_id=?':'a.student_id=?';
    const attempts=all(`SELECT a.*,e.title,e.kind,e.course_id,u.name FROM exam_attempts a
      JOIN exams e ON e.id=a.exam_id JOIN users u ON u.id=a.student_id WHERE ${filter} ORDER BY a.started_at DESC`,
      ...(admin?[]:current?[current,u.id]:[u.id])).map(a=>{
        const show=a.status==='graded'||((admin||teacher)&&a.status==='pending');
        const questions=parse(a.questions),grades=parse(a.grades);
        const hidden=a.status==='active'&&a.student_id!==u.id;
        return {id:a.id,examId:a.exam_id,title:a.title,kind:a.kind,courseId:a.course_id,studentId:a.student_id,
          studentName:a.name,startedAt:a.started_at,endsAt:a.ends_at,submittedAt:a.submitted_at,status:a.status,
          revision:a.revision,maxScore:sum(questions,'points'),answers:hidden?{}:parse(a.answers),
          questions:hidden?[]:show?questions:questions.map(({answer,explanation,...q})=>q),
          grades:show?grades:undefined,score:a.status==='graded'?sum(Object.values(grades),'points'):undefined};
      });
    return {now,activeId:current,exams,attempts,courses,students};
  }
  async function route(req,res,user,path,method){
    if(method==='GET'&&path==='/api/exams/status')return send(res,200,{now:timestamp(),activeId:activeId(user)});
    ensure(['admin','teacher','student'].includes(user.role),403,'Недоступно для этого профиля');
    if(method==='GET'&&path==='/api/exams'){
      sweep();
      return send(res,200,listing(user));
    }
    const match=path.match(/^\/api\/exams\/([^/]+)\/(start|save|submit|grade)$/);
    ensure(method==='POST'&&(match||path==='/api/exams'),404,'Маршрут не найден');
    const payload=await body(req,6*1024*1024),u=sessionUser(req);
    ensure(u&&u.id===user.id,401,'Войдите в аккаунт');
    sweep();
    const started=transaction(db,()=>{
      if(!match)return publish(u,payload);
      const [,id,action]=match;
      if(action==='start')return start(u,id,payload);
      const a=one('SELECT * FROM exam_attempts WHERE id=?',id);
      ensure(a,404,'Попытка не найдена');
      if(action==='grade')return grade(u,a,payload);
      save(u,a,payload,action==='submit');
    });
    if(started)onStart(started);
    return send(res,200,listing(u));
  }
  let timer;
  function startSweep(){
    if(!timer)timer=setInterval(()=>{
      try{sweep()}catch(error){console.error('Exam expiry failed',error.message)}
    },1000).unref();
  }
  function stopSweep(){clearInterval(timer);timer=undefined;}
  sweep();
  return {route,ensureUnlocked,activeId,startSweep,stopSweep};
}
