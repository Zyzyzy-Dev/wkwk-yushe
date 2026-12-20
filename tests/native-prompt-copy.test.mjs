// 快速复制必须对应原条目后唯一的新副本，不能吞并未分组条目。
import test from 'node:test';
import assert from 'node:assert/strict';
import {capturePromptCopy, copiedPromptId} from '../src/host/native-prompt-copy.js';

function fixture(id='b') {
    const state={groups:[{id:'g',enabled:false},{id:'h'}],prompts:{a:{groupId:'g'},b:{groupId:'g'},c:{groupId:'g'}}};
    const order=['a','b','c','outside'].map(identifier=>({identifier,enabled:true}));
    const prompts=[...order.map(item=>item.identifier),'unused'].map(identifier=>({identifier,name:'同名',role:'system',content:'正文'}));
    const copy=capturePromptCopy(id,state,order,prompts);
    const index=order.findIndex(row=>row.identifier===id);
    order.splice(index+1,0,{identifier:'new',enabled:true});
    prompts.push({...prompts[index],identifier:'new'});
    return {state,order,prompts,copy,resolve:()=>copiedPromptId(copy,state,order,prompts)};
}

test('脚本复制组首、组内、组尾和已关闭分组中的条目均可识别',()=>{
    for(const id of ['a','b','c']) {
        const f=fixture(id);
        assert.equal(f.copy.groupId,'g');
        assert.equal(f.resolve(),'new');
        assert.equal(f.state.groups[0].enabled,false);
        assert.equal(f.state.prompts.new,undefined);
    }
    assert.equal(fixture('outside').copy,null);
});

test('重排、批量变化、原有 ID、同名不同正文、分组变化都不会自动归组',()=>{
    for(const change of [
        f=>f.order.reverse(), f=>f.order.push({identifier:'second'}),
        f=>f.order[2].identifier='unused', f=>f.order[2].identifier='b',
        f=>f.prompts.at(-1).content='不同正文', f=>f.prompts.at(-1).name='自己新增',
        f=>f.prompts.at(-1).role='user', f=>f.prompts.pop(),
        f=>f.state.prompts.new={groupId:'h'}, f=>f.state.prompts.b.groupId='h',
        f=>f.state.groups.shift(),
    ]) {
        const f=fixture();
        change(f);
        assert.equal(f.resolve(),null,String(change));
    }
});
