// 回归实际列表排序入口，确保只读浏览不会改变多套 prompt_order 的导出顺序。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {findPromptOrderEntry} from '../src/features/preset/core.js';

test('listing follows the active order without promoting it in the preset',()=>{
  const source=readFileSync(new URL('../src/ui/app.js',import.meta.url),'utf8');
  const preset={prompts:['a','b','c'].map(identifier=>({identifier})),prompt_order:[
    {character_id:0,order:['a']},{character_id:100001,order:['b','a']},
  ]};
  const original=structuredClone(preset);
  const state={old:preset,cache:{maps:{old:new Map(preset.prompts.map(p=>[p.identifier,p]))},ordered:{}}};
  const ordered=Function('state','promptOrderEntry',source.slice(source.indexOf('function ordered('),source.indexOf('let singleSide=null;'))+';return ordered;')(state,findPromptOrderEntry);
  assert.deepEqual(ordered('old').map(p=>p.identifier),['b','a','c']);
  assert.deepEqual(preset,original);
});
