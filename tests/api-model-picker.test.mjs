// API 方案中的模型名称与候选搜索相互独立。使用模拟控件，不访问真实 API。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createApiModelPicker} from '../src/features/api/ui/api-panel.js';

function setup(value) {
  function node(tag, cls, textContent) {
    return {
      tag, cls, textContent, children:[], hidden:false, classList:{toggle(){}},
      append(...items){this.children.push(...items);},
      replaceChildren(...items){this.children=items;},
      addEventListener(key, fn){this[key]=fn;},
      setAttribute(key, val){this[key]=val;},
      removeAttribute(key){delete this[key];},
      fill(text){this.value=text;this.input();},
      scrollIntoView(){}, focus(){},
    };
  }
  const button=(label,click)=>Object.assign(node('button','',label),{click});
  const model=Object.assign(node('input'),{value});
  const picker=createApiModelPicker({model,node,button,iconButton:(label,path,click)=>button(label,click)});
  const [header,results]=picker.menu.children;
  const visible=()=>results.children.filter(row=>row.tag==='button'&&!row.hidden);
  const names=()=>visible().map(row=>row.textContent);
  return {...picker,model,search:header.children[0],visible,names};
}

test('已有默认模型时拉取显示全部，搜索、清空和手填互不改写',()=>{
  const p=setup('model-2'), models=Array.from({length:29},(_,i)=>'model-'+i);
  p.setModels(models);
  assert.deepEqual(p.names(),models);
  assert.equal(p.visible()[2]['aria-current'],'true');
  p.search.fill(' MODEL-28 ');
  assert.deepEqual(p.names(),['model-28']);
  assert.equal(p.model.value,'model-2');
  p.model.fill('手填名称');
  assert.deepEqual(p.names(),['model-28']);
  p.search.fill('无匹配');
  assert.deepEqual(p.names(),[]);
  p.search.fill('');
  assert.deepEqual(p.names(),models);
  assert.equal(p.model.value,'手填名称');
});

test('选择才回填模型，重开或重新拉取清空旧搜索，连接改变时清除旧列表',()=>{
  const p=setup('未在列表中的模型');
  p.setModels(['甲','乙']);
  assert.deepEqual(p.names(),['甲','乙']);
  p.search.fill('乙');
  p.visible()[0].click();
  assert.equal(p.model.value,'乙');
  assert.equal(p.menu.hidden,true);
  p.toggle.click();
  assert.deepEqual(p.names(),['甲','乙']);
  assert.equal(p.visible()[1]['aria-current'],'true');
  p.search.fill('甲');
  p.setModels(['丙','丁']);
  assert.deepEqual(p.names(),['丙','丁']);
  assert.equal(p.search.value,'');
  p.setModels([]);
  assert.equal(p.menu.hidden,true);
  assert.equal(p.toggle.hidden,true);
  assert.deepEqual(p.names(),[]);
  assert.equal(p.model.value,'乙');
});
