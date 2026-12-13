// 原生预设条目的即时反馈、试算合并、宿主回退与列表交接。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativePromptToggle, updatePromptTokens } from '../src/host/native-prompt-toggle.js';

function fixture(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const entry = { identifier: 'p', enabled: false }, counts = { p: 0 };
    const total = { nodeType: 3, nodeValue: ' 100 ' };
    const cell = { dataset: { pmTokens: '-' }, lastChild: { nodeType: 3, nodeValue: '-' }, querySelector: () => null };
    const list = { isConnected: true, parentElement: { querySelector: () => ({ lastChild: total }) }, querySelectorAll: () => [row] };
    const row = { dataset: { pmIdentifier: 'p' }, parentElement: list, querySelector: s => s.includes('tokens') ? cell : null };
    const icon = { closest: () => row, matches: () => true };
    const calls = { stopped: 0, saved: 0, runs: 0, sync: [], errors: [], renders: [] };
    const event = { currentTarget: list, target: { closest: () => icon }, stopPropagation() { calls.stopped++; } };
    const state = { owned: true, preset: 'A', chat: 'c' };
    const script = { main_api: 'openai', getCurrentChatId: () => state.chat };
    const pm = {
        configuration: { prefix: 'completion_', warningTokenThreshold: 50, dangerTokenThreshold: 20 },
        activeCharacter: {}, serviceSettings: { openai_max_context: 1000, openai_max_tokens: 100 },
        listElement: list, tokenUsage: 100, tokenHandler: { getCounts: () => counts },
        getPromptOrderEntry: () => entry, handleToggle() { assert.fail('重复切换'); },
        render(generate) { calls.renders.push(generate); }, saveServiceSettings() { calls.saved++; },
        async tryGenerate() { calls.runs++; counts.p = entry.enabled ? 12 : 0; pm.tokenUsage = 100 + counts.p; },
    };
    const toggle = createNativePromptToggle({
        openai: { promptManager: pm }, script, ownsList: () => state.owned, currentPreset: () => state.preset,
        sync: (_, id, enabled) => calls.sync.push([id, enabled]), fail: e => calls.errors.push(e.message),
    });
    const tick = async (ms = 250) => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
    return { pm, entry, cell, total, counts, row, list, state, script, calls, click: () => toggle(event), tick };
}

test('TT 的请求预览按钮和尾部换行保留在原位，开关只改相邻的总数', async t => {
    const f = fixture(t);
    const preview = Object.freeze({ classList: { contains: name => name === 'tt-request-preview-button' }, previousSibling: f.total });
    const trailing = Object.freeze({ nodeType: 3, nodeValue: '\n    ' });
    f.list.parentElement.querySelector = () => ({ lastElementChild: preview, lastChild: trailing });
    f.click(); await f.tick();
    assert.equal(f.calls.stopped, 1);
    assert.equal(f.total.nodeValue, ' 112 ');
    assert.equal(f.cell.dataset.pmTokens, '12');
    f.click(); await f.tick();
    assert.equal(f.total.nodeValue, ' 100 ');
    assert.deepEqual(f.calls.renders, []);
    assert.deepEqual(f.calls.errors, []);
});

test('未知按钮或预览按钮前缺少独立数字时不接管宿主开关', async t => {
    const f = fixture(t);
    const tail = { classList: { contains: () => false }, previousSibling: f.total };
    f.list.parentElement.querySelector = () => ({ lastElementChild: tail, lastChild: { nodeType: 3, nodeValue: '\n' } });
    f.click();
    tail.classList.contains = () => true;
    tail.previousSibling = { nodeType: 3, nodeValue: '100 / 500' };
    f.click(); await f.tick();
    assert.equal(f.calls.stopped + f.calls.runs + f.calls.saved, 0);
    assert.equal(f.entry.enabled, false);
});

