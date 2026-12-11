// 用户人设候选只在选区内组装，锁定文字、旧修订及再次微调的边界回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import {makePersonaDraftInput,personaDraftContext,personaDraftMessages,parsePersonaDraftResponse,assemblePersonaCandidate,assertPersonaCandidateCurrent,personaCandidateIsCurrent} from '../src/features/persona/draft.js';
const input=extra=>({sessionId:'persona-session',revision:2,name:'测试人设',description:'前文\r\n外貌旧句。锁定原句😀。性格旧句。\r\n后文',instruction:'写得自然一些',references:[],locks:[],...extra});
function plan(raw,texts){const context=personaDraftContext(raw);return {schemaVersion:1,sessionId:context.sessionId,revision:context.revision,parts:context.parts.map((part,index)=>({id:part.id,text:texts?.[index]??part.text})),note:'修改说明'};}
test('选区外、CRLF和锁定原句逐字保留，输入不变',()=>{
 const raw=input(),start=raw.description.indexOf('外貌'),end=raw.description.indexOf('\r\n后文'),lockStart=raw.description.indexOf('锁定'),lockEnd=raw.description.indexOf('性格');
 raw.selection={start,end};raw.locks=[{start:lockStart,end:lockEnd,text:raw.description.slice(lockStart,lockEnd)}];const before=structuredClone(raw);
 const result=assemblePersonaCandidate(raw,plan(raw,['外貌新句。','性格新句。']));
 assert.equal(result.description,'前文\r\n外貌新句。锁定原句😀。性格新句。\r\n后文');assert.deepEqual(raw,before);
 assert.equal(assertPersonaCandidateCurrent(raw,result),result);
});
test('空白生成人设与光标处插入均可用，未选中部分不交给模型重写',()=>{
 const blank=input({description:'',instruction:'生成一个沉稳的医生'}),created=assemblePersonaCandidate(blank,plan(blank,['姓名：林清\n职业：医生']));assert.equal(created.description,'姓名：林清\n职业：医生');
 const cursor=input({description:'前后',selection:{start:1,end:1}});assert.equal(assemblePersonaCandidate(cursor,plan(cursor,['中'])).description,'前中后');
});
test('锁定相邻重叠范围合并，部分越过选区的锁也保留',()=>{
 const raw=input({description:'0123456789',selection:{start:2,end:8},locks:[{start:1,end:4},{start:3,end:6},{start:6,end:9}]});
 assert.deepEqual(makePersonaDraftInput({...raw,selection:null}).locks,[{start:1,end:9}]);
 assert.throws(()=>personaDraftContext(raw),/全部锁定/);
 assert.throws(()=>personaDraftContext({...raw,selection:{start:4,end:4}}),/全部锁定/);
 for(const [selection,expected] of [[{start:2,end:10},'012345678B'],[{start:0,end:8},'B123456789']]){
  const partial={...raw,selection};
  assert.equal(assemblePersonaCandidate(partial,plan(partial,['B'])).description,expected);
 }
});
test('候选过期检测涵盖正文、要求、选区、参考、人设名与上次候选',()=>{
 const raw=input(),candidate=assemblePersonaCandidate(raw,plan(raw,['新的人设正文']));
 for(const patch of [{description:raw.description+'。'},{revision:3},{sessionId:'other'},{instruction:'换一个要求'},{selection:{start:0,end:2}},{locks:[{start:0,end:2}]},{name:'新名称'},{previousCandidate:'另一版'},{references:[{id:'s',name:'参考',description:'参考描述',kind:'style'}]}]){
  assert.equal(personaCandidateIsCurrent({...raw,...patch},candidate),false);assert.throws(()=>assertPersonaCandidateCurrent({...raw,...patch},candidate),/改变/);
 }
 assert.equal(personaCandidateIsCurrent(raw,{...candidate,description:'被替换的正文'}),false);
});
test('再次微调保留原始基线分段，上次完整候选作为独立参考发送',()=>{
 const raw=input({description:'原始外貌。原始性格。',selection:{start:0,end:5}}),first=assemblePersonaCandidate(raw,plan(raw,['初稿外貌。']));
 const next={...raw,instruction:'把初稿再写得朴素些',previousCandidate:first.description,revision:3},context=personaDraftContext(next);
 assert.equal(context.previousCandidate,'初稿外貌。原始性格。');assert.equal(context.description,raw.description);assert.deepEqual(context.parts,[{id:'part-0',text:'原始外貌。'}]);
 assert.equal(assemblePersonaCandidate(next,plan(next,['朴素外貌。'])).description,'朴素外貌。原始性格。');
});
test('写法参考与设定参考明确分开，发送内容不读取聊天',()=>{
 const raw=input({references:[{id:'a',name:'写法参考',description:'某示例人物经历',kind:'style'},{id:'b',name:'设定参考',description:'本次允许采用的设定',kind:'facts'}]}),messages=personaDraftMessages(raw),context=JSON.parse(messages[1].content);
 assert.equal(messages.length,2);assert.equal(messages[0].role,'system');assert.match(messages[0].content,/kind=style只学习/);assert.match(messages[0].content,/kind=facts才可/);assert.deepEqual(context.references,raw.references);assert.equal('chat' in context,false);
});
test('勾选角色材料可独立生成，材料变动使旧候选失效，API 消息只包含所选正文',()=>{
 const character={id:'internal.png',name:'对戏角色',avatarUrl:'/localhost',private:'内部标记',
   fields:[{id:'description',label:'描述',content:'对戏角色描述'}],
   books:[{name:'世界书',entries:[{id:'1',name:'地理',content:'本次场景'}]}]};
 const raw=input({description:'',instruction:'',character}),messages=personaDraftMessages(raw),context=JSON.parse(messages[1].content);
 assert.match(messages[0].content,/不要把对戏角色写成用户本人/);
 assert.deepEqual(context.character,{name:character.name,fields:character.fields,books:character.books});
 const candidate=assemblePersonaCandidate(raw,plan(raw,['新的人设']));
 assert.equal(personaCandidateIsCurrent(raw,candidate),true);
 assert.equal(personaCandidateIsCurrent({...raw,character:{...character,books:[]}},candidate),false);
 assert.throws(()=>personaDraftContext({...raw,character:{...character,fields:[],books:[]}}),/添加参考材料/);
});
test('旧请求里的开场白从角色材料移除，不算作生成依据',()=>{
 const character={id:'legacy.png',name:'旧角色',fields:[
  {id:'first_mes',label:'开场白',content:'旧首条消息'},
  {id:'alternate_greetings',label:'备选开场白',content:'旧备选消息'}
 ],books:[]};
 assert.equal('character' in personaDraftContext(input({character})),false);
 assert.throws(()=>personaDraftContext(input({description:'',instruction:'',character})),/添加参考材料/);
});
test('模型不能遗漏、增加、重排分段或回传额外补丁',()=>{
 const raw=input({description:'前锁后',locks:[{start:1,end:2}]}),good=plan(raw,['新前','新后']);
 for(const bad of [{...good,parts:good.parts.slice(1)},{...good,parts:[...good.parts,{id:'part-2',text:'x'}]},{...good,parts:[...good.parts].reverse()},{...good,parts:good.parts.map(part=>({...part,start:0}))},{...good,patch:[]},{...good,revision:1}])assert.throws(()=>assemblePersonaCandidate(raw,bad));
 for(const text of ['```json\n{}\n```','{"schemaVersion":1','{"schemaVersion":1,"patch":[]}'])assert.throws(()=>parsePersonaDraftResponse(text));
 assert.deepEqual(parsePersonaDraftResponse(JSON.stringify(good)),good);
});
test('错误锁定快照、越界、拆开emoji和过大输出明确拒绝',()=>{
 for(const patch of [{locks:[{start:0,end:1,text:'变了'}]},{selection:{start:0,end:999}},{description:'😀',selection:{start:0,end:1}},{locks:[{start:2,end:2}]},{revision:-1},{references:[{id:'a',description:'参考',kind:'mixed'}]}])assert.throws(()=>makePersonaDraftInput(input(patch)));
 const raw=input({description:'a',selection:{start:0,end:0}});assert.throws(()=>assemblePersonaCandidate(raw,plan(raw,['x'.repeat(200000)])),/20万/);
 const blank=input({description:''});assert.throws(()=>assemblePersonaCandidate(blank,plan(blank,['   '])),/空白/);
});
