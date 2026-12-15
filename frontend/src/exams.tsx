import {useCallback,useEffect,useRef,useState} from 'react';
import {Clock,Download,Plus,RefreshCw,Trash2} from 'lucide-react';
import type {Api} from './notifications';
import './exams.css';

type Row=Record<string,any>;
type FileData={name:string,data:string};
type Answer={text:string,file?:FileData};
type Answers=Record<string,Answer>;
type Question={id:string,type:'short'|'code'|'file',prompt:string,points:number,attachment?:FileData,answer?:string,explanation?:string};
type Grade={points:number,comment:string};
type Attempt={revision:number,id:string,title:string,examId:string,studentId:string,studentName:string,endsAt:string,status:'active'|'pending'|'graded',questions:Question[],answers:Answers,grades?:Record<string,Grade>,score?:number,maxScore:number};
type Listing={now:string,activeId:string|null,attempts:Attempt[],exams:Row[],courses:Row[],students:Row[]};
const types={short:'Краткий ответ',code:'Код программы',file:'Файл решения'};
const examSignal='mk-exam-change';

export function useExamGate(api:Api,id?:string){
  const [state,setState]=useState<{owner:string,activeId:string|null}>(),[error,setError]=useState('');
  const generation=useRef(0);
  const announce=useCallback((activeId:string|null)=>{
    if(!id)return;
    ++generation.current;
    setState({owner:id,activeId});
    try{localStorage.setItem(examSignal,crypto.randomUUID())}catch{/* Polling also works without storage. */}
  },[id]);
  useEffect(()=>{
    setState(undefined);setError('');
    if(!id)return;
    let requested=0,accepted=0;
    async function check(){
      const seq=generation.current;
      const call=++requested;
      try{
        const {activeId}=await api('/exams/status');
        if(seq!==generation.current||call<accepted)return;
        accepted=call;
        setState(old=>old?.owner===id&&old?.activeId===activeId?old:{owner:id!,activeId});
        setError('');
      }catch(e){
        if(seq!==generation.current||call<accepted)return;
        accepted=call;
        if((e as Row).status===401)location.reload();
        setError('Не удалось проверить экзаменационную попытку. Проверьте соединение.');
      }
    }
    const changed=(e:StorageEvent)=>{if(e.key===examSignal)void check()};
    void check();
    const timer=setInterval(()=>{if(!document.hidden)void check()},4000);
    window.addEventListener('focus',check);window.addEventListener('storage',changed);
    document.addEventListener('visibilitychange',check);
    return ()=>{++generation.current;clearInterval(timer);window.removeEventListener('focus',check);window.removeEventListener('storage',changed);document.removeEventListener('visibilitychange',check)};
  },[id,api]);
  const activeId=id&&state?.owner===id?state.activeId:null;
  return {locked:!!id&&(state?.owner!==id||!!activeId),activeId,announce,error};
}

