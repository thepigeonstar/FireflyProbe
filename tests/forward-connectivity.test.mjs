import test from 'node:test';import assert from 'node:assert/strict';import net from 'node:net';import {spawnSync} from 'node:child_process';
import {connectivityScript,createForwardConnectivity,probeTCP} from '../server/forward-connectivity.mjs';
import {testSSHKeyPair} from './helpers/ssh-keys.mjs';import ssh2 from 'ssh2';import {createApp} from '../server/main.mjs';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
const rule={id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',node_id:'node',name:'测试',protocol:'tcp',listen_port:1443,target_host:'127.0.0.1',target_port:8443};
const result={time:'fixture',service:{name:'firefly-forward-engine',ok:true,message:'active'},listeners:{available:true,bound:{tcp:true},rows:[]},local:[],target:[{address:'127.0.0.1',port:8443,ok:false,ms:2,message:'Connection refused'}],errors:[],dns_error:null};
test('连通诊断脚本固定且参数安全，真实主控TCP握手无业务数据',async()=>{
 const script=connectivityScript({...rule,name:'x"\nFIREFLY_CONNECTIVITY\n$(touch /tmp/nope)'},'shared');assert.equal(spawnSync(process.platform==='win32'?'D:/Program Files/Git/bin/sh.exe':'sh',['-n'],{input:script,encoding:'utf8'}).status,0);assert.ok(!script.includes('/etc/lightprobe-agent.json'));assert.throws(()=>connectivityScript({...rule,id:'bad;id'},'shared'));assert.throws(()=>connectivityScript({...rule,target_host:'$(id)'},'shared'));
 let bytes=0;const server=net.createServer(s=>s.on('data',b=>bytes+=b.length));await new Promise(r=>server.listen(0,'127.0.0.1',r));try{const value=await probeTCP('127.0.0.1',server.address().port);assert.equal(value.ok,true);assert.equal(bytes,0);}finally{await new Promise(r=>server.close(r));}
});
test('诊断控制器区分SSH任务完成与转发故障，UDP不做TCP探测',async()=>{
 let job,probes=0;const f={list:()=>[rule],engineInfo:()=>({mode:'shared'})},ssh={runManaged(){job={id:'job',status:'running',log:''};return job;},status:()=>job},c=createForwardConnectivity(f,ssh,()=>[{id:'node',name:'节点',ssh_host:'127.0.0.1'}],async()=>{probes++;return {ok:false,message:'ECONNREFUSED'};});
 const task=c.start(rule.id);await new Promise(setImmediate);job.status='success';job.log='FIREFLY_CONNECTIVITY_RESULT '+JSON.stringify(result)+'\n';const value=c.view(task.id);assert.equal(value.status,'success');assert.equal(value.result.target[0].ok,false);assert.equal(value.entry.ok,false);assert.equal(probes,1);assert.throws(()=>c.view('missing'),e=>e.status===404);
 const udp=createForwardConnectivity({...f,list:()=>[{...rule,protocol:'udp'}]},ssh,()=>[{id:'node'}],()=>{throw Error('unexpected TCP');});udp.start(rule.id);assert.equal(udp.view('job').entry.ok,null);
});
test('拓扑诊断摘要仅适用近期同一配置及同一入口',async()=>{
 const node={id:'node',name:'入口',ssh_host:'127.0.0.1',ssh_port:22,ssh_fingerprint:'fixed'};
 const job={id:'job',status:'success',finished:1000,log:'FIREFLY_CONNECTIVITY_RESULT '+JSON.stringify(result)+'\n'};
 const service=createForwardConnectivity({list:()=>[rule],engineInfo:()=>({mode:'shared'})},{runManaged:()=>job,status:()=>job},()=>[node],async()=>({ok:true}));
 service.start(rule.id);await new Promise(setImmediate);
 assert.deepEqual(service.summaries([rule],[node],1001).get(rule.id),{checked_at:1000,entry:true,listener_failure:false,target:false,reason:'Connection refused'});
 assert.equal(service.summaries([rule],[node],1901).size,0);
 assert.equal(service.summaries([{...rule,target_port:9443}],[node],1001).size,0);
 assert.equal(service.summaries([{...rule,job_id:'reinstalled'}],[node],1001).size,0);
 assert.equal(service.summaries([rule],[{...node,ssh_host:'127.0.0.2'}],1001).size,0);
});
test('真实SSH连通诊断API认证/CSRF/指纹，结构化失败结果且规则历史不变',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'connectivity-api-')),password='connectivity-ssh-pass';let app,received='';
 const remote=new ssh2.Server({hostKeys:[testSSHKeyPair().private]},client=>{client.on('error',()=>{});client.on('authentication',ctx=>ctx.method==='password'&&ctx.password===password?ctx.accept():ctx.reject());client.on('ready',()=>client.on('session',accept=>{const s=accept();s.on('exec',accept=>{const stream=accept();stream.on('data',b=>received+=b);stream.on('end',()=>{stream.write('FIREFLY_CONNECTIVITY_RESULT '+JSON.stringify(result)+'\n');stream.exit(0);stream.end();});});}));});
 try{await new Promise(r=>remote.listen(0,'127.0.0.1',r));app=await createApp({password:'connectivity-api-pass',dbPath:join(dir,'db.sqlite'),disableExternal:true,disableTelegram:true});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+app.server.address().port,headers={'Content-Type':'application/json'},call=(path,method='GET',data)=>fetch(base+path,{method,headers,body:data===undefined?undefined:JSON.stringify(data)}),path='/api/forwarding/'+rule.id+'/connectivity';
 assert.equal((await call(path,'POST',{})).status,401);const login=await call('/admin/api/login','POST',{username:'admin',password:'connectivity-api-pass'}),session=await login.json();headers.Cookie=login.headers.get('set-cookie').split(';')[0];assert.equal((await call(path,'POST',{})).status,403);headers['X-CSRF-Token']=session.csrf;
 const node=await(await call('/api/nodes','POST',{name:'入口',ssh_host:'127.0.0.1',ssh_port:remote.address().port,ssh_password:password})).json();app.db.prepare('INSERT INTO settings VALUES(?,?)').run('forwarding:'+rule.id,JSON.stringify({...rule,node_id:node.id,state:'running',installed:true}));
 assert.equal((await call(path,'POST',{})).status,400);const p=await(await call('/api/nodes/'+node.id+'/ssh/probe','POST',{})).json();await call('/api/nodes/'+node.id+'/ssh/trust','POST',{fingerprint:p.fingerprint});const before=app.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'forward%'").all();
 const start=await call(path,'POST',{script:'touch /tmp/never'});assert.equal(start.status,202);const job=await start.json();let output;for(let i=0;i<100;i++){output=await(await call('/api/forwarding/connectivity/'+job.id)).json();if(output.status!=='running')break;await new Promise(r=>setTimeout(r,30));}
 assert.equal(output.status,'success');assert.equal(output.result.target[0].ok,false);assert.ok(!received.includes('/tmp/never'));assert.ok(received.includes('diagnose(rule,'));assert.deepEqual(app.db.prepare("SELECT key,value FROM settings WHERE key LIKE 'forward%'").all(),before);
 const listing=await(await call('/api/forwarding')).json();assert.equal(listing.rules.find(r=>r.id===rule.id).connectivity.target,false);
 }finally{if(app)await app.close();await new Promise(r=>remote.close(r));rmSync(dir,{recursive:true,force:true});}
});
