// API 另存时建议独立的方案名称，确保长名称不会截断表情。
import test from 'node:test';
import assert from 'node:assert/strict';
import {suggestApiCopyName} from '../src/features/api/ui/api-panel.js';

test('另存保留手填的新名称，原名已有多个副本时顺延编号',()=>{
    const profiles=[{name:'主方案'},{name:'主方案 副本'},{name:'主方案 副本 2'}];
    assert.equal(suggestApiCopyName('新模型',profiles),'新模型');
    assert.equal(suggestApiCopyName('主方案',profiles),'主方案 副本 3');
    assert.equal(suggestApiCopyName('主方案',profiles.slice(0,1)),'主方案 副本');
});

test('副本建议名不超过方案长度限制，不截断代理对',()=>{
    const name='甲'.repeat(96)+'🌱模型';
    assert.equal(suggestApiCopyName(name,[{name}]),'甲'.repeat(96)+' 副本');
});
