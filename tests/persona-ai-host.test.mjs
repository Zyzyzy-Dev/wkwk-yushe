// 使用实际 AI 宿主分发与虚构后端，验证独立生成、取消和协议失败不会写入宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {API_STORE_KEY} from '../src/features/api/api-manager.js';
const hostUrl=new URL('../src/host/ai-stitch.js',import.meta.url);
const source=(await readFile(hostUrl,'utf8')).replace(/from '(\.\.?\/[^']+)'/g,(_,path)=>`from '${new URL(path,hostUrl).href}'`).replace(/^async function env\(\).*$/m,'async function env(){return globalThis.__personaAiHostFixture;}');
const {handleAiStitch}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
const rawInput=()=>({sessionId:'p-session',revision:1,name:'虚构人设',description:'开头。保持原句。结尾。',instruction:'调整开头与结尾',locks:[{start:3,end:8}],references:[]});
const response=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
function fixture(){return {openai:{oai_settings:{chat_completion_source:'custom',custom_model:'current-model',custom_url:'https://current.example/v1'}},script:{main_api:'openai',getRequestHeaders:()=>({'Content-Type':'application/json'})},extensions:{extension_settings:{[API_STORE_KEY]:{profiles:[{id:'named',name:'虚构独立方案',source:'custom',model:'named-model',secretId:'named-secret',connection:{custom_url:'https://named.example/v1'}}]}}},lib:{yaml:{parse:JSON.parse}}};}
async function runWithFixture(work,generation){
 const previousFetch=globalThis.fetch,previousFixture=globalThis.__personaAiHostFixture,calls=[],environment=fixture();globalThis.__personaAiHostFixture=environment;
 globalThis.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):undefined;calls.push({url,body,signal:options.signal});
  if(url==='/version')return response({pkgVersion:'1.18.0',agent:'SillyTavern'});
  if(url==='/api/secrets/read')return response({api_key_custom:[{id:'current-secret',active:true,value:'SYNTHETIC_CURRENT'},{id:'named-secret',active:false,value:'SYNTHETIC_NAMED'}]});
  if(url==='/api/backends/chat-completions/generate'){
   if(generation)return generation(body,options);
   const context=JSON.parse(body.messages[1].content);return response({choices:[{finish_reason:'stop',message:{content:JSON.stringify({schemaVersion:1,sessionId:context.sessionId,revision:context.revision,parts:context.parts.map((part,index)=>({id:part.id,text:index?'新结尾。':'新开头。'})),note:'虚构微调'})}}]});
  }
  throw Error('不应调用此宿主端点：'+url);
 };
 try{return await work({calls,environment});}finally{globalThis.fetch=previousFetch;if(previousFixture===undefined)delete globalThis.__personaAiHostFixture;else globalThis.__personaAiHostFixture=previousFixture;}
}
test('人设生成复用当前或指定方案，模型覆盖只进入本次请求且不写宿主',async()=>{
 await runWithFixture(async({calls,environment})=>{
  const before=structuredClone(environment.openai.oai_settings),profilesBefore=structuredClone(environment.extensions.extension_settings);
  await handleAiStitch('ai-stitch-connections');
  for(const profileId of ['', 'named']){
   const result=await handleAiStitch('persona-generate',{id:'generate-'+(profileId||'current'),profileId,model:'one-request-model',input:rawInput(),timeoutMinutes:1});
   assert.equal(result.description,'新开头。保持原句。新结尾。');assert.equal(result.revision,1);
   const body=calls.findLast(call=>call.url==='/api/backends/chat-completions/generate').body;
   assert.equal(body.secret_id,profileId?'named-secret':'current-secret');assert.equal(body.model,'one-request-model');assert.equal(body.custom_url,profileId?'https://named.example/v1':'https://current.example/v1');assert.equal(body.stream,false);assert.equal(body.max_tokens,8192);assert.equal(body.messages.length,2);
  }
  assert.deepEqual(environment.openai.oai_settings,before);assert.deepEqual(environment.extensions.extension_settings,profilesBefore);
  assert.equal(calls.some(call=>/save|edit|generate.*chat/.test(call.url)),false);
 });
});
test('取消后的迟到响应不会成为候选，清理后可再次生成同一任务标识',async()=>{
 let entered,release;const ready=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
 await runWithFixture(async()=>{
  const request=handleAiStitch('persona-generate',{id:'cancelled-persona',input:rawInput(),timeoutMinutes:1});
  await ready;await handleAiStitch('ai-stitch-cancel',{id:'cancelled-persona'});release();await assert.rejects(request,/取消/);
  await assert.rejects(handleAiStitch('persona-generate',{id:'cancelled-persona',input:rawInput(),timeoutMinutes:0}),/1–60/);
 },async body=>{entered();await held;const context=JSON.parse(body.messages[1].content);return response({choices:[{finish_reason:'stop',message:{content:JSON.stringify({schemaVersion:1,sessionId:context.sessionId,revision:context.revision,parts:context.parts.map(part=>({id:part.id,text:part.text})),note:''})}}]});});
});
test('模型截断和协议越权明确失败，原始人设没有被修改',async()=>{
 for(const state of ['truncated','unknown-field','stale-revision'])await runWithFixture(async({calls})=>{
  const input=rawInput(),before=structuredClone(input);
  await assert.rejects(handleAiStitch('persona-generate',{id:'bad-'+state,input,timeoutMinutes:1}),state==='truncated'?/截断/:state==='unknown-field'?/未知字段/:/过期/);
  assert.deepEqual(input,before);assert.equal(calls.filter(call=>call.url==='/api/backends/chat-completions/generate').length,1);
 },async body=>{
  const context=JSON.parse(body.messages[1].content),plan={schemaVersion:1,sessionId:context.sessionId,revision:context.revision,parts:context.parts.map(part=>({id:part.id,text:part.text})),note:''};
  if(state==='unknown-field')plan.patch=[];if(state==='stale-revision')plan.revision--;
  return response({choices:[{finish_reason:state==='truncated'?'length':'stop',message:{content:JSON.stringify(plan)}}]});
 });
});
test('选定方案在面板打开后被改动时拒绝发送生成请求',async()=>{
 await runWithFixture(async({calls,environment})=>{
  await handleAiStitch('ai-stitch-connections');environment.extensions.extension_settings[API_STORE_KEY].profiles[0].model='changed-model';
  await assert.rejects(handleAiStitch('persona-generate',{id:'stale-profile',profileId:'named',input:rawInput(),timeoutMinutes:1}),/已被修改/);
  assert.equal(calls.some(call=>call.url==='/api/backends/chat-completions/generate'),false);
 });
});
