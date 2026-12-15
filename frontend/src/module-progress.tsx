import {useEffect, useState} from 'react';

type Progress = {total:number,canManage:boolean,completed:{number:number,grade:number}[]};
type Props = {profile:{studentId:string,courseId:string},api:(path:string,data?:any)=>Promise<any>,onSaved:()=>Promise<void>};
export function ModuleProgress(props:Props){
  return <ModuleDetail key={JSON.stringify([props.profile.studentId,props.profile.courseId])} {...props}/>;
}
function ModuleDetail({profile,api,onSaved}:Props){
  const path='/enrollments/'+encodeURIComponent(profile.studentId)+'/'+encodeURIComponent(profile.courseId)+'/modules';
  const [state,setState]=useState<Progress>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  useEffect(()=>{
    let live=true;
    api(path).then(data=>{if(live)setState(data)}).catch(e=>{if(live)setError(e.message)});
    return ()=>{live=false};
  },[path,api]);
  const remaining=Array.from({length:state?.total??0},(_,i)=>i+1).filter(n=>!state?.completed.some(m=>m.number===n));
  return <section className="panel"><h3>Модули курса</h3>
    {error&&<p role="alert">{error}</p>}
    {state&&<>
      <p>Завершено {state.completed.length} из {state.total}</p>
      {state.completed.map(m=><p key={m.number}>Модуль {m.number} · оценка {m.grade}</p>)}
      {state.canManage&&remaining.length>0&&<form key={state.completed.length} onSubmit={async e=>{
        e.preventDefault();
        const form=new FormData(e.currentTarget);
        setError('');setBusy(true);
        try{
          setState(await api(path,{number:Number(form.get('number')),grade:Number(form.get('grade'))}));
          await onSaved();
        }catch(e){setError((e as Error).message)}finally{setBusy(false)}
      }}>
        <div className="form-row"><label>Модуль<select name="number" required defaultValue=""><option value="">Выберите</option>{remaining.map(n=><option key={n}>{n}</option>)}</select></label>
        <label>Оценка за модуль<select name="grade" required defaultValue=""><option value="">Выберите</option>{[5,4,3,2].map(n=><option key={n}>{n}</option>)}</select></label></div>
        <p>После завершения ученик получит 25 XP и 10 монет. Изменить оценку здесь нельзя.</p>
        <button className="secondary-button" disabled={busy}>Завершить модуль</button>
      </form>}
    </>}
  </section>;
}
