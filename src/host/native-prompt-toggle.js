// 盒子持有原生预设列表时，就地切换条目并合并酒馆的上下文试算。
function totalNode(list) {
    const container = list.parentElement?.querySelector('.completion_prompt_manager_header > div:last-child');
    // TT 在数字后插入请求预览按钮。只改相邻数字，保留原按钮、事件和翻译标签。
    const tail = container?.lastElementChild;
    const text = tail?.classList.contains('tt-request-preview-button') ? tail.previousSibling : container?.lastChild;
    return text?.nodeType === 3 && /^\s*\d+\s*$/.test(text.nodeValue) ? text : null;
}

function historyWarning(pm, tokens) {
    const budget = pm.serviceSettings.openai_max_context - pm.serviceSettings.openai_max_tokens;
    if (!(pm.tokenUsage > budget * 0.8)) return '';
    if (tokens <= pm.configuration.dangerTokenThreshold) return 'text_danger';
    return tokens <= pm.configuration.warningTokenThreshold ? 'text_warning' : '';
}

// 仅改原生数字文本。警示、角色覆盖提示或模板变动时交还原生渲染。
export function updatePromptTokens(pm, list) {
    const total = totalNode(list), counts = pm.tokenHandler.getCounts();
    if (!total || !counts || !Number.isFinite(pm.tokenUsage) || pm.error) return false;
    const overrides = new Set(pm.overriddenPrompts || []);
    const updates = [];
    for (const row of list.querySelectorAll(':scope > li.completion_prompt_manager_prompt')) {
        const id = row.dataset.pmIdentifier, tokens = counts[id] || 0;
        const cell = row.querySelector('.prompt_manager_prompt_tokens[data-pm-tokens]');
        if (cell?.lastChild?.nodeType !== 3 || !Number.isFinite(tokens)
            || Boolean(row.querySelector('.prompt-manager-overridden')) !== overrides.has(id)) return false;
        if (id === 'chatHistory') {
            const warning = cell.querySelector('.text_danger') ? 'text_danger' : cell.querySelector('.text_warning') ? 'text_warning' : '';
            if (warning !== historyWarning(pm, tokens)) return false;
        }
        const value = String(tokens || '-');
        if (cell.dataset.pmTokens !== value || cell.lastChild.nodeValue !== value) updates.push([cell, value]);
    }
    for (const [cell, value] of updates) {
        cell.dataset.pmTokens = value;
        cell.lastChild.nodeValue = value;
    }
    if (total.nodeValue.trim() !== String(pm.tokenUsage)) total.nodeValue = total.nodeValue.replace(/\d+/, String(pm.tokenUsage));
    return true;
}

export function createNativePromptToggle({ openai, script, ownsList, currentPreset, sync, fail }, delay = 250) {
    let timer, pending, running = false;
    const generating = () => script.isGenerating?.() || script.is_send_press;
    const current = ({ pm, list, character, preset, chat }) => pm === openai.promptManager && pm.listElement === list
        && list.isConnected && ownsList(list) && pm.activeCharacter === character && currentPreset() === preset
        && script.getCurrentChatId?.() === chat && script.main_api === 'openai';

    function schedule() {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh().catch(fail), delay);
    }
    async function refresh() {
        if (running || !pending) return;
        const job = pending;
        pending = null;
        if (!current(job)) return;
        if (generating()) { pending = job; schedule(); return; }
        running = true;
        const { pm, list } = job;
        try {
            await pm.tryGenerate();
            // render(false) 会清空原生错误。出现预算等错误时让原生重新计算并显示提示。
            if (!pending && current(job) && !generating() && !updatePromptTokens(pm, list)) pm.render(Boolean(pm.error));
        } catch (error) {
            if (!pending && current(job)) pm.render(Boolean(pm.error));
            throw error;
        } finally {
            running = false;
            if (pending) schedule();
        }
    }

    return function toggle(event) {
        const pm = openai.promptManager, list = event.currentTarget;
        const icon = event.target.closest?.('.prompt-manager-toggle-action');
        if (!icon || event.defaultPrevented || list !== pm?.listElement || !ownsList(list) || !pm.activeCharacter
            || script.main_api !== 'openai' || pm.configuration?.prefix !== 'completion_' || generating() || pm.error
            || !['handleToggle', 'getPromptOrderEntry', 'saveServiceSettings', 'tryGenerate', 'render'].every(k => typeof pm[k] === 'function')) return;
        const row = icon.closest('li.completion_prompt_manager_prompt'), id = row?.dataset.pmIdentifier;
        if (!id || row.parentElement !== list || !totalNode(list) || !icon.matches('.fa-toggle-on,.fa-toggle-off')) return;
        const preset = currentPreset(), character = pm.activeCharacter;
        const entry = pm.getPromptOrderEntry(character, id), counts = pm.tokenHandler?.getCounts?.();
        if (!preset || entry?.identifier !== id || typeof entry.enabled !== 'boolean' || !counts || !pm.serviceSettings
            || Object.isFrozen(entry) || Object.isFrozen(counts)) return;
        const job = { pm, list, character, preset, chat: script.getCurrentChatId?.() };
        // 与原生 handleToggle 保持相同的数据和保存语义，不写预设文件、不改宿主方法。
        event.stopPropagation();
        counts[id] = null;
        entry.enabled = !entry.enabled;
        pending = job;
        schedule();
        try { Promise.resolve(pm.saveServiceSettings()).catch(fail); } catch (error) { fail(error); }
        sync(event, id, entry.enabled);
    };
}
