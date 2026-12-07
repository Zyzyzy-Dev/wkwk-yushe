// 经过真实快照请求与撤销流程，确认原生只读错误不会掩盖原因或中断其余恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as snapshots from '../src/features/snapshot/snapshot.js';
import * as resources from '../src/features/snapshot/snapshot-resources.js';
import {clone} from '../src/shared/clone.js';

const source=readFileSync(new URL('../src/host/host.js',import.meta.url),'utf8');
const start=source.indexOf('const SNAPSHOT_KEY ='), end=source.indexOf('async function installSnapshotBindings(');
assert.ok(start>=0 && end>start);
const runtime=source.slice(start,end)
  .replace(/async function snapshotEnvironment\(\) \{[\s\S]*?\n\}/,'async function snapshotEnvironment(){return fixtureEnv;}');
const key='preset_compare_snapshots';

function fixture({applyError,rollbackErrors={},rollbackSaveError,beforeWorldWrite,setTimer=setTimeout}={}) {
  const state={saves:0,worldWrites:[],render:0,disk:null};
  const preset={preset_settings_openai:'当前',prompts:[{identifier:'p',name:'开场'}],
    prompt_order:[{character_id:1,order:[{identifier:'p',enabled:true}]}],
    extensions:{regex_scripts:[{id:'preset',scriptName:'预设规则',findRegex:'p',disabled:false}]}};
  const books=new Map(['甲','乙'].map(name=>[name,{entries:{1:{uid:1,comment:name+'条目',content:name+'正文',disable:false}}}]));
  const globalRules=[{id:'global',scriptName:'全局规则',findRegex:'g',disabled:false}];
  const saved={id:'snapshot',name:'恢复测试',presetName:'当前',orderCharacterId:1,
    entries:[{identifier:'p',name:'开场',enabled:false}],groups:[],worldNames:['甲','乙'],
    scope:{preset:true,presetRegex:true,worlds:true,regex:true,reasoning:false},
    presetRegex:resources.capturePresetRegex([{...preset.extensions.regex_scripts[0],disabled:true}],{apiId:'openai',presetName:'当前'}),
    resources:{version:2,worlds:{global:['甲','乙']},
      worldEntries:[...books].map(([name,book])=>resources.captureWorldEntries(name,{entries:{1:{...book.entries[1],disable:true}}})),
      regex:{global:resources.captureRegexSwitches([{...globalRules[0],disabled:true}]),preset:[],character:[]}}};
  const env={openai:{oai_settings:preset,promptManager:{activeCharacter:{id:1},render:async()=>{state.render++;}}},
    extensions:{extension_settings:{[key]:{version:1,snapshots:[saved],characterBindings:{}},regex:globalRules,preset_allowed_regex:{openai:['当前']}}},
    world:{world_names:['甲','乙'],selected_world_info:[],world_info:{globalSelect:[]},worldInfoCache:new Map(),
      loadWorldInfo:async name=>structuredClone(books.get(name)),
      updateWorldInfoSettings:(_settings,names)=>{env.world.selected_world_info=[...names];}},
    script:{main_api:'openai',characters:[],getCurrentChatId:()=>null,getRequestHeaders:()=>({}),isGenerating:()=>false,
      saveSettings:async()=>{state.saves++;if(state.saves===1 && applyError!==undefined)throw applyError;if(state.saves===2 && rollbackSaveError!==undefined)throw rollbackSaveError;
        state.disk=structuredClone({extension_settings:env.extensions.extension_settings,oai_settings:preset,world_info_settings:{world_info:env.world.world_info}});}},
    manager:{getPresetList:()=>({presets:[preset],preset_names:{'当前':0},settings:preset}),getSelectedPresetName:()=>preset.preset_settings_openai,
      readPresetExtensionField:({path})=>preset.extensions[path]}};
  const fetch=async(url,options)=>{
    const body=JSON.parse(options.body);
    if(url==='/api/settings/get')return {ok:true,json:async()=>({settings:state.disk})};
    if(url==='/api/worldinfo/get')return {ok:true,json:async()=>structuredClone(books.get(body.name))};
    assert.equal(url,'/api/worldinfo/edit');
    const rollingBack=body.data.entries[1].disable===false;
    state.worldWrites.push([body.name,rollingBack?'rollback':'apply']);
    if(rollingBack && Object.hasOwn(rollbackErrors,body.name))throw rollbackErrors[body.name];
    if(!rollingBack) await beforeWorldWrite?.(body.name, options.signal);
    books.set(body.name,structuredClone(body.data));return {ok:true};
  };
  const dependencies={...snapshots,...resources,clone,fixtureEnv:env,nativeGroupController:null,
    globalThis:{},document:{querySelector:()=>null,getElementById:()=>null},setTimeout:setTimer,clearTimeout,
    API_BINDINGS_KEY:'bindings',readSnapshotReasoning:async()=>{throw Error('fixture has no reasoning');},
    readPresetByName:()=>preset,fetch};
  // 宿主是严格模式 ES 模块；否则只读属性赋值会被测试夹具静默吞掉。
  const api=new Function(...Object.keys(dependencies),"'use strict';\n"+runtime+';return handleSnapshotRequest;')(...Object.values(dependencies));
  return {env,state,books,preset,async apply(){const contextKey=(await api('snapshot-list',{})).context.key;return api('snapshot-apply',{id:saved.id,contextKey});}};
}

