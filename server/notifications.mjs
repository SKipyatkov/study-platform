import { transaction } from './db.mjs';

const defaults = { message:true, assignment:true, deadline:true, lesson:true, unfinished:true, balance:true };
const minute = 60000;

export function createNotifications({db,one,all,run,ensure,body,send,sessionUser,nowMs,timestamp,uid}) {
  const insert = db.prepare(`INSERT INTO notifications
    (id,user_id,event_key,type,title,text,subject,student_id,created_at,suppressed)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,event_key) DO NOTHING`);
  function collect(user, settings) {
    const now = nowMs(), at = timestamp();
    function emit(type, subject, title, text, student=null, version='', time=at) {
      insert.run(uid(),user.id,JSON.stringify([type,subject,student,version]),type,title,text,
        subject,student,time,settings[type]?0:1);
    }
    for (const m of all(`SELECT m.id,m.conversation_id,m.created_at,c.title FROM conversation_members cm
      JOIN messages m ON m.conversation_id=cm.conversation_id JOIN conversations c ON c.id=m.conversation_id
      WHERE cm.user_id=? AND m.author_id<>? AND m.created_at>coalesce(cm.read_at,'')
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id=cm.user_id AND n.type='message' AND n.subject=m.id)`,user.id,user.id)) {
      emit('message',m.id,'Новое сообщение',m.title,null,'',m.created_at);
    }
    if (user.role==='student'||user.role==='parent') {
      const students=all(`SELECT id,name FROM users WHERE role='student' AND ${user.role==='student'?'id=?':'family_id=? AND family_id IS NOT NULL'}`,
        user.role==='student'?user.id:user.family_id);
      for(const student of students) {
        const prefix=user.role==='parent'?student.name+' · ':'';
        for(const a of all(`SELECT a.id,t.title,coalesce(ta.due_at,a.due_at) due,tm.assigned_at,
          CASE WHEN ta.id IS NULL THEN EXISTS(SELECT 1 FROM submissions s WHERE s.assignment_id=a.id)
          ELSE EXISTS(SELECT 1 FROM team_attempts x WHERE x.team_id=ta.id) END submitted
          FROM assignments a JOIN assignment_templates t ON t.id=a.template_id
          LEFT JOIN assignment_times tm ON tm.assignment_id=a.id
          LEFT JOIN team_assignment_members m ON m.assignment_id=a.id
          LEFT JOIN team_assignments ta ON ta.id=m.team_id WHERE a.student_id=?`,student.id)) {
          const due=Date.parse(a.due);
          if(a.submitted || due<=now)continue;
          emit('assignment',a.id,'Назначено домашнее задание',prefix+a.title,student.id,'',a.assigned_at??at);
          if(due-now<=1440*minute && (!a.assigned_at||due-Date.parse(a.assigned_at)>=1440*minute))
            emit('deadline',a.id,'До сдачи меньше суток',prefix+a.title,student.id,a.due);
        }
        for(const l of all(`SELECT l.* FROM lessons l JOIN lesson_students s ON s.lesson_id=l.id
          JOIN enrollments e ON e.student_id=s.student_id AND e.course_id=l.course_id
          WHERE s.student_id=? AND l.status='scheduled' AND e.status='active'
          AND NOT EXISTS(SELECT 1 FROM cancellation_requests r WHERE r.lesson_id=l.id AND r.student_id=s.student_id
          AND r.status='approved' AND r.timely=1)`,student.id)) {
          const delta=Date.parse(l.starts_at)-now;
          if(delta>0&&delta<=15*minute)emit('lesson',l.id,'Скоро занятие',prefix+l.title,student.id,l.starts_at);
        }
      }
    }
    if(user.role==='teacher') {
      for(const l of all("SELECT * FROM lessons WHERE teacher_id=? AND status IN ('scheduled','in_progress')",user.id)){
        const delta=Date.parse(l.starts_at)-now;
        if(l.status==='scheduled'&&delta>0&&delta<=15*minute)emit('lesson',l.id,'Скоро занятие',l.title,null,l.starts_at);
        if(l.status==='in_progress'&&delta<=-(l.duration+15)*minute)
          emit('unfinished',l.id,'Завершите занятие',l.title);
      }
    }
    if(user.role==='admin') {
      for(const b of all(`WITH running AS (
          SELECT id,student_id,course_id,lessons,rowid AS seq,
          sum(lessons) OVER (PARTITION BY student_id,course_id ORDER BY rowid) total FROM ledger)
          SELECT r.id,r.student_id,u.name,c.title FROM running r JOIN users u ON u.id=r.student_id
          JOIN courses c ON c.id=r.course_id WHERE r.total<=0 AND (r.total-r.lessons>0 OR (r.total<0 AND r.total-r.lessons=0
          AND NOT EXISTS (SELECT 1 FROM running y WHERE y.student_id=r.student_id AND y.course_id=r.course_id AND y.seq<r.seq)))
          AND NOT EXISTS (SELECT 1 FROM running x WHERE x.student_id=r.student_id AND x.course_id=r.course_id
            AND x.seq>r.seq AND x.total>0)`))
        emit('balance',b.id,'Исчерпана оплата',b.name+' · '+b.title,b.student_id);
    }
  }

  function inbox(user,patch) {
    const settings={...defaults,...JSON.parse(one('SELECT settings FROM notification_settings WHERE user_id=?',user.id)?.settings??'{}')};
    // Collect with previous preferences, so re-enabling does not replay muted events.
    collect(user,settings);
    if(patch) {
      const {readIds,settings:changes}=patch;
      ensure((readIds!==undefined)!==(changes!==undefined),400,'Укажите настройки или список уведомлений');
      if(readIds!==undefined) {
        ensure(Array.isArray(readIds)&&readIds.length<=1000&&readIds.every(id=>typeof id==='string'&&id.length<=100));
        for(const id of readIds)run('UPDATE notifications SET read_at=? WHERE user_id=? AND id=? AND read_at IS NULL',timestamp(),user.id,id);
      }else{
        ensure(changes&&typeof changes==='object'&&!Array.isArray(changes)&&Object.entries(changes).every(([k,v])=>Object.hasOwn(defaults,k)&&typeof v==='boolean'));
        Object.assign(settings,changes);
        run('INSERT INTO notification_settings VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET settings=excluded.settings',user.id,JSON.stringify(settings));
      }
    }
    const items=all(`SELECT n.id,n.type,n.title,n.text,n.created_at AS createdAt,n.read_at IS NOT NULL AS read
      FROM notifications n JOIN users viewer ON viewer.id=n.user_id LEFT JOIN users child ON child.id=n.student_id
      WHERE n.user_id=? AND n.suppressed=0 AND (
        (n.type='message' AND EXISTS(SELECT 1 FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
          WHERE cm.user_id=n.user_id AND m.id=n.subject))
        OR (n.type='balance' AND viewer.role='admin')
        OR (n.type IN ('lesson','unfinished') AND viewer.role='teacher' AND EXISTS(SELECT 1 FROM lessons l WHERE l.id=n.subject AND l.teacher_id=n.user_id))
        OR (n.type IN ('lesson','assignment','deadline') AND
          (child.id=viewer.id OR (viewer.role='parent' AND viewer.family_id=child.family_id)) AND
          (n.type<>'lesson' OR EXISTS(SELECT 1 FROM lesson_students ls WHERE ls.lesson_id=n.subject AND ls.student_id=child.id)))
      ) ORDER BY n.created_at DESC,n.rowid DESC`,user.id).map(r=>({...r,read:!!r.read}));
    return {items,settings,unread:items.filter(i=>!i.read).length};
  }
  async function route(req,res,user,path,method) {
    if(path!=='/api/notifications'||!['GET','PATCH'].includes(method))return false;
    const patch=method==='PATCH'?await body(req):null;
    const current=sessionUser(req);
    ensure(current&&current.id===user.id,401,'Сессия истекла');
    send(res,200,transaction(db,()=>inbox(current,patch)));
    return true;
  }
  return {route};
}
