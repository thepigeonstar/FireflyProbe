import {readFileSync} from 'node:fs';
import net from 'node:net';
import {forwardingFields} from './forwarding.mjs';
const python=readFileSync(new URL('../tools/diagnose-connectivity.py',import.meta.url),'utf8');
const marker='FIREFLY_CONNECTIVITY_RESULT ';
export function connectivityScript(rule,mode){
 if(!/^[a-f0-9-]{36}$/.test(rule.id)||!['shared','legacy'].includes(mode))throw Object.assign(new Error('诊断参数无效'),{status:400});
 const data={id:rule.id,...forwardingFields(rule)};
 // JSON passed as a quoted Python string; names and hosts can never become code.
 return "set -eu\nexport PYTHONUTF8=1 PYTHONIOENCODING=utf-8\npython3 -X faulthandler -u - <<'FIREFLY_CONNECTIVITY'\n"+python+'\nrule=json.loads('+JSON.stringify(JSON.stringify(data))+')\nprint('+JSON.stringify(marker)+'+json.dumps(diagnose(rule,'+JSON.stringify(mode)+'),ensure_ascii=True))\nFIREFLY_CONNECTIVITY\n';
}
export function probeTCP(host,port){return new Promise(resolve=>{
 let stream,done=false;const started=Date.now(),finish=(ok,message)=>{if(done)return;done=true;clearTimeout(timer);const address=stream?.remoteAddress||host;stream?.destroy();resolve({address,port,ok,ms:Date.now()-started,message});};
 const timer=setTimeout(()=>finish(false,'TCP 连接超时（3 秒）'),3000);
 try{stream=net.createConnection({host,port});stream.once('connect',()=>finish(true,'TCP 握手成功；代理协议尚未验证'));stream.once('error',e=>finish(false,e.code||'连接失败'));}catch(e){finish(false,e.code||'连接失败');}
});}
export function createForwardConnectivity(forwarding,ssh,getNodes,probe=probeTCP){
 const tasks=new Map();
 return {start(id){
  const rule=forwarding.list().find(r=>r.id===id);if(!rule)throw Object.assign(new Error('规则不存在'),{status:404});
  const node=getNodes().find(n=>n.id===rule.node_id);if(!node)throw Object.assign(new Error('服务器不存在'),{status:404});
  if(tasks.size>=30){const key=[...tasks.keys()].find(k=>{try{return ssh.status(k).status!=='running';}catch{return true;}});if(key)tasks.delete(key);else throw Object.assign(new Error('诊断任务过多，请稍后再试'),{status:429});}
  const mode=forwarding.engineInfo(node.id).mode==='shared'?'shared':'legacy',job=ssh.runManaged(node.id,connectivityScript(rule,mode));
  const task={rule:{id:rule.id,name:rule.name,protocol:rule.protocol,listen_port:rule.listen_port,target_host:rule.target_host,target_port:rule.target_port},server:node.name,entry:null};tasks.set(job.id,task);
  if(rule.protocol==='udp')task.entry={ok:null,message:'UDP 无通用握手，需客户端实际验证'};
  else Promise.resolve().then(()=>probe(node.ssh_host,rule.listen_port)).then(value=>{task.entry=value;},()=>{task.entry={ok:false,message:'入口连接检查失败'};});
  return {id:job.id};
 },view(id){
  const task=tasks.get(id);if(!task)throw Object.assign(new Error('诊断记录不存在或主控已重启'),{status:404});
  const job=ssh.status(id),line=job.log.split('\n').find(line=>line.startsWith(marker));let result=null;
  if(line){try{const value=JSON.parse(line.slice(marker.length));if(value&&value.service&&value.listeners&&value.listeners.bound&&Array.isArray(value.listeners.rows)&&Array.isArray(value.local)&&Array.isArray(value.target)&&Array.isArray(value.errors))result=value;}catch{}}
  return {...task,status:job.status==='running'||!task.entry?'running':job.status==='success'&&result?'success':'failed',result,log:job.log.split('\n').filter(l=>!l.startsWith(marker)).join('\n')};
 }};
}
