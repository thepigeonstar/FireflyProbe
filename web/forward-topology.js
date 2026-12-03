'use strict';

const forwardTopologyRender = (() => {
 const panel = $('#forward-topology');
 const board = $('#topology-board');
 const group = $('#topology-group');
 const search = $('#topology-search');
 const errors = $('#topology-errors');
 const pageSize = 10;
 const protocol = {tcp:'TCP',udp:'UDP',both:'TCP + UDP'};
 const address = (host,port) => (host.includes(':') ? `[${host}]` : host) + ':' + port;
 const html = escapeHTML;
 const rendered = new WeakMap();
 let pageNumber = 1, nodeSelection = '', ruleSelection = '', switchInitialized = false, edges = [];

 function health(rule) {
  const [color,label] = forwardingStatus(rule);
  if(rule.pending_edit || rule.job?.status === 'running') return {kind:'unknown',label:'部署中'};
  if(color === 'offline' && label !== '转发失败') return {kind:'fail',label};
  if(!rule.installed || rule.state !== 'running') return {kind:color==='offline'?'fail':'unknown',label};
  const check = rule.connectivity;
  if(check?.listener_failure) return {kind:'fail',label:'服务或监听异常'};
  if(check?.target === false) return {kind:'fail',label:'目标连接失败',reason:check.reason};
  if(check?.entry === false) return {kind:'fail',label:'主控至入口失败'};
  if(color === 'offline') return {kind:'fail',label};
  if(check?.entry === true && check.target === true) return {kind:'ok',label:rule.protocol==='both'?'TCP 通过 · UDP 待验证':'TCP 握手通过'};
  if(color === 'online') return {kind:'ok',label};
  return {kind:'unknown',label:'待验证'};
 }

 function model() {
  const nodes = new Map(forwardingNodes.map(node => [node.id,node]));
  const byRule = new Map(forwardingRules.map(rule => [rule.id,rule]));
  const assigned = new Set(forwardGroups.flatMap(item=>item.node_ids));
  const scope = group.value === 'ungrouped' ? null : forwardGroups.find(item=>item.id===group.value)?.node_ids;
  const scoped = forwardingRules.filter(rule=>group.value==='ungrouped'?!assigned.has(rule.node_id):!scope||scope.includes(rule.node_id));
  const linked = new Set(scoped.map(rule=>rule.relay_route?.role==='entry'?rule.relay_route.relay_rule_id:null).filter(Boolean));
  const query = search.value.trim().toLowerCase();
  const result = [];
  const knownTargets = new Map();
  for(const node of nodes.values()){
   if(!node.ssh_host)continue;
   const host=node.ssh_host.toLowerCase();
   knownTargets.set(host,knownTargets.has(host)?'':node.name);
  }
  for(const rule of scoped){
   if(linked.has(rule.id)&&rule.relay_route?.role!=='entry')continue;
   const relay = rule.relay_route?.role === 'entry' ? byRule.get(rule.relay_route.relay_rule_id) : null;
   const destination = relay || rule, source = nodes.get(rule.node_id), relayNode = nodes.get(relay?.node_id);
   const targetAddress = address(destination.target_host,destination.target_port);
   const path = [{key:'entry:'+rule.node_id, column:'entry', name:source?.name||'服务器已移除', info:source?.ssh_host||'未配置 SSH 地址'}];
   if(relay)path.push({key:'relay:'+relay.id,column:'relay',name:relayNode?.name||rule.relay_route.relay,info:address(rule.target_host,rule.target_port)});
   path.push({key:'exit:'+targetAddress.toLowerCase(),column:'exit',name:knownTargets.get(destination.target_host.toLowerCase())||destination.target_host,info:targetAddress});
   const statuses = [health(rule)];
   if(relay)statuses.push(health(relay));
   if(rule.relay_route?.warning)statuses[0]={kind:'fail',label:'中转关联待核对',reason:rule.relay_route.warning};
   const failed = statuses.some(value=>value.kind==='fail');
   const terms = [rule.name,rule.listen_port,rule.protocol,relay?.name,relay?.listen_port,...path.flatMap(node=>[node.name,node.info])];
   if(errors.checked&&!failed||query&&!terms.join(' ').toLowerCase().includes(query))continue;
   result.push({rule,relay,path,statuses,failed});
  }
  return result;
 }

 function update(element,markup) {
  // Background polling should leave the current keyboard focus intact.
  if(rendered.get(element)===markup)return;
  const focus=document.activeElement;
  const keepControl=element.contains(focus)&&['topology-rule-select','topology-group'].includes(focus.id)?focus.id:'';
  const attribute=['topologyNode','topologyEdit','topologyCheck'].find(key=>element.contains(focus)&&focus.dataset[key]);
  const value=attribute&&focus.dataset[attribute];
  element.innerHTML=markup;
  rendered.set(element,markup);
  if(keepControl)$('#'+keepControl)?.focus({preventScroll:true});
  if(attribute){
   const attr=attribute.replace(/[A-Z]/g,char=>'-'+char.toLowerCase());
   element.querySelector(`[data-${attr}="${CSS.escape(value)}"]`)?.focus({preventScroll:true});
  }
 }

 function draw() {
  if(panel.hidden||!board.getBoundingClientRect().width)return;
  const bounds=board.getBoundingClientRect();
  const positions=new Map([...board.querySelectorAll('[data-topology-node]')].map(button=>[button.dataset.topologyNode,button.getBoundingClientRect()]));
  const relayColumn=board.querySelector('[data-topology-column="relay"]');
  const middle=relayColumn.getBoundingClientRect();
  const hasRelay=Boolean(relayColumn.querySelector('[data-topology-node]'));
  const directEdges=edges.filter(edge=>edge.direct);
  const lanes=new Map(directEdges.map((edge,index)=>[edge,index]));
  const freeSpace=Math.max(0,bounds.bottom-middle.bottom-12);
  const laneStep=Math.min(4,freeSpace/Math.max(1,directEdges.length-1));
  const paths=[...edges].sort((a,b)=>Number(a.focus)-Number(b.focus)).map(edge=>{
   const start=positions.get(edge.from),end=positions.get(edge.to);
   if(!start||!end)return '';
   const sx=start.right-bounds.left,sy=(start.top+start.bottom)/2-bounds.top;
   const ex=end.left-bounds.left-3,ey=(end.top+end.bottom)/2-bounds.top;
   const bend=(ex-sx)/2;
   let path=`M${sx} ${sy} C${sx+bend} ${sy} ${ex-bend} ${ey} ${ex} ${ey}`;
   if(edge.direct&&hasRelay){
    // Draw direct connections below the relay cards so they cannot look like relay hops.
    const left=middle.left-bounds.left,right=middle.right-bounds.left;
    const lane=middle.bottom-bounds.top+8+lanes.get(edge)*laneStep;
    const l=(left+sx)/2,r=(right+ex)/2;
    path=`M${sx} ${sy} C${l} ${sy} ${l} ${lane} ${left} ${lane} H${right} C${r} ${lane} ${r} ${ey} ${ex} ${ey}`;
   }
   return `<path class="topology-edge ${edge.kind}${edge.focus?' highlighted':''}" fill="none" marker-end="url(#topology-arrow)" d="${path}"/>`;
  });
  $('#topology-edges').innerHTML=paths.join('');
 }

 function detailFor(choices,active) {
  $('#topology-clear').hidden=!nodeSelection;
  if(!active)return '<p class="muted">当前筛选下没有转发规则。</p>';
  const {rule,relay,path,statuses}=active;
  const pending=rule.pending_edit;
  const hopList=path.map((node,index)=>{
   const hop=index===0?rule:index===1&&relay?relay:null;
   const value=statuses[index];
   const info=index===0?`${node.info} · 监听 ${rule.listen_port}`:node.info;
   return `<li><strong>${html(node.name)}</strong><small>${html(info)}</small>${value?`<span class="topology-health ${value.kind}">${html(value.label)}</span>${value.reason?`<small>${html(value.reason)}</small>`:''}${hop?.connectivity?.checked_at?`<small>诊断 ${html(timestamp(hop.connectivity.checked_at))}</small>`:''}`:''}</li>`;
  }).join('');
  const title=choices.length>1?`<label class="topology-rule-picker">${choices.length} 条相关规则<select id="topology-rule-select" aria-label="选择规则">${choices.map(item=>`<option value="${html(item.rule.id)}">${html(item.rule.name||'未命名')} · ${item.rule.listen_port} · ${protocol[item.rule.protocol]}</option>`).join('')}</select></label>`:`<strong>${html(rule.name||'未命名规则')}</strong>`;
  const disabled=forwardBatch.status==='running'||rule.job?.status==='running';
  return `${title}<span class="muted">${protocol[rule.protocol]} · ${rule.listen_port}</span><ol class="topology-route">${hopList}</ol>${pending?`<p class="topology-pending">部署中的新目标 ${html(address(pending.target_host,pending.target_port))}</p>`:''}<div class="topology-actions"><button class="secondary" type="button" data-topology-edit="${html(rule.id)}" ${disabled?'disabled':''}>编辑规则</button><button class="secondary" type="button" data-topology-check="${html(rule.id)}" ${disabled||!rule.installed?'disabled':''}>详细诊断</button>${relay?`<button class="link-button" type="button" data-topology-check="${html(relay.id)}" ${disabled||!relay.installed||relay.job?.status==='running'?'disabled':''}>诊断中转</button>`:''}</div>`;
 }

 function render() {
  if(panel.hidden)return;
  const lastGroup=group.value;
  update(group,'<option value="">全部分组</option><option value="ungrouped">未分组</option>'+forwardGroups.map(item=>`<option value="${html(item.id)}">${html(item.name)}</option>`).join(''));
  group.value=[...group.options].some(option=>option.value===lastGroup)?lastGroup:'';
  const all=model();
  const replacement=all.find(item=>item.rule.replaced_id===ruleSelection);
  if(replacement){ruleSelection=replacement.rule.id;}
  if(nodeSelection&&!all.some(item=>item.path.some(node=>node.key===nodeSelection)))nodeSelection='';
  const choices=nodeSelection?all.filter(item=>item.path.some(node=>node.key===nodeSelection)):null;
  // Limit drawing to ten distinct routes at a time, grouping parallel rules first.
  const bundles=new Map();
  for(const item of choices||all){
   const key=JSON.stringify(item.path.map(node=>node.key));
   if(!bundles.has(key))bundles.set(key,[]);
   bundles.get(key).push(item);
  }
  const grouped=[...bundles.values()], pages=Math.max(1,Math.ceil(grouped.length/pageSize));
  if(replacement){const index=grouped.findIndex(items=>items.includes(replacement));if(index>=0)pageNumber=Math.floor(index/pageSize)+1;}
  pageNumber=Math.min(pageNumber,pages);
  const visible=grouped.slice((pageNumber-1)*pageSize,pageNumber*pageSize).flat();
  const options=choices||visible;
  const selected=options.find(item=>item.rule.id===ruleSelection)||options[0];
  ruleSelection=selected?.rule.id||'';
  const cards=new Map(),edgeMap=new Map(),priority={unknown:0,ok:1,fail:2};
  for(const item of visible){
   item.path.forEach((node,index)=>{
    if(!cards.has(node.key))cards.set(node.key,{...node,count:0,failures:0});
    const card=cards.get(node.key);card.count++;if(item.failed)card.failures++;
    if(index===item.path.length-1)return;
    const next=item.path[index+1],key=JSON.stringify([node.key,next.key]);
    const current=edgeMap.get(key),kind=item.statuses[index].kind;
    if(!current)edgeMap.set(key,{from:node.key,to:next.key,kind,direct:item.path.length===2,focus:item===selected});
    else {current.focus ||= item===selected;if(priority[kind]>priority[current.kind])current.kind=kind;}
   });
  }
  edges=[...edgeMap.values()];
  for(const col of ['entry','relay','exit']){
   const markup=[...cards.values()].filter(node=>node.column===col).map(node=>{
    const pressed=nodeSelection===node.key;
    const highlighted=selected?.path.some(value=>value.key===node.key);
    return `<button type="button" class="topology-node${highlighted?' highlighted':''}" data-topology-node="${html(node.key)}" aria-pressed="${pressed}"><strong>${html(node.name)}</strong><small>${html(node.info)}</small><span>${node.count} 条规则${node.failures?` <b class="topology-health fail">· ${node.failures} 条异常</b>`:''}</span></button>`;
   }).join('');
   update(board.querySelector(`[data-topology-column="${col}"]`),markup||`<small class="muted">${col==='relay'?'无中转':'无匹配节点'}</small>`);
  }
  const counter=$('#topology-count'),nextCount=`${(choices||all).length} 条规则 · ${(choices||all).filter(item=>item.failed).length} 条异常`;
  if(counter.textContent!==nextCount)counter.textContent=nextCount;
  $('#topology-pages').hidden=pages===1;
  $('#topology-prev').disabled=pageNumber===1;
  $('#topology-next').disabled=pageNumber===pages;
  $('#topology-page-label').textContent=`第 ${pageNumber} / ${pages} 页`;
  update($('#topology-detail-body'),detailFor(options,selected));
  const picker=$('#topology-rule-select');if(picker)picker.value=ruleSelection;
  requestAnimationFrame(draw);
 }

 function changeScope() {pageNumber=1;nodeSelection='';render();}
 for(const button of document.querySelectorAll('[data-topology-view]'))button.onclick=()=>{
  const topology=button.dataset.topologyView==='map';
  $('#forward-list-view').hidden=topology;
  panel.hidden=!topology;
  for(const tab of document.querySelectorAll('[data-topology-view]')){
   tab.classList.toggle('selected',tab===button);
   tab.setAttribute('aria-pressed',String(tab===button));
  }
  if(topology){
   render();
   if(!switchInitialized&&forwardGroup){group.value=forwardGroup;changeScope();}
   switchInitialized=true;
  }
 };
 for(const element of [group,search,errors])element.addEventListener(element===search?'input':'change',changeScope);
 $('#topology-prev').onclick=()=>{pageNumber--;ruleSelection='';render();};
 $('#topology-next').onclick=()=>{pageNumber++;ruleSelection='';render();};
 $('#topology-clear').onclick=()=>{nodeSelection='';pageNumber=1;render();};
 panel.addEventListener('topology-show-errors',()=>{group.value='';search.value='';errors.checked=true;changeScope();});
 panel.addEventListener('change',event=>{
  if(event.target.id!=='topology-rule-select')return;
  ruleSelection=event.target.value;
  if(nodeSelection){
   const keys=[...new Set(model().filter(item=>item.path.some(node=>node.key===nodeSelection)).map(item=>JSON.stringify(item.path.map(node=>node.key))))];
   const item=model().find(value=>value.rule.id===ruleSelection);
   if(item)pageNumber=Math.floor(keys.indexOf(JSON.stringify(item.path.map(node=>node.key)))/pageSize)+1;
  }
  render();
  $('#topology-rule-select')?.focus({preventScroll:true});
 });
 panel.addEventListener('click',event=>{
  const button=event.target.closest('button');if(!button)return;
  const {topologyNode,topologyEdit,topologyCheck}=button.dataset;
  if(topologyNode){nodeSelection=nodeSelection===topologyNode?'':topologyNode;pageNumber=1;render();}
  if(topologyEdit)forwardingEdit(topologyEdit);
  if(topologyCheck)void forwardConnectivityOpen(topologyCheck);
 });
 new ResizeObserver(draw).observe(board);
 return render;
})();
