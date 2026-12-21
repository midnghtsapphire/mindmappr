import {randomUUID} from 'node:crypto';

const host='127.0.0.1:3005';
const origin='http://'+host;
const cookie='mm_local_factory';
const ttl=8*60*60*1000;

// This mode is an explicit trust decision for a single-user computer.
export function localFactoryGate(bind, port) {
  if(bind!=='127.0.0.1'||port!==3005) throw new Error('Local factory requires 127.0.0.1:3005');
  const sessions=new Map();
  return (req,res,next)=>{
    res.set('Cache-Control','no-store');
    const denied=()=>res.status(403).end();
    if(req.socket.remoteAddress!=='127.0.0.1'||req.socket.localAddress!==bind||
       req.get('host')!==host||Object.keys(req.headers).some(k=>/^(forwarded$|x-forwarded-|cf-|via$|x-real-ip$)/i.test(k)))return denied();
    const id=req.get('cookie')?.match(/(?:^|;\s*)mm_local_factory=([a-f0-9-]{36})(?:;|$)/)?.[1];
    if(req.method==='GET'&&req.path==='/mindmappr/factory.html'){
      if(req.get('sec-fetch-dest')!=='document')return denied();
      if(id && sessions.get(id)>Date.now())return next();
      const fresh=randomUUID();
      if(sessions.size>=128)sessions.delete(sessions.keys().next().value);
      sessions.set(fresh,Date.now()+ttl);
      res.cookie(cookie,fresh,{path:'/',httpOnly:true,sameSite:'strict',maxAge:ttl});
      return next();
    }
    if(req.get('sec-fetch-site')!=='same-origin')return denied();
    if(!id||!(sessions.get(id)>Date.now()))return res.status(401).end();
    if(req.method==='GET'&&req.path==='/mindmappr/factory.js')return next();
    if(req.path!=='/api/factory'||!['POST','GET'].includes(req.method))return denied();
    if(req.method==='POST'&&req.get('origin')!==origin)return denied();
    req.factorySession=id;
    return next();
  };
}