function originalCause(error,original) {
  for(let current=error,depth=0;current && depth<5;current=current.cause,depth++)if(current===original)return true;
  return false;
}

test('显示当前正则时读取角色规则，应用快照时核对聊天不再重复读取其正文',async()=>{
  const f=fixture();
  let reads=0;
  const rule={id:'unused',get findRegex(){reads++;return 'character';}};
  f.env.script.characters=[{name:'角色',avatar:'a.png',data:{extensions:{regex_scripts:[rule]}}}];
  f.env.script.this_chid=0;
  await f.apply();
  assert.equal(reads,1);
});
function assertRestored(f,{failedBooks=[]}={}) {
  assert.equal(f.preset.prompt_order[0].order[0].enabled,true);
  assert.equal(f.preset.extensions.regex_scripts[0].disabled,false);
  assert.equal(f.env.extensions.extension_settings.regex[0].disabled,false);
  assert.deepEqual(f.env.world.selected_world_info,[]);
  for(const [name,book] of f.books){assert.equal(book.entries[1].disable,failedBooks.includes(name));assert.equal(book.entries[1].content,name+'正文');}
}

test('DOMException 的只读 message 不会盖掉应用失败原因，仍完成恢复并拒绝成功',async()=>{
  const original=new DOMException('原生请求被取消','AbortError'),f=fixture({applyError:original});
  await assert.rejects(f.apply(),error=>{
    assert.match(error.message,/原生请求被取消/);assert.match(error.message,/当前预设为「当前」.*未确认快照全部应用/);
    assert.doesNotMatch(error.message,/Cannot set property|only a getter/);assert.ok(originalCause(error,original));return true;
  });
  assert.equal(original.message,'原生请求被取消');assert.equal(original.name,'AbortError');
  assertRestored(f);assert.equal(f.state.saves,2);assert.equal(f.state.render,1);
  assert.deepEqual(f.state.worldWrites,[['甲','apply'],['乙','apply'],['乙','rollback'],['甲','rollback']]);
});

test('冻结的 Error 保留原始原因，恢复提示不修改原错误',async()=>{
  const original=Object.freeze(new Error('不可修改的保存失败')),f=fixture({applyError:original});
  await assert.rejects(f.apply(),error=>{assert.match(error.message,/不可修改的保存失败/);assert.match(error.message,/未确认快照全部应用/);assert.ok(originalCause(error,original));return true;});
  assert.equal(original.message,'不可修改的保存失败');assertRestored(f);assert.equal(f.state.saves,2);
});

test('酒馆保存仍返回复制错误时显示失败步骤并保留原始错误',async()=>{
  const original=new DOMException('could not be cloned','DataCloneError');
  const f=fixture({applyError:original});
  await assert.rejects(f.apply(),error=>{
    assert.equal(error.name,'DataCloneError');
    assert.equal(error.cause,original);
    assert.match(error.message,/保存并核对酒馆设置.*could not be cloned/);
    return true;
  });
  assertRestored(f);
});

test('世界书写入超过本地时限时说明是哪本书，恢复前一本书，并保留超时分类',async()=>{
  const f=fixture({
    setTimer:(callback,ms)=>setTimeout(callback,ms===8000 ? 0 : ms),
    beforeWorldWrite(name,signal) {
      if (name==='乙') return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
    },
  });
  await assert.rejects(f.apply(),error=>{
    assert.equal(error.name,'TimeoutError');
    assert.match(error.message,/世界书「乙」.*超时.*8 秒.*核对/);
    assert.equal(error.cause.cause.name,'AbortError');
    return true;
  });
  assert.deepEqual(f.state.worldWrites,[['甲','apply'],['乙','apply'],['甲','rollback']]);
  assertRestored(f);
});

