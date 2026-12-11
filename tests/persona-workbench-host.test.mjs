// 人设工作台宿主读写回归：原生 ID、冲突、元数据与绑定保留、只读落盘核验及分阶段失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPersonaRequestHandler} from '../src/host/persona-workbench.js';

const copy = value => structuredClone(value);
const json = (value,status = 200) => new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});

test('角色材料按头像选中，只读浅载入角色及主书和附加书',async () => {
  const characters = [{avatar:'other.png',name:'同名',description:'另外一个角色'},
    {avatar:'picked.v2.png',name:'同名',shallow:true}];
  const getWorld = async () => ({world_info:{charLore:[
    {name:'picked.v2',extraBooks:['主书','附书','缺失的书']},
    {name:'other',extraBooks:['无关的书']},
  ]}});
  const calls = [];
  const handler = createPersonaRequestHandler({script:{characters,getRequestHeaders:() => ({})},getWorld},{
    fetch:async (url,options) => {
      const body = JSON.parse(options.body);
      calls.push([url,body]);
      if (url === '/api/characters/get') return json({avatar:'picked.v2.png',name:'同名',first_mes:'旧版开场白',data:{
        description:'选中角色描述',first_mes:'新版开场白',alternate_greetings:['甲','乙'],
        personality:'选中角色性格',mes_example:'对话示例正文',extensions:{world:'主书',private:'内部值'},
      }});
      assert.equal(url,'/api/worldinfo/get');
      return body.name === '缺失的书' ? json({},404) : json({entries:{
        0:{uid:0,comment:'同名条目',content:body.name + '正文',disable:body.name === '附书'},
      }});
    },
  });
  assert.deepEqual((await handler('persona-character-list')).characters.map(row => row.id),['other.png','picked.v2.png']);
  assert.deepEqual(calls,[]);
  const {character,warnings} = await handler('persona-character-material',{id:'picked.v2.png'});
  assert.deepEqual(calls,[
    ['/api/characters/get',{avatar_url:'picked.v2.png'}],
    ...['主书','附书','缺失的书'].map(name => ['/api/worldinfo/get',{name}]),
  ]);
  assert.deepEqual(character.fields,[
    {id:'description',label:'角色描述',content:'选中角色描述'},
    {id:'personality',label:'角色性格',content:'选中角色性格'},
    {id:'mes_example',label:'对话示例',content:'对话示例正文'},
  ]);
  assert.deepEqual(character.books.map(book => [book.name,book.entries[0].id,book.entries[0].enabled]),[['主书','0',true],['附书','0',false]]);
  assert.match(warnings[0],/缺失的书.*HTTP 404/);
  await assert.rejects(handler('persona-character-material',{id:'unknown.png'}),/未找到/);
  assert.equal(characters[1].shallow,true);
});

test('只有内嵌书时能读取原条目及启用状态',async () => {
  const handler = createPersonaRequestHandler({script:{characters:[{avatar:'card.png',name:'角色',
    description:'旧版角色描述',first_mes:'旧版开场白',alternate_greetings:['旧版备选开场白'],data:{character_book:{
    name:'内嵌',entries:[{id:0,name:'启用',enabled:true,content:'正文'},{id:1,name:'停用',enabled:false,content:'其他正文'}],
  }}}]}},{fetch:() => assert.fail('内嵌书应直接读取')});
  const {character} = await handler('persona-character-material',{id:'card.png'});
  assert.deepEqual(character.fields,[{id:'description',label:'角色描述',content:'旧版角色描述'}]);
  assert.deepEqual(character.books,[{name:'内嵌',entries:[
    {id:'0',name:'启用',enabled:true,content:'正文'},{id:'1',name:'停用',enabled:false,content:'其他正文'},
  ]}]);
});

