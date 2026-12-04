// 执行宿主真实上下文和刷新闭包，覆盖列表尚未挂载时的生成门禁。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { installGroupGate } from '../src/features/preset/native-groups.js';
import { clone } from '../src/shared/clone.js';
import { readNativePresetEntries } from '../src/host/native-preset-entries.js';

const host = fs.readFileSync(new URL('../src/host/native-groups.js', import.meta.url), 'utf8');
test('成员图标只反映原生已接受的状态，分组关闭和其他列表保留原行为', () => {
    const start = host.indexOf('    function syncNativePromptSwitch(');
    const end = host.indexOf('    function render(context)', start);
    assert.ok(start >= 0 && end > start);
    function classes(...names) {
        const set = new Set(names);
        return { contains: name => set.has(name), toggle: (name, on) => on ? set.add(name) : set.delete(name) };
    }
    const list = {}, row = { parentElement: list, dataset: { pmIdentifier: 'same-id' }, classList: classes('st_prompt_manager_prompt') };
    const icon = { classList: classes('fa-toggle-on'), closest: () => row };
    let enabled = false, owned = true;
    const manager = { listElement: list, activeCharacter: {}, configuration: { prefix:'st_' },
        getPromptOrderEntry: (_char, id) => id === 'same-id' ? Object.freeze({enabled}) : null };
    const sync = new Function('openai','owns', host.slice(start,end) + 'return syncNativePromptSwitch;')({promptManager:manager}, () => owned);
    const event = {target:{closest:() => icon},currentTarget:list};
    sync(event);
    assert.equal(icon.classList.contains('fa-toggle-off'),true);
    assert.equal(row.classList.contains('st_prompt_manager_prompt_disabled'),true);
    enabled = true;
    owned = false; sync(event);
    assert.equal(icon.classList.contains('fa-toggle-on'),false);
    owned = true; sync({...event,currentTarget:{}});
    assert.equal(icon.classList.contains('fa-toggle-on'),false);
    sync(event);
    assert.equal(icon.classList.contains('fa-toggle-on'),true);
    assert.equal(row.classList.contains('st_prompt_manager_prompt_disabled'),false);
});
const contextStart = host.indexOf('    function presetContext(');
const contextEnd = host.indexOf('    function regexContext(', contextStart);
const refreshStart = host.indexOf('    function refresh() {');
const refreshEnd = host.indexOf('    function schedule()', refreshStart);
assert.ok(contextStart >= 0 && contextEnd > contextStart && refreshStart >= 0 && refreshEnd > refreshStart);
const factory = new Function('openai', 'presetManager', 'fast', 'installGroupGate', 'clone', 'readNativePresetEntries', `
    const PRESET_PATH = 'baibaiToolkit.presetPromptGroups';
    const owns = () => true;
    let scheduled = 0;
    const observer = { disconnect() {}, observe() {} };
    const document = { body: {}, getElementById: () => null };
    const render = () => { throw new Error('测试不应渲染未连接的列表'); };
    ${host.slice(contextStart, contextEnd)}
    ${host.slice(refreshStart, refreshEnd)}
    return refresh;
`);

test('分组关闭／柏宝箱接管时不读取预设正文、条目或分组元数据', () => {
    const manager = { activeCharacter: { id: 'char' }, listElement: { isConnected: true },
        get serviceSettings() { throw Error('不应读取预设提示词'); },
        getPromptOrderForCharacter() { throw Error('不应读取条目'); },
    };
    const openai = { promptManager: manager, get oai_settings() { throw Error('不应读取分组'); } };
    const context = new Function('openai', 'presetManager', 'clone', 'readNativePresetEntries',
        `const PRESET_PATH = 'groups';${host.slice(contextStart, contextEnd)};return presetContext;`)(
        openai, { getPresetManager: () => ({ getSelectedPresetName: () => 'A' }) }, clone, readNativePresetEntries);
    const result = context({ lightweight: true });
    assert.equal(result.key, 'preset:A:char');
    assert.deepEqual(result.entries, []);
    assert.equal(result.value, undefined);
});

test('正则分组关闭／柏宝箱接管时三个 scope 均不读取脚本和归组数据', () => {
    const regex = { SCRIPT_TYPES: { GLOBAL: 0, PRESET: 1, SCOPED: 2 }, getCurrentPresetAPI: () => 'openai', getCurrentPresetName: () => 'A',
        getScriptsByType() { throw Error('不应读取正则脚本'); },
    };
    const manager = { readPresetExtensionField() { throw Error('不应读取预设正则分组'); } };
    const settings = { get baiBaiToolkit() { throw Error('不应读取正则分组缓存'); } };
    const start = host.indexOf('    function regexContext('), end = host.indexOf('    function refreshContext(', start);
    const context = new Function('regex', 'presetManager', 'script', 'settings', 'clone',
        `const REGEX_PATH = 'groups';${host.slice(start, end)};return regexContext;`)(
        regex, { getPresetManager: () => manager }, { this_chid: 0, characters: [{ avatar: 'a.png' }] }, settings, clone);
    for (const scope of ['GLOBAL', 'PRESET', 'SCOPED']) {
        const result = context(scope, {}, { lightweight: true });
        assert.deepEqual(result.entries, []);
        assert.deepEqual(result.scripts, []);
        assert.equal(result.value, undefined);
    }
});

for (const [name, hasContext, fast, useFast] of [
    ['fast 和上下文均为 null', false, null, false],
    ['fast 为 null，上下文存在', true, null, false],
    ['fast 存在且 key 匹配', true, { key: 'preset:A:char', value: { groups: [{ id: 'g', enabled: false }], prompts: { b: { groupId: 'g' } } } }, true],
    ['fast 存在但 key 不匹配', true, { key: 'preset:B:char', value: { groups: [{ id: 'g', enabled: false }], prompts: { b: { groupId: 'g' } } } }, false],
]) test(`宿主状态读取与生成门禁：${name}`, () => {
    const state = { groups: [{ id: 'g', enabled: false }], prompts: { a: { groupId: 'g' } } };
    const order = [{ identifier: 'a', enabled: true }, { identifier: 'b', enabled: true }];
    const manager = {
        activeCharacter: { identifier: 'char' },
        ...(hasContext ? { listElement: { isConnected: false } } : {}),
        getPromptOrderForCharacter: () => order,
        getPromptById: id => ({ name: id }),
        isPromptDisabledForActiveCharacter: () => false,
        getPromptCollection() {
            const result = { collection: [], add(...prompts) { this.collection.push(...prompts); } };
            for (const entry of order) if (entry.enabled) result.add({ identifier: entry.identifier });
            return result;
        },
    };
    const openai = { promptManager: manager, oai_settings: { extensions: { baibaiToolkit: { presetPromptGroups: state } } } };
    let readState;
    const refresh = factory(openai, { getPresetManager: () => ({ getSelectedPresetName: () => 'A' }) }, fast,
        (pm, read, owns) => { readState = read; return installGroupGate(pm, read, owns); }, clone, readNativePresetEntries);
    refresh();
    assert.equal(manager.getPromptCollection.pcmGroupGate, true);
    const expected = useFast ? fast.value : state;
    assert.deepEqual(manager.getPromptCollection().collection.map(p => p.identifier), useFast ? ['a'] : ['b']);
    assert.equal(readState(), expected);
    assert.equal(manager.isPromptDisabledForActiveCharacter('a'), !useFast);
    assert.equal(manager.isPromptDisabledForActiveCharacter('b'), useFast);
    assert.deepEqual(order.map(entry => entry.enabled), [true, true]);
});
