// AI 缝合宿主适配：请求级密钥引用、独立消息、有限取消任务及读盘核验新建。
import {API_STORE_KEY,normalizeApiProfile,maskApiSecret} from '../features/api/api-manager.js';
import {clone,createIdentifier} from '../features/preset/core.js';
import {libraryFingerprint} from '../shared/library-folders.js';
import {createStitchDeadline,stitchAbortMessage} from '../features/preset/ai-stitch/timeout.js';
import {makeStitchInput,stitchContext,STITCH_INSTRUCTIONS,parseStitchResponse,assembleStitch} from '../features/preset/ai-stitch/core.js';
import {applyStitchOverrides,buildIndependentRequest,createOnlyStore,NO_CUSTOM_SECRET,registerCreatedPreset} from './ai-stitch-transport.js';
import {makePersonaDraftInput,personaDraftMessages,parsePersonaDraftResponse,assemblePersonaCandidate} from '../features/persona/draft.js';
import {readGenerationText} from './generation-response.js';
const tasks=new Map(),profileVersions=new Map(),personaProfileVersions=new Map();let store;
async function importExtensions(){return import('/scripts/extensions.js');}
async function env(){const [openai,script,extensions,lib]=await Promise.all([import('/scripts/openai.js'),import('/script.js'),importExtensions(),import('/lib.js')]);return {openai,script,extensions,lib};}
async function json(url,body,script,signal){
 const response=await fetch(url,{method:body===undefined?'GET':'POST',headers:script.getRequestHeaders(),...(body===undefined?{}:{body:JSON.stringify(body)}),signal:signal||AbortSignal.timeout(20000)});
 if(!response.ok)throw Error(`酒馆接口请求失败（${response.status}）`);
 return response.json();
}
function personaApiStore(extensions){
 const apiStore=extensions.extension_settings[API_STORE_KEY];
 if(apiStore==null)return {profiles:[],folders:[]};
 if((apiStore.version!==undefined&&apiStore.version!==1)||!Array.isArray(apiStore.profiles))throw Error('API 方案库格式不受支持，请更新插件');
 return apiStore;
}
function personaApiProfiles(extensions){
 const {profiles,folders}=personaApiStore(extensions),ids=new Set();
 const summary=profiles.map(profile=>{
  const {id,name}=profile;
  if(typeof id!=='string'||!id||ids.has(id)||typeof name!=='string'||!name)throw Error('API 方案标识或名称无效，请在 API 管理中检查');
  ids.add(id);
  const fingerprint=libraryFingerprint(profile);
  let entry=personaProfileVersions.get(id);
  if(entry?.fingerprint!==fingerprint){entry={version:createIdentifier(),fingerprint};personaProfileVersions.set(id,entry);}
  return {id,name,version:entry.version};
 });
 for(const id of personaProfileVersions.keys())if(!ids.has(id))personaProfileVersions.delete(id);
 return {profiles:summary,folders:(folders||[]).map(({id,name,items})=>({id,name,items:items.filter(id=>ids.has(id))}))};
}
function readNamedProfile(profileId,profileVersion,e,persona){
 const profiles=persona?personaApiStore(e.extensions).profiles:e.extensions.extension_settings[API_STORE_KEY]?.profiles;
 const matching=profiles?.filter(p=>p.id===profileId)??[];
 if(!matching.length)throw Error('API 方案已删除');
 if(matching.length!==1)throw Error('API 方案标识重复，请在 API 管理中检查');
 const profile=matching[0];
 if(persona){
  const entry=personaProfileVersions.get(profileId);
  if(!entry||entry.version!==profileVersion||entry.fingerprint!==libraryFingerprint(profile))throw Error('API 方案已被修改或所选版本已失效，请刷新方案后重新选择');
 }else if(profileVersions.get(profileId)!==JSON.stringify(profile))throw Error('API方案已被修改，请重新打开面板核对后生成');
 return profile;
}
async function connection({profileId,profileVersion},e){
 const savedPersonaProfile=Boolean(profileId)&&profileVersion!==undefined;
 const profile=profileId?clone(readNamedProfile(profileId,profileVersion,e,savedPersonaProfile)):null;
 const version=await json('/version',undefined,e.script);
 // Only claim the upstream contract actually inspected. Derivative backends need a separate adapter.
 const match=/^1\.(\d+)\./.exec(String(version.pkgVersion||''));
 if(!match||Number(match[1])<18||version.agent&&!String(version.agent).includes('SillyTavern'))throw Error('独立密钥调用需要已核验的普通 ST 1.18+ 接口；此宿主/TT 尚未验证，未切换连接');
 let config;
 if(profile)config={...normalizeApiProfile(profile),savedPersonaProfile};
 else {
  if(e.script.main_api!=='openai')throw Error('当前连接不是聊天补全；未切换到其他连接');
  const s=clone(e.openai.oai_settings),source=s.chat_completion_source;
  if(s.reverse_proxy)throw Error('当前反向代理凭据路径未验证，请选择已有 custom 方案');
  config={source,model:s[{custom:'custom_model',openai:'openai_model',openrouter:'openrouter_model'}[source]],connection:{custom_url:s.custom_url},additional:source==='custom'?{custom_include_body:s.custom_include_body,custom_exclude_body:s.custom_exclude_body,custom_include_headers:s.custom_include_headers}:{}};
 }
 const key={custom:'api_key_custom',openai:'api_key_openai',openrouter:'api_key_openrouter'}[config.source];if(!key)throw Error('此 provider 尚未验证独立请求；未自动更换模型');
 const keys=await json('/api/secrets/read',{},e.script);
 const list=keys?.[key];
 if(savedPersonaProfile){
  // A refresh or an API Manager edit may finish while the server reads the vault.
  readNamedProfile(profileId,profileVersion,e,true);
  if(!keys||typeof keys!=='object'||Array.isArray(keys)||list!=null&&!Array.isArray(list))throw Error('当前后端未提供多密钥引用接口');
  if(!config.secretId){
   if(list?.some(item=>item.id===NO_CUSTOM_SECRET))throw Error('密钥库存在无密钥占位冲突，请在 API 管理中检查');
   config.secretId=NO_CUSTOM_SECRET;
   config.maskedSecret='';
   return config;
  }
 }
 if(!savedPersonaProfile&&!Array.isArray(list))throw Error('当前后端未提供多密钥引用接口');
 config.secretId=profileId?config.secretId:list.find(k=>k.active)?.id;
 const secret=config.secretId&&list?.find(k=>k.id===config.secretId);
 if(!secret)throw Error(savedPersonaProfile?'方案引用的密钥已不存在，请在 API 管理中重新保存方案':'方案密钥不存在或当前连接没有活动密钥；未使用其他密钥');
 config.maskedSecret=maskApiSecret(secret.value);
 return config;
}
function requestBody(config,messages,overrides,lib){
 const parseYaml=text=>lib.yaml.parse(text);
 return applyStitchOverrides(buildIndependentRequest(config,messages,parseYaml),overrides,parseYaml,config.savedPersonaProfile);
}
async function disk(e){const data=await json('/api/settings/get',{},e.script);if(!Array.isArray(data.openai_setting_names)||!Array.isArray(data.openai_settings)||data.openai_setting_names.length!==data.openai_settings.length)throw Error('宿主预设读盘接口格式未验证');return data.openai_setting_names.map((n,i)=>[n,typeof data.openai_settings[i]==='string'?JSON.parse(data.openai_settings[i]):data.openai_settings[i]]);}
async function persistence(e){
 if(store)return store;
 const {getPresetManager}=await import('/scripts/preset-manager.js'),manager=getPresetManager('openai');
 if(!manager)throw Error('宿主没有预设管理接口');
 store=createOnlyStore({read:()=>disk(e),write:async(name,preset)=>{const result=await json('/api/presets/save',{name,preset,apiId:'openai'},e.script);if(result.name!==name)throw Error('服务端改变了保存名称');},sync:(name,preset)=>{
  const select=document.querySelector('#settings_preset_openai');if(!select)throw Error('无法同步原生预设列表');
  const selected=select.value,{presets,preset_names}=manager.getPresetList();
  const index=registerCreatedPreset(presets,preset_names,name,preset);
  if(![...select.options].some(o=>o.textContent===name))select.add(new Option(name,String(index),false,false));select.value=selected;
 }});return store;
}
export async function handleAiStitch(method,payload={}){
 if(method==='ai-stitch-cancel'||method==='persona-cancel'){tasks.get(payload.id)?.abort();return true;}
 if(method==='persona-api-profiles')return personaApiProfiles(await importExtensions());
 const e=await env().catch(error=>{if(method==='ai-stitch-create')error.name='StitchNotWritten';throw error;});
 if(method==='ai-stitch-presets')return Array.isArray(e.openai.openai_setting_names)?[...e.openai.openai_setting_names]:Object.keys(e.openai.openai_setting_names||{});
 if(method==='ai-stitch-connections')return [{id:'',name:'酒馆当前连接'},...(e.extensions.extension_settings[API_STORE_KEY]?.profiles||[]).map(p=>{profileVersions.set(p.id,JSON.stringify(p));return {id:p.id,name:p.name};})];
 if(method==='ai-stitch-connection'||method==='ai-stitch-models'){
  const config=await connection(payload,e);
  if(method==='ai-stitch-connection')return {url:config.connection.custom_url||({openai:'https://api.openai.com/v1',openrouter:'https://openrouter.ai/api/v1'}[config.source]),maskedSecret:config.maskedSecret,model:config.model};
  const body=requestBody(config,[],payload.overrides,e.lib);
  const response=await json('/api/backends/chat-completions/status',{chat_completion_source:body.chat_completion_source,custom_url:body.custom_url,secret_id:body.secret_id,custom_include_headers:body.custom_include_headers},e.script);
  const models=response.data??response.models;
  if(response.error||!Array.isArray(models))throw Error('未取得模型列表，请重试或手动填写模型名称');
  return [...new Set(models.map(m=>typeof m==='string'?m:m?.id).filter(m=>typeof m==='string'&&m.length>0&&m.length<=500))].sort();
 }
 if(method==='ai-stitch-verify')return (await persistence(e)).verify(payload.id);
 if(method==='ai-stitch-create'){
  let s,result;
  // 写入前的失败明确标记为未写入，面板据此清除保存事务ID。
  try{
   const input=makeStitchInput(payload.input.baseline,payload.input.sources,payload.input.guidance,payload.input.sessionId,payload.input.revision);
   result=assembleStitch(input,payload.plan,new Set(payload.excluded||[]),{approvals:new Map(payload.approvals||[])});
   s=await persistence(e);
  }catch(error){error.name='StitchNotWritten';throw error;}
  return s.create({id:payload.id,name:payload.name,originalName:payload.originalName,preset:result.preset});
 }
 if(method==='ai-stitch-generate'||method==='persona-generate'){
  const persona=method==='persona-generate';
  if(persona&&(typeof payload.id!=='string'||!payload.id||payload.id.length>200))throw Error('人设生成任务标识无效');
  if(tasks.has(payload.id))throw Error('生成任务已存在');
  const deadline=createStitchDeadline(payload.timeoutMinutes),{controller}=deadline;tasks.set(payload.id,controller);
  try{
   const input=persona?makePersonaDraftInput(payload.input):makeStitchInput(payload.input.baseline,payload.input.sources,payload.input.guidance,payload.input.sessionId,payload.input.revision);
   const config=await connection(payload,e);if(controller.signal.aborted)throw Error('已取消生成');
   if(payload.model!==undefined){if(typeof payload.model!=='string'||!payload.model.trim()||payload.model.length>500||/[\r\n\0]/.test(payload.model))throw Error('请输入有效模型名称');config.model=payload.model.trim();}
   const messages=persona?personaDraftMessages(input):[{role:'system',content:STITCH_INSTRUCTIONS},{role:'user',content:JSON.stringify(stitchContext(input))}];
   const body=requestBody(config,messages,payload.overrides,e.lib);
   const outputTokens=payload.outputTokens??(persona?8192:16384);if(!Number.isInteger(outputTokens)||outputTokens<1024||outputTokens>131072)throw Error('输出上限必须为1024–131072之间的整数tokens');body.max_tokens=outputTokens;
   body.stream=!persona && payload.stream===true;
   const response=await fetch('/api/backends/chat-completions/generate',{
    method:'POST',headers:e.script.getRequestHeaders(),body:JSON.stringify(body),signal:controller.signal,
   });
   const text=await readGenerationText(response,outputTokens,body.stream);
   if(controller.signal.aborted)throw Error('已取消生成');
   return persona?assemblePersonaCandidate(input,parsePersonaDraftResponse(text)):parseStitchResponse(text,2);
  }catch(error){
   if(controller.signal.aborted)throw Object.assign(Error(stitchAbortMessage(controller.signal)),{name:controller.signal.reason?.name||'AbortError'});
   if(!persona && payload.stream!==true && ['AiGatewayTimeout','AiBadGateway','AiConnection'].includes(error.name)){
    error.message+=' 长时间等待后失败时，可在「生成选项」开启「流式接收」后再试。';
   }
   throw error;
  }
  finally{deadline.dispose();tasks.delete(payload.id);}
 }
 throw Error('未知AI缝合请求');
}
