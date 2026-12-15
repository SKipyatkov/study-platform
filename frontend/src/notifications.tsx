import {useEffect,useRef,useState} from 'react';
import {Bell,Check,Settings2,X} from 'lucide-react';
import './notifications.css';

export type Api=(path:string,data?:Record<string,any>,method?:string)=>Promise<any>;
type Item={id:string,type:string,title:string,text:string,createdAt:string,read:boolean};
type Inbox={items:Item[],settings:Record<string,boolean>,unread:number};
const names:Record<string,string>={message:'Новые сообщения',lesson:'Скоро занятие',assignment:'Новое задание',deadline:'Срок сдачи',unfinished:'Незавершённое занятие',balance:'Закончились оплаченные занятия'};
const roles:Record<string,string[]>={student:['lesson','assignment','deadline','message'],parent:['lesson','assignment','deadline','message'],teacher:['lesson','message','unfinished'],admin:['message','balance']};
export function Notifications({api,user}:{api:Api,user:Record<string,any>}){
  const key='notifications:'+user.id;
  const supported=typeof Notification!=='undefined'&&window.isSecureContext;
  const [enabled,setEnabled]=useState(()=>supported&&Notification.permission==='granted'&&localStorage.getItem(key)==='yes');
  const [permission,setPermission]=useState(supported?Notification.permission:'denied');
  const [inbox,setInbox]=useState<Inbox>(),[error,setError]=useState(''),[busy,setBusy]=useState(false),[preferences,setPreferences]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),sequence=useRef(0),writing=useRef(false),seen=useRef<Set<string>|null>(null);
  useEffect(()=>{
    let loading=false,active=true;
    async function refresh(){
      if(loading||writing.current)return;
      loading=true;
      const request=++sequence.current;
      try{
        const data:Inbox=await api('/notifications');
        if(!active||request!==sequence.current)return;
        setInbox(data);setError('');
        if(enabled&&Notification.permission==='granted'&&seen.current){
          for(const item of data.items){
            if(item.read||seen.current.has(item.id)||!data.settings[item.type])continue;
            try{new Notification('Мастер кода · '+names[item.type],{body:'Откройте центр уведомлений в кабинете.',tag:item.id})}
            catch{setEnabled(false);localStorage.removeItem(key);break}
          }
        }
        seen.current=new Set(data.items.map(item=>item.id));
      }catch(e){if(active&&request===sequence.current){setError((e as Error).message);if([401,403].includes((e as any).status))setInbox(undefined)}}
      finally{loading=false}
    }
    void refresh();
    const timer=setInterval(refresh,5000);
    window.addEventListener('focus',refresh);
    dialog.current?.addEventListener('refresh',refresh);
    const el=dialog.current;
    return ()=>{active=false;clearInterval(timer);window.removeEventListener('focus',refresh);el?.removeEventListener('refresh',refresh)};
  },[api,enabled,key]);
  async function change(payload:Record<string,unknown>){
    if(writing.current)return;
    writing.current=true;sequence.current++;setBusy(true);setError('');
    try{
      const ids=payload.readIds;
      if(Array.isArray(ids)){
        for(let i=0;i<ids.length;i+=1000)setInbox(await api('/notifications',{readIds:ids.slice(i,i+1000)},'PATCH'));
      }else setInbox(await api('/notifications',payload,'PATCH'));
    }
    catch(e){setError((e as Error).message)}
    finally{writing.current=false;setBusy(false)}
  }
  async function toggle(){
    try{
      const current=Notification.permission==='default'?await Notification.requestPermission():Notification.permission;
      setPermission(current);
      const next=!enabled&&current==='granted';
      localStorage.setItem(key,next?'yes':'no');setEnabled(next);
    }catch{setError('Браузер не поддерживает показ уведомлений. Центр уведомлений продолжает работать.')}
  }
  const unread=inbox?.items.filter(item=>!item.read).map(item=>item.id)??[];
  return <>
    <button className="icon-button notification-bell" aria-label="Уведомления" aria-haspopup="dialog" onClick={()=>{
      setPreferences(false);dialog.current?.showModal();dialog.current?.dispatchEvent(new Event('refresh'))
    }}><Bell size={19}/>{!!inbox?.unread&&<span>{inbox.unread>99?'99+':inbox.unread}</span>}</button>
    <dialog className="notification-dialog" ref={dialog} aria-labelledby="notification-title">
      <header><h2 id="notification-title">Уведомления</h2><button className="icon-button" aria-label="Закрыть уведомления" onClick={()=>dialog.current?.close()}><X size={20}/></button></header>
      <div className="notification-tabs"><button aria-pressed={!preferences} onClick={()=>setPreferences(false)}>Входящие {inbox?.unread||''}</button>
      <button aria-pressed={preferences} onClick={()=>setPreferences(true)}><Settings2 size={16}/>Подписки</button></div>
      {error&&<div className="alert error" role="alert">{error}</div>}
      {!inbox&&!error&&<p>Загружаем уведомления…</p>}
      {inbox&&(preferences?<section>
        <h3>События в кабинете</h3>
        {roles[user.role]?.map(type=><label key={type}><input type="checkbox" checked={!!inbox.settings[type]} disabled={busy} onChange={e=>void change({settings:{[type]:e.target.checked}})}/>{names[type]}</label>)}
        <hr/><h3>В этом браузере</h3>
        <p>Оповещения приходят, пока кабинет открыт. Содержимое сообщений остаётся внутри платформы.</p>
        {!supported?<p>Браузерные оповещения здесь недоступны.</p>:permission==='denied'?<p>Показ запрещён в настройках браузера. Уведомления остаются в кабинете.</p>:<button className="secondary-button" onClick={toggle}>{enabled?'Выключить оповещения':'Включить оповещения'}</button>}
      </section>:<>
        {unread.length>0&&<button className="notification-read" disabled={busy} onClick={()=>void change({readIds:unread})}><Check size={16}/>Прочитать все в списке</button>}
        {!inbox.items.length&&<p>Новых событий пока нет.</p>}
        {inbox.items.map(item=><article key={item.id} className={item.read?'':'new'}>
          <b>{item.title}</b><p>{item.text}</p>
          <footer><time>{new Date(item.createdAt).toLocaleString('ru-RU',{dateStyle:'medium',timeStyle:'short',timeZone:user.timezone})}</time>
          {!item.read&&<button disabled={busy} onClick={()=>void change({readIds:[item.id]})}>Прочитано</button>}</footer>
        </article>)}
      </>)}
    </dialog>
  </>
}
