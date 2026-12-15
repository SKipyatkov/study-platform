import {useEffect,useMemo,useState} from 'react';
import {Download,RefreshCw} from 'lucide-react';
import type {Api} from './notifications';
import {buildReport,type SchoolData,type Filters} from './report-model';
import {workbook} from './report-xlsx';
import './reports.css';

const empty:Filters={from:'',to:'',course:'',group:'',teacher:''};
export function Reports({api,tz}:{api:Api,tz:string}){
  const [version,setVersion]=useState(0),[data,setData]=useState<SchoolData>(),[error,setError]=useState('');
  const [filter,setFilter]=useState(empty),[index,setIndex]=useState(0);
  useEffect(()=>{
    let live=true;
    setError('');setData(undefined);
    Promise.all(['/enrollments','/lessons','/assignments','/journal','/completions','/ledger','/payroll'].map(p=>api(p)))
      .then(([e,l,a,j,c,b,p])=>{
        if(live)setData({enrollments:e.enrollments,lessons:l.lessons,assignments:a.assignments,journal:j.rows,
          completions:c.completions,ledger:b.entries,balances:b.balances,payroll:p.entries});
      }).catch(e=>{if(live)setError(e.message)});
    return ()=>{live=false};
  },[api,version]);
  const invalid=!!filter.from&&!!filter.to&&filter.from>filter.to;
  const report=useMemo(()=>data&&!invalid?buildReport(data,filter,tz):null,[data,invalid,filter,tz]);
  const roster=data?[...data.enrollments,...data.lessons]:[];
  const options={
    course:new Map(roster.map(r=>[r.courseId,r.courseTitle])),
    group:new Map(roster.filter(r=>!filter.course||r.courseId===filter.course).map(r=>r.groupName??r.group).filter(Boolean).map(g=>[g,g])),
    teacher:new Map(roster.map(r=>[r.teacherId,r.teacherName]))
  };
  function choose(key:keyof typeof options,label:string){
    return <label>{label}<select value={filter[key]} onChange={e=>setFilter({...filter,[key]:e.target.value,...(key==='course'?{group:''}:{})})}>
      <option value="">Все</option>{[...options[key]].sort((a,b)=>a[1].localeCompare(b[1],'ru')).map(([id,name])=><option key={id} value={id}>{name}</option>)}
    </select></label>
  }
  function download(){
    if(!report)return;
    const link=document.createElement('a');
    link.href=URL.createObjectURL(workbook(report.sheets));
    link.download='master-koda-'+(filter.from||'start')+'-'+(filter.to||'end')+'.xlsx';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
  }
  const sheet=report?.sheets[index];
  const total=report?.grades.reduce((n,g)=>n+g.count,0)??0;
  return <div className="reports">
    <section className="panel">
      <div className="report-filters">
        <label>С<input type="date" value={filter.from} onChange={e=>setFilter({...filter,from:e.target.value})}/></label>
        <label>По<input type="date" value={filter.to} onChange={e=>setFilter({...filter,to:e.target.value})}/></label>
        {choose('course','Курс')}{choose('group','Группа')}{choose('teacher','Преподаватель')}
      </div>
      <div className="report-tools">
        <button className="primary-button" disabled={!report} onClick={download}><Download size={17}/>Скачать Excel</button>
        <button className="secondary-button" onClick={()=>setVersion(version+1)} disabled={!error&&!data}><RefreshCw size={15}/>Обновить</button>
        <button className="text-button" onClick={()=>setFilter(empty)}>Сбросить фильтры</button>
      </div>
      {error?<p role="alert">{error}</p>:!data?<p role="status">Загружаем отчёты…</p>:invalid?<p role="alert">Конец периода раньше начала.</p>:
        <p>Период включает обе даты по времени {tz}. Уроки и начисления учитываются по дате занятия, ДЗ по сроку сдачи, остальные операции по дате записи. Состав, зачисления и баланс показаны на сегодня.</p>}
    </section>
    {report&&sheet&&<>
      <section className="panel report-summary">
        <div><h3>Посещаемость</h3><strong>{report.attendance===null?'—':report.attendance+'%'}</strong><p>По отметкам завершённых уроков</p></div>
        <div><h3>Оценки за домашние задания</h3>
          {total?report.grades.map(g=><div key={g.grade} className="report-bar"><span>{g.grade}</span>
            <progress aria-label={'Оценка '+g.grade} value={g.count} max={total}/><span>{g.count}</span></div>):<p>Проверенных работ пока нет</p>}
        </div>
        <div><h3>Нужна помощь</h3><button className="text-button" onClick={()=>setIndex(2)}>По курсам · {report.risks}</button>
          <p>Три пропуска подряд или три просроченных ДЗ по одному курсу за период</p></div>
      </section>
      <section className="panel">
        <label className="report-select">Отчёт на экране<select value={index} onChange={e=>setIndex(Number(e.target.value))}>
          {report.sheets.map((s,i)=><option key={s.name} value={i}>{s.name}</option>)}
        </select></label>
        <p>В Excel попадут все разделы с выбранными фильтрами. Средний балл учитывает только выставленные оценки.</p>
        {sheet.rows.length===1?<p role="status">По выбранным условиям записей нет.</p>:
          <div className="report-scroll" tabIndex={0}><table aria-label={sheet.name}>
            <thead><tr>{sheet.rows[0].map((v,i)=><th key={i}>{v}</th>)}</tr></thead>
            <tbody>{sheet.rows.slice(1).map((row,i)=><tr key={i}>{row.map((v,j)=><td key={j}>{typeof v==='number'?v.toLocaleString('ru-RU'):v??'—'}</td>)}</tr>)}</tbody>
          </table></div>}
      </section>
    </>}
  </div>
}
