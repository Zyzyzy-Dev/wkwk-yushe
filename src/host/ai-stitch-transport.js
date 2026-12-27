// AI 缝合的独立请求，不读取密钥明文，不修改活动连接。
import { clone } from '../features/preset/core.js';
import { DEFAULT_GENERATION_TOKENS } from '../features/api/generation-options.js';
import {connectionFields, secretScope, sourceConfig, supportsIndependentApi} from '../features/api/api-sources.js';
// SillyTavern treats an absent ID as the active key and a nonmatching ID as empty.
// Native vault IDs are UUIDs, so this value cannot be assigned to a new vault entry.
export const NO_CUSTOM_SECRET='wkwk-yushe:no-custom-secret';
const protectedFields=new Set(['messages','model','stream','max_tokens','max_completion_tokens','prompt','tools','tool_choice','functions','function_call','n','secret_id','chat_completion_source','custom_url','reverse_proxy','proxy_password','__proto__','constructor','prototype']);
const headerName=/^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const routingHeader=/^(?:host|cookie2?|proxy-.+|forwarded|via|x-forwarded(?:-.+)?|x-original(?:-.+)?|x-rewrite(?:-.+)?|connection|transfer-encoding|content-length|upgrade|te|trailer)$/i;
export function buildIndependentRequest(config, messages, parseYaml=JSON.parse, outputTokens=DEFAULT_GENERATION_TOKENS) {
 const {source,model,secretId,savedPersonaProfile}=config;
 if(!sourceConfig(source)||!supportsIndependentApi(config))throw Error('此连接来源或反向代理不支持独立调用');
 const key=secretScope(source,config.connection);
 if(!model||(key&&!secretId))throw Error('连接缺少模型或密钥引用');
 const body={chat_completion_source:source,model,messages:clone(messages),stream:false,max_tokens:outputTokens,temperature:0.2};
 if(key)body.secret_id=secretId;
 if(source!=='custom'){
  Object.assign(body,connectionFields(source,config.connection));
  if(['claude','makersuite','vertexai'].includes(source))body.use_sysprompt=true;
  if(source==='openrouter'&&model==='OR_Website')body.model=null;
  // 对齐酒馆按来源和模型选择的输出上限字段，不读取或套用聊天预设。
  const nativeModel=source==='openrouter'?model.replace(/^openai\//,''):model;
  if(['openai','azure_openai','openrouter'].includes(source)&&/^(?:o[134](?:-|$)|gpt-5|gpt-6-astra)/.test(nativeModel)){
   body.max_completion_tokens=outputTokens;
   delete body.max_tokens;
   delete body.temperature;
   if(/^o1(?:-|$)/.test(nativeModel))for(const message of body.messages)if(message.role==='system')message.role='user';
  }
  if(/claude-(fable|opus-5|sonnet-5)/.test(model)||(source==='moonshot'&&/kimi-k2\.5/.test(model)))delete body.temperature;
  return body;
 }
 body.custom_url=config.connection.custom_url;
 for(const [key,value] of Object.entries(config.additional||{})) {
  if(value===null||value===undefined||value==='')continue;
  if(typeof value!=='string')throw Error('附加参数结构无效');
  if(!value.trim())continue;
  let parsed;try{parsed=parseYaml(value);}catch{throw Error('附加参数无法解析，请检查 YAML');}
  if(savedPersonaProfile){
   body[key]=savedAdditionalField(key,value,parsed);
   continue;
  }
  const fields=key==='custom_exclude_body'?parsed:Object.keys(parsed||{});
  if(!Array.isArray(fields)||!parsed||typeof parsed!=='object'||(key!=='custom_exclude_body'&&Array.isArray(parsed)))throw Error('附加参数结构无效');
  if(fields.some(k=>typeof k!=='string'||protectedFields.has(k)||key==='custom_include_headers'&&/authorization|api[-_]key|cookie|host/i.test(k)))throw Error('附加参数与独立请求的消息、模型、输出上限或认证约束冲突');
  body[key]=value;
 }
 return body;
}
function savedAdditionalField(key,value,parsed){
 const mapping=item=>item&&typeof item==='object'&&!Array.isArray(item);
 if(key==='custom_exclude_body'){
  const fields=Array.isArray(parsed)?parsed:mapping(parsed)?Object.keys(parsed):[parsed];
  if(fields.some(field=>typeof field!=='string'||protectedFields.has(field)))throw Error('API 方案的排除字段无效，或与独立请求的消息、模型或输出上限冲突');
  return value;
 }
 const parts=Array.isArray(parsed)?parsed:[parsed];
 if(!parts.every(mapping))throw Error('API 方案附加参数应为映射或映射列表');
 const entries=parts.flatMap(Object.entries);
 if(key==='custom_include_body'){
  if(entries.some(([field])=>protectedFields.has(field)))throw Error('API 方案的附加正文与独立请求的消息、模型或输出上限冲突');
  return value;
 }
 if(entries.some(([field])=>!headerName.test(field)||protectedFields.has(field.toLowerCase())||routingHeader.test(field)))throw Error('API 方案的附加请求头包含无效名称或受限的路由、Cookie 请求头');
 return JSON.stringify(Object.fromEntries(entries.map(([field,data])=>[field.toLowerCase()==='authorization'?'Authorization':field.toLowerCase(),data])));
}

// 手动连接覆盖只作用于当前请求；密钥通过宿主 custom 请求头发送，不写密钥库。
export function applyStitchOverrides(body,overrides={},parseYaml=JSON.parse,restrictOrigin=false){
 const result=clone(body),url=overrides.url,key=overrides.key;
 if(url===undefined&&key===undefined)return result;
 if(body.chat_completion_source!=='custom')throw Error('临时URL/密钥编辑目前仅支持custom兼容接口；请选择custom方案，未修改原连接');
 if(url!==undefined){
  let parsed;try{parsed=new URL(url);}catch{throw Error('请输入完整的http或https URL');}
  if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password)throw Error('URL必须为http或https，且不能包含登录凭据');
  if(restrictOrigin&&(body.secret_id!==NO_CUSTOM_SECRET||body.custom_include_headers||body.custom_include_body)&&(!body.custom_url||parsed.origin!==new URL(body.custom_url).origin))throw Error('此方案的密钥或附加参数仅用于保存的站点；请在 API 管理中另存目标地址的方案');
  result.custom_url=url;
 }
 if(key!==undefined){if(typeof key!=='string'||!key.trim()||/[\r\n\0]/.test(key))throw Error('临时密钥不能为空或包含换行');const headers=body.custom_include_headers?parseYaml(body.custom_include_headers):{};result.custom_include_headers=JSON.stringify({...headers,Authorization:'Bearer '+key});}
 return result;
}
