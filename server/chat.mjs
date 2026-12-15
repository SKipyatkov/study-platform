import {transaction} from './db.mjs';
import {isUtf8} from 'node:buffer';

const fileLimit=2*1024*1024;
const textExtensions=new Set('txt py js css html cpp c json md csv'.split(' '));
const missing='Сообщение не найдено';

export function createChat({db,one,all,run,ensure,textField,isAdmin,requireAdmin,uid,nowMs,timestamp,
  audit,body,send,freshUser,conversationById,readOnly}) {
  // File content is immutable. A report references the original file even after chat deletion.
  function validateFile(value) {
    if(value==null)return null;
    const name=textField(value.name,150);
    ensure(name.isWellFormed() && !/[\x00-\x1f\x7f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/u.test(name)
      && name.lastIndexOf('.')>0,400,'Недопустимое имя файла');
    const ext=name.split('.').at(-1).toLowerCase();
    ensure(typeof value.data==='string' && value.data.length>0,400,'Нет содержимого файла');
    const data=Buffer.from(value.data,'base64');
    ensure(data.length<=fileLimit,413,'Максимальный размер файла — 2 МиБ');
    ensure(data.toString('base64')===value.data,400,'Некорректное кодирование файла');
    let type;
    if(textExtensions.has(ext) && isUtf8(data) && !data.includes(0))type='text/plain';
    if(ext==='pdf' && data.subarray(0,5).equals(Buffer.from('%PDF-')) && data.subarray(-1024).includes('%%EOF'))type='application/pdf';
    if(ext==='png' && data.subarray(0,16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452','hex'))
      && data.subarray(-8).equals(Buffer.from('49454e44ae426082','hex')))type='image/png';
    if(['jpeg','jpg'].includes(ext) && data[0]===255 && data[1]===216 && data[2]===255
      && data.at(-2)===255 && data.at(-1)===217)type='image/jpeg';
    ensure(type,415,'Формат файла не поддерживается или не соответствует расширению');
    return {name,type,data};
  }
  function fileInfo(id,url) {
    const file=one('SELECT name,type,length(content) AS size FROM chat_files WHERE message_id=?',id);
    return file?{...file,url}:null;
  }
  function download(res,id) {
    const file=one('SELECT * FROM chat_files WHERE message_id=?',id);
    ensure(file,404,'Файл не найден');
    const inline=file.type.startsWith('image/');
    const encoded=encodeURIComponent(file.name).replaceAll("'","%27");
    res.writeHead(200,{
      'Content-Type':inline?file.type:'application/octet-stream',
      'Content-Disposition':(inline?'inline':'attachment')+"; filename*=UTF-8''"+encoded,
      'Content-Length':file.content.length,'Cache-Control':'private, no-store',
      'Cross-Origin-Resource-Policy':'same-origin',"Content-Security-Policy":"default-src 'none'; sandbox"
    });
    res.end(file.content);
  }
  function metadata(m,user) {
    const change=one('SELECT * FROM chat_changes WHERE message_id=?',m.id);
    const moderator=isAdmin(user) || (user.role==='teacher' && one("SELECT 1 FROM conversations WHERE id=? AND type='group'",m.conversation_id));
    return {
      editedAt:change?.edited_at??null,deletedAt:change?.deleted_at??null,
      deletionReason:moderator?change?.reason??null:null,
      attachment:change?.deleted_at?null:fileInfo(m.id,`/api/conversations/${m.conversation_id}/messages/${m.id}/file`)
    };
  }
  function mutedUntil(id) {
    return one('SELECT until_at FROM chat_mutes WHERE user_id=? AND until_at>?',id,timestamp())?.until_at??null;
  }
  function writable(user,c) {
    ensure(!readOnly(user,c),409,'Чат завершённого курса доступен только для чтения');
    ensure(!mutedUntil(user.id),403,'Возможность писать в чат временно ограничена');
  }
  function reports() {
    return all(`SELECT r.id,r.message_id AS messageId,r.snapshot AS text,r.reason,r.created_at AS createdAt,
      r.resolved_at AS resolvedAt,r.resolution,m.author_id AS authorId,a.name AS authorName,
      p.name AS reporterName,c.id AS conversationId,c.title AS conversationTitle
      FROM chat_reports r JOIN messages m ON m.id=r.message_id JOIN conversations c ON c.id=m.conversation_id
      JOIN users a ON a.id=m.author_id JOIN users p ON p.id=r.reporter_id
      ORDER BY r.resolved_at IS NOT NULL,r.created_at DESC`).map(r=>{
        const attachment=fileInfo(r.messageId,`/api/chat/reports/${r.id}/file`);
        return {...r,attachment,attachmentName:attachment?.name??null};
      });
  }
  function adminAction(user,action,id,b) {
    requireAdmin(user);
    if(action==='mutes'){
      ensure(one("SELECT 1 FROM users WHERE id=? AND role<>'admin'",id),404,'Пользователь не найден');
      const reason=textField(b.reason,1000),minutes=b.minutes;
      ensure(Number.isInteger(minutes) && minutes>=0 && minutes<=43200,400,'Укажите от 0 до 43 200 минут');
      const until=new Date(nowMs()+minutes*60000).toISOString();
      if(minutes)run('INSERT OR REPLACE INTO chat_mutes VALUES(?,?,?,?)',id,until,user.id,reason);
      else run('DELETE FROM chat_mutes WHERE user_id=?',id);
      audit(user,minutes?'chat.mute':'chat.unmute',id,{reason,minutes,until});
    }else{
      const resolution=textField(b.resolution,1000);
      ensure(one('SELECT 1 FROM chat_reports WHERE id=?',id),404,'Жалоба не найдена');
      ensure(run('UPDATE chat_reports SET resolved_at=?,resolved_by=?,resolution=? WHERE id=? AND resolved_at IS NULL',
        timestamp(),user.id,resolution,id).changes,409,'Жалоба уже рассмотрена');
      audit(user,'chat.resolve',id,{resolution});
    }
  }
  function message(c,id) {
    const m=one(`SELECT m.*,x.deleted_at FROM messages m LEFT JOIN chat_changes x ON x.message_id=m.id
      WHERE m.conversation_id=? AND m.id=?`,c.id,id);
    ensure(m,404,missing);
    return m;
  }
  function modify(user,cid,id,method,b) {
    const c=conversationById(user,cid),m=message(c,id),own=m.author_id===user.id;
    ensure(!m.deleted_at,409,'Сообщение уже удалено');
    if(method==='POST'){
      ensure(!own,403,'Нельзя пожаловаться на собственное сообщение');
      ensure(!one('SELECT 1 FROM chat_reports WHERE message_id=? AND reporter_id=? AND resolved_at IS NULL',id,user.id),409,'Жалоба уже на рассмотрении');
      const reportId=uid();
      run('INSERT INTO chat_reports(id,message_id,reporter_id,snapshot,reason,created_at) VALUES(?,?,?,?,?,?)',
        reportId,id,user.id,m.text,textField(b.reason,1000),timestamp());
      audit(user,'chat.report',reportId,{messageId:id});
    }else if(method==='PATCH'){
      ensure(own,403,'Можно редактировать только свои сообщения');
      writable(user,c);
      const text=textField(b.text,10000,one('SELECT 1 FROM chat_files WHERE message_id=?',id)?0:1);
      run('UPDATE messages SET text=? WHERE id=?',text,id);
      run('INSERT INTO chat_changes(message_id,edited_at) VALUES(?,?) ON CONFLICT(message_id) DO UPDATE SET edited_at=excluded.edited_at',id,timestamp());
      audit(user,'chat.edit',id);
    }else{
      const moderator=isAdmin(user) || (user.role==='teacher' && c.type==='group');
      ensure(own || moderator,403,'Нет прав на удаление');
      ensure(moderator || !readOnly(user,c),409,'Чат доступен только для чтения');
      const reason=own && !b.reason?'Удалено автором':textField(b.reason,1000);
      run("UPDATE messages SET text='Сообщение удалено' WHERE id=?",id);
      run(`INSERT INTO chat_changes(message_id,deleted_at,deleted_by,reason) VALUES(?,?,?,?)
        ON CONFLICT(message_id) DO UPDATE SET deleted_at=excluded.deleted_at, deleted_by=excluded.deleted_by, reason=excluded.reason`,id,timestamp(),user.id,reason);
      run('DELETE FROM chat_files WHERE message_id=? AND NOT EXISTS (SELECT 1 FROM chat_reports WHERE message_id=?)',id,id);
      run('DELETE FROM message_replies WHERE message_id=?',id);
      run("UPDATE notifications SET suppressed=1 WHERE type='message' AND subject=?",id);
      audit(user,'chat.delete',id,{reason});
    }
  }
  async function route(req,res,user,path,method) {
    const admin=path.match(/^\/api\/chat\/(reports|mutes)(?:\/([^/]+)(\/file)?)?$/);
    if(admin){
      requireAdmin(user);
      const [,action,id,file]=admin;
      if(method==='GET' && action==='reports' && !id)send(res,200,{reports:reports()});
      else if(method==='GET' && action==='reports' && file){
        const report=one('SELECT message_id FROM chat_reports WHERE id=?',id);
        ensure(report,404,'Жалоба не найдена');
        download(res,report.message_id);
      }else if(method==='POST' && id && !file){
        const b=await body(req);
        transaction(db,()=>adminAction(freshUser(req),action,id,b));
        send(res,200,{ok:true});
      }else return false;
      return true;
    }
    const match=path.match(/^\/api\/conversations\/([^/]+)\/messages\/([^/]+)(?:\/(report|file))?$/);
    if(!match)return false;
    const [,cid,id,action]=match;
    const c=conversationById(user,cid);
    if(action==='file' && method==='GET'){
      ensure(!message(c,id).deleted_at,404,missing);
      download(res,id);
    }else if((action==='report' && method==='POST') || (!action && ['PATCH','DELETE'].includes(method))){
      const b=method==='DELETE' && !req.headers['content-type']?{}:await body(req);
      transaction(db,()=>modify(freshUser(req),cid,id,method,b));
      send(res,200,{ok:true});
    }else return false;
    return true;
  }
  return {route,mutedUntil,metadata,validateFile,writable};
}
