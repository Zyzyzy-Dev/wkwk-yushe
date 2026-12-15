// 使用实际 AI 宿主分发与虚构后端，验证独立生成、取消和协议失败不会写入宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {API_STORE_KEY} from '../src/features/api/api-manager.js';
import {NO_CUSTOM_SECRET} from '../src/host/ai-stitch-transport.js';
const hostUrl=new URL('../src/host/ai-stitch.js',import.meta.url);
const source=(await readFile(hostUrl,'utf8')).replace(/from '(\.\.?\/[^']+)'/g,(_,path)=>`from '${new URL(path,hostUrl).href}'`)
 .replace(/^async function env\(\).*$/m,'async function env(){return globalThis.__personaAiHostFixture;}')
 .replace(/^async function importExtensions\(\).*$/m,'async function importExtensions(){return globalThis.__personaAiHostFixture.extensions;}');
const {handleAiStitch}=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
const rawInput=()=>({sessionId:'p-session',revision:1,name:'虚构人设',description:'开头。保持原句。结尾。',instruction:'调整开头与结尾',locks:[{start:3,end:8}],references:[]});
const response=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
function fixture(){return {openai:{oai_settings:{chat_completion_source:'custom',custom_model:'current-model',custom_url:'https://current.example/v1'}},script:{main_api:'openai',getRequestHeaders:()=>({'Content-Type':'application/json'})},extensions:{extension_settings:{[API_STORE_KEY]:{profiles:[{id:'named',name:'虚构独立方案',source:'custom',model:'named-model',secretId:'named-secret',connection:{custom_url:'https://named.example/v1'}}]}}},lib:{yaml:{parse:JSON.parse}}};}
const savedLibrary=environment=>environment.extensions.extension_settings[API_STORE_KEY];
const namedSelection=async()=>({profileId:'named',profileVersion:(await handleAiStitch('persona-api-profiles')).profiles[0].version});
async function runWithFixture(work,generation){
 const previousFetch=globalThis.fetch,previousFixture=globalThis.__personaAiHostFixture,calls=[],environment=fixture();globalThis.__personaAiHostFixture=environment;
 const backend={secrets:{api_key_custom:[{id:'current-secret',active:true,value:'SYNTHETIC_CURRENT'},{id:'named-secret',active:false,value:'SYNTHETIC_NAMED'}]},version:{pkgVersion:'1.18.0',agent:'SillyTavern'}};
 globalThis.fetch=async(url,options={})=>{
  const body=options.body?JSON.parse(options.body):undefined;calls.push({url,body,signal:options.signal});
  if(url==='/version'){await backend.beforeVersion?.();return response(backend.version);}
  if(url==='/api/secrets/read'){await backend.beforeSecrets?.();return response(backend.secrets);}
  if(url==='/api/backends/chat-completions/status')return response({data:[{id:'b'},{id:'a'},{id:'a'}]});
  if(url==='/api/backends/chat-completions/generate'){
   if(generation)return generation(body,options);
   const context=JSON.parse(body.messages[1].content);return response({choices:[{finish_reason:'stop',message:{content:JSON.stringify({schemaVersion:1,sessionId:context.sessionId,revision:context.revision,parts:context.parts.map((part,index)=>({id:part.id,text:index?'新结尾。':'新开头。'})),note:'虚构微调'})}}]});
  }
  throw Error('不应调用此宿主端点：'+url);
 };
 try{return await work({calls,environment,backend});}finally{globalThis.fetch=previousFetch;if(previousFixture===undefined)delete globalThis.__personaAiHostFixture;else globalThis.__personaAiHostFixture=previousFixture;}
}
test('人设生成复用当前或指定方案，模型覆盖只进入本次请求且不写宿主',async()=>{
 await runWithFixture(async({calls,environment})=>{
  const before=structuredClone(environment.openai.oai_settings),profilesBefore=structuredClone(environment.extensions.extension_settings);
  for(const selection of [{profileId:''},await namedSelection()]){
   const {profileId}=selection;
   const result=await handleAiStitch('persona-generate',{id:'generate-'+(profileId||'current'),...selection,model:'one-request-model',input:rawInput(),timeoutMinutes:1});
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
const stitchInput = () => ({
 sessionId:'s-session', revision:1, guidance:'放在定义后面',
 baseline:{prompts:[{identifier:'a',name:'定义',content:'原文',role:'system'}],
  prompt_order:[{character_id:100001,order:[{identifier:'a',enabled:true}]}]},
 sources:[{id:'s',name:'材料',content:'补充说明'}],
});
test('ST 1.19 缝合按选择分段接收，同一方案只发送一次，不影响人设请求',async()=>{
 const plan={schemaVersion:2,sessionId:'s-session',revision:1,items:[]};
 await runWithFixture(async({backend,calls})=>{
  backend.version.pkgVersion='1.19.0';
  for(const stream of [undefined,true]){
   const result=await handleAiStitch('ai-stitch-generate',{id:'test-stream',input:stitchInput(),stream});
   assert.deepEqual(result,plan);
  }
  await assert.rejects(handleAiStitch('persona-generate',{id:'persona-only',input:rawInput(),stream:true}));
  assert.deepEqual(calls.filter(x=>x.url.endsWith('/generate')).map(x=>x.body.stream),[false,true,false]);
 },body=>body.stream?new Response('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(plan)}}]})+'\n\ndata: [DONE]\n\n')
   :response({choices:[{message:{content:JSON.stringify(plan)}}]}));
});
test('酒馆包装网关超时后给出缝合提示，不重复生成',async()=>{
 await runWithFixture(async({calls})=>{
  await assert.rejects(handleAiStitch('ai-stitch-generate',{id:'timeout',input:stitchInput()}),e=>e.name==='AiGatewayTimeout'&&e.message.includes('流式接收'));
  assert.equal(calls.filter(x=>x.url.endsWith('/generate')).length,1);
 },()=>response({error:{message:'Gateway Timeout'},quota_error:false}));
});
for (const [method, makeInput] of [['persona-generate',rawInput],['ai-stitch-generate',stitchInput]]) {
 test(method + ' 区分酒馆转发的报错、空结果、截断、过滤及拒绝，单次失败不重发',async()=>{
  const secret = 'sk-private https://private.example/ 私密正文';
  const cases = [
   [{error:{message:'Unauthorized'},quota_error:false}, 'AiAuth'],
   [{error:{code:'invalid_api_key',message:secret}}, 'AiAuth'],
   [{error:{message:'Too Many Requests'},quota_error:true}, 'AiQuota'],
   [{error:{message:'Too Many Requests'},quota_error:false}, 'AiRate'],
   [{error:{type:'invalid_request_error',code:'context_length_exceeded'}}, 'AiContext'],
   [{error:{message:'Bad Request'}}, 'AiRequest'],
   [{error:{message:secret}, choices:[{message:{content:'{}'}}]}, 'AiProvider'],
   [new Response('not json '+secret,{status:503}), 'AiConnection'],
   [new Response(null,{status:204}), 'AiEmpty'],
   [new Response('<html>'+secret+'</html>'), 'AiFormat'],
   [{choices:[]}, 'AiEmpty'],
   [{choices:[{message:{content:' ',reasoning:secret}}]}, 'AiEmpty'],
   [{choices:[{finish_reason:'length',message:{content:'{}'}}],usage:{completion_tokens:4096}}, 'AiLength'],
   [{choices:[{finish_reason:'content_filter'}]}, 'AiFilter'],
   [{choices:[{message:{refusal:secret}}]}, 'AiRefusal'],
   [{promptFeedback:{blockReason:'SAFETY'}}, 'AiFilter'],
   [{candidates:[{finishReason:'MAX_TOKENS',content:{parts:[{text:'{}'}]}}]}, 'AiLength'],
   [{stop_reason:'max_tokens',content:[{type:'text',text:'{}'}]}, 'AiLength'],
   [{unexpected:secret}, 'AiFormat'],
  ];
  for (const [value,expected] of cases) {
   await runWithFixture(async({calls})=>{
    const input = makeInput(), original = structuredClone(input);
    await assert.rejects(handleAiStitch(method,{id:'retry',input,outputTokens:4096}),error=>{
     assert.equal(error.name,expected,error.message);
     assert.doesNotMatch(error.message,/sk-private|private\.example|私密正文/);
     if (expected !== 'AiLength') assert.doesNotMatch(error.message,/截断/);
     if (expected !== 'AiFilter') assert.doesNotMatch(error.message,/过滤/);
     if (value.usage) {
      assert.equal(error.completionTokens,4096);
      assert.match(error.message,/输出 4096 tokens/);
     }
     return true;
    });
    assert.deepEqual(input,original);
    assert.equal(calls.filter(call=>call.url.endsWith('/generate')).length,1);
   },async()=>value instanceof Response ? value : response(value));
  }
 });
 test(method + ' 只拼接可见文本，完整代码块仍经过方案校验',async()=>{
  const input = makeInput();
  const plan = method === 'persona-generate'
   ? {schemaVersion:1,sessionId:input.sessionId,revision:1,parts:[{id:'part-0',text:'前'},{id:'part-1',text:'后'}],note:''}
   : {schemaVersion:2,sessionId:input.sessionId,revision:1,items:[]};
  const text = JSON.stringify(plan);
  const variants = [
   {choices:[{finish_reason:'stop',message:{content:text}}]},
   {choices:[{message:{content:[{type:'text',text:text.slice(0,8)},{type:'text',text:text.slice(8)}]}}]},
   {choices:[{text:'```json\r\n'+text+'\r\n```'}]},
   {candidates:[{finishReason:'STOP',content:{parts:[{thought:true,text:'忽略'},{text}]}}]},
   {stop_reason:'end_turn',content:[{type:'thinking',text:'忽略'},{type:'text',text}]},
  ];
  for (const value of variants) {
   await runWithFixture(async()=>{
    const result = await handleAiStitch(method,{id:'same',input});
    if (method === 'persona-generate') assert.equal(result.description,'前保持原句。后');
    else assert.deepEqual(result,plan);
   },async()=>response(value));
  }
  await runWithFixture(async()=>{
   await assert.rejects(handleAiStitch(method,{id:'invalid',input}),/合法JSON/);
  },async()=>response({choices:[{message:{content:'```json\n'+text.slice(0,-1)+'\n```'}}]}));
 });
}
test('选定方案在面板打开后被改动时拒绝发送生成请求',async()=>{
 await runWithFixture(async({calls,environment})=>{
  const selection=await namedSelection();savedLibrary(environment).profiles[0].model='changed-model';
  await assert.rejects(handleAiStitch('persona-generate',{id:'stale-profile',...selection,input:rawInput(),timeoutMinutes:1}),/已被修改/);
  assert.equal(calls.some(call=>call.url==='/api/backends/chat-completions/generate'),false);
 });
});
test('所选角色材料去除旧开场白后进入指定方案，可按同一快照重试',async()=>{
 let attempt=0;
 await runWithFixture(async({calls})=>{
  const fields=[{id:'description',label:'角色描述',content:'本轮角色描述'},{id:'scenario',label:'情景',content:'本轮角色所处情景'}];
  const input={...rawInput(),character:{id:'internal-avatar.png',name:'对戏角色',private:'未授权的内部值',
   fields:[fields[0],{id:'first_mes',label:'开场白',content:'旧版首条消息'},
    {id:'alternate_greetings',label:'备选开场白',content:'旧版备选消息'},fields[1]],
   books:[{name:'场景世界书',entries:[{id:'7',name:'地点',content:'本轮选择的地点'}]}]}};
  const payload={id:'same-generation-id',...await namedSelection(),input,timeoutMinutes:1};
  await assert.rejects(handleAiStitch('persona-generate',payload),/合法JSON/);
  await handleAiStitch('persona-generate',payload);
  const generation=calls.filter(call=>call.url==='/api/backends/chat-completions/generate');
  assert.equal(generation.length,2);
  assert.deepEqual(generation[0].body,generation[1].body);
  assert.equal(generation[1].body.custom_url,'https://named.example/v1');
  const context=JSON.parse(generation[1].body.messages[1].content);
  assert.deepEqual(context.character,{name:input.character.name,fields,books:input.character.books});
  assert.doesNotMatch(JSON.stringify(generation[1].body.messages),/旧版首条消息|旧版备选消息/);
  assert.ok(calls.filter(call=>!generation.includes(call)).every(call=>!JSON.stringify(call.body ?? {}).includes('本轮')));
 },async body=>{
  const context=JSON.parse(body.messages[1].content);
  const plan={schemaVersion:1,sessionId:context.sessionId,revision:context.revision,parts:context.parts,note:''};
  return response({choices:[{finish_reason:'stop',message:{content:++attempt===1?'非法回包':JSON.stringify(plan)}}]});
 });
});
test('人设方案摘要保留同名方案和组别，只传标识、名称和版本',async()=>{
 await runWithFixture(async({calls,environment})=>{
  const library=savedLibrary(environment),[named]=library.profiles;
  library.profiles.push({...named,id:'another',secretId:'another-secret'});
  library.folders=[{id:'g',name:'备用',items:['another','removed'],ignored:'private'}];
  const summary=await handleAiStitch('persona-api-profiles');
  const [first,second]=summary.profiles;
  assert.deepEqual(summary,{profiles:[{id:'named',name:named.name,version:first.version},{id:'another',name:named.name,version:second.version}],folders:[{id:'g',name:'备用',items:['another']}]});
  assert.notEqual(first.version,second.version);
  assert.deepEqual(await handleAiStitch('persona-api-profiles'),summary);
  assert.equal(calls.length,0);
  assert.deepEqual(await handleAiStitch('ai-stitch-connections'),[{id:'',name:'酒馆当前连接'},{id:'named',name:named.name},{id:'another',name:named.name}]);
  assert.equal((await handleAiStitch('ai-stitch-connection',{profileId:'named'})).model,'named-model');
  await assert.rejects(handleAiStitch('ai-stitch-connection',{profileId:'named',profileVersion:second.version}),/版本已失效/);
  const legacyGeneration={profileId:'named',id:'legacy-selection',input:rawInput()};
  await handleAiStitch('persona-generate',legacyGeneration);
  assert.equal(calls.findLast(call=>call.url.endsWith('/generate')).body.secret_id,'named-secret');
  named.model='changed-after-legacy-selection';
  await namedSelection();
  await assert.rejects(handleAiStitch('persona-generate',legacyGeneration),/已被修改/);
 });
});
test('另一面板刷新不会使旧方案版本重新有效，密钥读取期间的更改也会拦截',async()=>{
 await runWithFixture(async({calls,environment,backend})=>{
  const initial=await namedSelection(),profile=savedLibrary(environment).profiles[0];
  profile.model='edited-model';
  const edited=await namedSelection();
  assert.notEqual(initial.profileVersion,edited.profileVersion);
  for(const method of ['ai-stitch-connection','ai-stitch-models','persona-generate'])await assert.rejects(handleAiStitch(method,{...initial,id:'old',input:rawInput()}),/版本已失效/);
  assert.equal((await handleAiStitch('ai-stitch-connection',edited)).model,'edited-model');
  backend.beforeSecrets=async()=>{profile.connection.custom_url='https://edited.example/v1';await namedSelection();};
  await assert.rejects(handleAiStitch('ai-stitch-models',edited),/版本已失效/);
  assert.ok(calls.every(call=>!call.url.startsWith('/api/backends/')));
 });
});
test('始终采用通过版本校验时的方案内容，不读取等待宿主期间的中间状态',async()=>{
 await runWithFixture(async({calls,environment,backend})=>{
  const selection=await namedSelection(),profile=savedLibrary(environment).profiles[0];
  const originalUrl=profile.connection.custom_url;
  backend.beforeVersion=()=>{profile.connection.custom_url='https://intermediate.example/v1';};
  backend.beforeSecrets=()=>{profile.connection.custom_url=originalUrl;};
  await handleAiStitch('ai-stitch-models',selection);
  assert.equal(calls.findLast(call=>call.url.endsWith('/status')).body.custom_url,originalUrl);
 });
});
test('空密钥方案不会继承活动密钥，丢失的密钥引用则拒绝模型请求',async()=>{
 await runWithFixture(async({calls,environment,backend})=>{
  const profile=savedLibrary(environment).profiles[0];
  profile.secretId='';
  const selection=await namedSelection();
  assert.equal((await handleAiStitch('ai-stitch-connection',selection)).maskedSecret,'');
  assert.deepEqual(await handleAiStitch('ai-stitch-models',selection),['a','b']);
  assert.equal(calls.findLast(call=>call.url.endsWith('/status')).body.secret_id,NO_CUSTOM_SECRET);
  assert.ok(!backend.secrets.api_key_custom.some(secret=>secret.id===NO_CUSTOM_SECRET));
  backend.secrets={api_key_custom:null};
  await handleAiStitch('persona-generate',{...selection,id:'without-key',input:rawInput()});
  assert.equal(calls.findLast(call=>call.url.endsWith('/generate')).body.secret_id,NO_CUSTOM_SECRET);
  profile.secretId='missing';
  const staleKey=await namedSelection();
  for(const secrets of [{api_key_custom:null},{api_key_custom:[{id:'current-secret',active:true}]}]){
   backend.secrets=secrets;
   await assert.rejects(handleAiStitch('ai-stitch-models',staleKey),/密钥已不存在/);
   await assert.rejects(handleAiStitch('persona-generate',{...staleKey,id:'stale-key',input:rawInput()}),/密钥已不存在/);
  }
  assert.equal(calls.filter(call=>call.url.startsWith('/api/backends/')).length,2);
 });
});
test('保存方案的追加参数与鉴权按所选方案发送，拒绝受限头和携带配置的跨源覆盖',async()=>{
 await runWithFixture(async({calls,environment})=>{
  const profile=savedLibrary(environment).profiles[0];
  profile.additional={custom_include_headers:'[{"authorization":"Bearer SYNTHETIC_EXPLICIT"},{"X-Api-Key":"SYNTHETIC_EXTRA"}]',custom_include_body:'[{"top_k":20}]',custom_exclude_body:'"logprobs"'};
  const selection=await namedSelection();
  await handleAiStitch('ai-stitch-models',selection);
  const status=calls.findLast(call=>call.url.endsWith('/status')).body;
  assert.deepEqual(JSON.parse(status.custom_include_headers),{Authorization:'Bearer SYNTHETIC_EXPLICIT','x-api-key':'SYNTHETIC_EXTRA'});
  assert.equal(status.secret_id,'named-secret');
  await handleAiStitch('persona-generate',{...selection,id:'custom',input:rawInput(),overrides:{url:'https://named.example/other/v1',key:'SYNTHETIC_TEMP'}});
  const generation=calls.findLast(call=>call.url.endsWith('/generate')).body;
  assert.equal(generation.custom_include_body,profile.additional.custom_include_body);
  assert.equal(generation.custom_exclude_body,profile.additional.custom_exclude_body);
  assert.equal(JSON.parse(generation.custom_include_headers).Authorization,'Bearer SYNTHETIC_TEMP');
  await assert.rejects(handleAiStitch('ai-stitch-models',{...selection,overrides:{url:'https://different.example/v1',key:'SYNTHETIC_OTHER'}}),/仅用于保存的站点/);
  for(const name of ['Host','Cookie','X-Forwarded-Host']){
   profile.additional.custom_include_headers=JSON.stringify({[name]:'blocked'});
   await assert.rejects(handleAiStitch('ai-stitch-models',await namedSelection()),/受限/);
  }
  assert.equal(calls.filter(call=>call.url.startsWith('/api/backends/')).length,2);
 });
});
test('方案摘要不依赖宿主版本，未验证宿主不会发送模型请求',async()=>{
 await runWithFixture(async({calls,backend})=>{
  backend.version={pkgVersion:'2.4.0',agent:'TauriTavern'};
  const selection=await namedSelection();
  await assert.rejects(handleAiStitch('ai-stitch-models',selection),/普通 ST 1.18/);
  assert.deepEqual(calls.map(call=>call.url),['/version']);
 });
});
