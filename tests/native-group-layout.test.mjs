// 显示完整性回归：同一批原生行下的标题丢失、挪位、隐藏残留不能被缓存忽略。
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureNativeGroupLayout, nativeGroupLayoutIntact, updatePresetGroupParts } from '../src/host/native-group-layout.js';

function element(classes = [], pcmNg) {
    const names = new Set(classes);
    return { classList: { contains: name => names.has(name), add: name => names.add(name), remove: name => names.delete(name),
        toggle: (name, on) => on ? names.add(name) : names.delete(name) },
        setAttribute(name, value) { this[name] = value; },
        dataset: { pcmNg }, parentNode: null, nextElementSibling: null };
}
function groupParts() {
    const headers = [0, 1].map(() => ({ header: element(), title: element(), collapse: element(), check: element() }));
    return { headers, rows: [element(), element(), element()] };
}
test('折叠及展开原位更新主段和续段，保留开关与标题节点', () => {
    const parts = groupParts(), original = parts.headers.map(h => h.header);
    for (const collapsed of [false, true, false]) {
        assert.equal(updatePresetGroupParts(parts, { collapsed }), true);
        for (const [i, {header, title, collapse, check}] of parts.headers.entries()) {
            assert.equal(header, original[i]);
            assert.equal(collapse['aria-label'], collapsed ? '展开分组' : '折叠分组');
            assert.equal(collapse['aria-expanded'], String(!collapsed));
            assert.equal(title['aria-expanded'], String(!collapsed));
            assert.equal(check['aria-checked'], 'true');
        }
        for (const row of parts.rows) assert.equal(row.classList.contains('pcm-ng-hidden'), collapsed);
    }
});
test('连续启停只改变明暗和开关状态，折叠状态不丢失', () => {
    const parts = groupParts();
    for (const enabled of [true, false, true]) {
        assert.equal(updatePresetGroupParts(parts, { enabled, collapsed: true }), true);
        for (const { header, check } of parts.headers) {
            assert.equal(header.classList.contains('pcm-ng-group-off'), !enabled);
            assert.equal(check['aria-checked'], String(enabled));
        }
        for (const row of parts.rows) {
            assert.equal(row.classList.contains('pcm-ng-hidden'), true);
            assert.equal(row.classList.contains('pcm-ng-off'), !enabled);
        }
    }
});
test('保存回读相同状态不重复写入控件', () => {
    const parts = groupParts();
    updatePresetGroupParts(parts, {});
    for (const h of parts.headers) h.check.setAttribute = h.collapse.setAttribute = () => assert.fail('多余更新');
    assert.equal(updatePresetGroupParts(parts, { enabled: true, collapsed: false }), false);
});
function fixture() {
    const list = element(['pcm-native-groups']), row = element(['pcm-ng-hidden', 'pcm-ng-off']);
    const header = element([], 'header'), select = element([], 'assign');
    row.parentNode = header.parentNode = list; select.parentNode = row; header.nextElementSibling = row;
    const owned = [header, select]; list.querySelectorAll = () => owned;
    return { list, row, header, select, owned, saved: captureNativeGroupLayout(list, [row]) };
}
test('完整布局可复用，开关禁用变化不使标题缓存失效', () => {
    const f=fixture();f.header.disabled=true;f.row.textContent='new token count';
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),true);
});
test('标题被删除而原生行仍在时必须重建', () => {
    const f=fixture();f.header.parentNode=null;f.owned.shift();
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),false);
});
test('同数量的新节点不冒充旧标题', () => {
    const f=fixture();const replacement=element([],'header');replacement.parentNode=f.list;
    f.owned[0]=replacement;f.header.parentNode=null;
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),false);
});
test('标题被挪到错误行前不能复用', () => {
    const f=fixture();f.header.nextElementSibling=element();
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),false);
});
test('正则归组下拉框被删除不能复用', () => {
    const f=fixture();f.select.parentNode=null;f.owned.pop();
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),false);
});
for(const name of ['pcm-ng-hidden','pcm-ng-off'])test(`原生行 ${name} 状态被清理必须刷新`,()=>{
    const f=fixture();f.row.classList.remove(name);
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),false);
});
test('分组根样式丢失不能复用',()=>{
    const f=fixture();f.list.classList.remove('pcm-native-groups');
    assert.equal(nativeGroupLayoutIntact(f.list,f.saved),false);
});
test('关闭分组时的空显示快照有效，意外插入控件仍会失效',()=>{
    const list=element(),row=element();row.parentNode=list;const nodes=[];list.querySelectorAll=()=>nodes;
    const saved=captureNativeGroupLayout(list,[row]);assert.equal(nativeGroupLayoutIntact(list,saved),true);
    nodes.push(element([],'header'));assert.equal(nativeGroupLayoutIntact(list,saved),false);
});
