import test from 'node:test';
import assert from 'node:assert/strict';
import {localFactoryGate} from '../local-factory.mjs';
const address='127.0.0.1',host=address+':3005';
const gate=localFactoryGate(address,3005);
function request(path,headers={},method='GET',remoteAddress=address){
  const all={host,'sec-fetch-site':'same-origin','sec-fetch-dest':'document',...headers};
  const req={path,method,headers:all,get:k=>all[k],socket:{localAddress:address,remoteAddress}};
  const res={set(){},status(n){this.code=n;return this},end(){},cookie(name,value,opts){this.value=name+'='+value;this.opts=opts}};
  gate(req,res,()=>{res.code=200;res.session=req.factorySession});
  return res;
}
const page='/mindmappr/factory.html',api='/api/factory';
test('local mode requires explicit loopback binding on the factory port',()=>{
  for(const bind of ['', '0.0.0.0','::','localhost']) assert.throws(()=>localFactoryGate(bind,3005));
  assert.throws(()=>localFactoryGate(address,8080));
});
test('only direct document navigation opens a local session',()=>{
  for(const headers of [{host:'mind-mappr.com'},{'x-forwarded-for':'127.0.0.1'},{'cf-ray':'test'},{'sec-fetch-dest':'iframe'}])
    assert.equal(request(page,headers).code,403);
  assert.equal(request(page,{},'GET','192.0.2.1').code,403);
  const doc=request(page);assert.match(doc.value,/^mm_local_factory=/);
  assert.equal(doc.opts.httpOnly,true);assert.equal(doc.opts.sameSite,'strict');
  assert.equal(request(page,{cookie:doc.value}).value,undefined);
});
test('local factory session cannot open general app, chat or administrative routes',()=>{
  const cookie=request(page).value;
  for(const path of ['/','/mindmappr/','/api/chat','/api/telegram/webhook','/api/agents','/api/auth/login'])
    assert.equal(request(path,{cookie}).code,403);
  assert.equal(request('/mindmappr/factory.js',{cookie}).code,200);
  assert.equal(request(api).code,401);
  assert.equal(request(api,{cookie,'sec-fetch-site':'cross-site'}).code,403);
  assert.equal(request(api,{cookie,origin:'https://oaudrey.com'},'POST').code,403);
  const r=request(api,{cookie,origin:'http://'+host},'POST');
  assert.equal(r.code,200);assert.equal(r.session,cookie.split('=')[1]);
});
