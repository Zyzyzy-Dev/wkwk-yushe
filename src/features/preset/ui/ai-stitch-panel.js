// 单栏详情区的 AI 缝合输入、来源选择与确定性预览；不访问宿主 document。
import {createIdentifier,findPromptOrderEntry,diffLines,clone} from '../core.js';
import {makeStitchInput,prepareStitchPlan,assembleStitch,previewStitchSource} from '../ai-stitch/core.js';
import {stitchEntryEnabled,stitchPositions,originalStitchItem} from '../ai-stitch/placement.js';
import {reviewStitchItem} from '../ai-stitch/review.js';
import {groupModel,memberGroup} from '../native-groups.js';
import {withImportedPromptGroups} from '../import-prompt-groups.js';
import {stitchTimeoutMs} from '../ai-stitch/timeout.js';
import {createStitchDraftControls} from './stitch-drafts.js';
import {createDiagnosticsAction} from '../../../ui/diagnostics.js';
import {createGenerationPicker} from '../../api/ui/generation-picker.js';
import {DEFAULT_GENERATION_TOKENS} from '../../api/generation-options.js';
const node=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
const button=(label,fn)=>{const b=node('button',label);b.className='menu_button';b.type='button';b.addEventListener('click',fn);return b;};
function field(label,value,change,multiline=false){const wrap=node('label'),input=node(multiline?'textarea':'input');wrap.append(node('span',label),input);input.value=value;input.addEventListener('input',()=>change(input.value));return wrap;}
// 仅连续相邻且属于同一组的条目共用外框，不跨越其他组聚合未分组条目。
export function stitchEntrySections(items){const sections=[];for(const item of items){let section=sections.at(-1);const key=item.groupId||'';if(!section||section.groupId!==key){section={groupId:key,key:item.sourceId,label:item.groupName||item.sourceName,collapsed:item.collapsed,items:[]};sections.push(section);}section.items.push(item);}return sections;}
export function createAiStitchPanel({session:s,host,isCurrent,onBack,onSave,onArchive,onMerge,askName,confirm,onRestore,toast}){
 const root=node('section');root.className='pcm-ai-stitch';let disposed=false,picking=0;const openPlans=new Set(),openComparisons=new Set();
 const status=node('p');status.setAttribute('role','status');
 const diagnostics=createDiagnosticsAction({host,toast});diagnostics.hidden=true;diagnostics.classList.add('pcm-ai-diagnostics');
 const report=e=>{status.textContent=e.message||String(e);status.hidden=false;diagnostics.hidden=false;};
 const check=()=>{if(!isCurrent())throw Error('主预设已改变。材料已保留；请返回后重新建立基线，不能保存旧方案');};
 s.approvals??=new Map();
 const input=()=>makeStitchInput(s.baseline,s.sources,s.guidance,s.id,s.revision);
 const touch=()=>{if(s.task)void host.request('ai-stitch-cancel',{id:s.task}).catch(()=>{});s.touch();s.saveMessage='';renderPreview();};
 const controls=node('fieldset'),head=node('header');const baselineLabel=node('small','主预设：'+s.originalName);baselineLabel.className='pcm-ai-baseline';baselineLabel.title=s.dirty?'使用尚未写回酒馆的编辑器草稿':'使用打开时的主预设快照';const backButton=button('返回列表',onBack);backButton.className+=' pcm-ai-back';backButton.setAttribute('aria-label','返回列表');backButton.title='返回列表';head.append(node('h3','AI 辅助缝合'),baselineLabel,backButton);
 root.append(head);
 const connectionPicker=createGenerationPicker({host,label:'AI 来源',initial:s.connectionChoice,onSelect:choice=>{
  s.connectionChoice=choice;s.profileId=choice.profileId;s.model=undefined;s.overrides={};void refreshConnection();
 }});
 const apiRow=node('div');apiRow.className='pcm-ai-api-row';apiRow.append(node('span','API:'),connectionPicker.field);controls.append(apiRow,connectionPicker.panel);
 const keyHint=node('small');keyHint.hidden=true;keyHint.setAttribute('role','status');controls.append(keyHint);
 let connectionRevision=0,modelRevision=0,expectedSource,localModels=false;s.overrides??={};
 const connectionInfo=node('div'),urlInput=node('input'),keyInput=node('input');connectionInfo.className='pcm-ai-connection';
 for(const [input,label] of [[urlInput,'URL'],[keyInput,'密钥（打码）']]){input.placeholder=label;input.setAttribute('aria-label',label);connectionInfo.append(input);}
 keyInput.type='password';keyInput.autocomplete='new-password';keyInput.value=s.overrides.key||'';
 keyInput.title='填写临时密钥，仅用于本次缝合；留空沿用方案密钥';
 urlInput.addEventListener('input',()=>{s.overrides.url=urlInput.value;clearModelList();});
 keyInput.addEventListener('input',()=>{if(keyInput.value)s.overrides.key=keyInput.value;else delete s.overrides.key;keyHint.hidden=!keyHint.textContent||!!keyInput.value;clearModelList();});

 const modelRow=node('div'),modelStatus=node('small'),modelList=node('select');
 modelRow.className='pcm-ai-model-picker';modelRow.hidden=true;
 modelStatus.setAttribute('role','status');modelList.setAttribute('aria-label','已拉取的模型');modelList.hidden=true;
 modelRow.append(modelStatus,modelList);controls.append(modelRow);
 const modelField=field('本次使用的模型',s.model||'',value=>{s.model=value;syncModelList();});
 const modelInput=modelField.querySelector('input');modelInput.setAttribute('aria-label','本次使用的模型');
 function syncModelList(){
  modelList.value=modelInput.value;
  if(modelList.selectedIndex<0)modelList.selectedIndex=0;
 }
 modelList.addEventListener('change',()=>{if(modelList.value){s.model=modelList.value;modelInput.value=s.model;}});
 function clearModelList(){
  modelRevision++;modelList.replaceChildren();modelList.hidden=true;
  modelStatus.textContent='';modelRow.hidden=true;fetchModels.disabled=false;
 }
 async function refreshConnection(){
  const revision=++connectionRevision;clearModelList();
  keyHint.textContent='';keyHint.hidden=true;
  expectedSource=undefined;localModels=false;
  urlInput.readOnly=keyInput.readOnly=true;
  urlInput.setAttribute('aria-label','URL');
  fetchModels.disabled=true;
  fetchModels.textContent='拉取模型';fetchModels.setAttribute('aria-label','拉取模型');
  urlInput.value=s.overrides.url??'';urlInput.placeholder='正在读取…';
  urlInput.title='';keyInput.placeholder='密钥（打码）';keyInput.value=s.overrides.key||'';modelInput.value=s.model??'';
  try{
   const info=await host.request('ai-stitch-connection',connectionPicker.selection());
   if(disposed||revision!==connectionRevision)return;
   expectedSource=info.source;localModels=info.localModels;
   if(info.sourceLabel){
    s.overrides={};keyInput.value='';
    urlInput.setAttribute('aria-label','聊天补全来源');
    urlInput.value=info.sourceLabel;urlInput.title=info.sourceLabel;
    keyInput.title='使用酒馆中该来源的密钥';keyInput.placeholder=info.maskedSecret||'匿名连接';
    if(info.localModels){fetchModels.textContent='酒馆模型';fetchModels.setAttribute('aria-label','酒馆模型');}
   }else{
    urlInput.readOnly=keyInput.readOnly=false;
    urlInput.value=s.overrides.url??info.url??'';urlInput.placeholder='URL';urlInput.title='本次URL：'+urlInput.value;
    keyInput.title='填写临时密钥，仅用于本次缝合；留空沿用方案密钥';
    keyHint.textContent=info.keyHint||'';keyHint.hidden=!info.keyHint||!!keyInput.value;
    keyInput.placeholder=info.keyHint?'请填写本次密钥':info.maskedSecret||'密钥（打码）';
   }
   fetchModels.disabled=false;s.model??=info.model;modelInput.value=s.model??'';syncModelList();
  }catch(e){if(!disposed&&revision===connectionRevision){urlInput.placeholder='连接读取失败';report(e);}}
 }
 const fetchModels=button('拉取模型',async()=>{
  clearModelList();const revision=modelRevision;
  fetchModels.disabled=true;modelRow.hidden=false;modelStatus.textContent='正在拉取模型…';
  try{
   const models=await host.request('ai-stitch-models',{...connectionPicker.selection(),expectedSource,overrides:{...s.overrides}});
   if(disposed||revision!==modelRevision)return;
   if(!models.length){modelStatus.textContent='此连接未返回模型，可手动填写模型名称。';return;}
   const placeholder=new Option('选择模型','');placeholder.disabled=true;
   modelList.replaceChildren(placeholder,...models.map(id=>new Option(id,id)));
   syncModelList();modelList.hidden=false;modelStatus.textContent=(localModels?'酒馆列表有 ':'已拉取 ')+models.length+' 个模型';
  }catch(e){
   if(!disposed&&revision===modelRevision){modelStatus.textContent='拉取模型失败：'+(e.message||String(e));diagnostics.hidden=false;}
  }finally{if(!disposed&&revision===modelRevision)fetchModels.disabled=false;}
 });
 fetchModels.setAttribute('aria-label','拉取模型');apiRow.append(connectionInfo,modelField,fetchModels);modelInput.placeholder='模型名称';modelField.querySelector('span').hidden=true;apiRow.title='模型修改仅用于本次缝合，不修改 API 方案和聊天连接。';
 s.timeoutMinutes??=15;
 const waitField=field('生成等待时间（分钟）',s.timeoutMinutes,value=>{s.timeoutMinutes=Number(value);}),waitInput=waitField.querySelector('input');waitInput.type='number';waitInput.min='1';waitInput.max='60';waitInput.step='1';apiRow.append(waitField);waitField.querySelector('span').textContent='分钟';waitField.append(waitField.querySelector('span'));waitInput.title='等待时间（分钟）';waitInput.setAttribute('aria-label','生成等待时间（分钟）');
 s.outputTokens??=DEFAULT_GENERATION_TOKENS;const outputSettings=node('details'),outputSummary=node('summary','生成选项'),outputField=field('输出上限（tokens）',s.outputTokens,value=>{s.outputTokens=Number(value);});outputSettings.className='pcm-ai-output-options';const outputInput=outputField.querySelector('input');outputInput.type='number';outputInput.min='1024';outputInput.max='131072';outputInput.step='1';outputSettings.append(outputSummary,outputField,node('small','默认 '+DEFAULT_GENERATION_TOKENS+'，实际可输出的长度由所选模型和服务决定。'));controls.append(outputSettings);
 const streamLabel=node('label'),streamInput=node('input');
 streamInput.type='checkbox';streamInput.checked=s.stream===true;
 streamInput.addEventListener('change',()=>{s.stream=streamInput.checked;});
 streamLabel.append(streamInput,node('span','流式接收'));
 outputSettings.append(streamLabel,node('small','长时间等待后容易断开时可尝试开启。分段接收，收齐后一次显示方案。'));
 void refreshConnection();
 const sources=node('div'),picker=node('section'),preview=node('section');picker.className='pcm-ai-picker';preview.className='pcm-ai-preview';
 s.pickerState??={};s.manualDrafts??=[''];s.guidanceDraft??=s.guidance;let view='home';
 function showView(next){view=next;picking++;picker.replaceChildren();picker.hidden=next==='home';sources.hidden=next!=='home';for(const b of add.children)b.setAttribute('aria-pressed',String(b.dataset.view===next));refreshHome();}
 function refreshHome(){const visible=view==='home'&&(s.sources.length>0||!!s.guidance);for(const e of [actions,status,preview,saveStatus,saveActions,verify])e.hidden=!visible;verify.hidden=!visible||!s.saveId;}
 function renderSources(){sources.replaceChildren();for(const [kind,label] of [['preset','已添加的预设条目'],['world','已添加的世界书条目'],['manual','已添加的手动填写文本']]){
  const items=s.sources.filter(x=>(x.kind||'manual')===kind);if(!items.length)continue;sources.append(node('h4',label));
  for(const source of items){const card=node('article'),body=field('正文',source.content,v=>{source.content=v;touch();},true);card.dataset.sourceKind=kind;
   if(kind==='manual')card.append(body);else{const detail=node('details'),summary=node('summary');summary.append(node('span',source.name),node('small','来源：'+(source.sourceName||source.origin?.split(' / ')[0]||'')));detail.open=!!source.expanded;detail.addEventListener('toggle',()=>source.expanded=detail.open);detail.append(summary,body);card.append(detail);}
   (kind==='manual'?card:card.querySelector('details')).append(button('移除',()=>{s.sources=s.sources.filter(x=>x!==source);touch();renderSources();refreshHome();}));sources.append(card);
  }
 }if(s.guidance){sources.append(node('h4','缝合指导'),field('指导正文',s.guidance,v=>{s.guidance=v;s.guidanceDraft=v;touch();},true));}}
 async function choose(kind){showView(kind);const token=picking,st=s.pickerState[kind]??={name:'',query:'',entryQuery:'',selected:new Map(),cache:new Map()};
  const columns=node('div'),left=node('section'),right=node('section'),namesList=node('div'),entriesList=node('div');columns.className='pcm-ai-columns';left.className=right.className='pcm-ai-column';namesList.className=entriesList.className='pcm-ai-scroll';
  const search=node('input'),entrySearch=node('input');search.placeholder='搜索'+(kind==='preset'?'预设':'世界书');entrySearch.placeholder='搜索条目';search.setAttribute('aria-label',search.placeholder);entrySearch.setAttribute('aria-label',entrySearch.placeholder);search.value=st.query;entrySearch.value=st.entryQuery;
  columns.dataset.step='names';const entryHead=node('div');entryHead.className='pcm-ai-entry-head';const backSources=button('←',()=>{columns.dataset.step='names';});backSources.classList.add('pcm-ai-back-sources');backSources.setAttribute('aria-label',kind==='preset'?'返回预设列表':'返回世界书列表');entryHead.append(entrySearch,backSources);left.append(search,namesList);right.append(entryHead,entriesList);columns.append(left,right);picker.append(columns);let loading=0;
  function drawEntries(){entriesList.replaceChildren();const items=st.cache.get(st.name);if(!items){entriesList.append(node('p','请在左侧选择'+(kind==='preset'?'预设':'世界书')));return;}
   st.openGroups??=new Map();
   for(const bucket of stitchEntrySections(items)){const matches=bucket.items.filter(item=>item.name.toLowerCase().includes(st.entryQuery.toLowerCase()));if(!matches.length)continue;
    const group=node('details'),summary=node('summary',bucket.label),groupKey=JSON.stringify([st.name,bucket.key]);group.className='pcm-ai-import-group';group.open=st.openGroups.get(groupKey)??(!!st.entryQuery||!bucket.collapsed);group.addEventListener('toggle',()=>{if(group.isConnected)st.openGroups.set(groupKey,group.open);});group.append(summary);
    for(const item of matches){const key=JSON.stringify([st.name,item.sourceId]),b=button(item.name+(item.disabled?' · 已禁用':''),()=>{st.selected.has(key)?st.selected.delete(key):st.selected.set(key,item);b.setAttribute('aria-pressed',String(st.selected.has(key)));});b.classList.add('pcm-ai-entry');b.setAttribute('aria-pressed',String(st.selected.has(key)));group.append(b);}entriesList.append(group);
   }
  }
  async function load(name,enter=true){if(enter)columns.dataset.step='entries';st.name=name;drawNames();const request=++loading;entriesList.replaceChildren(node('p','正在读取条目…'));try{if(!st.cache.has(name)){const data=await host.request(kind==='preset'?'read-preset':'read-worldbook',{name});let items;
    if(kind==='preset'){const meta=groupModel(withImportedPromptGroups(data).extensions?.baibaiToolkit?.presetPromptGroups,'preset'),order=findPromptOrderEntry(data)?.order||[],ids=order.map(x=>typeof x==='string'?x:x.identifier),prompts=data.prompts||[],sorted=[...ids.map(id=>prompts.find(p=>p.identifier===id)).filter(Boolean),...prompts.filter(p=>!ids.includes(p.identifier))];items=sorted.filter(p=>!p.marker&&typeof p.content==='string').map(p=>{const gid=memberGroup(meta,'preset',p.identifier),g=meta.groups.find(g=>g.id===gid),row=order.find(x=>(typeof x==='string'?x:x.identifier)===p.identifier);return {sourceId:p.identifier,name:p.name||p.identifier,content:p.content,origin:name+' / '+p.identifier,sourceName:name,kind,groupId:gid,groupName:g?.name||'未分组',collapsed:g?.collapsed,disabled:!stitchEntryEnabled(p,row)||g?.enabled===false};});}
    else items=Object.entries(data.entries||{}).filter(([,p])=>typeof p.content==='string').sort((a,b)=>(a[1].order??0)-(b[1].order??0)).map(([id,p])=>({sourceId:id,name:p.comment||p.name||id,content:p.content,origin:name+' / '+id,sourceName:name,kind,disabled:!!p.disable}));st.cache.set(name,items);}
    if(disposed||token!==picking||request!==loading)return;drawEntries();
   }catch(e){if(token===picking&&request===loading)entriesList.replaceChildren(node('p','读取失败：'+(e?.message||String(e))));}}
  let names=[];function drawNames(){namesList.replaceChildren();for(const name of names.filter(n=>n.toLowerCase().includes(st.query.toLowerCase()))){const b=button(name,()=>load(name));b.setAttribute('aria-pressed',String(name===st.name));namesList.append(b);}}
  search.addEventListener('input',()=>{st.query=search.value;drawNames();});entrySearch.addEventListener('input',()=>{st.entryQuery=entrySearch.value;drawEntries();});
  const footer=node('div');footer.className='pcm-ai-actions';footer.append(button('返回已添加材料',()=>showView('home')),button('添加所选条目',()=>{let skipped=0,added=0;for(const item of st.selected.values()){if(s.sources.some(x=>x.kind===item.kind&&x.origin===item.origin)){skipped++;continue;}s.sources.push({id:createIdentifier(),...item});added++;}st.selected.clear();if(added)touch();renderSources();showView('home');if(skipped)status.textContent='已跳过 '+skipped+' 项已添加的条目';}));picker.append(footer);drawEntries();
  try{names=await host.request(kind==='preset'?'ai-stitch-presets':'list-worldbooks');if(disposed||token!==picking)return;drawNames();if(st.name&&names.includes(st.name))await load(st.name,false);}catch(e){if(token===picking)namesList.replaceChildren(node('p',e?.message||String(e)));}
 }
 function manual(){showView('manual');const list=node('div');list.className='pcm-ai-manual';function draw(){list.replaceChildren();s.manualDrafts.forEach((value,i)=>list.append(field('手动文本 '+(i+1),value,v=>s.manualDrafts[i]=v,true)));}draw();const plus=button('+',()=>{s.manualDrafts.push('');draw();});plus.setAttribute('aria-label','新增手动输入框');const footer=node('div');footer.className='pcm-ai-actions';footer.append(button('返回已添加材料',()=>showView('home')),button('添加手动填写文本',()=>{let added=0;for(const content of s.manualDrafts)if(content.trim()){s.manualCount=(s.manualCount??s.sources.filter(x=>x.kind==='manual').length)+1;s.sources.push({id:createIdentifier(),kind:'manual',name:'手动材料 '+s.manualCount,content,origin:'手动填写'});added++;}s.manualDrafts=[''];if(added)touch();renderSources();showView('home');}));picker.append(list,plus,footer);}
 function guidance(){showView('guidance');const footer=node('div');footer.className='pcm-ai-actions';footer.append(button('返回已添加材料',()=>showView('home')),button('添加指导文本',()=>{s.guidance=s.guidanceDraft;touch();renderSources();showView('home');}));picker.append(field('缝合指导',s.guidanceDraft,v=>s.guidanceDraft=v,true),footer);}
 const drafts=onRestore?createStitchDraftControls({session:s,isCurrent,askName,confirm,toast,onRestore}):null;if(drafts)controls.append(drafts.element);
 const add=node('div');add.className='pcm-ai-tabs';for(const [label,key,fn] of [['导入预设条目','preset',()=>choose('preset')],['导入世界书条目','world',()=>choose('world')],['手动填写','manual',manual],['缝合指导','guidance',guidance]]){const b=button(label,fn);b.dataset.view=key;add.append(b);}controls.append(add,picker,sources);
 const generate=button('生成方案',async()=>{let token;try{check();stitchTimeoutMs(s.timeoutMinutes);if(!Number.isInteger(s.outputTokens)||s.outputTokens<1024||s.outputTokens>131072)throw Error('输出上限必须为1024–131072之间的整数tokens');const data=input();connectionPicker.close();token=s.begin();renderPreview();generate.disabled=true;controls.disabled=true;status.textContent='正在独立分析，最多等待 '+s.timeoutMinutes+' 分钟，可随时取消…';const plan=await host.request('ai-stitch-generate',{id:token.id,input:data,...connectionPicker.selection(),expectedSource,model:s.model,timeoutMinutes:s.timeoutMinutes,overrides:s.overrides,outputTokens:s.outputTokens,stream:s.stream===true});if(s.accept(token,plan)){renderPreview();status.textContent='方案已返回，请核对预览。';}}catch(e){if(!token||s.task===token.id){if(token)s.cancel();renderPreview();report(e);}}finally{generate.disabled=s.status==='generating'||!!s.saveId;controls.disabled=s.status==='generating'||!!s.saveId;}});
 const cancel=button('取消生成',()=>{if(s.status==='saving'||s.saveId)return;const id=s.task;s.cancel();if(id)void host.request('ai-stitch-cancel',{id}).catch(report);generate.disabled=false;controls.disabled=!!s.saveId;renderPreview();status.textContent='已取消，材料和已有方案保留';});
 const saveStatus=node('p');saveStatus.className='pcm-ai-save-status';saveStatus.setAttribute('role','status');
 const save=button('另存为新预设',async()=>{try{check();const data=input(),plan=clone(s.plan),excluded=[...s.excluded],approvals=[...s.approvals];assembleStitch(data,plan,new Set(excluded),{approvals:new Map(approvals)});s.status='saving';renderPreview();save.disabled=true;controls.disabled=true;generate.disabled=true;const entered=await askName('新预设名称',s.name);if(entered===null)return;if(!entered.trim())throw Error('新预设名称不能为空');s.name=entered.trim();check();await onArchive();check();s.saveId||=createIdentifier();s.saveMessage='正在提交新预设并读盘核验，请稍候…';s.status='saving';renderPreview();const result=await host.request('ai-stitch-create',{id:s.saveId,name:s.name,originalName:s.originalName,input:data,plan,excluded,approvals});await onSave(result,s);s.status='saved';}catch(e){if(e.name==='StitchNotWritten')s.saveId=null;s.status=s.saveId?'uncertain':'preview';s.saveMessage=(e.name==='StitchHandoffPending'?'':s.saveId?'保存尚未确认：':'保存未完成：')+(e.message||String(e));report(e);verify.hidden=!s.saveId;renderPreview();}finally{if(!s.saveId){if(s.status==='saving')s.status='preview';controls.disabled=false;generate.disabled=false;renderPreview();}}});
 const merge=button('缝合到主预设',async()=>{try{check();const result=assembleStitch(input(),s.plan,s.excluded,{approvals:s.approvals});s.status='saving';controls.disabled=true;generate.disabled=true;renderPreview();await onArchive();check();await onMerge(result,s);s.status='merged';}catch(e){s.status='preview';s.saveMessage='缝合未完成：'+(e.message||String(e));report(e);}finally{if(s.status==='saving')s.status='preview';controls.disabled=!!s.saveId;generate.disabled=!!s.saveId;renderPreview();}});
 merge.title='加入当前主预设草稿，之后点击保存写回酒馆';const saveActions=node('div');saveActions.className='pcm-ai-save-actions';saveActions.append(save,merge);
 const verify=button('只读复查保存状态',async()=>{try{verify.disabled=true;verify.textContent='正在只读复查…';s.saveMessage='正在读取保存结果并核验；不会重复写入。';renderPreview();const result=await host.request('ai-stitch-verify',{id:s.saveId});s.saveMessage='已确认写入，正在打开双栏对比…';renderPreview();await onSave(result,s);s.status='saved';s.saveMessage='保存及双栏交接已完成。';}catch(e){s.status='uncertain';s.saveMessage=(e.name==='StitchHandoffPending'?'':'复查未完成：')+(e.message||String(e));report(e);}finally{verify.disabled=false;verify.textContent='只读复查保存状态';renderPreview();}});verify.hidden=!s.saveId;
 const actions=node('div');actions.className='pcm-ai-actions';const sendHint=node('small','会向 AI 发送内置提示词＋主预设上下文＋所添加材料＋指导');sendHint.className='pcm-ai-send-hint';actions.append(generate,sendHint,cancel);root.append(controls,actions,status,diagnostics,preview,saveStatus,saveActions,verify);
 // 大预设只在展开选位时填充列表，位置与正文一起参与本次确认。
 function originalPicker(source,item,unplaced){
  const box=node('details');box.className='pcm-ai-original';
  box.append(node('summary',unplaced?'选择原文插入位置':'更换位置或按原文插入'));
  function populate(){
   if(!box.open||box.childElementCount>1)return;
   const positions=stitchPositions(s.baseline),target=node('select'),side=node('select');
   target.setAttribute('aria-label','插入位置 '+source.name);side.setAttribute('aria-label','前后顺序 '+source.name);
   target.add(new Option('请选择参照条目',''));
   for(const p of positions.values()){
    if(p.anchorIssue)continue;
    const label=(p.groupName||'未分组')+' / '+p.label+(!p.groupEnabled?'（分组关闭）':!p.enabled?'（条目关闭）':'');
    target.add(new Option(label,p.id,false,p.id===item.anchorId));
   }
   if(target.options.length===1){box.append(node('p','当前主预设没有可用的普通条目位置。'));return;}
   side.add(new Option('之后','after'));side.add(new Option('之前','before',false,item.placement==='before'));
   const apply=button('按原文插入',()=>{
    if(disposed||!s.plan?.items.includes(item)||s.saveId||s.status!=='preview')return;
    try{
     const next=originalStitchItem(source,item,positions.get(target.value),side.value,{manual:true});
     s.plan.items[s.plan.items.indexOf(item)]=next;s.approvals.delete(source.id);s.saveMessage='';
     renderPreview();
    }catch(e){report(e);}
   });
   apply.disabled=!target.value;target.addEventListener('change',()=>{apply.disabled=!target.value;});
   box.append(node('small','将使用材料原文作为独立条目，保留原有开关，不改写已有条目。请重新核对位置。'),target,side,apply);
  }
  box.addEventListener('toggle',populate);box.open=unplaced;populate();return box;
 }
 function renderPreview(statusOnly=false){
  cancel.disabled=s.status==='saving'||!!s.saveId;
  preview.querySelectorAll('details[data-plan-id]').forEach(d=>{d.open?openPlans.add(d.dataset.planId):openPlans.delete(d.dataset.planId);});if(!statusOnly)preview.replaceChildren();saveStatus.textContent='';
  if(!s.plan){save.disabled=merge.disabled=true;saveStatus.textContent='请先生成并核对方案。';return;}
  let assembled,data;const locked=!!s.saveId||s.status==='saving'||s.status==='generating';
  const updateSummary=text=>{if(statusOnly&&preview.firstElementChild?.tagName==='P')preview.firstElementChild.textContent=text;else preview.prepend(node('p',text));};
  try{
   data=input();s.plan=prepareStitchPlan(data,s.plan);assembled=assembleStitch(data,s.plan,s.excluded,{approvals:s.approvals,preview:true});
   const pending=assembled.reviews.filter(r=>r.needsApproval&&!r.approved).length;
   const cautions=assembled.added.filter(x=>x.warnings.length).length;
   updateSummary(`新增 ${assembled.added.length} 条；已有条目插入宏 ${assembled.changes.length} 处；${pending?'有 '+pending+' 项方案待确认':'请核对格式与位置后保存或加入草稿'}。${cautions?cautions+" 项有提示，请展开查看。":""}`);save.disabled=merge.disabled=locked||!!pending||s.status==='merged';
   saveStatus.textContent=s.saveMessage||(s.saveId?'保存结果尚未确认，请只读复查。':pending?'暂不能保存：请核对内容后点击各项标题旁的“确认方案”。':'校验通过，可另存为新预设或缝合到主预设草稿。');
  }catch(e){const message='暂不能保存：'+e.message;updateSummary(message);saveStatus.textContent=message+'。展开条目可查看说明、选择位置按原文插入，或取消勾选。';save.disabled=merge.disabled=true;}
  if(statusOnly||!Array.isArray(s.plan.items))return;
  for(const item of s.plan.items){
   const source=s.sources.find(x=>x.id===item.sourceId);if(!source)continue;
   const unplaced=item.mode==='pending'||item.mode==='original';
   let review,reviewError;try{if(s.plan.schemaVersion===2&&!unplaced)review=reviewStitchItem(data??input(),item);}catch(e){reviewError=e.message;}
   const approved=review&&s.approvals.get(source.id)===review.token;
   const outer=node('article'),details=node('details'),title=node('summary'),card=node('div'),toggle=node('input');outer.className='pcm-ai-plan';card.className='pcm-ai-plan-body';details.dataset.planId=source.id;details.open=openPlans.has(source.id)||unplaced&&!s.excluded.has(source.id);
   toggle.type='checkbox';toggle.setAttribute('aria-label','采用方案 '+source.name);toggle.checked=!s.excluded.has(source.id);toggle.disabled=locked;toggle.addEventListener('click',e=>e.stopPropagation());toggle.addEventListener('change',()=>{toggle.checked?s.excluded.delete(source.id):s.excluded.add(source.id);s.approvals.delete(source.id);renderPreview();});
   const rename=button('✎',async e=>{e.preventDefault();e.stopPropagation();if(locked)return;try{const currentPlan=s.plan;const entered=await askName('新条目名称',item.name??source.name);if(entered===null)return;if(disposed||s.plan!==currentPlan||s.saveId||s.status==='saving')return;if(!entered.trim())throw Error('条目名称不能为空');if(entered.trim()===(item.name??source.name))return;item.name=entered.trim();s.approvals.delete(source.id);renderPreview();}catch(e){report(e);}});rename.className+=' pcm-ai-rename';rename.setAttribute('aria-label','编辑条目名称 '+(item.name??source.name));rename.title='编辑新条目名称';rename.disabled=locked;const badge=node('small',unplaced?'待选位置':approved?'已核对':'需要核对');badge.className='pcm-ai-review-badge';title.append(toggle,node('span',item.name??source.name),badge);const accept=button('确认方案',e=>{e.preventDefault();e.stopPropagation();try{const token=review.token,next=s.approvals.get(source.id)!==token;next?s.approvals.set(source.id,token):s.approvals.delete(source.id);badge.textContent=next?'已核对':'需要核对';accept.setAttribute('aria-pressed',String(next));renderPreview(true);}catch(err){report(err);}});accept.className+=' pcm-ai-confirm';accept.setAttribute('aria-label','确认方案 '+source.name);accept.setAttribute('aria-pressed',String(!!approved));accept.disabled=locked||!review||s.excluded.has(source.id);title.append(accept,rename);details.append(title,card);outer.append(details);
   const name=id=>s.baseline.prompts.find(p=>p.identifier===id)?.name||id||'边界';
   const groupName=s.baseline.extensions?.baibaiToolkit?.presetPromptGroups?.groups?.find(g=>g.id===item.groupId)?.name||(item.groupId?'分组已失效':'未分组');
   const module=String(item.module||source.name||'缝合材料').slice(0,60);
   card.append(node('p','材料模块：'+module),node('p','所属分区：'+groupName),node('p','插入方式：'+(item.mode==='direct'?'普通插入':unplaced?'待选位置':'变量插入')),node('p','格式参考：'+(Array.isArray(item.referenceIds)?item.referenceIds.map(name).join('、'):'未提供')));
   if(!unplaced&&item.anchorId)card.append(node('p','插入位置：'+name(item.anchorId)+(item.placement==='before'?' 之前':' 之后')));
   if(item.reason)card.append(node('p','位置依据：'+item.reason));
   if(item.adaptation)card.append(node('p','说明：'+item.adaptation));
   for(const note of assembled?.added.find(x=>x.sourceId===source.id)?.warnings||[])card.append(node('p','提示：'+note));
   if(s.plan.schemaVersion===2&&!locked&&!s.excluded.has(source.id)&&s.status==='preview')card.append(originalPicker(source,item,unplaced));
   if(reviewError)card.append(node('p','方案错误：'+reviewError));
   const comparison=node('div');comparison.className='pcm-ai-comparison';comparison.hidden=!openComparisons.has(source.id);
   const drawComparison=()=>{
    if(comparison.dataset.ready)return;comparison.dataset.ready='true';
    if(typeof item.adaptedContent==='string'){
     comparison.append(node('strong','正文差异（− 删除／旧文本，＋ 新增／新文本；替换和重排显示为删除加新增）'));
     const diff=node('pre');diff.className='pcm-ai-content-diff';
     for(const [kind,text] of diffLines(source.content,item.adaptedContent)){const line=node('span',(kind===' '?'  ':kind+' ')+(text||' '));line.className=kind==='+'?'pcm-ai-diff-add':kind==='-'?'pcm-ai-diff-remove':'';diff.append(line);}comparison.append(diff);
    }
    if(unplaced){comparison.append(node('strong','待插入的材料原文'),node('pre',source.content));return;}
    comparison.append(node('strong','新条目正文'),node('small',item.mode==='direct'&&item.adaptedContent===source.content?'正文与原材料逐字一致，请核对位置及说明。':'请对比确认正文变化。程序不保证语义完全一致。'));
    try{const added=assembled?.added.find(x=>x.sourceId===source.id);comparison.append(node('pre',added?.content??previewStitchSource(source,item,s.baseline)));if(!assembled)comparison.append(node('small','候选新条目：整套校验未通过，尚不可保存。'));}catch(e){comparison.append(node('p','本项无法组装：'+e.message));}
    for(const change of assembled?.changes.filter(c=>c.sourceId===source.id)||[])comparison.append(node('p',(change.kind==='initialize'?'初始化宏追加位置：':'读取条目修改后'+(change.container?'（位于 <'+change.container+'> 内）':'')+'：')+name(change.id)),node('pre',change.kind==='read'?change.after:change.after.slice(change.before.length)));
   };
   const compareButton=button(comparison.hidden?'对比':'收起对比',()=>{comparison.hidden=!comparison.hidden;comparison.hidden?openComparisons.delete(source.id):openComparisons.add(source.id);if(!comparison.hidden)drawComparison();compareButton.textContent=comparison.hidden?'对比':'收起对比';compareButton.setAttribute('aria-expanded',String(!comparison.hidden));});compareButton.setAttribute('aria-expanded',String(!comparison.hidden));card.append(compareButton,comparison);if(!comparison.hidden)drawComparison();preview.append(outer);
  }
 }

 renderSources();renderPreview();showView('home');controls.disabled=!!s.saveId;generate.disabled=!!s.saveId;
 return {element:root,dispose(){disposed=true;connectionPicker.close();picking++;drafts?.dispose();},session:s};
}
