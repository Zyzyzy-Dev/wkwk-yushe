// AI 缝合宿主适配：请求级密钥引用、独立消息、有限取消任务及读盘核验新建。
import {secretScope,sourceConfig,supportsIndependentApi} from '../features/api/api-sources.js';
import {API_STORE_KEY,normalizeApiProfile,normalizeApiAdditional,maskApiSecret} from '../features/api/api-manager.js';
import {assertSourceAvailable,assertSourceMatch,readSourceConnection,sourceStatusBody,chatModels} from './api-source-switch.js';
import {clone,createIdentifier} from '../features/preset/core.js';
import {libraryFingerprint} from '../shared/library-folders.js';
import {createStitchDeadline,stitchAbortMessage} from '../features/preset/ai-stitch/timeout.js';
import {makeStitchInput,stitchContext,STITCH_INSTRUCTIONS,parseStitchResponse,assembleStitch} from '../features/preset/ai-stitch/core.js';
import {applyStitchOverrides,buildIndependentRequest,NO_CUSTOM_SECRET} from './ai-stitch-transport.js';
import {createOnlyStore,presetCreateIO} from './preset-create.js';
import {makePersonaDraftInput,personaDraftMessages,parsePersonaDraftResponse,assemblePersonaCandidate} from '../features/persona/draft.js';
import {readGenerationText} from './generation-response.js';
import {nativeGenerationProfiles,readNativeGenerationProfile} from './native-generation.js';
import {DEFAULT_GENERATION_TOKENS} from '../features/api/generation-options.js';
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
function generationProfiles(extensions,includeUnavailable=false){
 const {profiles,folders}=personaApiStore(extensions),ids=new Set();
 const summary=profiles.filter(p=>includeUnavailable||supportsIndependentApi(p)).map(profile=>{
  const {id,name}=profile;
  if(typeof id!=='string'||!id||ids.has(id)||typeof name!=='string'||!name)throw Error('API 方案标识或名称无效，请在 API 管理中检查');
  ids.add(id);
  if(!supportsIndependentApi(profile))return {id,name,error:'此来源或反向代理方案暂不支持独立使用'};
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
 if(!supportsIndependentApi(profile))throw Error('此来源或反向代理方案不支持独立调用，未发送请求');
 if(persona){
  const entry=personaProfileVersions.get(profileId);
  if(!entry||entry.version!==profileVersion||entry.fingerprint!==libraryFingerprint(profile))throw Error('API 方案已被修改或所选版本已失效，请刷新方案后重新选择');
 }else if(profileVersions.get(profileId)!==JSON.stringify(profile))throw Error('API方案已被修改，请重新打开面板核对后生成');
 return profile;
}
// ST 1.17 忽略 secret_id。只有自定义来源可以用单次请求头指定另一把密钥。
function checkActiveCredential(keys,key,list,config){
 if(!Object.hasOwn(keys,key))throw Error('酒馆 1.17 未返回该来源的密钥状态，请刷新酒馆后重试');
 const entries=list??[];
 const active=entries.filter(item=>item?.active===true);
 if(entries.length&&(active.length!==1||entries.some(item=>typeof item?.active!=='boolean'||typeof item.id!=='string'||!item.id)||
  new Set(entries.map(item=>item.id)).size!==entries.length)){
  throw Error('酒馆 1.17 的活动密钥状态不明确，请在酒馆密钥管理器中核对');
 }
 if(config.secretId&&!entries.some(item=>item.id===config.secretId))throw Error('方案引用的密钥已不存在，请在 API 管理中重新保存方案');
 if((active[0]?.id||'')===(config.secretId||''))return;
 if(config.source==='custom'&&config.secretId)return;
 if(config.source==='custom')throw Error('酒馆 1.17 不能在已有活动密钥时直接使用无密钥方案，请选择绑定密钥的方案');
 throw Error('酒馆 1.17 只能使用该来源当前启用的密钥。请在酒馆启用方案绑定的密钥后重新选择，或改选「酒馆当前连接」');
}
const manualKeyHint='方案密钥与酒馆「自定义」当前使用的密钥不同。请填写本次密钥，不会切换聊天连接。';
// 原版 1.17 仅在服务器已允许查看密钥时才会在 read 中返回完整值。
// 掩码、权限不明或异常均要求手填。密钥仅在宿主构造本次请求时使用。
async function legacyCustomKey(value,script){
 if(typeof value!=='string'||!value||/[^\x21-\x7e]|\*{3,}/.test(value))return;
 const settings=await json('/api/secrets/settings',{},script).catch(()=>null);
 if(settings?.allowKeysExposure===true)return value;
}
async function connection({profileId,profileVersion,profileKind,expectedSource,overrides},e){
 if(profileKind!==undefined&&(!['native','plugin'].includes(profileKind)||!profileId||!profileVersion))throw Error('请选择有效的连接方案');
 const native=profileKind==='native';
 const savedPersonaProfile=Boolean(profileId)&&profileVersion!==undefined;
 let nativeKeys;
 const readProfile=()=>native?readNativeGenerationProfile(e,nativeKeys,profileId,profileVersion):readNamedProfile(profileId,profileVersion,e,savedPersonaProfile);
 let profile=profileId&&!native?clone(readProfile()):null;
 const version=await json('/version',undefined,e.script);
 const match=/^1\.(\d+)(?:\.|$)/.exec(String(version?.pkgVersion||''));
 if(!match||version.agent&&!String(version.agent).includes('SillyTavern'))throw Error('未识别到支持的普通 SillyTavern，TT 等衍生端暂不支持独立生成，未发送请求');
 const minor=Number(match[1]);
 if(minor<17)throw Error('酒馆版本过低，请升级到普通 SillyTavern 1.17 或更高版本');
 if(native){
  nativeKeys=await json('/api/secrets/read',{},e.script);
  profile=readProfile();
 }
 if(!profile&&e.script.main_api!=='openai')throw Error('当前连接不是聊天补全；未切换到其他连接');
 const settings=e.openai.oai_settings;
 const source=profile?(profile.source||'custom'):settings.chat_completion_source;
 if(expectedSource!==undefined&&expectedSource!==source)throw Error('聊天补全来源已变化，请重新选择并核对方案，未发送请求');
 assertSourceAvailable(source);
 const adapter=sourceConfig(source);
 const config=profile?{...normalizeApiProfile(profile),savedPersonaProfile}:{
  source,model:settings[adapter.model],connection:readSourceConnection(e.openai,source),
  ...(source==='custom'?{additional:normalizeApiAdditional(settings)}:{}),
 };
 if(!supportsIndependentApi(config))throw Error('反向代理暂不支持独立调用，请选择直连方案');
 config.activeKeyOnly=minor===17;
 const key=secretScope(source,config.connection);
 const keys=key?(nativeKeys??await json('/api/secrets/read',{},e.script)):{};
 // 核对等待期间的方案修改。只使用本方案引用的密钥，不调用切换接口。
 if(profile)readProfile();
 else if(e.script.main_api!=='openai'||source!==e.openai.oai_settings.chat_completion_source||
  (config.activeKeyOnly&&source==='custom'&&config.connection.custom_url!==String(e.openai.oai_settings.custom_url||'').trim())){
  throw Error('酒馆当前连接已变化，请重新选择');
 }
 if(source!=='custom'&&adapter.fields.length)assertSourceMatch(e.openai,config,'model');
 if(source==='azure_openai'&&!config.connection.azure_api_version)throw Error('请先在酒馆设置 Azure API 版本并重新保存方案');
 if(!key){
  if(source!=='pollinations'||minor<19)throw Error('当前酒馆不支持此来源的匿名调用');
  return {...config,maskedSecret:''};
 }
 const list=keys?.[key];
 if(!keys||typeof keys!=='object'||Array.isArray(keys)||list!=null&&!Array.isArray(list))throw Error('当前后端未提供多密钥引用接口');
 if(!profile)config.secretId=list?.find(k=>k?.active)?.id;
 if(config.activeKeyOnly)checkActiveCredential(keys,key,list,config);
 if(source==='custom'&&!config.secretId&&(profile||!list?.length)){
  if(list?.some(item=>item.id===NO_CUSTOM_SECRET))throw Error('密钥库存在无密钥占位冲突，请在 API 管理中检查');
  return {...config,secretId:NO_CUSTOM_SECRET,maskedSecret:''};
 }
 const secret=config.secretId&&list?.find(k=>k.id===config.secretId);
 if(!secret)throw Error(profile?'方案引用的密钥已不存在，请在 API 管理中重新保存方案':'当前连接没有活动密钥，未使用其他密钥');
 if(config.activeKeyOnly&&source==='custom'&&!secret.active){
  if(overrides?.key===undefined){
   config.requestKey=await legacyCustomKey(secret.value,e.script);
   readProfile();
  }
  config.needsManualKey=!config.requestKey;
 }
 // ST 1.18–1.19 的 Vertex 身份验证只读该来源的活动密钥，忽略请求级 secret_id。
 if(source==='vertexai'&&!secret.active)throw Error('Vertex AI 只能使用酒馆中该来源当前启用的密钥。所选方案密钥不一致，未发送请求');
 return {...config,maskedSecret:maskApiSecret(secret.value)};
}
function requestBody(config,messages,overrides,lib,outputTokens){
 if(config.needsManualKey&&overrides?.key===undefined)throw Error(manualKeyHint);
 const parseYaml=text=>lib.yaml.parse(text);
 const body=buildIndependentRequest(config,messages,parseYaml,outputTokens);
 if(config.requestKey){
  if(body.custom_include_headers&&Object.hasOwn(parseYaml(body.custom_include_headers),'Authorization'))throw Error('方案还设置了额外的 Authorization 请求头，请核对方案或明确填写本次密钥');
  overrides={...overrides,key:config.requestKey};
 }
 return applyStitchOverrides(body,overrides,parseYaml,config.savedPersonaProfile||config.activeKeyOnly);
}
async function persistence(e){
 if(store)return store;
 const {getPresetManager}=await import('/scripts/preset-manager.js'),manager=getPresetManager('openai');
 if(!manager)throw Error('宿主没有预设管理接口');
 store=createOnlyStore(presetCreateIO(manager,(url,body)=>json(url,body,e.script)));
 return store;
}
export async function handleAiStitch(method,payload={}){
 if(method==='ai-stitch-cancel'||method==='persona-cancel'){tasks.get(payload.id)?.abort();return true;}
 if(method==='persona-api-profiles')return generationProfiles(await importExtensions());
 if(method==='ai-stitch-connections'&&payload.catalog==='plugin')return generationProfiles(await importExtensions(),true);
 const e=await env().catch(error=>{if(method==='ai-stitch-create')error.name='StitchNotWritten';throw error;});
 if(method==='ai-stitch-connections'&&payload.catalog==='native')return nativeGenerationProfiles(e,await json('/api/secrets/read',{},e.script));
 if(method==='ai-stitch-presets')return Array.isArray(e.openai.openai_setting_names)?[...e.openai.openai_setting_names]:Object.keys(e.openai.openai_setting_names||{});
 if(method==='ai-stitch-connections')return [{id:'',name:'酒馆当前连接'},...(e.extensions.extension_settings[API_STORE_KEY]?.profiles||[]).filter(supportsIndependentApi).map(p=>{profileVersions.set(p.id,JSON.stringify(p));return {id:p.id,name:p.name};})];
 if(method==='ai-stitch-connection'||method==='ai-stitch-models'){
  const config=await connection(payload,e);
  const adapter=sourceConfig(config.source);
  // Azure 的 status 会实际发送生成探测。这里与无模型查询接口的来源一样只读取酒馆列表。
  const localModels=!adapter.discover||config.source==='azure_openai';
  if(method==='ai-stitch-connection')return {
   source:config.source,url:config.connection.custom_url||'',sourceLabel:config.source==='custom'?'':adapter.label,localModels,
   maskedSecret:config.maskedSecret,model:config.model,
   ...(config.needsManualKey?{keyHint:manualKeyHint}:{}),
  };
  if(config.source!=='custom'&&(payload.overrides?.url!==undefined||payload.overrides?.key!==undefined))throw Error('只有自定义来源允许临时修改地址或密钥');
  if(localModels){
   const options=globalThis.document?.querySelector(adapter.selector)?.options||[];
   return [...new Set([config.model,...Array.from(options,o=>o.value)].filter(Boolean))];
  }
  const body=config.source==='custom'?requestBody(config,[],payload.overrides,e.lib):config.connection;
  const status=sourceStatusBody(config.source,body,config.connection,config.secretId);
  const response=await json('/api/backends/chat-completions/status',status,e.script);
  const models=response.data??response.models;
  if(response.error||!Array.isArray(models))throw Error('未取得模型列表，请重试或手动填写模型名称');
  const entries=models.map(m=>typeof m==='string'?{id:m}:m).filter(m=>typeof m?.id==='string'&&m.id.length>0&&m.id.length<=500);
  return [...new Set(chatModels(config.source,entries).map(m=>m.id))].sort();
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
   const outputTokens=payload.outputTokens??DEFAULT_GENERATION_TOKENS;if(!Number.isInteger(outputTokens)||outputTokens<1024||outputTokens>131072)throw Error('输出上限必须为1024–131072之间的整数tokens');
   const body=requestBody(config,messages,payload.overrides,e.lib,outputTokens);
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
