// 使用实际预设转换弹窗的事件处理逻辑，模拟列表清空时滚动归零的移动端。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createWorkbenchSession} from '../src/features/worldbook/ui/worldbook-workbench.js';

const source=readFileSync(new URL('../src/features/worldbook/ui/worldbook-workbench.js',import.meta.url),'utf8');
const start=source.indexOf('  function openPresetConverter(');
const end=source.indexOf('\n  }',start);
assert.ok(start>=0&&end>start);
const open=source.slice(start,end+4);

function setup(){
  const session=createWorkbenchSession(),conversion=session.left.presetConversion;
  session.left.book={entries:{}};
  conversion.entries=Array.from({length:244},(_,i)=>({
    id:'id'+i,name:'条目'+i,enabled:true,content:i%2===0?'双数':'单数',
  }));
  function node(tag,className='',textContent=''){
    return {tag,className,textContent,children:[],value:'',listeners:{},
      setAttribute(key,value){this[key]=value;},
      append(...children){this.children.push(...children);},
      replaceChildren(...children){this.children=children;this.scrollTop=0;},
      addEventListener(type,handler){this.listeners[type]=handler;},
      toggle(value){this.checked=value;this.listeners.change();},
    };
  }
  const body=node('div');
  const deps={session,node,requireBook(){},modal:()=>({dialog:{},body}),button:label=>node('button','',label)};
  new Function(...Object.keys(deps),open+'\nopenPresetConverter("left");')(...Object.values(deps));
  const [,,search,all,total,list]=body.children;
  const filter=value=>{search.value=value;search.listeners.input();};
  return {conversion,filter,all,total,list};
}

test('勾选和取消勾选保留原行、滚动位置和展开的预览',()=>{
  const {conversion,all,total,list}=setup();
  const row=list.children[160], [input,preview]=row.children;
  list.scrollTop=6100;preview.open=true;
  for(const checked of [true,false]){
    input.toggle(checked);
    assert.equal(list.children[160],row);
    assert.equal(list.scrollTop,6100);assert.equal(preview.open,true);
    assert.equal(all.indeterminate,checked);
    assert.equal(total.textContent,(checked?1:0)+' 已选 / 244 条');
    assert.deepEqual(conversion.selected,checked?['id160']:[]);
  }
});

test('全选与取消只改筛选结果中的复选框，保留位置和筛选外的选择',()=>{
  const {conversion,filter,all,total,list}=setup();
  list.children[1].children[0].toggle(true);
  filter('双数');
  const row=list.children[99];row.children[1].open=true;list.scrollTop=3700;
  for(const checked of [true,false]){
    all.toggle(checked);
    assert.equal(list.children[99],row);assert.equal(row.children[1].open,true);
    assert.equal(list.scrollTop,3700);assert.equal(all.indeterminate,false);
    assert.equal(list.children.length,122);
    assert.ok(list.children.every(r=>r.children[0].checked===checked));
    assert.equal(total.textContent,(checked?123:1)+' 已选 / 122 条');
    assert.ok(conversion.selected.includes('id1'));
  }
  filter('不匹配');assert.equal(all.checked,false);assert.equal(all.indeterminate,false);
  filter('');assert.equal(list.children[1].children[0].checked,true);
  assert.deepEqual(conversion.selected,['id1']);
});
