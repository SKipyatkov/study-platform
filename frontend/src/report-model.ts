import type {Sheet} from './report-xlsx';

export type Row=Record<string,any>;
export type Filters={from:string,to:string,course:string,group:string,teacher:string};
export type SchoolData={
  enrollments:Row[],lessons:Row[],assignments:Row[],journal:Row[],completions:Row[],
  ledger:Row[],balances:Row[],payroll:Row[]
};
const pair=(r:Row)=>JSON.stringify([r.studentId,r.courseId]);
const groupName=(r:Row)=>r.groupName??r.group??'';
const distinct=(rows:Row[],field:string)=>new Set(rows.map(r=>r[field])).size;
const sum=(rows:Row[],field:string)=>rows.reduce((n,r)=>n+r[field],0);
const avg=(rows:Row[])=>{
  const graded=rows.filter(r=>Number.isFinite(r.grade));
  return graded.length?Number((sum(graded,'grade')/graded.length).toFixed(2)):null;
};
const late=(r:Row)=>r.overdue&&['assigned','needs_revision'].includes(r.status);
function byStudent(rows:Row[]){
  const map=new Map<string,Row[]>();
  for(const row of rows){
    const id=pair(row);
    if(!map.has(id))map.set(id,[]);
    map.get(id)!.push(row);
  }
  return (r:Row)=>map.get(pair(r))??[];
}
const status:Record<string,string>={assigned:'Не сдано',needs_revision:'На доработке',reviewed:'Проверено',submitted:'На проверке',
  completed:'Завершён',scheduled:'Запланирован',in_progress:'Идёт',cancelled:'Отменён',active:'Обучается',
  payment:'Оплата',lesson:'Урок',reversal:'Сторно',correction:'Корректировка'};
