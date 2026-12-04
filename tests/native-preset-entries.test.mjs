// 原生分组读取大预设时只索引名称与开关，保留宿主首个同 ID 匹配语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNativePresetEntries } from '../src/host/native-preset-entries.js';

test('大预设只索引一次，不逐条调用线性查找，也不读取正文', () => {
    const count = 1200;
    let lookups = 0;
    const prompts = Array.from({ length: count }, (_, i) => ({
        get identifier() { lookups++; return `p${i}`; }, name: `条目${i}`,
        get content() { throw Error('分组展示不需要正文'); },
    }));
    const order = Array.from({ length: count }, (_, i) => ({ identifier: `p${i}`, enabled: i % 2 === 0 }));
    const result = readNativePresetEntries({ serviceSettings: { prompts }, getPromptById() { throw Error('不应逐条扫描'); } }, order);
    assert.equal(result.length, count);
    assert.deepEqual(result.at(-1), { id: 'p1199', name: '条目1199', enabled: false });
    assert.ok(lookups <= count * 2, `索引访问 ${lookups} 次，应随条目数量线性增长`);
    assert.deepEqual(order[0], { identifier: 'p0', enabled: true });
});

test('重复、缺失和非字符串 ID 保持原生 getPromptById 的严格首项匹配', () => {
    const prompts = [null, { identifier: 'same', name: '首项' }, { identifier: 'same', name: '次项' },
        { identifier: 7, name: '数字' }, { identifier: '7', name: '字符串' }, { identifier: '__proto__', name: '普通标识' }, { identifier: 'empty', name: '' }];
    const manager = { serviceSettings: { prompts }, getPromptById: id => prompts.find(p => p && p.identifier === id) };
    const order = ['same', 'unknown', 7, '7', '__proto__', 'empty'].map(identifier => ({ identifier, enabled: true }));
    const expected = order.map(entry => ({ id: String(entry.identifier), name: manager.getPromptById(entry.identifier)?.name || entry.identifier, enabled: entry.enabled }));
    assert.deepEqual(readNativePresetEntries(manager, order), expected);
});

test('宿主未提供提示词数组时保留现有查询接口', () => {
    const queried = [];
    const result = readNativePresetEntries({ getPromptById(id) { queried.push(id); return { name: `接口-${id}` }; } }, [{ identifier: 'a', enabled: false }]);
    assert.deepEqual(queried, ['a']);
    assert.deepEqual(result, [{ id: 'a', name: '接口-a', enabled: false }]);
});
