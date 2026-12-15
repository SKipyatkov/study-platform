import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { createApp } from '../server/app.mjs';
import { DEMO_PASSWORD } from '../server/db.mjs';

// Real HTTP/WebSocket clients against an isolated app. No school database or SFU is touched.
export async function collaborationFixture(options={}) {
  const app=createApp({dbPath:options.dbPath||':memory:',demo:true,demoPassword:options.demoPassword,videoConfig:{}});
  await new Promise(resolve=>app.server.listen(options.port??0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${app.server.address().port}`,cookies={},clients=new Set();
  async function request(path,account,body,method=body===undefined?'GET':'POST') {
    const response=await fetch(base+'/api'+path,{method,headers:{origin:base,'content-type':'application/json',...(cookies[account]?{cookie:cookies[account]}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(6000)});
    if(path==='/login')cookies[account]=response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');
    return {status:response.status,data:await response.json()};
  }
  for(const account of ['student','student2','teacher','teacher2','parent','parent2','admin'])assert.equal((await request('/login',account,{login:account,password:options.demoPassword ?? DEMO_PASSWORD})).status,200);
  async function connect(account,projectId='project-1',{lessonId,origin=base,cookie=cookies[account]}={}) {
    const query=lessonId?'?'+new URLSearchParams({lessonId}):'';
    const socket=new WebSocket(base.replace('http:','ws:')+`/api/projects/${projectId}/collaboration${query}`,{headers:{origin,...(cookie?{cookie}:{})}});
    const messages=[],waiters=new Set();let closed;
    socket.on('error',()=>{});
    socket.on('unexpected-response',(_request,response)=>{closed={code:1006,status:response.statusCode,reason:'Upgrade rejected'};response.resume();socket.terminate();for(const wake of [...waiters])wake();});
    socket.on('message',raw=>{const message=JSON.parse(raw.toString());messages.push(message);for(const wake of [...waiters])wake();});
    socket.on('close',(code,reason)=>{closed={code,reason:reason.toString()};for(const wake of [...waiters])wake();});
    function wait(predicate,timeout=5000) {return new Promise((resolve,reject)=>{let timer;const check=()=>{const found=messages.find(predicate);if(found){clearTimeout(timer);waiters.delete(check);resolve(found);}else if(closed){clearTimeout(timer);waiters.delete(check);reject(new Error(`Socket closed ${closed.code}: ${closed.reason}`));}};timer=setTimeout(()=>{waiters.delete(check);reject(new Error('Timed out waiting for collaboration message'));},timeout);waiters.add(check);check();});}
    function waitClosed(timeout=5000) {return new Promise((resolve,reject)=>{let timer;const check=()=>{if(closed){clearTimeout(timer);waiters.delete(check);resolve(closed);}};timer=setTimeout(()=>{waiters.delete(check);reject(new Error('Socket was not revoked'));},timeout);waiters.add(check);check();});}
    const client={socket,messages,wait,waitClosed,get closed(){return closed;},send:message=>socket.send(JSON.stringify(message)),close:()=>socket.terminate()};clients.add(client);
    return client;
  }
  async function join(account,projectId='project-1',options={}) {
    const client=await connect(account,projectId,options),init=await client.wait(m=>m.type==='init');
    client.doc=new Y.Doc();Y.applyUpdate(client.doc,Buffer.from(init.update,'base64'));
    client.init=init;client.text=client.doc.getText('code');
    client.socket.on('message',raw=>{const message=JSON.parse(raw.toString());if(message.type==='update')Y.applyUpdate(client.doc,Buffer.from(message.update,'base64'));});
    client.update=async(change,id=`edit-${Math.random()}`)=>{const vector=Y.encodeStateVector(client.doc);client.doc.transact(()=>change(client.text));const update=Buffer.from(Y.encodeStateAsUpdate(client.doc,vector)).toString('base64');client.send({type:'update',update,id});return client.wait(m=>m.type==='ack'&&m.id===id);};
    return client;
  }
  async function close(){for(const client of clients){client.close();client.doc?.destroy();}app.collaboration?.close?.();app.video.stopSweep();await new Promise(resolve=>app.server.close(resolve));app.db.close();}
  return {...app,base,cookies,request,connect,join,close};
}
export async function eventually(predicate,timeout=4000){const deadline=Date.now()+timeout;while(Date.now()<deadline){if(await predicate())return;await new Promise(resolve=>setTimeout(resolve,15));}assert.fail('Expected state did not converge');}

export async function runCollaborationSmoke(){
  const f=await collaborationFixture();
  try {
    const student=await f.join('student');
    const teacher=await f.join('teacher');
    const marker=`\n# smoke-${Date.now()}`;
    const ack=await student.update(text=>text.insert(text.length,marker));
    assert.ok(Number.isInteger(ack.revision));
    await eventually(()=>teacher.text.toString()===student.text.toString());
    assert.equal((await f.request('/projects/project-1','student')).data.project.code,student.text.toString());
    const outsider=await f.connect('student2');assert.equal((await outsider.waitClosed()).status,403);
    console.log('Collaboration smoke: authenticated WS, Yjs convergence, durable acknowledgement and outsider rejection passed.');
  }finally{await f.close();}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)await runCollaborationSmoke();