export function buildReport(data:SchoolData,f:Filters,tz:string){
  const calendar=new Intl.DateTimeFormat('sv-SE',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'});
  const date=(v:string)=>calendar.format(new Date(v));
  const inside=(v:string)=>{const d=date(v);return (!f.from||d>=f.from)&&(!f.to||d<=f.to)};
  const match=(r:Row)=>(!f.course||r.courseId===f.course)&&(!f.group||groupName(r)===f.group)&&(!f.teacher||r.teacherId===f.teacher);
  const roster=data.enrollments.filter(match);
  const members=new Map(roster.map(r=>[pair(r),r]));
  const assigned=(r:Row)=>members.has(pair(r));
  const lessons=data.lessons.filter(l=>match(l)&&inside(l.startAt));
  const completed=lessons.filter(l=>l.status==='completed');
  const held=new Set(completed.map(l=>l.id));
  const journal=data.journal.filter(r=>held.has(r.lessonId));
  const marked=journal.filter(r=>['present','absent'].includes(r.attendance));
  const present=marked.filter(r=>r.attendance==='present').length;
  const attendance=marked.length?Math.round(present*100/marked.length):null;
  const homework=data.assignments.filter(r=>assigned(r)&&inside(r.dueAt));
  const finishes=data.completions.filter(r=>assigned(r)&&inside(r.completedAt));
  const ledger=data.ledger.filter(r=>assigned(r)&&inside(r.createdAt));
  const balances=new Map(data.balances.map(r=>[pair(r),r.balance]));
  const homeworkOf=byStudent(homework),journalOf=byStudent(journal);
  const students=roster.map(r=>{
    const tasks=homeworkOf(r),classes=journalOf(r).sort((a,b)=>Date.parse(b.startAt)-Date.parse(a.startAt));
    let streak=0;
    for(const c of classes){if(c.attendance!=='absent')break;streak++}
    const missed=tasks.filter(late).length;
    return {r,streak,missed,classes,tasks,balance:balances.get(pair(r))??null};
  });
  const risks=students.filter(s=>s.streak>=3||s.missed>=3);
  const teachers=new Map(lessons.map(l=>[l.teacherId,l.teacherName]));
  const loads=[...teachers].map(([id,name])=>{
    const done=completed.filter(l=>l.teacherId===id);
    const paid=data.payroll.filter(p=>p.teacherId===id&&held.has(p.lessonId));
    return [name,done.length,sum(done,'duration'),done.filter(l=>l.isMakeup).length,
      lessons.filter(l=>l.teacherId===id&&l.status==='cancelled').length,sum(paid,'amount')/100];
  });
  const summaries:Sheet['rows']=[
    ['Учеников в составе',distinct(roster,'studentId')],
    ['Групп',new Set(roster.filter(r=>r.groupName).map(r=>JSON.stringify([r.courseId,r.groupName]))).size],
    ['Зачислений в базе',roster.length],['Завершений за период',finishes.length],
    ['Уроков завершено',completed.length],['Уроков отменено',lessons.filter(r=>r.status==='cancelled').length],
    ['Отметок присутствия',present],['Отметок отсутствия',marked.length-present],
    ['Посещаемость, %',attendance],['Средняя оценка за урок',avg(journal)],
    ['Средняя оценка за ДЗ',avg(homework)],['Просрочено работ',homework.filter(late).length],
    ['Поступления, ₽',sum(ledger.filter(r=>r.type==='payment'),'amount')/100],
    ['С учётом сторно, ₽',sum(ledger,'amount')/100],
    ['Долг сейчас, занятий',students.reduce((n,s)=>n+Math.max(0,-s.balance),0)],
    ['Остаток сейчас, занятий',students.reduce((n,s)=>n+Math.max(0,s.balance),0)]
  ];
  const byId=new Map(data.lessons.map(l=>[l.id,l]));
  const selection=[f.from||'Без начала',f.to||'Без конца',tz,
    f.course?[...data.enrollments,...data.lessons].find(r=>r.courseId===f.course)?.courseTitle:'Все',
    f.group||'Все',f.teacher?[...data.enrollments,...data.lessons].find(r=>r.teacherId===f.teacher)?.teacherName:'Все'];
  const sheets:Sheet[]=[
    {name:'Сводка',rows:[['Показатель','Значение'],...summaries]},
    {name:'Ученики',rows:[['Ученик','Курс','Группа','Преподаватель','Статус','Посещено','Пропущено','Балл за урок','Балл за ДЗ','Просрочено','Баланс занятий'],
      ...students.map(({r,tasks,classes,missed,balance})=>[r.studentName,r.courseTitle,r.groupName,r.teacherName,status[r.status]??r.status,
        classes.filter(c=>c.attendance==='present').length,classes.filter(c=>c.attendance==='absent').length,avg(classes),avg(tasks),missed,balance])]},
    {name:'Нужна помощь',rows:[['Ученик','Курс','Группа','Пропусков подряд','Просрочено ДЗ','Преподаватель'],
      ...risks.map(({r,streak,missed})=>[r.studentName,r.courseTitle,r.groupName,streak,missed,r.teacherName])]},
    {name:'Нагрузка',rows:[['Преподаватель','Завершено','По плану, мин','Из них отработок, шт.','Отменено','Начислено, ₽'],...loads]},
    {name:'Занятия',rows:[['Дата','Тема','Курс','Группа','Преподаватель','Статус','Присутствовали','Отсутствовали'],
      ...lessons.map(l=>[date(l.startAt),l.title,l.courseTitle,l.group,l.teacherName,status[l.status]??l.status,
        ...['present','absent'].map(a=>l.status==='completed'?l.attendance.filter((r:Row)=>r.status===a).length:null)])]},
    {name:'Домашние задания',rows:[['Срок','Ученик','Курс','Задание','Статус','Балл','Просрочено'],
      ...homework.map(r=>[date(r.dueAt),r.studentName,r.courseTitle,r.title,status[r.status]??r.status,r.grade,late(r)?'Да':'Нет'])]},
    {name:'Завершения',rows:[['Дата','Ученик','Курс','Оценка'],...finishes.map(r=>[date(r.completedAt),r.studentName,r.courseTitle,r.grade])]},
    {name:'Операции',rows:[['Дата','Ученик','Курс','Тип','Занятия','Сумма, ₽'],...ledger.map(r=>[date(r.createdAt),r.studentName,r.courseTitle,status[r.type]??r.type,r.lessons,r.amount/100])]},
    {name:'Начисления',rows:[['Дата урока','Тема','Преподаватель','Дата начисления','Сумма, ₽'],
      ...data.payroll.filter(p=>held.has(p.lessonId)&&(!f.teacher||p.teacherId===f.teacher)).map(p=>{
        const l=byId.get(p.lessonId)!;return [date(l.startAt),l.title,p.teacherName,date(p.createdAt),p.amount/100]
      })]},
    {name:'Фильтры',rows:[['С','По','Часовой пояс','Курс','Группа','Преподаватель'],selection]}
  ];
  return {sheets,attendance,risks:risks.length,grades:[5,4,3,2].map(grade=>({grade,count:homework.filter(r=>r.grade===grade).length}))};
}
