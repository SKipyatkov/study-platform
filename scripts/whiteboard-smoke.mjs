import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { collaborationFixture } from './collaboration-smoke.mjs';

export const whiteboardPath='/lessons/lesson-python/whiteboard';
export const rectangle=(x=10)=>({kind:'rect',color:'#7c3aed',width:3,x,y:20,w:80,h:40});
export const operation=(type,fields={})=>({operationId:randomUUID(),type,...fields});
export async function whiteboardFixture(options={}){
  const f=await collaborationFixture(options);
  return {...f,board:(account='teacher')=>f.request(whiteboardPath,account),op:(account,body)=>f.request(whiteboardPath,account,body),start:()=>f.request('/lessons/lesson-python/start','teacher',{})};
}
export async function runWhiteboardSmoke(){
  const f=await whiteboardFixture();
  try{
    assert.equal((await f.start()).status,200);
    const request=operation('add',{element:rectangle()}),first=await f.op('teacher',request);assert.equal(first.status,200);
    const retry=await f.op('teacher',request);assert.equal(retry.status,200);assert.equal(retry.data.operation.id,first.data.operation.id);
    const board=await f.board('student');assert.equal(board.status,200);assert.equal(board.data.board.elements.length,1);
    assert.equal((await f.board('parent')).status,404);
    console.log('Whiteboard smoke: started lesson, durable add, retry deduplication, student read and parent denial passed.');
  }finally{await f.close();}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)await runWhiteboardSmoke();
