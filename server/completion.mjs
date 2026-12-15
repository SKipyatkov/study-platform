import { randomUUID } from 'node:crypto';
import { transaction } from './db.mjs';
const uid=()=>randomUUID();
export function createCompletion(d) {
  const {db,one,all,run,ensure,textField,body,send,isAdmin,requireAdmin,studentAccess,audit,timestamp,demo,refreshUser}=d;
  const completionDTO=c=>({id:c.id,studentId:c.student_id,studentName:c.student_name,courseId:c.course_id,courseTitle:c.course_title,grade:c.grade,comment:c.comment,completedAt:c.completed_at,completedBy:c.completed_by});
  const certificateDTO=c=>({id:c.id,completionId:c.completion_id,studentId:c.student_id,studentName:c.student_name,courseId:c.course_id,courseTitle:c.course_title,status:c.status,number:c.number,issuedAt:c.issued_at,completedAt:c.completed_at,grade:c.grade,revokedAt:c.revoked_at,revocationReason:c.revocation_reason,replacesId:c.replaces_id,reissueReason:c.reissue_reason,createdAt:c.created_at});
  function certificateById(user,id) {
    const certificate=one('SELECT * FROM certificates WHERE id=?',id);
    ensure(certificate&&studentAccess(user,certificate.student_id),404,'Сертификат не найден');
    return certificate;
  }
  function pendingCertificate(completion,replacesId=null,reason=null) {
    const id=uid();
    run("INSERT INTO certificates(id,completion_id,student_id,course_id,student_name,course_title,completed_at,grade,status,replaces_id,reissue_reason,created_at) VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?)",id,completion.id,completion.student_id,completion.course_id,completion.student_name,completion.course_title,completion.completed_at,completion.grade,replacesId,reason,timestamp());
    return one('SELECT * FROM certificates WHERE id=?',id);
  }
  function readOnly(user,c) {
    if(c.archived) return true;
    const members=all('SELECT u.id,u.role,u.family_id FROM conversation_members m JOIN users u ON u.id=m.user_id WHERE m.conversation_id=?',c.id);
    if(c.type==='group') {
      if(user.role==='student') return one('SELECT status FROM enrollments WHERE student_id=? AND course_id=?',user.id,c.course_id)?.status==='completed';
      const studentIds=members.filter(m=>m.role==='student').map(m=>m.id);
      const enrollments=studentIds.map(id=>one('SELECT status FROM enrollments WHERE student_id=? AND course_id=?',id,c.course_id)).filter(Boolean);
      return enrollments.length>0&&enrollments.every(e=>e.status==='completed');
    }
    // Direct chat follows the student/family relationship with this teacher,
    // rather than becoming read-only when just one of several courses ends.
    const studentIds=new Set(members.filter(m=>m.role==='student').map(m=>m.id));
    for(const parent of members.filter(m=>m.role==='parent')) {
      for(const child of all("SELECT id FROM users WHERE family_id=? AND role='student'",parent.family_id)) studentIds.add(child.id);
    }
    const teachers=members.filter(m=>m.role==='teacher').map(m=>m.id);
    const enrollments=[...studentIds].flatMap(id=>all('SELECT teacher_id,status FROM enrollments WHERE student_id=?',id)).filter(e=>teachers.includes(e.teacher_id));
    return enrollments.length>0&&enrollments.every(e=>e.status==='completed');
  }
  async function route(req,res,user,path,method) {
    if(path==='/api/completions'&&method==='GET') {send(res,200,{completions:all('SELECT * FROM course_completions ORDER BY completed_at DESC').filter(c=>studentAccess(user,c.student_id)).map(completionDTO)});return true;}
    let match=path.match(/^\/api\/enrollments\/([^/]+)\/([^/]+)\/complete$/);
    if(match&&method==='POST') {
      ensure(isAdmin(user)||user.role==='teacher',403,'Завершает курс основной преподаватель или администратор');
      const studentId=match[1],courseId=match[2];
      const b=await body(req),comment=textField(b.comment||'',10000,0),grade=b.grade;
      ensure(Number.isInteger(grade)&&grade>=2&&grade<=5,400,'Итоговая оценка от 2 до 5');
      let newlyCompleted=false;
      const result=transaction(db,()=>{
        const e=one('SELECT * FROM enrollments WHERE student_id=? AND course_id=?',studentId,courseId);
        ensure(e&&(isAdmin(user)||e.teacher_id===user.id),404,'Зачисление не найдено');
        const existing=one('SELECT * FROM course_completions WHERE student_id=? AND course_id=?',studentId,courseId);
        if(existing) {
          ensure(existing.grade===grade&&existing.comment===comment,409,'Курс уже завершён с другим итогом');
          return {completion:completionDTO(existing),certificate:certificateDTO(one('SELECT * FROM certificates WHERE completion_id=? AND replaces_id IS NULL',existing.id))};
        }
        ensure(e.status==='active',409,'Зачисление не является активным');
        newlyCompleted=true;
        const id=uid(),student=one('SELECT name FROM users WHERE id=?',studentId),course=one('SELECT title FROM courses WHERE id=?',courseId);
        run('INSERT INTO course_completions VALUES(?,?,?,?,?,?,?,?,?)',id,studentId,courseId,student.name,course.title,grade,comment,timestamp(),user.id);
        run("UPDATE enrollments SET status='completed' WHERE student_id=? AND course_id=?",studentId,courseId);
        const completion=one('SELECT * FROM course_completions WHERE id=?',id),certificate=pendingCertificate(completion);
        d.rewards.completed(studentId,courseId);
        audit(user,'course.complete',id,{studentId,courseId,grade});
        return {completion:completionDTO(completion),certificate:certificateDTO(certificate)};
      });
      if(d.onComplete) result.videoAccess=await d.onComplete(studentId,courseId,{rotate:newlyCompleted});
      send(res,200,result);return true;
    }
    if(path==='/api/certificates'&&method==='GET') {send(res,200,{certificates:all('SELECT * FROM certificates ORDER BY created_at DESC,rowid DESC').filter(c=>studentAccess(user,c.student_id)).map(certificateDTO)});return true;}
    match=path.match(/^\/api\/certificates\/([^/]+)\/(issue|revoke|reissue|pdf)$/);
    if(match) {
      if(match[2]==='pdf'&&method==='GET') {
        const c=certificateById(user,match[1]);ensure(c.status==='issued',409,'PDF доступен только для действующего выданного сертификата');
        const {renderCertificatePdf}=await import('./certificate-pdf.mjs');
        const bytes=await renderCertificatePdf({studentName:c.student_name,courseTitle:c.course_title,number:c.number,issuedAt:c.issued_at,completedAt:c.completed_at,grade:c.grade,demo});
        // Rendering is asynchronous: re-check revocation and account/ACL before
        // delivery so an in-flight revoke cannot authorize a stale download.
        const currentUser=refreshUser(req);ensure(currentUser,401,'Сессия завершена');
        ensure(certificateById(currentUser,c.id).status==='issued',409,'Сертификат отозван');
        res.writeHead(200,{'Content-Type':'application/pdf','Cache-Control':'no-store','Content-Disposition':`attachment; filename="${c.number}.pdf"`});res.end(Buffer.from(bytes));return true;
      }
      if(method!=='POST'||match[2]==='pdf') return false;
      requireAdmin(user);
      const b=await body(req);
      if(match[2]==='issue') {
        const pending=certificateById(user,match[1]);
        if(pending.status==='pending') {
          const {validateCertificateNames}=await import('./certificate-pdf.mjs');
          try {await validateCertificateNames({studentName:pending.student_name,courseTitle:pending.course_title});}
          catch(error) {ensure(false,400,/Имя|Некорректное/.test(error.message)?error.message:'Не удалось проверить шаблон сертификата');}
        }
      }
      const currentUser=refreshUser(req);ensure(currentUser,401,'Сессия завершена');requireAdmin(currentUser);
      const result=transaction(db,()=>{
        const c=certificateById(currentUser,match[1]);
        if(match[2]==='issue') {
          if(c.status==='issued') return {certificate:certificateDTO(c)};
          ensure(c.status==='pending',409,'Отозванный сертификат нельзя выдать повторно — создайте перевыпуск');
          const issuedAt=timestamp(),year=Number(issuedAt.slice(0,4));
          const sequence=one('INSERT INTO certificate_sequences(year,last_number) VALUES(?,1) ON CONFLICT(year) DO UPDATE SET last_number=last_number+1 RETURNING last_number',year).last_number;
          const number=`MK-${year}-${String(sequence).padStart(6,'0')}`;
          run("UPDATE certificates SET status='issued',number=?,issued_at=?,issued_by=? WHERE id=?",number,issuedAt,user.id,c.id);audit(user,'certificate.issue',c.id,{number});
          return {certificate:certificateDTO(one('SELECT * FROM certificates WHERE id=?',c.id))};
        }
        const reason=textField(b.reason,2000);
        if(match[2]==='revoke') {
          if(c.status==='revoked') {ensure(c.revocation_reason===reason,409,'Сертификат уже отозван с другой причиной');return {certificate:certificateDTO(c)};}
          ensure(c.status==='issued',409,'Отозвать можно выданный сертификат');
          run("UPDATE certificates SET status='revoked',revoked_at=?,revoked_by=?,revocation_reason=? WHERE id=?",timestamp(),user.id,reason,c.id);audit(user,'certificate.revoke',c.id,{reason});
          return {certificate:certificateDTO(one('SELECT * FROM certificates WHERE id=?',c.id))};
        }
        const replacement=one('SELECT * FROM certificates WHERE replaces_id=?',c.id);
        if(replacement) {ensure(replacement.reissue_reason===reason,409,'Перевыпуск уже создан с другой причиной');return {certificate:certificateDTO(replacement),previous:certificateDTO(c)};}
        ensure(c.status==='issued'||c.status==='revoked',409,'Перевыпуск доступен после выдачи сертификата');
        if(c.status==='issued') run("UPDATE certificates SET status='revoked',revoked_at=?,revoked_by=?,revocation_reason=? WHERE id=?",timestamp(),user.id,reason,c.id);
        const completion=one('SELECT * FROM course_completions WHERE id=?',c.completion_id),next=pendingCertificate(completion,c.id,reason);
        audit(user,'certificate.reissue',next.id,{previousId:c.id,reason});
        return {certificate:certificateDTO(next),previous:certificateDTO(one('SELECT * FROM certificates WHERE id=?',c.id))};
      });send(res,200,result);return true;
    }
    return false;
  }
  return {route,readOnly};
}
