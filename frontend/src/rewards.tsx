import {useEffect, useRef, useState, type FormEvent} from 'react';
import {Award, Coins, Gift, History, Medal, Sparkles, Trophy} from 'lucide-react';
import {guardEditorUnload,setUnsavedSource} from './editor-state';
import './rewards.css';
import {ModuleProgress} from './module-progress';

type Standing = {name:string,xp:number,rank:number,self:boolean};
type Profile = {
  studentId:string,studentName:string,courseId:string,courseTitle:string,group:string,
  xp:number,coins:number,level:number,nextLevelXp:number,
  monthly:Standing[],overall:Standing[],
  achievements:{title:string,createdAt:string}[],
  history:{id:string,title:string,xp:number,coins:number,reason:string,authorName:string,createdAt:string}[]
};
type Props = {
  api:(path:string,body?:Record<string,unknown>)=>Promise<any>,
  role:string,selectedChild:string,tz:string,refresh:object
};
const profileKey=(p:Profile)=>JSON.stringify([p.studentId,p.courseId]);
const amount=(n:number)=>n.toLocaleString('ru-RU',{signDisplay:'exceptZero'});

export function Rewards({api,role,selectedChild,tz,refresh}:Props){
  const [profiles,setProfiles]=useState<Profile[]>([]);
  const [selected,select]=useState('');
  const [period,setPeriod]=useState<'monthly'|'overall'>('monthly');
  const [revision,reload]=useState(0);
  const [loading,setLoading]=useState(true);
  const [locked,setLocked]=useState(false);
  const [error,setError]=useState('');
  const staff=role==='admin'||role==='teacher';
  useEffect(()=>{
    let active=true;
    setLoading(true);
    setError('');
    api('/rewards').then(({profiles}:{profiles:Profile[]})=>{
      if(active)setProfiles(role==='parent'?profiles.filter(p=>p.studentId===selectedChild):profiles);
    }).catch(err=>{if(active)setError(err.message)}).finally(()=>{if(active)setLoading(false)});
    return ()=>{active=false};
  },[api,refresh,revision,role,selectedChild]);
  const p=profiles.find(row=>profileKey(row)===selected)??profiles[0];
  const date=(iso:string)=>new Date(iso).toLocaleDateString('ru-RU',{day:'numeric',month:'short',year:'numeric',timeZone:tz});
  return <div className="rewards" aria-busy={loading}>
    <div className="page-heading"><div><div className="eyebrow">МАСТЕР КОДА / ПРОГРЕСС</div>
      <h1>{staff?'Награды учеников':role==='parent'?'Достижения ребёнка':'Мои достижения'}</h1>
      <p>Уровень и монеты общие для всех курсов. Ниже показаны результаты выбранного курса.</p>
    </div></div>
    {error&&<div role="alert" className="alert error">{error}<button onClick={()=>reload(v=>v+1)}>Повторить</button></div>}
    {!p&&!error&&<div className="panel empty">{loading?'Загружаем достижения…':'После зачисления здесь появятся результаты обучения.'}</div>}
    {p&&<>
      <label className="reward-select">{staff?'Ученик и курс':'Курс и группа'}
        <select disabled={locked} value={profileKey(p)} onChange={e=>select(e.target.value)}>
          {profiles.map(row=><option key={profileKey(row)} value={profileKey(row)}>{staff?row.studentName+' · ':''}{row.courseTitle} · {row.group}</option>)}
        </select>
      </label>
      <div className="reward-hero">
        <div className="reward-level"><div className="reward-medal"><Trophy size={36}/></div>
          <div><div className="reward-kicker">{p.studentName}</div><h2>Уровень {p.level}</h2>
          <progress aria-label="Прогресс уровня" max={100} value={Math.max(0,100-(p.nextLevelXp-p.xp))}/>
          <div className="reward-meter"><b>{p.xp} XP</b><span>До следующего уровня ещё {p.nextLevelXp-p.xp} XP</span></div></div>
        </div>
        <div className="reward-shop"><div className="reward-kicker"><Gift size={16}/> Магазин наград</div>
          <h2><Coins size={24}/>{p.coins.toLocaleString('ru-RU')} <small>монет</small></h2><span>Скоро открытие</span>
        </div>
      </div>
      <div className="reward-grid">
        <div>
          <section className="panel"><h3><Award/>Достижения курса</h3>
            {p.achievements.length?p.achievements.map((a,i)=><div className="reward-row" key={i}><span className="reward-badge"><Medal/></span><div><b>{a.title}</b><small>{date(a.createdAt)}</small></div></div>):<p>Первое зачтённое задание на курсе откроет достижение и принесёт 5 монет.</p>}
          </section>
          <ModuleProgress key={profileKey(p)} profile={p} api={api} onSaved={async()=>reload(v=>v+1)}/>
          {staff&&<ManualReward key={profileKey(p)} profile={p} api={api} lock={setLocked} refresh={()=>reload(v=>v+1)}/>}
          <section className="panel"><h3><History/>История наград</h3>
            {!p.history.length&&<p>Здесь появятся начисления за посещение, зачтённые работы и завершение курса.</p>}
            {p.history.map(e=><div key={e.id} className="reward-row"><div><b>{e.title}</b>
              {e.reason&&<p>{e.reason}</p>}<small>{date(e.createdAt)}{e.authorName?' · '+e.authorName:''}</small></div>
              <div className="reward-delta">{e.xp!==0&&<b>{amount(e.xp)} XP</b>}{e.coins!==0&&<b>{amount(e.coins)} <Coins size={15} aria-label="монет"/></b>}</div></div>)}
          </section>
        </div>
        {role!=='parent'&&<section className="panel reward-rank">
          <h3><Trophy/>Рейтинг группы</h3><p>{p.group}</p>
          <div className="reward-tabs" role="group" aria-label="Период рейтинга">
            <button aria-pressed={period==='monthly'} onClick={()=>setPeriod('monthly')}>За месяц</button>
            <button aria-pressed={period==='overall'} onClick={()=>setPeriod('overall')}>За всё время</button>
          </div>
          {!p[period].length&&<p>Результатов пока нет.</p>}
          {p[period].map((r,i)=><div key={i} className={'reward-row reward-standing'+(r.self?' current':'')}>
            <b aria-label={'Место '+r.rank}>{r.rank}</b><span>{r.name}{r.self&&role==='student'?' · ты':''}</span><b>{r.xp} XP</b>
          </div>)}
          <p className="reward-note">Место зависит только от опыта на этом курсе. При равном опыте место одинаковое. Месяц считается по омскому времени.</p>
        </section>}
      </div>
    </>}
  </div>
}

