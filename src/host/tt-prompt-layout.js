// TT 增量刷新从列表的父节点找表头、错误提示和操作栏。柏宝箱在两者之间增加了一层。
// 保留 TT 自己的模板、刷新序号和事件绑定，也保留柏宝箱的列表及拖动状态。
const installed = new WeakMap();
const rendering = new WeakMap();
const header = ':scope > .completion_prompt_manager_header';
const footer = ':scope > .completion_prompt_manager_footer';
const error = ':scope > .completion_prompt_manager_error';

function wrappedList(pm) {
    const list = pm?.listElement, host = list?.parentElement;
    if (list?.id !== 'completion_prompt_manager_list' || !host?.classList.contains('bai-bai-preset-vue-list-host')) return;
    const block = host.parentElement;
    if (block && block.parentElement === pm.containerElement && block.classList.contains('range-block')
        && block.querySelector(header)) return host;
}

function usePromptParts(host) {
    const pending = rendering.get(host);
    if (pending) {
        pending.users++;
        return pending.release;
    }
    // 仅在这一次渲染期间补齐三个精确查询。不修改原型、document 或其他扩展已有的自定义方法。
    if (Object.hasOwn(host, 'querySelector') || !Object.isExtensible(host)) return;
    const block = host.parentElement;
    const query = host.querySelector;
    function find(selector) {
        const result = query.call(this, selector);
        if (result || this !== host || host.parentElement !== block) return result;
        return selector === header || selector === footer || selector === error ? block.querySelector(selector) : result;
    }
    const state = {users: 1, release};
    function release() {
        if (--state.users) return;
        rendering.delete(host);
        if (host.querySelector !== find) return;
        delete host.querySelector;
        if (host.parentElement !== block) return;
        // TT 首次新增提示和操作栏时会插在列表旁。让它们留在原生区域，避免随分组卸载。
        const title = block.querySelector(header);
        if (!title) return;
        const message = host.querySelector(error), actions = host.querySelector(footer);
        if (message && !block.querySelector(error)) title.before(message);
        if (actions && !block.querySelector(footer)) title.after(actions);
    }
    Object.defineProperty(host, 'querySelector', {value: find, configurable: true, writable: true});
    rendering.set(host, state);
    return release;
}

export function syncTtPromptLayout(pm) {
    if (!globalThis.__TAURITAVERN__ || !pm) return;
    const previous = installed.get(pm);
    if (!wrappedList(pm)) {
        // 关闭分组后撤回适配，不覆盖此后由其他扩展接管的渲染入口。
        if (previous && pm.renderPromptManager === previous.wrapped) {
            if (previous.own) Reflect.set(pm, 'renderPromptManager', previous.render);
            else Reflect.deleteProperty(pm, 'renderPromptManager');
            installed.delete(pm);
        }
        return;
    }
    if (previous) return;
    const render = pm.renderPromptManager;
    if (typeof render !== 'function' || !Object.isExtensible(pm)) return;
    const own = Object.hasOwn(pm, 'renderPromptManager');
    const wrapped = async function (...args) {
        const host = wrappedList(this);
        const release = host && usePromptParts(host);
        try {
            return await render.apply(this, args);
        } finally {
            release?.();
        }
    };
    if (Reflect.set(pm, 'renderPromptManager', wrapped)) installed.set(pm, {render, wrapped, own});
}