test('连点只合并试算，切换和保存各自执行一次，保留原生数字节点', async t => {
    const f = fixture(t);
    f.click(); f.click(); f.click();
    assert.equal(f.entry.enabled, true);
    assert.equal(f.calls.stopped, 3);
    assert.equal(f.calls.saved, 3);
    assert.deepEqual(f.calls.sync, [['p', true], ['p', false], ['p', true]]);
    await f.tick(249);
    assert.equal(f.calls.runs, 0);
    await f.tick(1);
    assert.equal(f.calls.runs, 1);
    assert.equal(f.cell.dataset.pmTokens, '12');
    assert.equal(f.cell.lastChild.nodeValue, '12');
    assert.equal(f.total.nodeValue, ' 112 ');
    f.click(); await f.tick();
    assert.equal(f.cell.dataset.pmTokens, '-');
    assert.deepEqual(f.calls.renders, []);
    assert.deepEqual(f.calls.errors, []);
});

test('试算过程中再次切换，过期结果不落到列表，后续只补算一次', async t => {
    const f = fixture(t);
    let release;
    const run = f.pm.tryGenerate;
    f.pm.tryGenerate = async () => { await run(); await new Promise(resolve => { release = resolve; }); };
    f.click(); await f.tick();
    f.pm.tryGenerate = run;
    f.click(); await f.tick();
    assert.equal(f.calls.runs, 1);
    release(); await f.tick(0);
    assert.equal(f.total.nodeValue, ' 100 ');
    await f.tick();
    assert.equal(f.calls.runs, 2);
    assert.equal(f.cell.dataset.pmTokens, '-');
});

test('不拦截柏宝箱、关闭状态、非原生模板和生成中点击', async t => {
    const f = fixture(t);
    f.state.owned = false; f.click();
    f.state.owned = true; f.script.is_send_press = true; f.click();
    f.script.is_send_press = false; f.total.nodeValue = '自定义统计'; f.click();
    f.total.nodeValue = ' 123 '; f.pm.saveServiceSettings = null; f.click();
    await f.tick();
    assert.equal(f.entry.enabled, false);
    assert.equal(f.calls.stopped + f.calls.saved + f.calls.runs, 0);
});

for (const change of ['owned', 'preset', 'chat', 'list']) test('列表交接或上下文变化后丢弃排队的试算 ' + change, async t => {
    const f = fixture(t);
    f.click();
    if (change === 'list') f.pm.listElement = {};
    else f.state[change] = change === 'owned' ? false : 'new';
    await f.tick();
    assert.equal(f.calls.runs, 0);
});

test('生成开始后延后试算，遇到角色覆盖变更交还宿主绘制', async t => {
    const f = fixture(t);
    f.click(); f.script.is_send_press = true; await f.tick();
    assert.equal(f.calls.runs, 0);
    f.script.is_send_press = false; f.pm.overriddenPrompts = ['p']; await f.tick();
    assert.deepEqual(f.calls.renders, [false]);
    assert.equal(f.total.nodeValue, ' 100 ');
});

test('试算完成前换预设，即使旧结果包含错误也不刷新新预设', async t => {
    const f = fixture(t);
    f.pm.tryGenerate = async () => { f.state.preset = 'B'; f.pm.error = '旧错误'; };
    f.click(); await f.tick();
    assert.deepEqual(f.calls.renders, []);
    assert.equal(f.total.nodeValue, ' 100 ');
});

test('试算发现预算不足时使用带试算的原生渲染以显示错误', async t => {
    const f = fixture(t);
    f.pm.tryGenerate = async () => { f.pm.error = '预算不足'; };
    f.click(); await f.tick();
    assert.deepEqual(f.calls.renders, [true]);
    assert.equal(f.calls.saved, 1);
});

test('聊天历史警示改变时保留全部原有数字，等待原生刷新', t => {
    const f = fixture(t);
    f.pm.tokenUsage = 800; f.counts.p = 50; f.counts.chatHistory = 10;
    const history = { ...f.row, dataset: { pmIdentifier: 'chatHistory' } };
    f.list.querySelectorAll = () => [f.row, history];
    assert.equal(updatePromptTokens(f.pm, f.list), false);
    assert.equal(f.cell.dataset.pmTokens, '-');
    assert.equal(f.total.nodeValue, ' 100 ');
});

test('保存异常提示一次，不重试开关或覆盖预设文件', async t => {
    const f = fixture(t);
    f.pm.saveServiceSettings = async () => { throw Error('保存失败'); };
    f.click(); await f.tick();
    assert.deepEqual(f.calls.errors, ['保存失败']);
    assert.equal(f.calls.stopped, 1);
    assert.equal(f.entry.enabled, true);
});
