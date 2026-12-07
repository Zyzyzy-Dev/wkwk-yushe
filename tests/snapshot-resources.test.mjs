// 快照资源回归：世界书配置和正则按稳定标识恢复，不改正文、不混淆来源或原地修改输入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {captureWorldEntries, restoreWorldEntries, captureRegexSwitches, restoreRegexSwitches, validateSnapshotResources} from '../src/features/snapshot/snapshot-resources.js';
import * as resources from '../src/features/snapshot/snapshot-resources.js';
import {validateSnapshot} from '../src/features/snapshot/snapshot.js';

test('new resources have only global books; legacy migration drops attached books and display content', () => {
  const legacy={worlds:{global:['G'],character:['C'],chat:['T']},worldEntries:['G','C','T'].map(name=>({name,entries:[{uid:'0',name:'entry',content:'display only',settings:{disable:false}}]})),regex:{global:[],preset:[],character:[]}};
  const migrated=resources.normalizeSnapshotResources(legacy);
  assert.deepEqual(migrated.worlds,{global:['G']});
  assert.deepEqual(migrated.worldEntries,[{name:'G',entries:[{uid:'0',name:'entry',settings:{disable:false}}]}]);
  assert.equal(migrated.version,2);
  assert.equal(migrated.regexGroups,undefined);
  assert.equal(validateSnapshotResources(migrated),migrated);
  assert.deepEqual(legacy.worlds.character,['C']);
  assert.throws(()=>validateSnapshotResources({...migrated,worlds:{global:['G'],character:['C']}}));
});

test('regex groups batch-toggle only current members, expose mixed state and never mutate sources', () => {
  const entries=[{id:'a',enabled:true},{id:'b',enabled:false},{id:'outside',enabled:true}];
  assert.deepEqual(resources.regexGroupState(entries,['a','b']),{checked:false,mixed:true,count:2,enabled:1});
  const result=resources.toggleRegexGroup(entries,['a','b'],false);
  assert.deepEqual(result.map(e=>e.enabled),[false,false,true]);
  assert.deepEqual(entries.map(e=>e.enabled),[true,false,true]);
  assert.deepEqual(resources.toggleRegexGroup(result,['a','b'],true).map(e=>e.enabled),[true,true,true]);
  assert.equal(resources.regexGroupState(entries,[]).checked,false);
});
test('regex editor reads current membership without persisting group gates or expressions', () => {
  const scripts=[{id:'a',scriptName:'A',disabled:false,findRegex:'latest'},{id:'b',disabled:true}];
  const state={groups:[{id:'g',name:'Group'}],scripts:{a:{groupId:'g'}}};
  const view=resources.regexEditor(scripts,state);
  assert.deepEqual(view.groups[0].memberIds,['a']);
  assert.equal(view.entries[0].findRegex,'latest');
  assert.equal(state.groups[0].enabled,undefined);
});

