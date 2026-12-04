// 宿主原生列表分组适配：保留原生条目与事件，柏宝箱启用时让出列表所有权。
import { clone } from '../shared/clone.js';
import { groupModel, memberGroup, changeGroups, installGroupGate, UNGROUPED } from '../features/preset/native-groups.js';
import { captureNativeGroupLayout, nativeGroupLayoutIntact } from './native-group-layout.js';
import { readNativePresetEntries } from './native-preset-entries.js';

const PREF = 'preset_compare_native_groups';
const ROOT = 'pcm-native-groups';
const PRESET_PATH = 'baibaiToolkit.presetPromptGroups';
const REGEX_PATH = 'baibaiToolkit.regexGroups';

function node(tag, className, text) {
    const el = document.createElement(tag); el.className = className || ''; if (text != null) el.textContent = text; return el;
}
function button(text, title, action) {
    const el = node('button', 'pcm-ng-button', text); el.type = 'button'; el.title = title;
    el.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); action(); }); return el;
}
function iconButton(icon, title, action) {
    const el = button('', title, action); el.setAttribute('aria-label', title);
    const paths = { chevron: 'm9 5 7 7-7 7', pencil: 'm16 3 5 5-12 12-6 1 1-6Z M13 6l5 5', trash: 'M4 7h16 M9 7V3h6v4 M6 7l1 14h10l1-14 M10 11v6 M14 11v6' };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', paths[icon]); svg.append(path); el.append(svg); return el;
}
function choose(title, build) {
    return new Promise(resolve => {
        const dialog = node('dialog', 'pcm-ng-dialog'); const form = node('form'); form.method = 'dialog';
        form.append(node('h3', '', title)); const result = build(form);
        const actions = node('div', 'pcm-ng-actions');
        const cancel = button('取消', '取消', () => dialog.close());
        const ok = node('button', 'pcm-ng-button', '确定'); ok.type = 'submit'; actions.append(cancel, ok); form.append(actions);
        form.addEventListener('submit', event => { event.preventDefault(); dialog.returnValue = 'ok'; dialog.close('ok'); });
        dialog.addEventListener('close', () => { const value = dialog.returnValue === 'ok' ? result() : null; dialog.remove(); resolve(value); }, { once: true });
        dialog.append(form); document.body.append(dialog); dialog.showModal();
    });
}
function askName(title, value = '') {
    return choose(title, form => { const input = node('input', 'text_pole'); input.value = value; input.required = true; input.maxLength = 120; form.append(input); return () => input.value.trim(); });
}

export function syncPresetGroupCaches(bai, name, before, value) {
    const undo = [];
    // 只同步本次组字段变化；保留柏宝箱队列中的其他分组、未知字段及提示词排序。
    const patch = (target, key) => {
        if (!target?.[key]?.groups) return;
        const old = target[key], next = clone(old);
        for (const group of before?.groups || []) {
            const updated = value.groups.find(g => g.id === group.id), cached = next.groups.find(g => g.id === group.id);
            if (!updated) {
                next.groups = next.groups.filter(g => g.id !== group.id);
                for (const [id, meta] of Object.entries(next.prompts || {})) if (meta?.groupId === group.id) delete next.prompts[id];
            } else if (cached) {
                for (const field of ['name', 'enabled', 'collapsed']) if (updated[field] !== group[field]) cached[field] = updated[field];
            }
        }
        target[key] = next;
        const written = JSON.stringify(next);
        undo.push(() => { if (JSON.stringify(target[key]) === written) target[key] = old; });
    };
    if (bai?.presetPromptGroupRuntimePresetName === name) patch(bai, 'presetPromptGroupRuntimeState');
    const entry = bai?.__baiBaiToolkitPresetVueListManager?.pendingPresetPromptGroupSaves?.get?.(name);
    if (entry) {
        patch(entry, 'groupState');
        const oldKey = entry.syncKey, nextKey = `${name}:${JSON.stringify(entry.groupState)}`;
        entry.syncKey = nextKey; undo.push(() => { if (entry.syncKey === nextKey && `${name}:${JSON.stringify(entry.groupState)}` === nextKey) entry.syncKey = oldKey; });
    }
    return () => { for (const restore of undo.reverse()) restore(); };
}


