import {useEffect,useRef,useState} from 'react';
import './chats.css';
import {Paperclip,Flag,Download,MessageCircle,Send,ShieldCheck,X} from 'lucide-react';
import type {Api} from './notifications';
import {setUnsavedSource,guardEditorUnload} from './editor-state';

type Row=Record<string,any>;
type Draft={text:string,reply?:Row,file?:File,key:string};
export function useConversations(api:Api,userId?:string){
  const [rooms,setRooms]=useState<Row[]>([]);
  useEffect(()=>{
    setRooms([]);
    if(!userId)return;
    let live=true,loading=false;
    async function update(){
      if(loading||document.hidden)return;
      loading=true;
      try{const r=await api('/conversations');if(live)setRooms(r.conversations)}
      catch(e){if(live&&[401,403].includes((e as any).status))setRooms([])}
      finally{loading=false}
    }
    void update();
    const timer=setInterval(update,4000);
    window.addEventListener('focus',update);
    window.addEventListener('chat-update',update);
    return ()=>{live=false;clearInterval(timer);window.removeEventListener('focus',update);window.removeEventListener('chat-update',update)};
  },[api,userId]);
  return rooms;
}
export function Chats({conversations,user,api,embedded=false}:{conversations:Row[],user:Row,api:Api,embedded?:boolean}){
  const [id,select]=useState(embedded?conversations[0]?.id:''),[drafts,setDrafts]=useState<Record<string,Draft>>({});
  const selected=conversations.find(c=>c.id===id);
  useEffect(()=>{
    setUnsavedSource('chat',Object.values(drafts).some(d=>!!d.text.trim()||!!d.file));
    window.addEventListener('beforeunload',guardEditorUnload);
    return ()=>{setUnsavedSource('chat',false);window.removeEventListener('beforeunload',guardEditorUnload)};
  },[drafts]);
  return <div className={"chat-layout panel"+(embedded?" embedded-chat":"")}>
    {!embedded&&<aside className="chat-list">
      {user.role==='admin'&&<button className={id===':reports'?'selected':''} onClick={()=>select(':reports')}><span className="chat-avatar"><Flag size={19}/></span><b>Жалобы на сообщения</b></button>}
      {conversations.map(c=><button className={id===c.id?'selected':''} key={c.id} onClick={()=>select(c.id)}>
      <span className="chat-avatar"><MessageCircle size={20}/></span><div><b>{c.title}</b><small>{drafts[c.id]?.text||drafts[c.id]?.file?'Черновик':c.type==='group'?'Чат группы':'Личная переписка'}</small></div>
      {c.unreadCount>0&&<strong className="chat-number">{c.unreadCount}</strong>}
    </button>)}{!conversations.length&&<p className="empty">Доступных чатов пока нет</p>}</aside>}
    {id===':reports'&&user.role==='admin'?<Reports api={api} user={user} select={select}/>:selected?<Room key={id} room={selected} user={user} api={api} draft={drafts[id]??{text:'',key:''}}
      update={d=>setDrafts(old=>({...old,[id]:d}))}
      clear={key=>setDrafts(old=>old[id]?.key===key?{...old,[id]:{text:'',key:''}}:old)}/>:<p className="empty">Выбери чат</p>}
  </div>
}
function Room({room,user,api,draft,update,clear}:{room:Row,user:Row,api:Api,draft:Draft,update:(d:Draft)=>void,clear:(key:string)=>void}){
  const [messages,setMessages]=useState<Row[]>([]),[busy,setBusy]=useState(false),[error,setError]=useState(''),[offline,setOffline]=useState('');
  const list=useRef<HTMLDivElement>(null),input=useRef<HTMLInputElement>(null),nearEnd=useRef(true);
  const path='/conversations/'+encodeURIComponent(room.id);
  useEffect(()=>{
    let live=true,loading=false,lastRead='';
    async function poll(){
      if(!live||loading||document.hidden)return;
      loading=true;
      try{
        const {messages:items}=await api(path+'/messages');
        if(!live)return;
        setMessages(items);setOffline('');
        const last=items.at(-1);
        if(nearEnd.current&&last&&last.id!==lastRead&&document.hasFocus()&&!document.hidden){
          await api(path+'/read',{messageId:last.id});
          lastRead=last.id;window.dispatchEvent(new Event('chat-update'));
        }
      }catch(e){if(live){setOffline((e as Error).message);if([401,403,404].includes((e as any).status))setMessages([])}}
      finally{loading=false}
    }
    void poll();
    const timer=setInterval(poll,2500);
    window.addEventListener('focus',poll);window.addEventListener('message-sent',poll);
    return ()=>{live=false;clearInterval(timer);window.removeEventListener('focus',poll);window.removeEventListener('message-sent',poll)};
  },[path,api]);
  useEffect(()=>{const el=list.current;if(el&&nearEnd.current)el.scrollTop=el.scrollHeight},[messages]);
  const [action,setAction]=useState<Action>(),[notice,setNotice]=useState('');
  const admin=user.role==='admin',moderator=admin||(user.role==='teacher'&&room.type==='group');
  const muted=active(room.mutedUntil),writable=!room.readOnly&&!muted;
  const quote=draft.reply&&(messages.find(m=>m.id===draft.reply?.id)??draft.reply);
  function change(patch:Partial<Draft>){update({...draft,...patch,key:crypto.randomUUID()})}
  function choose(file?:File){
    if(!file)return;
    setError('');
    if(!file.size||file.size>limit)return setError('Выберите непустой файл до 2 МБ.');
    if(file.name.length>150||!extensions.includes(file.name.toLowerCase().slice(file.name.lastIndexOf('.'))))
      return setError('Проверьте формат и длину имени файла (до 150 символов).');
    change({file});
  }
  return <section className="chat-body">
    <div className="chat-header"><b>{room.title}</b><span>Переписку может читать администратор</span></div>
    {admin&&<details className="chat-people"><summary>Участники и ограничения</summary>
      {room.members.map((person:Row)=><div key={person.id}>
        <b>{person.name}</b>
        {active(person.mutedUntil)&&<span>До {stamp(person.mutedUntil,user)}</span>}
        {person.role!=='admin'&&<button className="chat-reply" onClick={()=>setAction({kind:active(person.mutedUntil)?'unmute':'mute',item:person})}>
          {active(person.mutedUntil)?'Снять запрет':'Запретить писать'}</button>}
      </div>)}
    </details>}
    {(error||offline)&&<div className="alert error" role="alert">{error||offline}</div>}
    {notice&&<div role="status" className="chat-quote"><span>{notice}</span><button aria-label="Скрыть" onClick={()=>setNotice('')}><X size={15}/></button></div>}
    <div className="messages" ref={list} onScroll={e=>{const el=e.currentTarget;nearEnd.current=el.scrollHeight-el.scrollTop-el.clientHeight<45}}>
      {messages.map(m=>{
        const own=m.senderId===user.id;
        return <div key={m.id} className={'message '+(own?'own':'')}>
          <small>{m.authorName}</small>
          {m.deletedAt?<p><i>Сообщение удалено</i>{moderator&&m.deletionReason&&<br/>}{moderator&&m.deletionReason}</p>:<>
            {m.replyTo&&<blockquote>{m.replyTo.authorName} · {m.replyTo.text||'Вложение'}</blockquote>}
            <p><Links value={m.text}/></p>
            {m.attachment&&<Attachment file={m.attachment}/>}
          </>}
          <time title={stamp(m.createdAt,user)}>{m.editedAt&&!m.deletedAt&&'Изменено · '}{new Date(m.createdAt).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit',timeZone:user.timezone})}</time>
          {own&&m.readBy?.length>0&&<small>Прочитали: {m.readBy.join(', ')}</small>}
          {!m.deletedAt&&<div className="chat-actions">
            {writable&&<button className="chat-reply" disabled={busy} onClick={()=>{change({reply:m});input.current?.focus()}}>Ответить</button>}
            {own&&writable&&<button className="chat-reply" onClick={()=>setAction({kind:'edit',item:m})}>Изменить</button>}
            {!own&&<button className="chat-reply" onClick={()=>setAction({kind:'report',item:m})}>Пожаловаться</button>}
            {((own&&!room.readOnly)||moderator)&&<button className="chat-reply" onClick={()=>setAction({kind:'remove',item:m})}>Удалить</button>}
          </div>}
        </div>
      })}
      {!messages.length&&!offline&&<p className="empty">Начните разговор</p>}
    </div>
    {!writable?<div className="chat-readonly"><ShieldCheck size={15}/>{muted?'Отправка сообщений ограничена до '+stamp(room.mutedUntil,user):'Чат переведён в режим чтения. История сохранена.'}</div>:<>
      {quote&&<div className="chat-quote"><span>{quote.authorName} · {quote.text||quote.attachment?.name}</span><button aria-label="Убрать цитату" onClick={()=>change({reply:undefined})}><X size={15}/></button></div>}
      {draft.file&&<div className="chat-quote"><span>{draft.file.name} · {size(draft.file.size)}</span><button aria-label="Убрать файл" onClick={()=>change({file:undefined})}><X size={15}/></button></div>}
      <form className="message-form" onSubmit={async e=>{
        e.preventDefault();if(busy||(!draft.text.trim()&&!draft.file)||!writable)return;
        setBusy(true);setError('');setNotice('');
        try{
          const attachment=draft.file?{name:draft.file.name,data:await base64(draft.file)}:undefined;
          await api(path+'/messages',{text:draft.text,idempotencyKey:draft.key,replyToId:quote?.id,attachment});
          clear(draft.key);nearEnd.current=true;refresh();
        }catch(e){setError((e as Error).message)}
        finally{setBusy(false)}
      }}>
        <label className="chat-picker" title={'До 2 МБ · '+extensions.join(', ')}>
          <Paperclip size={19}/><input aria-label="Прикрепить файл до 2 МБ" type="file" accept={extensions.join(',')} disabled={busy}
            onChange={e=>{choose(e.target.files?.[0]);e.target.value=''}}/>
        </label>
        <input ref={input} aria-label="Сообщение" maxLength={10000} placeholder="Написать сообщение…" value={draft.text} onChange={e=>change({text:e.target.value})}/>
        <button className="primary-button" disabled={busy||(!draft.text.trim()&&!draft.file)} aria-label="Отправить"><Send size={19}/></button>
      </form>
    </>}
    {action&&<ActionDialog action={action} api={api} close={()=>setAction(undefined)} done={()=>{
      if(action.kind==='report')setNotice('Жалоба отправлена администратору.');
      if(action.kind==='remove'&&action.item.id===quote?.id)change({reply:undefined});
      setError('');refresh();
    }}/>}
  </section>
}

const extensions='.png .jpg .jpeg .pdf .txt .py .js .css .html .cpp .c .json .md .csv'.split(' ');
const limit=2*1024*1024;
function size(n:number){return Math.ceil(n/1024)+' КБ'}
function active(until?:string){return !!until&&Date.parse(until)>Date.now()}
function stamp(time:string,user:Row){return new Date(time).toLocaleString('ru-RU',{timeZone:user.timezone,dateStyle:'short',timeStyle:'short'})}
function refresh(){window.dispatchEvent(new Event('message-sent'));window.dispatchEvent(new Event('chat-update'))}
function base64(file:File){
  return new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(String(reader.result).split(',')[1]);
    reader.onerror=()=>reject(new Error('Не удалось прочитать файл.'));
    reader.readAsDataURL(file);
  });
}
function Links({value}:{value:string}){
  return (value||'').split(/(https?:\/\/[^\s<>"']+)/gi).map((part,i)=>{
    if(i%2===0)return part;
    try{
      const url=new URL(part);
      if(!url.username&&!url.password)return <a key={i} href={url.href} target="_blank" rel="noopener noreferrer">{part}</a>;
    }catch{/* malformed URL remains plain text */}
    return part;
  })
}
function Attachment({file}:{file:Row}){
  return <a className="chat-file" download={file.name} href={file.url}>
    {['image/png','image/jpeg'].includes(file.type)&&<img loading="lazy" src={file.url} alt={file.name}/>}
    <span><Download size={15}/>{file.name} · {size(file.size)}</span>
  </a>
}

type Action={kind:'edit'|'report'|'remove'|'mute'|'unmute'|'resolve',item:Row};
function ActionDialog({action,api,close,done}:{action:Action,api:Api,close:()=>void,done:()=>void}){
  const {kind,item}=action;
  const [value,setValue]=useState(kind==='edit'?item.text:''),[minutes,setMinutes]=useState(60);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{ref.current?.showModal()},[]);
  const title={edit:'Изменить сообщение',report:'Пожаловаться',remove:'Удалить сообщение',mute:'Запретить писать',unmute:'Снять запрет',resolve:'Закрыть жалобу'}[kind];
  return <dialog className="chat-dialog" ref={ref} onCancel={close} aria-label={title}>
    <form onSubmit={async e=>{
      e.preventDefault();if(busy)return;setBusy(true);
      try{
        const path='/conversations/'+item.conversationId+'/messages/'+item.id;
        if(kind==='edit')await api(path,{text:value},'PATCH');
        else if(kind==='remove')await api(path,{reason:value},'DELETE');
        else if(kind==='report')await api(path+'/report',{reason:value});
        else if(kind==='resolve')await api('/chat/reports/'+item.id,{resolution:value});
        else await api('/chat/mutes/'+item.id,{reason:value,minutes:kind==='mute'?minutes:0});
        done();close();
      }catch(err){setError((err as Error).message);setBusy(false)}
    }}>
      <h3>{title}</h3>
      {kind==='mute'&&<label>Срок в минутах <input type="number" min={1} max={43200} required value={minutes} onChange={e=>setMinutes(Number(e.target.value))}/></label>}
      <label>{kind==='edit'?'Текст сообщения':kind==='resolve'?'Решение':'Причина'}
        <textarea required={kind!=='edit'||!item.attachment} maxLength={kind==='edit'?10000:1000} value={value} onChange={e=>setValue(e.target.value)}/>
      </label>
      {error&&<p role="alert">{error}</p>}
      <button type="button" className="chat-reply" onClick={close}>Отмена</button>
      <button className="primary-button" disabled={busy}>{title}</button>
    </form>
  </dialog>
}
function Reports({api,user,select}:{api:Api,user:Row,select:(id:string)=>void}){
  const [items,setItems]=useState<Row[]>(),[action,setAction]=useState<Action>(),[error,setError]=useState('');
  function load(){setError('');api('/chat/reports').then(r=>setItems(r.reports)).catch(e=>setError(e.message))}
  useEffect(load,[api]);
  return <section className="chat-reports">
    <h3>Жалобы на сообщения</h3><button className="chat-reply" onClick={load}>Обновить</button>
    {error&&<p role="alert">{error}</p>}{items?.length===0&&<p>Жалоб пока нет</p>}
    {items?.map(r=><article key={r.id}>
      <small>{r.reporterName} · {stamp(r.createdAt,user)}</small>
      <p>{r.reason}</p><blockquote>{r.authorName} · {r.text}</blockquote>
      {r.attachment&&<Attachment file={r.attachment}/>}
      <button className="chat-reply" onClick={()=>select(r.conversationId)}>{r.conversationTitle}</button>
      {r.resolvedAt?<p>Решение · {r.resolution}</p>:<button className="chat-reply" onClick={()=>setAction({kind:'resolve',item:r})}>Рассмотреть</button>}
    </article>)}
    {action&&<ActionDialog action={action} api={api} done={load} close={()=>setAction(undefined)}/>}
  </section>
}