function fixture(options = {}) {
  const power = {personas:{'a.png':'同名','b.png':'同名'},persona_descriptions:{
    'a.png':{description:'甲原文',title:'甲标题',position:4,depth:17,role:2,lorebook:'甲世界书',connections:[{type:'character',id:'角色.png'}],favorite:true,custom:{kept:true}},
    'b.png':{description:'乙原文',title:'乙标题',position:0,depth:2,role:0,lorebook:'',connections:[{type:'group',id:'g1'}]},
  },default_persona:'b.png',persona_description:'乙原文',persona_description_position:0,persona_description_depth:2,
  persona_description_role:0,persona_description_lorebook:'',persona_auto_lock:true};
  const state = {power,avatars:['a.png','b.png'],writes:0,uploads:0,reads:0,events:[],renders:0,requests:[],disk:null,
    saveMode:options.saveMode || 'normal',readMode:'normal',now:0,settingsHook:null,uploadMode:'normal'};
  const personas = {user_avatar:options.active || 'b.png',getUserAvatar:id => '/User Avatars/' + encodeURIComponent(id),getUserAvatars:async () => {state.renders++;}};
  if (personas.user_avatar === 'a.png') power.persona_description = '甲原文';
  const snapshot = () => ({user_avatar:personas.user_avatar,power_user:copy(power),username:'保留原名',extension_settings:{untouched:true}});
  state.disk = snapshot();
  const env = {power_user:power,personas,script:{default_user_avatar:'img/user-default.png',getRequestHeaders:() => ({'X-Test':'header'}),
    getThumbnailUrl:(_type,id) => '/thumbnail/' + id,
    event_types:{PERSONA_CREATED:'created',PERSONA_UPDATED:'updated'},eventSource:{emit:async (...args) => state.events.push(args)},
    saveSettings:async () => {
      state.writes++;
      if (state.saveMode === 'throw') throw new Error('write rejected');
      if (state.saveMode === 'pending') await state.releaseSave;
      if (state.saveMode !== 'swallow' && state.saveMode !== 'deferred') state.disk = snapshot();
      options.onSave?.(state);
    },
  }};
  const fetch = async (url,request) => {
    state.requests.push([url,request.method]);
    if (url === '/api/avatars/get') return json(state.avatars);
    if (url === '/api/settings/get') {
      state.reads++;
      if (state.saveMode === 'deferred' && state.writes && state.reads >= 4) state.disk = snapshot();
      if (state.readMode === 'error' && state.writes) throw new Error('read disconnected');
      if (state.readMode === 'partial' && state.writes) return json({settings:JSON.stringify(state.disk),bootstrap:{partial:true}});
      const settings = copy(state.disk);
      if (state.readMode === 'missing-active' && state.writes) delete settings.user_avatar;
      if (state.readMode === 'wrong-active' && state.writes) settings.power_user.persona_description = '没有保存活动正文';
      state.settingsHook?.(state,settings);
      return json({settings:options.asObject ? settings : JSON.stringify(settings)});
    }
    if (url === '/api/avatars/upload') {
      assert.equal(request.headers['X-Test'],'header');
      assert.equal(request.body.get('avatar').type,'image/png');
      state.uploads++;
      const id = request.body.get('overwrite_name');
      state.avatars.push(id);
      if (state.uploadMode === 'disconnect') throw new Error('upload disconnected');
      if (state.uploadMode === 'wrong-id') return json({path:'wrong.png'});
      return json({path:id});
    }
    if (url === 'img/user-default.png' || url.startsWith('/User Avatars/')) return new Response(new Blob(['test avatar'],{type:'image/png'}));
    throw new Error('unexpected endpoint: ' + url);
  };
  const run = createPersonaRequestHandler(env,{fetch,now:() => state.now,sleep:async ms => {state.now += ms;},
    verifyDelays:[0,1,2],verifyBudgetMs:100,makeId:() => 'wkwk-persona-test.png',saveTimeoutMs:options.saveTimeoutMs ?? 1000});
  const update = (extra = {}) => run('persona-save',{mode:'update',id:'a.png',originalDescription:'甲原文',description:'甲新文',...extra});
  const duplicate = (extra = {}) => run('persona-save',{mode:'copy',id:'a.png',originalDescription:'甲原文',description:'副本正文',name:'甲副本',...extra});
  return {run,state,env,snapshot,update,duplicate};
}

test('人设列表按头像 ID 区分重名条目，读取不初始化或切换人设',async () => {
  const f = fixture(),before = copy(f.state.power);
  f.state.avatars.push('uninitialized.png');
  const result = await f.run('persona-list');
  assert.equal(result.currentId,'b.png');
  assert.deepEqual(result.personas.map(row => [row.id,row.name,row.description,row.title]),[
    ['a.png','同名','甲原文','甲标题'],['b.png','同名','乙原文','乙标题'],
  ]);
  assert.equal(result.personas[0].avatarUrl,'/thumbnail/a.png');
  assert.deepEqual(f.state.power,before);assert.equal(f.state.writes,0);assert.equal(f.state.renders,0);
});

for (const asObject of [false,true]) test(`只改目标正文，保留深度、位置、世界书、绑定、收藏、当前选择（${asObject ? '对象' : '字符串'}设置）`,async () => {
  const f = fixture({asObject}),before = copy(f.state.power),descriptor = f.state.power.persona_descriptions['a.png'];
  const result = await f.update({name:'不应重命名'});
  assert.deepEqual(result,{id:'a.png',name:'同名',description:'甲新文',verified:true});
  before.persona_descriptions['a.png'].description = '甲新文';
  assert.deepEqual(f.state.power,before);assert.equal(f.state.power.persona_descriptions['a.png'],descriptor);
  assert.equal(f.env.personas.user_avatar,'b.png');assert.equal(f.state.writes,1);assert.equal(f.state.uploads,0);
  assert.deepEqual(f.state.events,[['updated','a.png']]);assert.equal(f.state.renders,1);
  assert.deepEqual(f.state.disk.power_user,before);
});