function DownloadFile({file}:{file:FileData}){
  function get(){
    const url=URL.createObjectURL(new Blob([Uint8Array.from(atob(file.data),c=>c.charCodeAt(0))],{type:'application/octet-stream'}));
    const a=document.createElement('a');a.href=url;a.download=file.name;a.click();
    setTimeout(()=>URL.revokeObjectURL(url),2000);
  }
  return <button type="button" className="secondary-button" onClick={get}><Download size={15}/>{file.name}</button>
}
function Upload({file,change,title}:{file?:FileData,change:(f?:FileData)=>void,title:string}){
  const [error,setError]=useState('');
  return <div><label>{title} · до 512 КБ
    <input type="file" onChange={async e=>{
      const input=e.currentTarget,f=input.files?.[0];input.value='';if(!f)return;
      setError('');
      if(!f.size||f.size>524288)return setError('Выберите непустой файл до 512 КБ.');
      input.disabled=true;
      try{
        const bytes=new Uint8Array(await f.arrayBuffer());
        let binary='';
        for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        change({name:f.name,data:btoa(binary)});
      }catch{setError('Не удалось прочитать файл.')}finally{input.disabled=false}
    }}/>
  </label>{error&&<p role="alert">{error}</p>}
  {file&&<div className="ex-row"><DownloadFile file={file}/><button type="button" className="secondary-button" onClick={()=>change(undefined)}>Убрать файл</button></div>}</div>
}
type Gate=ReturnType<typeof useExamGate>;
type Send=(path:string,data:Row)=>Promise<void>;
export function Exams({api,user,gate}:{api:Api,user:Row,gate:Gate}){
  const [data,setData]=useState<Listing>(),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
  const [target,setTarget]=useState<Record<string,string>>({});
  const student=user.role==='student',admin=user.role==='admin';
  function accept(r:Listing){
    setData(r);
    if(student&&gate.activeId!==r.activeId)gate.announce(r.activeId);
  }
  async function load(){
    setBusy(true);setError('');
    try{accept(await api('/exams'))}catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  useEffect(()=>{void load()},[api,user.id]);
  const send:Send=async(path,body)=>{
    setBusy(true);setError('');setNotice('');
    try{accept(await api('/exams'+path,body));setNotice(path.endsWith('/grade')?'Результат опубликован.':path?'Попытка началась.':'Вариант опубликован.')}
    catch(e){setError((e as Error).message);throw e}finally{setBusy(false)}
  };
  if(gate.activeId){
    const attempt=data?.attempts.find(a=>a.id===gate.activeId);
    return attempt&&data?<Taking api={api} gate={gate} attempt={attempt} now={data.now}/>:<section className="panel">
      {error?<><p role="alert">{error}</p><button className="primary-button" onClick={load}>Повторить</button></>:<p>Загружаем ответы…</p>}
    </section>
  }
  const date=(v:string)=>new Date(v).toLocaleString('ru-RU',{timeZone:user.timezone,dateStyle:'short',timeStyle:'short'});
  return <div className="exams">
    <div className="ex-row"><h1>Пробные экзамены</h1><button className="secondary-button" disabled={busy} onClick={load}><RefreshCw size={15}/>Обновить</button></div>
    {error&&<p className="alert error" role="alert">{error}</p>}{notice&&<p role="status" className="alert">{notice}</p>}
    {data&&<>
      {admin&&<Builder courses={data.courses} send={send} busy={busy}/>}
      {student&&<p>Время идёт даже при закрытой вкладке. Во время экзамена материалы и переписка недоступны. На каждый вариант есть одна попытка.</p>}
      {user.role==='teacher'&&<p>Запустить пробник для ученика можно во время занятия по его курсу.</p>}
      {data.attempts.filter(a=>a.status!=='active'&&!data.exams.some(ex=>ex.id===a.examId)).map(a=><section className="panel" key={a.id}><h2>{a.title}</h2><Result a={a} teacher={user.role==='teacher'} send={send} busy={busy}/></section>)}
      {!data.exams.length&&<div className="panel">Доступных вариантов пока нет.</div>}
      {data.exams.map(ex=>{
        const attempt=student&&data.attempts.find(a=>a.examId===ex.id);
        const students=student?[]:data.students.filter(s=>s.courseId===ex.courseId&&s.lessonActive&&!data.attempts.some(a=>a.examId===ex.id&&a.studentId===s.id));
        const start=()=>{if(confirm(student?'Начать пробник сейчас? Время нельзя поставить на паузу.':'Начать пробник для выбранного ученика? Его доступ к материалам и чату временно закроется.'))void send('/'+ex.id+'/start',student?{}:{studentId:target[ex.id]}).catch(()=>{})};
        return <article className="panel" key={ex.id}>
          <div className="eyebrow">{ex.kind} · {data.courses.find(c=>c.id===ex.courseId)?.title}</div>
          <div className="ex-row"><h2>{ex.title}</h2><strong><Clock size={15}/> {ex.duration} мин</strong></div>
          <p>Заданий в варианте — {ex.count}. Вход с {date(ex.opensAt)} до {date(ex.closesAt)}.</p>
          {student&&!attempt&&<button disabled={busy||!ex.available} className="primary-button" onClick={start}>{ex.available?'Начать пробник':'Вход закрыт'}</button>}
          {user.role==='teacher'&&students.length>0&&<div className="ex-row"><select aria-label="Ученик" value={target[ex.id]||''} onChange={e=>setTarget({...target,[ex.id]:e.target.value})}><option value="">Выберите ученика</option>{students.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select><button className="primary-button" disabled={busy||!students.some(s=>s.id===target[ex.id])} onClick={start}>Начать на уроке</button></div>}
          {admin&&ex.questions&&<details><summary>Посмотреть банк заданий</summary>{ex.questions.map((q:Question,i:number)=><Prompt key={i} q={q} i={i}/>)}</details>}
          {data.attempts.filter(a=>a.examId===ex.id&&(student||a.status!=='active')).map(a=><Result key={a.id} a={a} teacher={user.role==='teacher'} send={send} busy={busy}/>)}
        </article>
      })}
    </>}
  </div>
}

function Prompt({q,i}:{q:Question,i:number}){
  return <div className="ex-prompt">
    <strong>Задание {i+1} · {types[q.type]} · {q.points} б.</strong>
    <p>{q.prompt}</p>
    {q.attachment&&<DownloadFile file={q.attachment}/>}
  </div>
}

function Taking({attempt,api,now,gate}:{attempt:Attempt,api:Api,now:string,gate:Gate}){
  const [answers,setAnswers]=useState<Answers>(attempt.answers),[index,setIndex]=useState(0);
  const [deadline]=useState(()=>performance.now()+Date.parse(attempt.endsAt)-Date.parse(now));
  const remaining=()=>Math.max(0,Math.ceil((deadline-performance.now())/1000));
  const [submitting,setSubmitting]=useState(false),[left,setLeft]=useState(remaining),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[conflict,setConflict]=useState(false);
  const pending=useRef<Answers>({}),revision=useRef(attempt.revision),saving=useRef(false);
  const q=attempt.questions[index],value=answers[q.id]||{text:''};
  const filled=(id:string)=>!!answers[id]?.file||!!answers[id]?.text?.trim();
  const done=attempt.questions.filter(x=>filled(x.id)).length;
  function change(patch:Partial<Answer>){
    const next={...value,...patch};
    pending.current[q.id]=next;
    setAnswers(prev=>({...prev,[q.id]:next}));setDirty(true);setError('');
  }
  async function save(submit:boolean){
    if(saving.current||conflict||!remaining())return;
    if(submit&&!confirm('Завершить экзамен? Заполнено '+done+' из '+attempt.questions.length+'. После сдачи ответы изменить нельзя.'))return;
    saving.current=true;setSubmitting(submit);
    const batch={...pending.current};
    setBusy(true);setError('');
    try{
      const data:Listing=await api('/exams/'+attempt.id+(submit?'/submit':'/save'),{revision:revision.current,answers:batch});
      if(data.activeId!==attempt.id){gate.announce(data.activeId);return}
      const updated=data.attempts.find(a=>a.id===attempt.id)!;
      revision.current=updated.revision;
      for(const id in batch)if(batch[id]===pending.current[id])delete pending.current[id];
      setDirty(!!Object.keys(pending.current).length);
    }catch(e){
      if((e as Row).status===409)setConflict(true);
      setError((e as Error).message);
    }finally{setBusy(false);setSubmitting(false);saving.current=false}
  }
  useEffect(()=>{
    const timer=setInterval(()=>setLeft(remaining()),300);
    return ()=>clearInterval(timer);
  },[deadline]);
  useEffect(()=>{
    if(!left)void api('/exams/status').then(({activeId})=>{if(activeId!==attempt.id)gate.announce(activeId)}).catch(()=>{})
  },[left,api,attempt.id,gate.announce]);
  useEffect(()=>{
    if(!dirty||busy||error||conflict)return;
    const timer=setTimeout(()=>void save(false),350);
    return ()=>clearTimeout(timer);
  },[answers,dirty,busy,error,conflict]);
  useEffect(()=>{
    if(!dirty)return;
    const warn=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue=''};
    window.addEventListener('beforeunload',warn);
    return ()=>window.removeEventListener('beforeunload',warn);
  },[dirty]);
  return <div className="exams">
    <div className="ex-row"><h1>{attempt.title}</h1>
      <strong className={'ex-time'+(left<=60?' ex-urgent':'')} role="timer"><Clock size={18}/>{Math.floor(left/60)}:{String(left%60).padStart(2,'0')}</strong>
    </div>
    <p>Заполнено {done} из {attempt.questions.length}. По окончании времени сервер примет последние сохранённые ответы.</p>
    <div className="ex-pages">{attempt.questions.map((task,i)=><button key={task.id} aria-current={index===i?'step':undefined} aria-label={'Задание '+(i+1)+(filled(task.id)?', заполнено':'')} className={index===i?'primary-button':'secondary-button'} onClick={()=>setIndex(i)}>{i+1}{filled(task.id)?' ✓':''}</button>)}</div>
    <section className="panel" key={q.id}>
      <Prompt q={q} i={index}/>
      <fieldset disabled={!left||conflict||submitting}>
        <label>{q.type==='file'?'Комментарий к решению':'Ответ'}
          {q.type==='short'?<input autoComplete="off" maxLength={10000} value={value.text} onChange={e=>change({text:e.target.value})}/>:<textarea spellCheck={false} rows={q.type==='code'?10:3} maxLength={10000} value={value.text} onChange={e=>change({text:e.target.value})}/>}
        </label>
        {q.type==='file'&&<Upload title="Файл решения, всего до 1 МБ" file={value.file} change={file=>change({file})}/>}
      </fieldset>
      <div className="ex-row">
        <span role="status">{!left?'Время истекло. Проверяем статус сдачи…':busy?'Сохраняем…':dirty?'Изменения не сохранены':'Ответы синхронизированы'}</span>
        {index+1<attempt.questions.length&&<button className="secondary-button" onClick={()=>setIndex(index+1)}>Следующее задание</button>}
      </div>
    </section>
    {(error||gate.error)&&<div className="alert error" role="alert">{error||gate.error}
      {conflict?<button className="secondary-button" onClick={()=>location.reload()}>Загрузить ответы сервера</button>:<button className="secondary-button" disabled={busy||!left} onClick={()=>save(false)}>Повторить сохранение</button>}
    </div>}
    <button className="primary-button" disabled={busy||!left||conflict} onClick={()=>save(true)}>Сдать работу</button>
  </div>
}

function Result({a,teacher,send,busy}:{a:Attempt,teacher:boolean,send:Send,busy:boolean}){
  const [grades,setGrades]=useState<Record<string,Grade>>({});
  const review=a.status==='pending'&&teacher;
  if(a.status==='pending'&&!teacher)return <p>{a.studentName} · Работа на проверке. Баллы и разбор появятся после полной проверки.</p>
  return <details className="ex-result"><summary>{a.studentName} · {review?'Проверить работу':'Результат — '+a.score+' из '+a.maxScore+' б.'}</summary>
    <form onSubmit={async e=>{
      e.preventDefault();
      if(review&&confirm('Опубликовать результат для ученика?'))await send('/'+a.id+'/grade',{grades}).catch(()=>{});
    }}>
      {a.questions.map((q,i)=>{
        const answer=a.answers[q.id],grade=a.grades?.[q.id];
        return <article key={q.id}>
          <Prompt q={q} i={i}/>
          <p>Ответ ученика</p><pre>{answer?.text||'Без текста'}</pre>
          {answer?.file&&<DownloadFile file={answer.file}/>}
          {q.answer&&<p>Верный ответ — {q.answer}</p>}
          {q.explanation&&<p>Разбор. {q.explanation}</p>}
          {review&&q.type!=='short'?<div className="ex-fields">
            <label>Баллы из {q.points}<input type="number" required min={0} max={q.points} onChange={e=>setGrades({...grades,[q.id]:{comment:grades[q.id]?.comment??'',points:Number(e.target.value)}})}/></label>
            <label>Комментарий<input maxLength={2000} onChange={e=>setGrades({...grades,[q.id]:{points:grades[q.id]?.points??0,comment:e.target.value}})}/></label>
          </div>:grade&&<p><b>{grade.points} из {q.points} б.</b> {grade.comment}</p>}
        </article>
      })}
      {review&&<button className="primary-button" disabled={busy}>Опубликовать результат</button>}
    </form>
  </details>
}

const question=():Question=>({id:crypto.randomUUID(),type:'short',prompt:'',points:1,answer:'',explanation:''});
function Builder({courses,send,busy}:{courses:Row[],send:Send,busy:boolean}){
  const [tasks,setTasks]=useState<Question[]>(()=>[question()]),[random,setRandom]=useState(false);
  const local=(days:number)=>new Date(Date.now()+days*86400000-new Date().getTimezoneOffset()*60000).toISOString().slice(0,16);
  function edit(id:string,patch:Partial<Question>){setTasks(old=>old.map(q=>q.id===id?{...q,...patch}:q))}
  return <details className="panel"><summary>Создать вариант</summary>
    <form onSubmit={async e=>{
      e.preventDefault();
      const form=e.currentTarget,fields=Object.fromEntries(new FormData(form));
      const body={...fields,duration:Number(fields.duration),count:random?Number(fields.count):undefined,
        opensAt:new Date(String(fields.opensAt)).toISOString(),closesAt:new Date(String(fields.closesAt)).toISOString(),
        questions:tasks.map(({id,answer,...q})=>({...q,answer:q.type==='short'?answer:undefined}))};
      try{
        await send('',body);form.reset();setTasks([question()]);setRandom(false);
        form.closest('details')?.removeAttribute('open');
      }catch{window.scrollTo(0,0)}
    }}>
      <label>Название<input name="title" required maxLength={150}/></label>
      <div className="ex-fields">
        <label>Курс<select name="courseId" required><option value="">Выберите курс</option>{courses.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}</select></label>
        <label>Экзамен<select name="kind"><option>ОГЭ</option><option>ЕГЭ</option></select></label>
        <label>Длительность, мин<input name="duration" type="number" defaultValue="45" required min={1} max={360}/></label>
      </div>
      <div className="ex-fields">
        <label>Открыть по местному времени<input name="opensAt" type="datetime-local" required defaultValue={local(0)}/></label>
        <label>Закрыть по местному времени<input name="closesAt" type="datetime-local" required defaultValue={local(7)}/></label>
      </div>
      <h3>Банк заданий</h3>
      <p>До 50 заданий. Общий объём вложений до 1 МБ. Краткие ответы проверяет система, код и файлы — преподаватель.</p>
      <div className="ex-fields">
        <label>Состав варианта<select value={random?'random':'all'} onChange={e=>setRandom(e.target.value==='random')}><option value="all">Все задания по порядку</option><option value="random">Случайный набор</option></select></label>
        {random&&<label>Сколько заданий выбрать<input name="count" type="number" defaultValue={1} min={1} max={tasks.length} required/></label>}
      </div>
      {tasks.map((q,i)=><fieldset key={q.id}>
        <div className="ex-row"><b>Задание {i+1}</b><button type="button" className="secondary-button" disabled={tasks.length===1} onClick={()=>setTasks(tasks.filter(x=>x.id!==q.id))}><Trash2 size={15}/>Удалить</button></div>
        <div className="ex-fields">
          <label>Тип ответа<select value={q.type} onChange={e=>edit(q.id,{type:e.target.value as Question['type']})}>{Object.entries(types).map(([v,t])=><option key={v} value={v}>{t}</option>)}</select></label>
          <label>Баллы<input type="number" required min={1} max={100} defaultValue={q.points} onChange={e=>edit(q.id,{points:Number(e.target.value)})}/></label>
        </div>
        <label>Условие<textarea required rows={3} maxLength={10000} value={q.prompt} onChange={e=>edit(q.id,{prompt:e.target.value})}/></label>
        <Upload title="Файл к условию" file={q.attachment} change={attachment=>edit(q.id,{attachment})}/>
        {q.type==='short'&&<label>Верный ответ<input maxLength={10000} required value={q.answer} onChange={e=>edit(q.id,{answer:e.target.value})}/></label>}
        <label>Разбор<textarea rows={2} maxLength={10000} value={q.explanation} onChange={e=>edit(q.id,{explanation:e.target.value})}/></label>
      </fieldset>)}
      <div className="ex-row">
        <button type="button" className="secondary-button" disabled={tasks.length>=50} onClick={()=>setTasks([...tasks,question()])}><Plus size={16}/>Добавить задание</button>
        <button className="primary-button" disabled={busy}>Опубликовать вариант</button>
      </div>
    </form>
  </details>
}
