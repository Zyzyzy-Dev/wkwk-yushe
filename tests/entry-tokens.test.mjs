// 列表静态计数的可见性、并发、复用与草稿回包隔离。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createEntryTokens} from '../src/features/preset/ui/entry-tokens.js';
import {collectTokenParts} from '../src/features/preset/ui/token-total.js';

const cell=(detail=false)=>({isConnected:true,classList:{contains:()=>detail},setAttribute(){}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const label=()=>({hasAttribute:()=>false});
const preset=(...texts)=>({prompts:texts.map((content,i)=>({content,identifier:String(i)}))});
function fixture(){
  const observed=new Set(), requests=[];
  let fire;
  class Observer {
    constructor(cb){fire=(target,isIntersecting=true)=>cb([{target,isIntersecting}]);}
    observe(target){observed.add(target);}
    unobserve(target){observed.delete(target);}
    disconnect(){observed.clear();}
  }
  const api=createEntryTokens(message=>new Promise((resolve,reject)=>requests.push({message,resolve,reject})),Observer);
  return {...api,fire,observed,requests};
}
test('only visible static entries count, deduplicated by role and exact content across panes',async()=>{
  const t=fixture(),a=cell(),b=cell(true),p={identifier:'a',name:'hidden',content:'{{user}}'};
  t.bind(a,p);t.bind(b,p);
  assert.equal(t.requests.length,0);
  t.fire(a);t.fire(b);
  assert.equal(t.requests.length,1);
  assert.deepEqual(t.requests[0].message,{role:'system',content:p.content});
  t.requests[0].resolve(14);await tick();
  assert.equal(a.textContent,'14');assert.equal(b.textContent,'约 14 tokens');
  t.bind(b,p);t.fire(b);assert.equal(t.requests.length,1);
  t.bind(b,p,{role:'user'});t.fire(b);assert.equal(t.requests.length,2);
  t.requests[1].resolve(15);await tick();assert.equal(b.textContent,'草稿 约 15 tokens');
  for(const prompt of [{marker:true,content:'x'},{content:''},{}]){
    t.bind(b,prompt);assert.equal(b.textContent,'—');assert.equal(t.observed.size,0);
  }
  t.dispose();
});
test('a slow response cannot overwrite a newer draft, a replacement row or a disposed session',async()=>{
  const t=fixture(),a=cell(),p={content:'initial'};
  t.bind(a,p);t.fire(a);t.bind(a,p,{content:'new'});t.fire(a);
  assert.equal(t.requests[1].message.content,'new');
  t.requests[1].resolve(33);await tick();t.requests[0].resolve(1);await tick();
  assert.equal(a.textContent,'33');
  t.bind(a,{content:'other'});t.fire(a);t.dispose();
  t.requests[2].resolve(2);await tick();assert.equal(a.textContent,'…');
  assert.equal(t.observed.size,0);
});
test('scrolling or removing queued rows drops work and failed counts never appear as zero',async()=>{
  const t=fixture(),cells=Array.from({length:7},()=>cell());
  cells.forEach((c,i)=>{t.bind(c,{content:String(i)});t.fire(c);});
  assert.equal(t.requests.length,3);
  t.fire(cells[3],false);cells[4].isConnected=false;
  t.requests[0].reject(Error('unavailable'));t.requests[1].resolve(null);t.requests[2].resolve(-1);
  await tick();
  assert.deepEqual(t.requests.map(r=>r.message.content),['0','1','2','5','6']);
  for(const c of cells.slice(0,3))assert.equal(c.textContent,'—');
  t.dispose();
});
test('typing coalesces draft changes before observation',async()=>{
  const t=fixture(),a=cell();
  for(const content of ['a','ab','abc'])t.bind(a,{}, {content},true);
  assert.equal(t.observed.size,0);
  await new Promise(resolve=>setTimeout(resolve,365));
  assert.equal(t.observed.size,1);t.fire(a);
  assert.deepEqual(t.requests.map(r=>r.message.content),['abc']);t.dispose();
});

test('total uses active order, group gates, drafts and static messages only',()=>{
  const p=preset('a','b','c','d','e','f','g','h','i','');
  p.prompts[0].enabled=false;
  p.prompts[3].enabled=false;
  p.prompts[4].marker=true;
  p.prompts[5].identifier='chatHistory';
  p.prompts[6].injection_trigger=['continue'];
  p.prompt_order=[{character_id:0,order:['8']},{character_id:100001,order:[
    {identifier:'0',enabled:true},{identifier:'1',enabled:false},'1','2','3','4','chatHistory','6','7','9']}];
  p.extensions={baibaiToolkit:{presetPromptGroups:{groups:[{id:'g',enabled:false},{id:'on',collapsed:true}],prompts:{2:{groupId:'g'},6:{groupId:'on'}}}}};
  const before=structuredClone(p),drafts=new WeakMap([[p.prompts[7],{content:'draft',role:'user'}]]);
  assert.deepEqual([...collectTokenParts(p,drafts).values()].map(x=>x.message),[
    {role:'system',content:'a'},{role:'system',content:'g'},{role:'user',content:'draft'}]);
  assert.deepEqual(p,before);
});
test('two totals share work with visible rows, duplicates count separately and stale edits cannot replace the new total',async()=>{
  const t=fixture(),a=label(),b=label(),c=cell();
  t.summarize(a,preset('a','a','b','c'));
  t.summarize(b,preset('a','c'));
  t.bind(c,{content:'a'});t.fire(c);
  assert.equal(t.requests.length,2);
  t.requests[0].resolve(5);await tick();
  assert.equal(c.textContent,'5');assert.equal(t.requests[2].message.content,'c');
  t.requests[2].resolve(7);await tick();
  assert.equal(a.textContent,'总 Token …');assert.equal(b.textContent,'总 Token 12');
  t.summarize(a,preset('a','c','c'));assert.equal(a.textContent,'总 Token 19');
  t.requests[1].resolve(999);await tick();assert.equal(a.textContent,'总 Token 19');
  t.dispose();
});
test('a failed entry never yields a partial sum and an empty preset has zero tokens',async()=>{
  const t=fixture(),a=label();
  t.summarize(a,preset('ok','bad'));t.requests[0].resolve(10);t.requests[1].reject(Error('failed'));await tick();
  assert.equal(a.textContent,'总 Token —');
  t.summarize(a,preset(''));assert.equal(a.textContent,'总 Token 0');
  t.dispose();
});
test('large totals keep their results across redraws above the row cache limit',async()=>{
  const p=preset(...Array.from({length:361},(_,i)=>String(i)));
  const a=label(),drafts=new WeakMap();let calls=0;
  const t=createEntryTokens(async()=>{calls++;return 10;});
  t.summarize(a,p,drafts);await tick();assert.equal(a.textContent,'总 Token 3,610');assert.equal(calls,361);
  t.summarize(a,p,drafts);await tick();assert.equal(calls,361);
  drafts.set(p.prompts[0],{content:'changed'});
  t.summarize(a,p,drafts);await tick();assert.equal(calls,362);
  t.dispose();
});