test('更新活动人设同步有效正文与原生输入框，仍保留旧注入位置',async () => {
  const f = fixture({active:'a.png'}),field = {value:'甲原文'};
  f.env.document = {querySelector:() => field};
  await f.update();
  assert.equal(f.state.power.persona_description,'甲新文');assert.equal(field.value,'甲新文');
  assert.equal(f.state.power.persona_descriptions['a.png'].position,4);assert.equal(f.env.personas.user_avatar,'a.png');
});

test('另存副本复制头像及注入配置，副本不继承角色或聊天绑定',async () => {
  const f = fixture(),before = copy(f.state.power);
  const result = await f.duplicate();
  assert.equal(result.id,'wkwk-persona-test.png');assert.equal(result.name,'甲副本');
  assert.deepEqual(f.state.power.persona_descriptions[result.id],{
    description:'副本正文',position:4,depth:17,role:2,lorebook:'甲世界书',title:'甲标题',
  });
  const remaining = copy(f.state.power);delete remaining.personas[result.id];delete remaining.persona_descriptions[result.id];
  assert.deepEqual(remaining,before);assert.equal(f.env.personas.user_avatar,'b.png');
  assert.equal(f.state.uploads,1);assert.equal(f.state.writes,1);
  assert.deepEqual(f.state.events,[['created',{avatarId:result.id,name:'甲副本',description:'副本正文',title:'甲标题',duplicatedFromAvatarId:'a.png'}]]);
});

test('从空白草稿创建独立原生人设，使用默认头像且不自动选中',async () => {
  const f = fixture(),result = await f.duplicate({id:null,originalDescription:undefined,name:'新的人设',description:'新正文'});
  assert.deepEqual(f.state.power.persona_descriptions[result.id],{description:'新正文',position:0,depth:2,role:0,lorebook:'',title:''});
  assert.equal(f.env.personas.user_avatar,'b.png');assert.ok(f.state.requests.some(([url]) => url === 'img/user-default.png'));
});

test('相同正文已在磁盘中时不重复写入或发人设事件',async () => {
  const f = fixture(),result = await f.update({description:'甲原文'});
  assert.equal(result.unchanged,true);assert.equal(f.state.writes,0);assert.equal(f.state.events.length,0);
});

for (const mode of ['update','copy']) test(`原生正文已改时拒绝过期草稿（${mode}）`,async () => {
  const f = fixture();f.state.power.persona_descriptions['a.png'].description = '原生新修改';
  await assert.rejects(mode === 'update' ? f.update() : f.duplicate(),/已被修改/);
  assert.equal(f.state.writes,0);assert.equal(f.state.uploads,0);
});

test('相同名称无法误代替已删除的头像 ID',async () => {
  const f = fixture();f.state.avatars = ['b.png'];
  await assert.rejects(f.update(),/头像已不存在/);assert.equal(f.state.writes,0);
});

test('活动人设存在临时正文时阻止覆盖',async () => {
  const f = fixture({active:'a.png'});f.state.power.persona_description = '聊天临时正文';
  await assert.rejects(f.update(),/临时正文/);assert.equal(f.state.writes,0);
});

test('其他标签页更改深度或绑定，即便正文相同也不覆盖磁盘',async () => {
  const f = fixture();f.state.disk.power_user.persona_descriptions['a.png'].depth = 9;
  await assert.rejects(f.update(),/其他页面/);assert.equal(f.state.writes,0);
  assert.equal(f.state.disk.power_user.persona_descriptions['a.png'].depth,9);
});

test('预检读取期间发生原生编辑时拒绝写入',async () => {
  const f = fixture();f.state.settingsHook = state => {state.power.persona_descriptions['b.png'].description = '边读边改';};
  await assert.rejects(f.update(),/操作期间又发生变化/);assert.equal(f.state.writes,0);
  assert.equal(f.state.power.persona_descriptions['b.png'].description,'边读边改');
});

test('原生延后落盘时只重读，不重复调用 saveSettings',async () => {
  const f = fixture({saveMode:'deferred'});
  await f.update();assert.equal(f.state.writes,1);assert.equal(f.state.reads,4);
});

for (const readMode of ['error','partial','missing-active','wrong-active']) test(`保存后读取异常不误报成功，草稿与原生新值保留（${readMode}）`,async () => {
  const f = fixture({active:'a.png'});f.state.readMode = readMode;
  await assert.rejects(f.update(),/尚未确认成功/);
  assert.equal(f.state.power.persona_descriptions['a.png'].description,'甲新文');assert.equal(f.state.writes,1);
  assert.equal(f.state.events.length,0);
});