test('world entry snapshot restores complete settings by UID while preserving current content and new entries', () => {
  const saved = captureWorldEntries('书', {entries:{0:{uid:0,comment:'旧名',content:'旧正文',disable:true,constant:false,vectorized:true,key:['key'],position:4,depth:7,order:99,probability:35,extensions:{future:1}}}});
  assert.equal(saved.entries[0].settings.content, undefined);
  const current = {entries:{0:{uid:0,comment:'新名',content:'新正文',disable:false,constant:true,vectorized:false,key:[],position:0,depth:1,order:1,newOption:3},1:{uid:1,content:'新增',disable:false}}};
  const result = restoreWorldEntries(saved,current);
  assert.deepEqual(result.missing,[]);
  assert.deepEqual(result.data.entries[0],{uid:0,comment:'新名',content:'新正文',disable:true,constant:false,vectorized:true,key:['key'],position:4,depth:7,order:99,newOption:3,probability:35,extensions:{future:1}});
  assert.equal(result.data.entries[1].content,'新增');
  assert.equal(current.entries[0].disable,false);
  result.data.entries[0].key.push('extra'); assert.deepEqual(saved.entries[0].settings.key,['key']);
});
test('missing world entries are reported and ambiguous UID records are refused', () => {
  const saved = captureWorldEntries('书',{entries:{0:{uid:0,comment:'条目',disable:false}}});
  assert.deepEqual(restoreWorldEntries(saved,{entries:{}}).missing,['条目']);
  assert.throws(()=>captureWorldEntries('书',{entries:{a:{uid:0},b:{uid:0}}}));
});
test('regex switches match stable IDs with independent sources and retain latest expression', () => {
  const saved=captureRegexSwitches([{id:'a',scriptName:'旧名',disabled:true,findRegex:'old'}]);
  const source=[{id:'a',scriptName:'新名',disabled:false,findRegex:'new'},{id:'b',disabled:true}];
  const result=restoreRegexSwitches(saved,source);
  assert.equal(result.scripts[0].disabled,true); assert.equal(result.scripts[0].findRegex,'new'); assert.equal(result.scripts[1].disabled,true); assert.equal(source[0].disabled,false);
  assert.deepEqual(restoreRegexSwitches(saved,[]).missing,['旧名']);
  assert.equal(new Set(captureRegexSwitches([{id:'a'},{id:'a'}]).map(row=>row.id)).size,2);
});
test('resources validate empty mounts but reject invalid scopes, content injection and unsafe keys', () => {
  const base={worlds:{global:[],character:[],chat:[]},worldEntries:[],regex:{global:[],preset:[],character:[]}};
  assert.equal(validateSnapshotResources(base),base);
  assert.throws(()=>validateSnapshotResources({...base,worlds:{...base.worlds,chat:['a','b']}}));
  const book={name:'书',entries:[{uid:'0',name:'条目',settings:{disable:false}}]};
  const withBook={...base,worlds:{...base.worlds,global:['书']},worldEntries:[book]};
  assert.equal(validateSnapshotResources(withBook),withBook);
  for(const settings of [{content:'overwrite'},{disable:'false'},JSON.parse('{"__proto__":{"polluted":true}}')]) assert.throws(()=>validateSnapshotResources({...withBook,worldEntries:[{...book,entries:[{...book.entries[0],settings}]}]}));
  assert.throws(()=>validateSnapshotResources({...withBook,worldEntries:[]}));
});

test('legacy regex IDs tolerate duplicates and missing names without mutating sources or confusing reordered definitions', () => {
  const scripts=[{id:'same',scriptName:'A',findRegex:'a',disabled:true},{id:'same',scriptName:'B',findRegex:'b',disabled:false},{findRegex:'anonymous',disabled:true},{scriptName:'legacy',findRegex:'one'},{scriptName:'legacy',findRegex:'two',disabled:true},{id:'stable',findRegex:'old'}];
  const original=structuredClone(scripts),saved=captureRegexSwitches(scripts);
  assert.equal(new Set(saved.map(row=>row.id)).size,6);
  assert.equal(saved[5].id,'stable');assert.deepEqual(scripts,original);
  const current=scripts.toReversed().map(script=>({...script,disabled:false}));current[0].findRegex='new';
  const restored=restoreRegexSwitches(saved,current);
  assert.deepEqual(restored.missing,[]);
  assert.deepEqual(restored.scripts.map(script=>script.disabled),[false,true,false,true,false,true]);
  assert.equal(restored.scripts[0].findRegex,'new');
  const view=resources.regexEditor(current,null,saved);
  assert.deepEqual(view.entries.map(entry=>entry.findRegex),['a','b','anonymous','one','two','new']);
  assert(view.entries.every(entry=>!entry.missing));
  assert.equal(restoreRegexSwitches(saved,[{...scripts[0],disabled:false}]).scripts[0].disabled,true);
  // An old ambiguous ID must not arbitrarily select one of the conflicting records.
  assert.deepEqual(restoreRegexSwitches([{id:'same',name:'old',enabled:false}],scripts).missing,['old']);
});