type Grant={studentId:string,courseId:string,xp:number,coins:number,reason:string,idempotencyKey:string};
function ManualReward({profile,api,lock,refresh}:{profile:Profile,api:Props['api'],lock:(v:boolean)=>void,refresh:()=>void}){
  const [xp,setXp]=useState('0'), [coins,setCoins]=useState('0'), [reason,setReason]=useState('');
  const [pending,setPending]=useState<Grant|null>(null);
  const [busy,setBusy]=useState(false), [error,setError]=useState(''), [success,setSuccess]=useState('');
  const sending=useRef(false);
  useEffect(()=>{
    const dirty=!!pending||!!reason.trim()||Number(xp)>0||Number(coins)>0;
    setUnsavedSource('manual-reward',dirty);
    window.addEventListener('beforeunload',guardEditorUnload);
    return ()=>{setUnsavedSource('manual-reward',false);window.removeEventListener('beforeunload',guardEditorUnload)};
  },[xp,coins,reason,pending]);
  async function submit(event:FormEvent){
    event.preventDefault();
    if(sending.current)return;
    const grant=pending??{studentId:profile.studentId,courseId:profile.courseId,xp:Number(xp),coins:Number(coins),reason:reason.trim(),idempotencyKey:crypto.randomUUID()};
    sending.current=true;
    lock(true);setBusy(true);setPending(grant);setError('');setSuccess('');
    try{
      await api('/rewards',grant);
      setXp('0');setCoins('0');setReason('');setPending(null);lock(false);
      setSuccess('Награда начислена.');refresh();
    }catch(err){
      const e=err as Error&{status?:number};
      if(e.status&&e.status<500){setPending(null);lock(false);setError(e.message)}
      else setError('Сервер не подтвердил начисление. Повторите тот же запрос, чтобы избежать дубля.');
    }finally{setBusy(false);sending.current=false}
  }
  return <form className="panel" onSubmit={submit}>
    <h3><Sparkles/>Наградить ученика</h3><p>{profile.studentName} · {profile.group}</p>
    <div className="reward-inputs">
      <label>Опыт, XP<input type="number" disabled={!!pending} value={xp} min={0} max={10000} required onChange={e=>setXp(e.target.value)}/></label>
      <label>Монеты<input type="number" disabled={!!pending} value={coins} min={0} max={10000} required onChange={e=>setCoins(e.target.value)}/></label>
    </div>
    <label>Причина награды<textarea disabled={!!pending} value={reason} onChange={e=>setReason(e.target.value)} required maxLength={500} placeholder="Например, за помощь одногруппнику" rows={2}/></label>
    {error&&<div className="alert error" role="alert">{error}</div>}
    {success&&<p role="status">{success}</p>}
    <button className="primary-button" disabled={busy||!reason.trim()||!(Number(coins)||Number(xp))}><Gift size={16}/>{busy?'Начисляем…':pending?'Повторить начисление':'Начислить награду'}</button>
  </form>
}
