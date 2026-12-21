import {test} from 'node:test';
import assert from 'node:assert/strict';
import {installFactory} from '../factory.mjs';
import {readFileSync} from 'node:fs';
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(invokeAgent,configured=true){
  const routes={};
  installFactory({get:(p,...handlers)=>routes.get=handlers,post:(p,...handlers)=>routes.post=handlers},
    {invokeAgent,session:req=>req.user,configured:()=>configured});
  return (method='get',brief='example',user='alice',origin='same-origin')=>{
    const req={body:{brief},user,get:k=>k==='Sec-Fetch-Site'?origin:'1',is:()=>true};
    const res={code:200,set(){},status(n){this.code=n;return this},json(data){this.data=data}};
    const [guard,handler]=routes[method];guard(req,res,()=>handler(req,res));return res;
  };
}
test('reject missing configuration, session, cross-site requests and bad input',()=>{
  const send=fixture(()=>assert.fail());
  assert.equal(fixture(null,false)().code,503);
  assert.equal(send('post','brief',null).code,401);
  assert.equal(send('post','brief','alice','cross-site').code,403);
  for(const b of ['   ','x'.repeat(8001),{}])assert.equal(send('post',b).code,400);
});
test('real runner interface passes drafts between agents and separates sessions',async()=>{
  const calls=[];
  const send=fixture(async(name,msg,id,options)=>{
    calls.push({name,msg,id,options});return {text:'draft '+calls.length,taskId:calls.length}
  });
  const accepted=send('post');assert.equal(accepted.code,202);
  assert.equal(send('post').code,429);
  await tick();
  assert.deepEqual(calls.map(c=>c.name),['processor','rex','watcher','rex']);
  assert.ok(calls.every(c=>c.id===accepted.data.id && c.options.factory && c.options.useLocalNotes));
  assert.match(calls[3].msg,/draft 3/);
  assert.deepEqual(send('get','','bob').data.jobs,[]);
  const job=send().data.jobs[0];
  assert.equal(job.status,'completed');assert.equal(job.outputs.length,4);
  assert.equal(job.owner,undefined);
});
test('provider failure keeps prior output without leaking internal errors',async()=>{
  const send=fixture(async name=>{if(name==='rex')throw Error('private detail');return {text:'criteria'}});
  send('post');await tick();const job=send().data.jobs[0];
  assert.equal(job.status,'failed');assert.equal(job.outputs.length,1);assert.doesNotMatch(job.error,/private/);
});
test('server disables both tool paths, preserves deep link and mounts behind login',()=>{
  const s=readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
  assert.equal((s.match(/factory \? undefined : \(name, args\) => executeRegisteredTool/g)||[]).length,2);
  assert.equal((s.match(/factory \? \[\] : toolSchemas/g)||[]).length,2);
  assert.ok(s.includes("location.pathname==='/mindmappr/factory.html'"));
  assert.ok(s.indexOf('installFactory(app,')>s.indexOf('return res.send(LOGIN_PAGE)'));
});