test('原生吞掉写入失败时回读拒绝成功，再次核验不重复发写请求',async () => {
  const f = fixture({saveMode:'swallow'});
  await assert.rejects(f.update(),/尚未确认成功/);
  f.state.disk = f.snapshot();
  const result = await f.update();assert.equal(result.verified,true);assert.equal(f.state.writes,1);
});

test('副本保存待核验后再次点击同一请求只核验，不重复建头像或副本',async () => {
  const f = fixture({saveMode:'swallow'});
  await assert.rejects(f.duplicate(),/尚未确认成功/);
  f.state.disk = f.snapshot();
  const result = await f.duplicate();assert.equal(result.id,'wkwk-persona-test.png');
  assert.equal(f.state.uploads,1);assert.equal(f.state.writes,1);assert.equal(Object.keys(f.state.power.personas).length,3);
});

test('待核验副本恢复成功后草稿已改变时先报告旧结果，不偷偷创建第二份',async () => {
  const f = fixture({saveMode:'swallow'});
  await assert.rejects(f.duplicate(),/尚未确认成功/);f.state.disk = f.snapshot();
  await assert.rejects(f.duplicate({description:'核验前修改的正文'}),/现已核验成功/);
  assert.equal(f.state.uploads,1);assert.equal(f.state.writes,1);
  assert.equal(f.state.disk.power_user.persona_descriptions['wkwk-persona-test.png'].description,'副本正文');
});

for (const uploadMode of ['disconnect','wrong-id']) test(`头像阶段失败阻止后续写入及重复创建，保留部分结果的提示（${uploadMode}）`,async () => {
  const f = fixture();f.state.uploadMode = uploadMode;
  await assert.rejects(f.duplicate());assert.equal(f.state.writes,0);assert.equal(f.state.uploads,1);
  await assert.rejects(f.duplicate(),/创建头像的请求已发出/);
  assert.equal(f.state.uploads,1);assert.equal(Object.keys(f.state.power.personas).length,2);
});

test('保存期间原生又编辑正文时不回滚或重发写入',async () => {
  const f = fixture({onSave:state => {state.power.persona_descriptions['a.png'].description = '后来编辑';}});
  await assert.rejects(f.update(),/操作期间又发生变化/);
  assert.equal(f.state.power.persona_descriptions['a.png'].description,'后来编辑');assert.equal(f.state.writes,1);
});

test('同页并发保存串行执行，第二份过期基线不会覆盖第一份',async () => {
  const f = fixture(),results = await Promise.allSettled([f.update(),f.update({description:'错误的第二份'})]);
  assert.equal(results[0].status,'fulfilled');assert.equal(results[1].status,'rejected');assert.equal(f.state.writes,1);
  assert.equal(f.state.disk.power_user.persona_descriptions['a.png'].description,'甲新文');
});

test('原生保存挂起时限时返回待核验，仍在途的请求不容许第二次写入',async () => {
  const f = fixture({saveMode:'pending',saveTimeoutMs:2});let release;
  f.state.releaseSave = new Promise(resolve => {release = resolve;});
  await assert.rejects(f.update(),/等待酒馆保存响应超时/);
  await assert.rejects(f.update(),/仍在等待响应/);assert.equal(f.state.writes,1);
  release();await new Promise(resolve => setTimeout(resolve,0));
  const result = await f.update();assert.equal(result.verified,true);assert.equal(f.state.writes,1);
});

test('原生保存同步抛错也只允许后续纯回读，不自动重发写入',async () => {
  const f = fixture();f.env.script.saveSettings = () => {f.state.writes++;throw new Error('synchronous error');};
  await assert.rejects(f.update(),/结果未确认/);f.state.disk = f.snapshot();
  assert.equal((await f.update()).verified,true);assert.equal(f.state.writes,1);
});

test('原生列表有未初始化头像时不触发原生渲染的附带保存',async () => {
  const f = fixture();f.state.avatars.push('not-yet-initialized.png');
  await f.update();assert.equal(f.state.renders,0);assert.equal(f.state.writes,1);
  assert.equal(Object.hasOwn(f.state.power.personas,'not-yet-initialized.png'),false);
});

test('人设事件失败只给出刷新提示，已核验的成功不改称写入失败',async () => {
  const f = fixture();f.env.script.eventSource.emit = async () => {throw new Error('other extension failed');};
  const result = await f.update();assert.equal(result.verified,true);assert.match(result.warning,/通知失败/);assert.equal(f.state.writes,1);
});

for (const input of [{mode:'bad'},{id:'../a.png'},{originalDescription:null},{description:3}]) test(`非法保存参数不发写请求：${JSON.stringify(input)}`,async () => {
  const f = fixture();await assert.rejects(f.update(input));assert.equal(f.state.writes,0);assert.equal(f.state.uploads,0);
});