export function installNativeGroups(env) {
    const { openai, script, extensions, regex, presetManager, serial, saveSettingsChecked } = env;
    const settings = extensions.extension_settings;
    let busy = false, scheduled = 0, observer, fast = null;
    const signatures = new WeakMap();
    const toolbarSignatures = new WeakMap();
    const retainedToolbars = new Map();
    const prefs = () => settings[PREF] || {};
    const baiOwns = kind => Boolean(globalThis.__baiBaiToolkitExtensionInstalled) && settings.baiBaiToolkit?.[kind === 'preset' ? 'presetGroupingEnabled' : 'regexQuickOperationOptimizationEnabled'] !== false;
    const owns = kind => prefs()[kind] !== false && !baiOwns(kind) && (kind !== 'preset'
        || (typeof openai.promptManager?.getPromptCollection === 'function' && typeof openai.promptManager?.isPromptDisabledForActiveCharacter === 'function'));
    const fail = error => { console.error('[原生分组]', error); globalThis.toastr?.error(error.message || String(error), '分组操作未完成'); };
    const run = fn => { if (busy || fast) return; busy = true; schedule(); void serial(fn).catch(fail).finally(() => { busy = false; schedule(); }); };
    const link = node('link'); link.rel = 'stylesheet'; link.href = new URL('./native-groups.css', import.meta.url).href; document.head.append(link);

    function presetContext({ lightweight = false } = {}) {
        const manager = presetManager.getPresetManager('openai'), pm = openai.promptManager;
        if (!manager || !pm?.listElement || !pm.activeCharacter) return null;
        const name = manager.getSelectedPresetName();
        if (!name) return null;
        const order = lightweight ? [] : pm.getPromptOrderForCharacter(pm.activeCharacter) || [];
        return { kind: 'preset', key: presetKey(name, pm), manager, name,
            list: pm.listElement, path: PRESET_PATH,
            value: lightweight ? undefined : clone(openai.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups),
            entries: lightweight ? [] : readNativePresetEntries(pm, order),
        };
    }
    function presetKey(name, pm) {
        return name && pm?.listElement && pm.activeCharacter
            ? `preset:${name}:${pm.activeCharacter.identifier ?? pm.activeCharacter.id ?? ''}` : null;
    }
    function readGateState() {
        if (fast) {
            const name = presetManager.getPresetManager('openai')?.getSelectedPresetName();
            if (fast.key === presetKey(name, openai.promptManager)) return fast.value;
        }
        return openai.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups;
    }
    function regexContext(scope, list, { lightweight = false } = {}) {
        const type = regex.SCRIPT_TYPES[scope], manager = presetManager.getPresetManager();
        const api = regex.getCurrentPresetAPI(), name = regex.getCurrentPresetName();
        const avatar = script.characters?.[script.this_chid]?.avatar;
        if (scope === 'SCOPED' && (!avatar || globalThis.SillyTavern?.getContext?.().groupId)) return null;
        if (scope === 'PRESET' && (!manager || !name)) return null;
        const scopeKey = scope === 'GLOBAL' ? 'global' : scope === 'SCOPED' ? `scoped:${avatar}` : `preset:${api}:${name}`;
        const entries = lightweight ? [] : regex.getScriptsByType(type, { allowedOnly: false });
        const value = lightweight ? undefined : scope === 'PRESET' ? manager.readPresetExtensionField({ path: REGEX_PATH }) : settings.baiBaiToolkit?.regexListGroups?.scopes?.[scopeKey];
        return { kind: 'regex', key: scopeKey, scopeKey, scope, type, manager, name, list, path: REGEX_PATH, value: clone(value),
            entries: entries.map(e => ({ id: String(e.id || ''), name: e.scriptName || e.id, enabled: !e.disabled })), scripts: entries };
    }
    function refreshContext(context) {
        return context.kind === 'preset' ? presetContext() : regexContext(context.scope, context.list);
    }
    function validate(context) {
        const current = refreshContext(context);
        if (!current || !owns(context.kind) || current.key !== context.key || JSON.stringify(current.value) !== JSON.stringify(context.value)
            || JSON.stringify(current.entries) !== JSON.stringify(context.entries)) throw new Error('预设、角色或列表已变化，请重新操作');
        if (script.is_send_press) throw new Error('请等待本次生成结束后再修改分组');
        const ids = current.entries.map(e => e.id);
        if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw new Error('列表存在缺失或重复 ID，请先修复条目标识再分组');
        const bai = globalThis.__baiBaiToolkitExtensionInstalled;
        const pending = bai?.__baiBaiToolkitPresetVueListManager;
        const regexPending = bai?.regexQuickOperationOptimization;
        if (context.kind === 'preset' && pending?.state?.dragging) throw new Error('请先松开正在拖拽的预设条目');
        if (context.kind === 'regex' && (regexPending?.regexChangesSaveInFlight || regexPending?.regexChangesSavePromise
            || regexPending?.pendingRegexGroupSettingsSave || regexPending?.pendingRegexScriptSaves?.has?.(context.scopeKey)
            || regexPending?.pendingRegexPresetGroupSaves?.has?.(context.scopeKey))) throw new Error('柏宝箱仍有正则修改待保存，请等待其保存完成后重试');
        return current;
    }
    async function settlePresetWrite(context) {
        if (context.kind !== 'preset') return;
        const pending = globalThis.__baiBaiToolkitExtensionInstalled?.__baiBaiToolkitPresetVueListManager;
        // 排队标记不代表正在写盘；仅串行等待已经开始的请求，不依赖柏宝箱主动刷新队列。
        for (const read of [() => pending?.pendingChangesSavePromise, () => pending?.openAiPresetSaveRequestStates?.get?.(context.name)?.promise]) {
            const promise = read();
            if (!promise?.then) continue;
            let timer;
            try { await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('预设写入尚未完成，请稍后重试')), 8000); })]); }
            finally { clearTimeout(timer); }
        }
        if (pending?.pendingChangesSaveInFlight) throw new Error('预设写入尚未完成，请稍后重试');
    }
    async function persist(context, value) {
        const before = clone(context.value);
        const bai = globalThis.__baiBaiToolkitExtensionInstalled;
        const rollbackCaches = context.kind === 'preset' ? syncPresetGroupCaches(bai, context.name, before, value) : () => {};
        if (context.kind === 'preset' || context.scope === 'PRESET') {
            const cache = settings.baiBaiToolkit?.regexListGroups?.scopes;
            const oldCache = clone(cache?.[context.scopeKey]);
            try {
                await context.manager.writePresetExtensionField({ name: context.name, path: context.path, value });
                // 柏宝箱的预设正则 scope 是缓存；同步已存在缓存，避免切回柏宝箱后出现旧归属。
                if (context.scope === 'PRESET' && settings.baiBaiToolkit?.regexListGroups?.scopes?.[context.scopeKey]) {
                    settings.baiBaiToolkit.regexListGroups.scopes[context.scopeKey] = clone(value);
                }
                // 原生 writePresetExtensionField 已保存当前预设的设置和预设文件。
                // 正则 scope 在其返回后才更新缓存，仍需保存；提示词组只做读回核验。
                await saveSettingsChecked({ settingsAlreadySaved: context.kind === 'preset' });
                if (context.kind === 'preset' && bai?.presetPromptGroupRuntimePresetName === context.name) {
                    const vue = bai.__baiBaiToolkitPresetVueListManager;
                    if (vue) { vue.lastSyncSignature = ''; vue.lastStructureSignature = ''; }
                }
            } catch (error) {
                rollbackCaches();
                if (cache && context.scopeKey && JSON.stringify(cache[context.scopeKey]) === JSON.stringify(value)) cache[context.scopeKey] = oldCache;
                // 保留宿主其他改动，仅还原仍等于本次写入的字段；磁盘可能已部分写入，明确报告。
                for (const target of [context.manager.getPresetList().settings, context.manager.getCompletionPresetByName?.(context.name)]) {
                    const bai = target?.extensions?.baibaiToolkit, key = context.kind === 'preset' ? 'presetPromptGroups' : 'regexGroups';
                    if (bai && JSON.stringify(bai[key]) === JSON.stringify(value)) { if (before === undefined) delete bai[key]; else bai[key] = clone(before); }
                }
                throw new Error(`保存未完成，请重新读取核对；部分写入可能已落盘。${error.message}`);
            }
        } else {
            const bai = settings.baiBaiToolkit ??= {}; const root = bai.regexListGroups ??= {}; const scopes = root.scopes ??= {};
            scopes[context.scopeKey] = value;
            try { await saveSettingsChecked(); }
            catch (error) { if (scopes[context.scopeKey] === value) { if (before === undefined) delete scopes[context.scopeKey]; else scopes[context.scopeKey] = before; } throw error; }
        }
    }
    function fastPresetAction(context, action) {
        try {
            if (busy) return;
            const raw = presetContext();
            if (!raw || (fast && fast.key !== raw.key)) throw new Error('预设已变化，请等待上一组操作保存完成');
            const visible = fast?.value ?? raw.value;
            if (JSON.stringify(context.value) !== JSON.stringify(visible)) throw new Error('分组已变化，请重新操作');
            validate({ ...context, value: raw.value });
            const next = changeGroups(visible, 'preset', action, raw.entries);
            if (fast) { fast.value = next; fast.revision++; refresh(); return; }
            const pending = fast = { key: raw.key, value: next, revision: 1 };
            refresh();
            void serial(async () => {
                let base = raw;
                await settlePresetWrite(base);
                for (;;) {
                    const current = validate(base), revision = pending.revision, value = clone(pending.value);
                    await persist(current, value);
                    if (pending.revision === revision) break;
                    base = { ...current, value };
                }
            }).catch(fail).finally(() => { if (fast === pending) fast = null; refresh(); });
        } catch (error) { fail(error); }
    }
    function act(context, action) {
        if (context.kind === 'preset' && ['collapse', 'toggle'].includes(action.type)) { fastPresetAction(context, action); return; }

        run(async () => {
            await settlePresetWrite(context);
            const current = validate(context);
            if (action.type === 'toggle' && current.kind === 'regex') {
                const model = groupModel(current.value, current.kind);
                const members = current.scripts.filter(s => memberGroup(model, 'regex', String(s.id)) === action.groupId);
                if (!members.length) return;
                const disabled = !action.enabled, previous = members.map(s => [s, s.disabled]);
                for (const s of members) s.disabled = disabled;
                try { await regex.saveScriptsByType(current.scripts, current.type); await saveSettingsChecked(); }
                catch (error) { for (const [s, old] of previous) if (s.disabled === disabled) s.disabled = old; throw new Error(`正则保存未完成，请重新读取核对。${error.message}`); }
                // 保持原生授权不变，也不广播伪预设切换；已有聊天显示遵循原生刷新流程。
            } else {
                const next = changeGroups(current.value, current.kind, action, current.entries);
                await persist(current, next);
            }
        });
    }
    async function batch(context, target = UNGROUPED) {
        const model = groupModel(context.value, context.kind);
        const result = await choose('批量调整分组（不改变执行顺序）', form => {
            const select = node('select', 'text_pole'); select.append(new Option('未分组', UNGROUPED));
            for (const g of model.groups) select.append(new Option(g.name || g.id, g.id)); select.value = target; form.append(select);
            const list = node('div', 'pcm-ng-picker'); const checks = [];
            for (const entry of context.entries) {
                const label = node('label', 'pcm-ng-choice'), input = node('input'); input.type = 'checkbox'; input.value = entry.id;
                label.append(input, document.createTextNode(entry.name)); list.append(label); checks.push(input);
            }
            form.append(button('全选 / 清空', '切换全部选择', () => { const checked = checks.some(c => !c.checked); checks.forEach(c => c.checked = checked); }), list);
            return () => ({ type: 'assign', groupId: select.value, ids: checks.filter(c => c.checked).map(c => c.value) });
        });
        if (result?.ids.length) act(context, result);
    }
    function clean(list) {
        list.querySelectorAll('[data-pcm-ng]').forEach(el => el.remove());
        list.querySelectorAll('.pcm-ng-hidden,.pcm-ng-off').forEach(el => el.classList.remove('pcm-ng-hidden', 'pcm-ng-off'));
        list.classList.remove(ROOT);
    }
    // 原生按钮在目标节点上先修改成员状态，完整列表会等 token 统计后重绘。
    // 冒泡阶段只把已生效的状态显示出来；写盘、计数和最终重绘继续走酒馆自己的路径。
    function syncNativePromptSwitch(event) {
        const icon = event.target.closest?.('.prompt-manager-toggle-action');
        const pm = openai.promptManager;
        if (!icon || event.currentTarget !== pm?.listElement || !owns('preset')) return;
        if (!icon.classList.contains('fa-toggle-on') && !icon.classList.contains('fa-toggle-off')) return;
        const row = icon.closest('[data-pm-identifier]');
        if (row?.parentElement !== pm.listElement || !pm.activeCharacter) return;
        const entry = pm.getPromptOrderEntry?.(pm.activeCharacter, row.dataset.pmIdentifier);
        if (typeof entry?.enabled !== 'boolean') return;
        icon.classList.toggle('fa-toggle-on', entry.enabled);
        icon.classList.toggle('fa-toggle-off', !entry.enabled);
        const prefix = pm.configuration?.prefix;
        if (typeof prefix === 'string' && row.classList.contains(prefix + 'prompt_manager_prompt')) {
            row.classList.toggle(prefix + 'prompt_manager_prompt_disabled', !entry.enabled);
        }
    }
    function render(context) {
        if (context.kind === 'preset' && fast?.key === context.key) context = { ...context, value: clone(fast.value) };
        const { list, kind } = context;
        // Vue owns the whole toolkit mount, not just the list's rows. Keep our controls
        // outside that boundary so a remount cannot remove them between observer ticks.
        const toolkitHost = kind === 'preset' ? globalThis.__baiBaiToolkitExtensionInstalled?.__baiBaiToolkitPresetVueListManager?.host : null;
        const anchor = kind === 'preset'
            ? (toolkitHost?.isConnected && toolkitHost.contains?.(list) ? toolkitHost : list.closest('.bai-bai-preset-vue-list-host')) || list
            : list;
        const toolbars = [...document.querySelectorAll('.pcm-ng-toolbar')].filter(el => el.dataset.pcmNgList === list.id);
        // 原生整栏重绘会临时移除工具栏；保留原控件及事件，不重建总开关。
        let toolbar = toolbars[0] || retainedToolbars.get(list.id);
        for (const duplicate of toolbars.slice(1)) duplicate.remove();
        if (!toolbar) {
            toolbar = node('div', 'pcm-ng-toolbar'); toolbar.dataset.pcmNgList = list.id; anchor.before(toolbar);
            const label = node('label', 'pcm-ng-choice'), toggle = node('input'); toggle.type = 'checkbox';
            toggle.addEventListener('change', () => {
                const checked = toggle.checked;
                run(async () => {
                    const before = prefs()[kind], existed = Object.hasOwn(prefs(), kind);
                    settings[PREF] = { ...prefs(), [kind]: checked };
                    try { await saveSettingsChecked({ preferenceKind: kind }); }
                    catch (error) {
                        // 写入已返回，回读失败不代表未落盘；不能用旧值反向覆盖用户选择。
                        if (error.nativeGroupSaveUnverified) {
                            globalThis.toastr?.warning(error.message, '分组开关保存待核对');
                            return;
                        }
                        if (prefs()[kind] === checked) {
                            if (existed) settings[PREF][kind] = before;
                            else delete settings[PREF][kind];
                        }
                        throw error;
                    }
                });
            });
            label.append(toggle, document.createTextNode('酒馆盒子分组')); toolbar.append(label, node('span', 'pcm-ng-toolbar-actions'));
        }
        retainedToolbars.set(list.id, toolbar);
        // Reuse the same checkbox when ownership moves between native and Vue lists.
        // Do not force adjacency: another extension may insert its own sibling control.
        if (toolbar.parentElement !== anchor.parentElement) anchor.before(toolbar);
        const owner = baiOwns(kind), enabled = owns(kind);
        if (kind === 'preset') {
            if (enabled) list.addEventListener('click', syncNativePromptSwitch);
            else list.removeEventListener('click', syncNativePromptSwitch);
        }
        const toggle = toolbar.querySelector('input');
        toggle.checked = prefs()[kind] !== false; toggle.disabled = busy || Boolean(fast);
        const toolbarSignature = JSON.stringify([context.key, context.value, context.entries, owner, enabled]);
        const actions = toolbar.querySelector('.pcm-ng-toolbar-actions');
        if (toolbarSignatures.get(toolbar) !== toolbarSignature) {
            toolbarSignatures.set(toolbar, toolbarSignature); actions.replaceChildren();
            if (owner) actions.append(node('small', '', '由柏宝箱管理；关闭其对应分组功能后可使用盒子分组'));
            else if (enabled) {
                if (kind === 'preset') actions.append(node('small', '', '在酒馆盒子「预设编辑」中选取首尾条目分组，保存后在此查看'));
                else actions.append(button('＋新建组', '创建分组', async () => { const name = await askName('新建分组'); if (name) act(context, { type: 'create', name }); }),
                    button('批量归组', '选择条目并调整所属组', () => { void batch(context).catch(fail); }));
            }
        }
        for (const control of actions.querySelectorAll('button')) control.disabled = busy || Boolean(fast);
        const updateControls = () => {
            for (const control of [...toolbar.querySelectorAll('button,input'), ...list.querySelectorAll('[data-pcm-ng] button,[data-pcm-ng] input,[data-pcm-ng="assign"]')]) {
                control.disabled = busy || (Boolean(fast) && !(kind === 'preset' && control.hasAttribute('data-pcm-fast')));
            }
        };
        // 保存忙碌状态只更新控件，不能因保存开始／结束重建相同的分组显示。
        const signature = toolbarSignature;
        const rows = [...list.children].filter(el => kind === 'preset' ? el.hasAttribute('data-pm-identifier') : el.classList.contains('regex-script-label'));
        const old = signatures.get(list);
        const unchanged = old?.toolbar === toolbar && old.signature === signature && old.rows.length === rows.length && old.rows.every((r, i) => r === rows[i]);
        let repairs = 0;
        if (unchanged) {
            if (old.suspended || nativeGroupLayoutIntact(list, old.layout)) { updateControls(); return; }
            repairs = (old.repairs || 0) + 1;
            if (repairs > 1) {
                // 同一批原生行连续丢控件时停止争抢 DOM；展开行并保留数据，避免微任务死循环。
                clean(list);
                const notice = node('span', 'pcm-ng-recovery');
                notice.append(node('small', '', '分组显示暂时无法保持，已展开条目；分组设置仍保留。'),
                    button('恢复分组', '重新显示分组', () => { signatures.delete(list); refresh(); }));
                toolbar.append(notice);
                signatures.set(list, { signature, rows, toolbar, suspended: true });
                updateControls(); return;
            }
        }
        toolbar.querySelector('.pcm-ng-recovery')?.remove();
        // 仅在完整绘制成功后提交缓存，异常不能把半成品标为已完成。
        signatures.delete(list); clean(list);
        const remember = () => signatures.set(list, { signature, rows, toolbar, repairs, layout: captureNativeGroupLayout(list, rows) });
        if (!enabled) { remember(); updateControls(); return; }
        const model = groupModel(context.value, kind);
        list.classList.add(ROOT);
        if (kind === 'preset' && !model.groups.length) { remember(); updateControls(); return; }
        const groups = new Map(model.groups.map(g => [g.id, g])), displayed = new Set(); let last = null;
        // 保存后酒馆会重建原生行；一次整理成员和计数，分组有多个显示段时也可复用。
        const byId = new Map(), totals = new Map();
        const membership = kind === 'preset' ? model.prompts : model.scripts;
        for (const entry of context.entries) {
            const assigned = membership[entry.id]?.groupId;
            const groupId = groups.has(assigned) ? assigned : UNGROUPED;
            if (!byId.has(entry.id)) byId.set(entry.id, { entry, groupId });
            if (!groups.has(groupId)) continue;
            const count = totals.get(groupId) || { total: 0, enabled: 0 };
            count.total++;
            if (entry.enabled) count.enabled++;
            totals.set(groupId, count);
        }
        const makeHeader = (groupId, continuation = false) => {
            const g = groups.get(groupId), header = node(kind === 'preset' ? 'li' : 'div', 'pcm-ng-header'); header.dataset.pcmNg = 'header';
            if (!g) { header.append(node('span', '', '未分组')); return header; }
            const count = totals.get(groupId) || { total: 0, enabled: 0 };
            const collapse = iconButton('chevron', g.collapsed ? '展开分组' : '折叠分组', () => act(context, { type: 'collapse', groupId }));
            collapse.classList.add('pcm-ng-chevron'); collapse.dataset.pcmFast = '';
            collapse.setAttribute('aria-expanded', String(!g.collapsed));
            const title = button(`${g.name || g.id}${continuation ? '（续）' : ''}`, '展开或折叠分组', () => act(context, { type: 'collapse', groupId }));
            title.append(node('small', 'pcm-ng-count', `(${count.enabled}/${count.total})`));
            title.dataset.pcmFast = '';title.classList.add('pcm-ng-title');header.append(collapse,title);
            const checked = kind === 'preset' ? g.enabled !== false : count.total > 0 && count.enabled === count.total;
            const check = button('', kind === 'preset' ? '组总开关（保留成员自身开关）' : '批量切换组内正则（不改变原生授权）', () => act(context, { type: 'toggle', groupId, enabled: !checked }));
            check.dataset.pcmFast = '';check.classList.add('pcm-ng-switch'); check.setAttribute('role', 'switch'); check.setAttribute('aria-checked', String(checked)); check.setAttribute('aria-label', check.title);
            check.classList.toggle('pcm-ng-mixed', kind === 'regex' && count.enabled > 0 && count.enabled < count.total);
            const track = node('span', 'pcm-ng-track'); track.append(node('span', 'pcm-ng-knob')); check.append(track); header.append(check);
            header.append(iconButton('pencil', '重命名分组', async () => { const name = await askName('分组名称', g.name); if (name) act(context, { type: 'rename', groupId, name }); }),
                iconButton('trash', '仅解散分组，保留全部条目', async () => {
                    const yes = await choose('解散分组？条目会保留在原位置。', form => { form.append(node('p', '', g.name)); return () => true; });
                    if (yes) act(context, { type: 'delete', groupId });
                }));
            header.addEventListener('pointerdown', e => e.stopPropagation()); header.addEventListener('click', e => e.stopPropagation()); return header;
        };
        for (const row of rows) {
            const id = kind === 'preset' ? row.getAttribute('data-pm-identifier') : row.id;
            const member = byId.get(id);
            if (!member) continue;
            const { entry, groupId } = member, group = groups.get(groupId);
            if (groupId !== last && (group || (kind !== 'preset' && model.groups.length))) { row.before(makeHeader(groupId, displayed.has(groupId))); displayed.add(groupId); }
            last = groupId;
            row.classList.toggle('pcm-ng-hidden', Boolean(group?.collapsed)); row.classList.toggle('pcm-ng-off', kind === 'preset' && group?.enabled === false);
            if (model.groups.length && kind !== 'preset') {
                const select = node('select', 'pcm-ng-select'); select.dataset.pcmNg = 'assign'; select.title = `调整“${entry.name}”所属分组`;
                select.setAttribute('aria-label', select.title); select.append(new Option('未分组', UNGROUPED));
                for (const g of model.groups) select.append(new Option(g.name || g.id, g.id)); select.value = groupId;
                select.addEventListener('change', e => { e.stopPropagation(); act(context, { type: 'assign', groupId: select.value, ids: [id] }); });
                for (const event of ['pointerdown', 'mousedown', 'click']) select.addEventListener(event, e => e.stopPropagation());
                row.append(select);
            }
            if (kind === 'regex') {
                const checkbox = row.querySelector('.disable_regex');
                if (checkbox) checkbox.checked = !entry.enabled;
            }
        }
        for (const g of model.groups) if (!displayed.has(g.id)) list.append(makeHeader(g.id));
        remember(); updateControls();
    }
    function refresh() {
        clearTimeout(scheduled); scheduled = 0; observer.disconnect();
        try {
            const pm = openai.promptManager;
            const presetOwned = owns('preset');
            const ready = presetOwned
                ? installGroupGate(pm, readGateState, () => owns('preset'))
                : typeof pm?.getPromptCollection === 'function';
            const preset = ready && pm.listElement?.isConnected ? presetContext({ lightweight: !presetOwned }) : null; if (preset) render(preset);
            for (const [scope, id] of [['GLOBAL', 'saved_regex_scripts'], ['PRESET', 'saved_preset_scripts'], ['SCOPED', 'saved_scoped_scripts']]) {
                const list = document.getElementById(id); if (!list) continue;
                // 关闭或由柏宝箱接管时只维护总开关，不读取／复制整份分组与条目。
                const context = regexContext(scope, list, { lightweight: !owns('regex') });
                if (context) render(context); else {
                    clean(list);
                    for (const el of [...(list.parentElement?.children || [])]) {
                        if (el.classList.contains('pcm-ng-toolbar') && el.dataset.pcmNgList === list.id) el.remove();
                    }
                }
            }
        } catch (error) { console.warn('[原生分组] 当前列表暂不可用', error); }
        finally { observer.observe(document.body, { childList: true, subtree: true }); }
    }
    function schedule() { if (!scheduled) scheduled = setTimeout(refresh, 100); }
    observer = new MutationObserver(records => {
        // 原生 render(false) 会重建容器/条目（包括鸡尾酒后台统计的第二次 render）。
        // 结构变更在 MutationObserver 微任务内补回分组，不能再等待 100ms 后绘制。
        // 文本统计等非结构更新仍合并；refresh 内断开观察，避免观察自身插入。
        const nativeStructureChanged = records.some(r => !r.target.closest?.('.pcm-ng-dialog') && (
            r.target.matches?.('[id$="prompt_manager"],[id$="prompt_manager_list"]')
            || [...r.addedNodes].some(n => n.nodeType === 1 && (n.matches?.('[id$="prompt_manager"],[id$="prompt_manager_list"]') || n.querySelector?.('[id$="prompt_manager_list"]')))
        ));
        if (nativeStructureChanged) {
            // 酒馆先清空再异步填行。空容器先合并刷新；首批原生行出现时立即补分组。
            const list = openai.promptManager?.listElement;
            if (list?.isConnected && list.childElementCount) refresh(); else schedule();
            return;
        }
        if (records.some(r => !r.target.closest?.('.pcm-ng-dialog') && (r.target.closest?.('#regex_container,[id$="prompt_manager"]')
            || [...r.addedNodes].some(n => n.nodeType === 1 && (n.matches?.('#regex_container,[id$="prompt_manager"],[id$="prompt_manager_list"]') || n.querySelector?.('#regex_container,[id$="prompt_manager_list"]')))))) schedule();
    });
    document.addEventListener('change', schedule); // 包括柏宝箱设置与原生开关，稍后读取最终状态。
    for (const name of ['APP_READY', 'CHAT_CHANGED', 'OAI_PRESET_CHANGED_AFTER', 'SETTINGS_UPDATED', 'CHARACTER_EDITED']) {
        if (script.event_types?.[name]) script.eventSource.on(script.event_types[name], schedule);
    }
    refresh();
    return { refresh, owns };
}
