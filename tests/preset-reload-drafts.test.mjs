// 宿主预设变化事件回归：后台读回、保存事件与未提交表单互不覆盖。
import test from 'node:test';
import {prepareEditorPreset} from '../src/features/preset/import-prompt-groups.js';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {isPendingPromptDraft,buildPresetDraftSnapshot} from '../src/features/preset/entry-drafts.js';

const source=readFileSync(new URL('../src/ui/app.js',import.meta.url),'utf8');
const start=source.indexOf('function applyTavernPreset('),end=source.indexOf('/* 交互锁',start);
const watchStart=source.indexOf('function watchTavernPresetEvents('),watchEnd=source.indexOf('\n',watchStart);
const code=source.slice(start,end)+'\n'+source.slice(watchStart,watchEnd);
function harness(){
  const state={old:null,new:{prompts:[{identifier:'a',content:'original'}]},newName:'bound.json',tavernSource:{old:null,new:'bound'},dirty:{old:false,new:false},modified:{old:new Set(),new:new Set()},dragged:{old:new Set(),new:new Set()},showDraftMarkers:{old:false,new:false},history:[]};
  const inlineDrafts=new WeakMap(),requests=[],handlers=new Map(),notices=[],confirmations=[];
  const host={on:(type,fn)=>handlers.set(type,fn),request:(type,payload)=>new Promise((resolve,reject)=>requests.push({type,payload,resolve,reject}))};
  const deps={state,inlineDrafts,host,isPendingPromptDraft,buildPresetDraftSnapshot,clone:structuredClone,prepareEditorPreset,rebuildCache(){},renderAll(){},pcmToast:(...args)=>notices.push(args),console:{error(){},warn(){}},shell:()=>({}),choosePresetSave:()=>new Promise(resolve=>confirmations.push({resolve})),syncDraftControls(){},refreshDraftIndicators(){},saveUiPrefs:async()=>{}};
  const discard=source.match(/^function discardSideUndo\(side\)\{[^\n]+/m)[0];
  const api=new Function(...Object.keys(deps),discard+'\nfunction updateUndoButton(){}\n'+code+'\nfunction requestSideReload(side,name){void reloadSideFromTavern(side,name);}watchTavernPresetEvents();return {save:saveSideToTavern,reload:reloadSideFromTavern};')(...Object.values(deps));
  return {state,inlineDrafts,requests,notices,confirmations,confirm:async choice=>{confirmations.at(-1).resolve(choice);await Promise.resolve();},...api,changed:()=>handlers.get('preset-changed')({apiId:'openai',name:'bound'})};
}
test('native change event cannot reload an unsubmitted form whose dirty flag is false',()=>{
  const e=harness(),prompt=e.state.new.prompts[0];e.inlineDrafts.set(prompt,{content:'pending'});
  e.changed();assert.equal(e.requests.length,0);assert.equal(e.inlineDrafts.get(prompt).content,'pending');
});
test('save-triggered native change event cannot reload before merged save response',async()=>{
  const e=harness(),original=e.state.new;e.inlineDrafts.set(original.prompts[0],{content:'pending'});
  const saving=e.save('new');assert.equal(e.confirmations.length,1);assert.equal(e.requests.length,0);e.changed();assert.equal(e.requests.length,0);
  await e.confirm('save');assert.equal(e.requests.length,1);e.changed();assert.equal(e.requests.length,1);
  e.requests[0].resolve(e.requests[0].payload.preset);await saving;
  assert.equal(e.state.new.prompts[0].content,'pending');assert.equal(e.state.dirty.new,false);
});
test('a new draft created while native read is pending survives the stale readback',async()=>{
  const e=harness(),original=e.state.new,prompt=original.prompts[0],reading=e.reload('new','bound');
  assert.equal(e.requests.length,1);e.inlineDrafts.set(prompt,{content:'new pending'});
  e.requests[0].resolve({prompts:[{identifier:'a',content:'stale host'}]});await reading;
  assert.equal(e.state.new,original);assert.equal(e.inlineDrafts.get(prompt).content,'new pending');
});
test('native read started before save cannot replace the model during that save',async()=>{
  const e=harness(),original=e.state.new,reading=e.reload('new','bound'),saving=e.save('new');
  assert.equal(e.requests.length,2);
  e.requests[0].resolve({prompts:[{identifier:'a',content:'stale read'}]});await reading;assert.equal(e.state.new,original);
  e.requests[1].resolve({...e.requests[1].payload.preset,canonical:true});await saving;assert.equal(e.state.new.canonical,true);
});
test('native read cannot apply after the user switches the source binding',async()=>{
  const e=harness(),original=e.state.new,reading=e.reload('new','bound');e.state.tavernSource.new='other';
  e.requests[0].resolve({prompts:[{identifier:'a',content:'wrong source'}]});await reading;assert.equal(e.state.new,original);
});
test('external replacement of a clean bound preset removes only its undo actions',async()=>{
  const e=harness();e.state.history.push({side:'old'},{side:'new'});
  const reading=e.reload('new','bound');
  e.requests[0].resolve({prompts:[{identifier:'a',content:'external changes'}]});await reading;
  assert.equal(e.state.new.prompts[0].content,'external changes');assert.deepEqual(e.state.history,[{side:'old'}]);
});
test('native event with the same preset data retains the document and its undo references',async()=>{
  const e=harness(),original=e.state.new;e.state.history.push({side:'new',preset:original});
  const reading=e.reload('new','bound');e.requests[0].resolve(structuredClone(original));await reading;
  assert.equal(e.state.new,original);assert.equal(e.state.history[0].preset,e.state.new);
});
test('an unchanged form permits normal native reload',async()=>{
  const e=harness();e.inlineDrafts.set(e.state.new.prompts[0],{content:'original',name:'',role:'system',trigger:'',injection_position:'0'});
  const reading=e.reload('new','bound');assert.equal(e.requests.length,1);
  e.requests[0].resolve({prompts:[{identifier:'a',content:'fresh'}]});await reading;assert.equal(e.state.new.prompts[0].content,'fresh');
});

test('native change cannot reload while a save confirmation is waiting even if the pending form is reverted',async()=>{
  const e=harness(),original=e.state.new,prompt=original.prompts[0];e.inlineDrafts.set(prompt,{content:'pending'});
  const saving=e.save('new');assert.equal(e.confirmations.length,1);e.inlineDrafts.delete(prompt);
  e.changed();assert.equal(e.requests.length,0);assert.equal(e.state.new,original);
  await e.confirm(null);await saving;
  const reading=e.reload('new','bound');assert.equal(e.requests.length,1);
  e.requests[0].resolve({prompts:[{identifier:'a',content:'fresh after cancel'}]});await reading;
  assert.equal(e.state.new.prompts[0].content,'fresh after cancel');
});
