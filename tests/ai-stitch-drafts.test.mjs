// 缝合草稿仅恢复输入与可重验方案，不续接旧请求或沿用确认。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createStitchSession} from '../src/features/preset/ai-stitch/session.js';
import {captureStitchDraft,restoreStitchDraft} from '../src/features/preset/ai-stitch/drafts.js';
const baseline={prompts:[{identifier:'a',name:'前言',content:'参考'}],prompt_order:[{character_id:100001,order:[{identifier:'a',enabled:true}]}],custom_url:'PRIVATE_URL',api_key:'PRIVATE_KEY'};
test('草稿记住流式接收选择，旧草稿恢复时默认关闭',async()=>{
 const old=populated(),next=session();
 old.stream=true;
 const draft=await captureStitchDraft(old,'分段');
 await restoreStitchDraft(draft,next);
 assert.equal(next.stream,true);
 delete draft.stream;
 await restoreStitchDraft(draft,next);
 assert.equal(next.stream,false);
});
const session=()=>createStitchSession({side:'old',name:'主.json',source:'主',baseline});
function populated(){const s=session();s.sources=[{id:'s',kind:'manual',name:'材料',content:'正文',origin:'手动填写'}];s.manualDrafts=['未添加',''];s.guidance='指导';s.guidanceDraft='未添加指导';s.plan={schemaVersion:2,sessionId:s.id,revision:s.revision,items:[{sourceId:'s',mode:'direct',anchorId:'a',placement:'after',groupId:null,role:'system',reason:'归属',referenceIds:['a'],adaptation:'原样',adaptedContent:'正文'}]};s.status='preview';return s;}
test('持久化白名单不保存连接、基线密钥、确认或运行事务',async()=>{const s=populated();s.overrides={key:'SECRET',url:'PRIVATE'};s.approvals.set('s','approved');s.pickerState={private:'PRIVATE'};const d=await captureStitchDraft(s,'草稿');const text=JSON.stringify(d);for(const forbidden of ['SECRET','PRIVATE','approved','pickerState','saveId','approvals','task'])assert(!text.includes(forbidden));assert.equal(d.sources[0].content,'正文');assert.deepEqual(d.manualDrafts,['未添加','']);assert.equal(d.guidanceDraft,'未添加指导');});
test('相同基线恢复计划到新会话并清除确认，不修改主预设',async()=>{const old=populated(),d=await captureStitchDraft(old,'草稿'),next=session(),before=JSON.stringify(next.baseline);next.approvals.set('old','old');const result=await restoreStitchDraft(d,next);assert(result.planRestored);assert.equal(next.plan.sessionId,next.id);assert.equal(next.plan.revision,next.revision);assert.equal(next.approvals.size,0);assert.equal(next.saveId,null);assert.equal(next.task,null);assert.equal(JSON.stringify(next.baseline),before);assert.equal(next.sources[0].id,'s');assert.equal(next.guidanceDraft,'未添加指导');});
test('主预设变化只恢复材料，旧计划不能保存',async()=>{const d=await captureStitchDraft(populated(),'草稿'),next=session();next.baseline.prompts[0].content='变更';const result=await restoreStitchDraft(d,next);assert(!result.planRestored);assert.equal(next.plan,null);assert.equal(next.sources[0].content,'正文');assert.equal(next.status,'idle');assert.notEqual(next.draftId,d.id);});
test('损坏草稿拒绝且不修改当前会话，损坏计划只舍弃计划',async()=>{const d=await captureStitchDraft(populated(),'草稿'),next=populated(),before=JSON.stringify(next.sources);await assert.rejects(()=>restoreStitchDraft({...d,sources:[null]},next),/草稿/);assert.equal(JSON.stringify(next.sources),before);d.plan.items=[null];const result=await restoreStitchDraft(d,next);assert(!result.planRestored);assert.equal(next.plan,null);});
test('进行中或结果待核验事务不能保存、恢复为可重复写入计划',async()=>{for(const state of ['generating','saving','saved','merged']){const s=populated();s.status=state;await assert.rejects(()=>captureStitchDraft(s,'草稿'),/任务|完成/);}const s=populated();s.saveId='uncertain';await assert.rejects(()=>captureStitchDraft(s,'草稿'),/核验/);const d=await captureStitchDraft(populated(),'草稿');await assert.rejects(()=>restoreStitchDraft(d,s),/核验/);});
test('空材料时未添加文本仍能保存，命名保存复用同一草稿而另名保留旧稿',async()=>{const s=session();s.manualDrafts=['只有未添加输入'];const d=await captureStitchDraft(s,'A');assert.equal(d.manualDrafts[0],'只有未添加输入');s.draftId=d.id;s.draftName='A';assert.equal((await captureStitchDraft(s,'A')).id,d.id);assert.notEqual((await captureStitchDraft(s,'B')).id,d.id);});
test('已选但未添加的条目也恢复，不持久化来源列表缓存',async()=>{const s=session(),item={sourceId:'p1',sourceName:'来源',name:'待添加',content:'已选正文',kind:'preset',origin:'来源 / p1'};s.pickerState={preset:{selected:new Map([['key',item]]),cache:new Map([['来源',{private:'不应保存的其他正文'}]])}};const d=await captureStitchDraft(s,'选择草稿');assert(!JSON.stringify(d).includes('不应保存'));const next=session();await restoreStitchDraft(d,next);assert.deepEqual([...next.pickerState.preset.selected.values()],[item]);assert.equal(next.pickerState.preset.cache.size,0);});
test('等待基线校验时退出恢复不能覆盖当前输入',async()=>{const d=await captureStitchDraft(populated(),'草稿'),next=session();next.manualDrafts=['当前输入'];await assert.rejects(()=>restoreStitchDraft(d,next,{isCurrent:()=>false}),/页面已改变/);assert.deepEqual(next.manualDrafts,['当前输入']);assert.equal(next.sources.length,0);});