test('宿主主动中断世界书写入时保留原始说明和中断分类',async()=>{
  const original=new DOMException('宿主中断写入','AbortError');
  const f=fixture({beforeWorldWrite:()=>{throw original;}});
  await assert.rejects(f.apply(),error=>{
    assert.equal(error.name,'AbortError');
    assert.equal(error.cause,original);
    assert.match(error.message,/宿主中断写入/);
    assert.doesNotMatch(error.message,/超时/);
    return true;
  });
  assertRestored(f);
});

test('更新预设开关副本中途出错时撤销已经改过的开关',async()=>{
  const original=new DOMException('副本暂不可读','InvalidStateError'),f=fixture();
  f.env.openai.promptManager.serviceSettings={get prompt_order(){throw original;}};
  await assert.rejects(f.apply(),error=>{
    assert.equal(error.cause,original);
    assert.equal(error.name,'InvalidStateError');
    assert.match(error.message,/副本暂不可读.*未确认快照全部应用/);
    return true;
  });
  assert.deepEqual(f.state.worldWrites,[]);
  assertRestored(f);
});

test('一个世界书恢复抛只读错误时继续恢复另一本书、预设与正则开关',async()=>{
  const original=new DOMException('应用被中断','AbortError'),rollback=new DOMException('乙书恢复被中断','AbortError');
  const f=fixture({applyError:original,rollbackErrors:{'乙':rollback}});
  await assert.rejects(f.apply(),error=>{
    assert.match(error.message,/应用被中断/);assert.match(error.message,/部分设置恢复失败.*乙书恢复被中断/);assert.match(error.message,/未确认快照全部应用/);
    assert.ok(originalCause(error,original));return true;
  });
  assert.equal(rollback.message,'乙书恢复被中断');assertRestored(f,{failedBooks:['乙']});
  assert.equal(f.state.saves,2);assert.deepEqual(f.state.worldWrites,[['甲','apply'],['乙','apply'],['乙','rollback'],['甲','rollback']]);
});

test('多本世界书的恢复都失败时收集全部原因并继续恢复后续开关',async()=>{
  const original=Object.freeze(new Error('保存被拒绝'));
  const f=fixture({applyError:original,rollbackErrors:{'甲':new DOMException('甲书恢复失败','AbortError'),'乙':Object.freeze(new Error('乙书恢复失败'))}});
  await assert.rejects(f.apply(),error=>{
    assert.match(error.message,/保存被拒绝/);assert.match(error.message,/甲书恢复失败/);assert.match(error.message,/乙书恢复失败/);
    assert.match(error.message,/未确认快照全部应用/);assert.ok(originalCause(error,original));return true;
  });
  assertRestored(f,{failedBooks:['甲','乙']});assert.equal(f.state.saves,2);assert.equal(f.state.render,1);
});

test('恢复设置再次失败时保留原生失败原因和未完成提示，不报只读赋值错误',async()=>{
  const original=new DOMException('首次写入中断','AbortError'),second=new DOMException('恢复写入中断','AbortError');
  const f=fixture({applyError:original,rollbackSaveError:second});
  await assert.rejects(f.apply(),error=>{
    assert.match(error.message,/首次写入中断/);assert.match(error.message,/恢复未完成.*检查当前开关/);assert.match(error.message,/未确认快照全部应用/);
    assert.ok(originalCause(error,original));return true;
  });
  assert.equal(original.message,'首次写入中断');assert.equal(second.message,'恢复写入中断');assertRestored(f);assert.equal(f.state.saves,2);
});

test('成功应用仍正常返回，修改开关后保留正文',async()=>{
  const f=fixture();assert.deepEqual(await f.apply(),{warnings:[]});
  assert.equal(f.state.saves,1);assert.equal(f.state.render,1);assert.equal(f.preset.prompt_order[0].order[0].enabled,false);
  assert.equal(f.preset.extensions.regex_scripts[0].disabled,true);assert.equal(f.env.extensions.extension_settings.regex[0].disabled,true);
  assert.deepEqual(f.env.world.selected_world_info,['甲','乙']);
  for(const [name,book] of f.books){assert.equal(book.entries[1].disable,true);assert.equal(book.entries[1].content,name+'正文');}
});
