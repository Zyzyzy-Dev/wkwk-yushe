// 酒馆按需加载预设，读取时不切换活动预设、串栏或覆盖后来编辑的内容。
import test from 'node:test';
import assert from 'node:assert/strict';
import {presetSummaries,readCatalogPreset} from '../src/host/preset-catalog.js';

const preset=content=>({prompts:[{identifier:'a',name:'条目',content}],extensions:{custom:'保留'}});
function fixture(names={当前:0,未打开:'1',其他:2}){
  const list={preset_names:names,presets:[preset('原始'),null,null]};
  const manager={getPresetList:()=>list};
  return {manager,list};
}
const unexpected=()=>assert.fail('不应再读取其他预设');
for(const names of [['当前','未打开','其他'],{当前:0,未打开:'1',其他:2}]){
  test('按名称列出全部预设，列表不携带正文，名称结构为'+(Array.isArray(names)?'数组':'索引表'),async()=>{
    const {manager,list}=fixture(names);
    assert.deepEqual(presetSummaries(list),[['当前',1],['未打开',null],['其他',null]]);
    const calls=[];
    const openai={ensureOpenAIPreset:async name=>{calls.push(name);list.presets[1]=preset('选中的内容');},ensureOpenAIPresetCatalog:unexpected};
    const result=await readCatalogPreset(manager,openai,'未打开',unexpected);
    result.prompts[0].content='编辑中的内容';
    assert.deepEqual(await readCatalogPreset(manager,openai,'未打开',unexpected),preset('选中的内容'));
    assert.deepEqual(calls,['未打开']);assert.deepEqual(list.presets,[preset('原始'),preset('选中的内容'),null]);
  });
}
test('宿主没有单项读取方法时按返回的名称匹配，忽略其余预设和全局设置',async()=>{
  for(const data of [{name:'未打开',preset:JSON.stringify(preset('正确'))},
    {openai_setting_names:['未打开','当前'],openai_settings:[JSON.stringify(preset('正确')),'无效的其他文件'],settings:'private'}]){
    const {manager,list}=fixture();
    const result=await readCatalogPreset(manager,{},'未打开',async body=>{
      assert.deepEqual(body,{view:'openai-preset',name:'未打开'});return data;
    });
    assert.deepEqual(result,preset('正确'));assert.deepEqual(list.presets[1],result);
  }
});
test('对象继承的名字、错误名称、损坏文件和重复目录不能变成可编辑预设',async()=>{
  const {manager,list}=fixture();
  await assert.rejects(readCatalogPreset(manager,{},'constructor',unexpected),/不存在/);
  for(const data of [{name:'另一个',preset:preset('错')},{name:'未打开',preset:'坏文件'},
    {name:'未打开',preset:{}},{openai_setting_names:['未打开','未打开'],openai_settings:[preset('一'),preset('二')]}]){
    await assert.rejects(readCatalogPreset(manager,{},'未打开',async()=>data));
    assert.equal(list.presets[1],null);
  }
});
test('读取期间目录改序或缓存被替换时丢弃旧请求，保留同时产生的编辑',async()=>{
  for(const action of ['index','replace','edit']){
    const {manager,list}=fixture();
    const result=readCatalogPreset(manager,{},'未打开',async()=>{
      if(action==='index')list.preset_names.未打开=2;
      if(action==='replace')list.presets=[...list.presets];
      if(action==='edit')list.presets[1]=preset('最新');
      return {name:'未打开',preset:preset('过期')};
    });
    if(action==='edit')assert.deepEqual(await result,preset('最新'));
    else await assert.rejects(result,/列表已变化/);
    assert.equal(list.presets[2],null);
  }
});
test('宿主读取失败不切换或回退到别的预设，可以重试',async()=>{
  const {manager,list}=fixture();
  await assert.rejects(readCatalogPreset(manager,{ensureOpenAIPreset:async()=>{throw Error('测试失败');}},'未打开',unexpected),/重新选择/);
  assert.equal(list.presets[1],null);
  list.presets[1]=JSON.stringify(preset('重试'));
  assert.deepEqual(await readCatalogPreset(manager,{},'未打开',unexpected),preset('重试'));
});