test('identical legacy definitions keep distinct switches; changed multiplicity is reported missing', () => {
  const scripts=[{id:'dup',findRegex:'x',disabled:true},{id:'dup',findRegex:'x',disabled:false}];
  const saved=captureRegexSwitches(scripts);
  const result=restoreRegexSwitches(saved,scripts.map(script=>({...script,disabled:false})));
  assert.deepEqual(result.scripts.map(script=>script.disabled),[true,false]);
  assert.equal(restoreRegexSwitches(saved,[scripts[0]]).missing.length,2);
  assert(saved.every(row=>!JSON.stringify(row).includes('findRegex')));
});

test('残缺的世界书记录收到中文拒绝，不会抛原生异常',()=>{
 const base={version:2,worlds:{global:['书']},regex:{global:[],preset:[],character:[]}};
 assert.throws(()=>resources.normalizeSnapshotResources({...base,worldEntries:[null]}),/快照世界书记录格式无效/);
 assert.throws(()=>resources.normalizeSnapshotResources({...base,worldEntries:[{name:'书'}]}),/快照世界书记录格式无效/);
 assert.throws(()=>resources.normalizeSnapshotResources({...base,worldEntries:[{name:'书',entries:[{uid:'0'}]}]}),/快照条目配置格式无效/);
 assert.throws(()=>resources.normalizeSnapshotResources({...base,worldEntries:[{name:'书',entries:[{uid:'0',settings:undefined}]}]}),/快照条目配置格式无效/);
 assert.equal(resources.normalizeSnapshotResources({...base,worldEntries:[{name:'书',entries:[]}]}).worldEntries.length,1);
});

function worldResources(book) {
  return {version:2,worlds:{global:[book.name]},worldEntries:[book],regex:{global:[],preset:[],character:[]}};
}

test('宿主的数字文本捕获为数字，恢复时保留当前正文且不改输入',()=>{
  const source={entries:Object.fromEntries(Array.from({length:8},(_,position)=>[String(position),{
    uid:position,comment:'合成条目 '+position,content:'原始正文',disable:position%2===0,
    position:' '+position+' ',depth:' 4 ',order:'1e2',probability:'37.5',
  }]))};
  const before=structuredClone(source),book=captureWorldEntries('合成世界书',source);
  assert.deepEqual(book.entries.map(row=>row.settings.position),[0,1,2,3,4,5,6,7]);
  for(const row of book.entries) {
    assert.equal(row.settings.depth,4);assert.equal(row.settings.order,100);assert.equal(row.settings.probability,37.5);
    assert.equal(Object.hasOwn(row.settings,'content'),false);
  }
  assert.equal(validateSnapshotResources(worldResources(book)).worldEntries[0],book);
  const current=structuredClone(source);
  for(const entry of Object.values(current.entries))entry.content='当前正文';
  const currentBefore=structuredClone(current),result=restoreWorldEntries(book,current);
  assert.deepEqual(result.missing,[]);
  assert.deepEqual(Object.values(result.data.entries).map(row=>row.position),[0,1,2,3,4,5,6,7]);
  assert(Object.values(result.data.entries).every(row=>row.content==='当前正文'));
  assert.deepEqual(source,before);assert.deepEqual(current,currentBefore);
});

test('字符卡位置别名可捕获，具体 extensions.position 优先且不改写宿主记录',()=>{
  const source={entries:{
    0:{uid:0,position:'before_char'},1:{uid:1,position:'after_char'},
    2:{uid:2,position:'before_char',extensions:{position:4,future:'保留'}},
    3:{uid:3,position:'after_char',extensions:{position:' 6 ',future:'保留'}},
    4:{uid:4,position:'after_char',extensions:{position:0}},
  }};
  const before=structuredClone(source),book=captureWorldEntries('别名世界书',source);
  assert.deepEqual(book.entries.map(row=>row.settings.position),[0,1,4,6,0]);
  assert.deepEqual(book.entries[2].settings.extensions,{position:4,future:'保留'});
  assert.deepEqual(book.entries[3].settings.extensions,{position:' 6 ',future:'保留'});
  assert.equal(validateSnapshotResources(worldResources(book)).worldEntries[0],book);
  assert.deepEqual(source,before);
});

