const $=s=>document.querySelector(s);
const brief=$('#brief'),statusLine=$('#status'),run=$('#run'),result=$('#result');
let pending=false,last='',link,activeId;
const origin='https://oaudrey.com';
function enableHandoff(){
  if(!window.opener)return;
  const source=window.opener;
  function receive(e){
    if(e.origin!==origin || e.source!==source || e.data?.type!=='mindmappr-brief' || typeof e.data.brief!=='string'|| e.data.brief.length>8000 || brief.value) return;
    brief.value=e.data.brief;
    window.removeEventListener('message',receive);
    window.opener=null;
  }
  window.addEventListener('message',receive);
  source.postMessage({type:'mindmappr-ready'},origin);
}
$('#file').onchange=async e=>{
  const file=e.target.files[0];
  if(!file)return;
  if(file.size>32000)return alert('Choose a smaller text file.');
  const value=await file.text();
  if(value.length>8000)return alert('Limit the brief to 8,000 characters.');
  brief.value=value;
};
async function api(body){
  const response=await fetch('/api/factory',{method:body?'POST':'GET',cache:'no-store',headers:{'X-Mindmappr-Factory':'1','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  if(response.status===401)throw Error('Session expired. Save your brief and reload to sign in.');
  if(!response.headers.get('content-type')?.includes('application/json'))throw Error('The factory service is unavailable.');
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'Service unavailable.');
  return data;
}
function render(job){
  const key=job.id+job.status+job.outputs.length;
  if(last===key)return;
  last=key;
  const article=document.createElement('article');
  const title=document.createElement('h2');
  title.textContent=job.status==='completed'?'Ready for your review':job.status==='failed'?'Run interrupted':'Work in progress';
  article.append(title);
  for(const item of job.outputs){
    const details=document.createElement('details'),heading=document.createElement('summary'),body=document.createElement('pre');
    heading.textContent=item.stage+' · '+item.agent+' · task '+item.taskId+' · '+[item.provider,item.model].filter(Boolean).join(' / ');
    body.textContent=item.text;details.open=item.stage==='Delivery';details.append(heading,body);article.append(details);
  }
  if(link)URL.revokeObjectURL(link);
  if(job.outputs.length){
    const footer=document.createElement('footer'),save=document.createElement('a');
    link=URL.createObjectURL(new Blob([job.outputs.map(x=>'## '+x.stage+' · '+x.agent+'\n\n'+x.text).join('\n\n')],{type:'text/markdown'}));
    save.href=link;save.download='factory-'+job.id+'.md';save.textContent='Download work';footer.append(save);article.append(footer);
  }
  result.replaceChildren(article);
}
let connected=false;
async function refresh(){
  try{
    const {jobs}=await api();
    if(!connected){connected=true;enableHandoff()}
    const job=activeId?jobs.find(j=>j.id===activeId):jobs.at(-1);
    if(activeId&&!job)throw Error('Run unavailable. Check task history before retrying.');
    if(job)render(job);
    pending=job?.status==='running';
    run.disabled=pending;
    statusLine.textContent=pending?'Running · '+job.stage:job?.error||(job?'Download results within 30 minutes. Validate the code before use.':'Connected to Mindmappr.');
    if(pending)setTimeout(refresh,3000);
  }catch(e){statusLine.textContent=e.message+' Reload to reconnect. No automatic retry.';run.disabled=true}
}
$('form').onsubmit=async e=>{
  e.preventDefault();
  if(pending||run.disabled||!brief.value.trim())return;
  pending=true;run.disabled=true;statusLine.textContent='Submitting to Mindmappr…';
  try{activeId=(await api({brief:brief.value})).id;await refresh()}
  catch(e){statusLine.textContent=e.message+' Reload to check run status before retrying.'}
};
refresh();
