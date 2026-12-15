import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFile} from 'node:fs/promises';
import ts from 'typescript';

// Works with distribution builds of Node 22 that lack native type stripping.
async function moduleFromSource(name){
  const source=await readFile(new URL('./src/'+name+'.ts',import.meta.url),'utf8');
  const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
  return import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
}
const {buildReport}=await moduleFromSource('report-model');
const {workbook}=await moduleFromSource('report-xlsx');
const e={studentId:'s',courseId:'c',teacherId:'t',studentName:'=Test()',teacherName:'Учитель',courseTitle:'Курс',groupName:'А',status:'active'};
const ts1='2026-03-01T22:00:00Z';
const task={...e,dueAt:ts1,status:'assigned',overdue:true,title:'Тест',grade:null};
const school={
  enrollments:[e,{...e,studentId:'other',teacherId:'other',groupName:'Б'}],
  lessons:[{...e,id:'l',title:'Тема',startAt:ts1,status:'completed',duration:60,group:'А',attendance:[{status:'present'}]}],
  journal:[{...e,lessonId:'l',startAt:ts1,grade:5,attendance:'present',privateNote:'скрытая заметка'}],
  assignments:[task,task,task,{...task,status:'reviewed',grade:4},{...task,status:'submitted'}],
  completions:[],ledger:[{...e,createdAt:ts1,amount:15050,lessons:1,type:'payment'}],
  balances:[{...e,balance:-1}],payroll:[{teacherId:e.teacherId,teacherName:e.teacherName,lessonId:'l',createdAt:ts1,amount:32000}]
};
const filter={from:'2026-03-02',to:'2026-03-02',teacher:'t',group:'А',course:'c'};
test('school report uses inclusive local dates, excludes reviewed tasks from overdue and isolates groups',()=>{
  const report=buildReport(school,filter,'Asia/Omsk');
  assert.equal(report.risks,1);
  assert.equal(report.attendance,100);
  assert.equal(report.sheets[1].rows.length,2);
  assert.deepEqual(report.sheets[1].rows[1].slice(-4),[5,4,3,-1]);
  assert.equal(report.sheets[7].rows[1].at(-1),150.5);
  assert.equal(report.sheets[3].rows[1].at(-1),320);
  assert.equal(buildReport(school,filter,'UTC').attendance,null);
  assert.equal(buildReport(school,{...filter,group:'Б'},'Asia/Omsk').sheets[1].rows.length,1);
});
test('Excel export preserves strings as text and omits private notes',async()=>{
  const report=buildReport(school,filter,'Asia/Omsk');
  const file=workbook(report.sheets);
  const bytes=await file.text();
  assert.ok(bytes.startsWith('PK'));
  assert.ok(bytes.includes('=Test()'));
  assert.ok(!bytes.includes('<f>'));
  assert.ok(!bytes.includes('скрытая заметка'));
});