test('宿主的空深度保留 null，保存和按 UID 应用均不变成零',()=>{
  const source={entries:{5:{uid:5,comment:'默认深度',position:'4',depth:null,order:'100',probability:'100'}}};
  const before=structuredClone(source),book=captureWorldEntries('空深度世界书',source);
  assert.equal(book.entries[0].settings.depth,null);
  const normalized=resources.normalizeSnapshotResources(worldResources(book));
  assert.equal(normalized.worldEntries[0].entries[0].settings.depth,null);
  const current={entries:{5:{uid:5,comment:'当前标题',content:'当前正文',position:4,depth:8}}};
  const currentBefore=structuredClone(current),bookBefore=structuredClone(book),result=restoreWorldEntries(book,current);
  assert.equal(result.data.entries[5].depth,null);assert.equal(result.data.entries[5].content,'当前正文');
  assert.deepEqual(source,before);assert.deepEqual(book,bookBefore);assert.deepEqual(current,currentBefore);
});

test('不可识别的位置可打开编辑，但保存及应用按世界书和 UID 拒绝且不改输入',()=>{
  for(const position of ['', '  ',null,{},'8','-1','2.5','0x4','Infinity']) {
    const source={entries:{0:{uid:0,comment:'正常条目',position:0,disable:true},7:{uid:7,comment:'待修条目',position}}};
    const sourceBefore=structuredClone(source),book=captureWorldEntries('待修世界书',source),raw=worldResources(book),rawBefore=structuredClone(raw);
    assert.deepEqual(book.entries[1].settings.position,position);
    assert.equal(validateSnapshotResources(raw,{editing:true}),raw);
    const editable=resources.normalizeSnapshotResources(raw,{editing:true});
    assert.deepEqual(editable.worldEntries[0].entries[1].settings.position,position);
    const isContextual=error=>{
      assert.match(error.message,/世界书「待修世界书」/);assert.match(error.message,/条目「待修条目」/);
      assert.match(error.message,/UID 7/);assert.match(error.message,/插入位置/);return true;
    };
    assert.throws(()=>validateSnapshotResources(raw),isContextual);
    assert.throws(()=>resources.normalizeSnapshotResources(raw),isContextual);
    assert.throws(()=>validateSnapshot({id:'snapshot',name:'合成方案',scope:{preset:false,worlds:true,regex:false},entries:[],groups:[],worldNames:['待修世界书'],resources:editable}),isContextual);
    const current={entries:{0:{uid:0,content:'正常正文',disable:false},7:{uid:7,content:'待修正文',position:0}}},currentBefore=structuredClone(current);
    assert.throws(()=>restoreWorldEntries(book,current),isContextual);
    assert.deepEqual(source,sourceBefore);assert.deepEqual(raw,rawBefore);assert.deepEqual(current,currentBefore);
  }
});

test('不可识别的深度、顺序和概率不会被强制当成零，保存时给出对应字段',()=>{
  for(const [field,label] of [['depth','深度'],['order','顺序'],['probability','概率']]) {
    for(const value of ['',{},'数字',...(field==='depth'?[]:[null])]) {
      const source={entries:{9:{uid:9,comment:'数值待修条目',position:0,[field]:value}}},before=structuredClone(source);
      const book=captureWorldEntries('数值待修世界书',source),raw=worldResources(book);
      assert.deepEqual(book.entries[0].settings[field],value);
      assert.equal(validateSnapshotResources(raw,{editing:true}),raw);
      assert.throws(()=>validateSnapshotResources(raw),error=>{
        assert.match(error.message,/世界书「数值待修世界书」/);assert.match(error.message,/UID 9/);
        assert(error.message.includes(label));return true;
      });
      assert.deepEqual(source,before);
    }
  }
});
