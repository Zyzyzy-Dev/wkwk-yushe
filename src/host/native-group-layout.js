// 原生分组显示缓存：校验控件位置和行隐藏状态，避免原生行未换时漏掉被移除的标题。
export function captureNativeGroupLayout(list, rows) {
    return {
        root: list.classList.contains('pcm-native-groups'),
        nodes: [...list.querySelectorAll('[data-pcm-ng]')].map(node => ({
            node, parent: node.parentNode,
            anchor: node.dataset.pcmNg === 'header' ? node.nextElementSibling : undefined,
        })),
        rows: rows.map(node => ({ node, hidden: node.classList.contains('pcm-ng-hidden'), off: node.classList.contains('pcm-ng-off') })),
    };
}

export function nativeGroupLayoutIntact(list, layout) {
    return Boolean(layout && list.classList.contains('pcm-native-groups') === layout.root
        && list.querySelectorAll('[data-pcm-ng]').length === layout.nodes.length
        && layout.nodes.every(({ node, parent, anchor }) => node.parentNode === parent
            && (anchor === undefined || node.nextElementSibling === anchor))
        && layout.rows.every(({ node, hidden, off }) => node.parentNode === list
            && node.classList.contains('pcm-ng-hidden') === hidden && node.classList.contains('pcm-ng-off') === off));
}

// 折叠和启停不改变成员归属，也不能移除焦点所在的标题。续段与主段共用一份状态。
export function updatePresetGroupParts(parts, group) {
    const collapsed = Boolean(group.collapsed), enabled = group.enabled !== false;
    if (collapsed === parts.collapsed && enabled === parts.enabled) return false;
    for (const { header, collapse, title, check } of parts.headers) {
        if (parts.collapsed !== collapsed) {
            collapse.title = collapsed ? '展开分组' : '折叠分组';
            collapse.setAttribute('aria-label', collapse.title);
            collapse.setAttribute('aria-expanded', String(!collapsed));
            title.setAttribute('aria-expanded', String(!collapsed));
        }
        if (parts.enabled !== enabled) {
            header.classList.toggle('pcm-ng-group-off', !enabled);
            check.setAttribute('aria-checked', String(enabled));
        }
    }
    for (const row of parts.rows) {
        if (parts.collapsed !== collapsed) row.classList.toggle('pcm-ng-hidden', collapsed);
        if (parts.enabled !== enabled) row.classList.toggle('pcm-ng-off', !enabled);
    }
    Object.assign(parts, { collapsed, enabled });
    return true;
}
