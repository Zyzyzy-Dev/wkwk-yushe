// TT 的后台面板自动冻结会保留管理器的 select，但原生 change 仍按页面 ID 读取它。
// 仅同步触发时借用原控件，等异步应用期间不占用控件，也不展开或重建抽屉。
function updateTtList(manager, name, saved) {
  // manager.select 可能是原生 select 或 jQuery 包装。原生 select[0] 是首个选项。
  const select = manager.select?.id === 'settings_preset_openai' ? manager.select : manager.select?.[0];
  if (!select || select.isConnected) return manager.updateList(name, saved);
  const doc = select.ownerDocument;
  const zone = doc?.querySelector('#left-nav-panel [data-tt-panel-anchor-zone]');
  const parent = select.parentNode, next = select.nextSibling;
  if (!zone || !parent || select.id !== 'settings_preset_openai' || doc.getElementById(select.id)) {
    throw new Error('无法确认 TT 原生预设选择框');
  }
  try {
    zone.appendChild(select);
    return manager.updateList(name, saved);
  } finally {
    if (select.parentNode === zone) parent.insertBefore(select, next?.parentNode === parent ? next : null);
  }
}

// 柏宝箱将列表包在独立容器里，TT 查找同级表头时可能中断，条目仍停留在上一版。
// 只走现有的条目渲染入口，不重放预设事件，不挪动列表、表头或工具栏。
let pendingRows;
export async function refreshWrappedRows(manager, openai, name) {
  pendingRows?.disconnect();
  pendingRows = null;
  const pm = openai.promptManager;
  const wrapped = () => pm?.listElement?.parentElement?.classList.contains('bai-bai-preset-vue-list-host');
  if (!wrapped() || typeof pm.renderPromptManagerListItems !== 'function') return;
  const refresh = async () => {
    if (manager.getSelectedPresetName() !== name || openai.oai_settings?.preset_settings_openai !== name) return;
    if (pm === openai.promptManager && wrapped() && pm.listElement.isConnected) await pm.renderPromptManagerListItems();
  };
  if (pm.listElement.isConnected) return refresh();
  // 冻结时保留最近的一次请求，等 TT 自己还原面板，避免在后台重建第三方列表。
  if (!pm.containerElement || typeof IntersectionObserver !== 'function') return;
  const observer = new IntersectionObserver(entries => {
    if (pendingRows !== observer || !entries.some(entry => entry.isIntersecting)) return;
    observer.disconnect();
    pendingRows = null;
    refresh().catch(error => console.warn('[preset-compare-migrator] TT 预设条目刷新失败',error));
  });
  pendingRows = observer;
  observer.observe(pm.containerElement);
}

export async function refreshSavedTtPreset(manager, openai, name, saved, wait) {
  try {
    // 写入过程中可能已经切换了预设。只更新原目标的缓存，不重新切回去。
    if (manager.getSelectedPresetName() !== name) return false;
    const active = openai.oai_settings?.preset_settings_openai;
    if (active && active !== name) return false;
    const previous = openai.getPresetApplicationPromise?.();
    await updateTtList(manager, name, saved);
    const applied = openai.getPresetApplicationPromise?.();
    if (applied) {
      if (applied === previous) throw new Error('TT 未开始应用预设');
      await wait(applied, 'TT 应用预设超时');
    }
    if (manager.getSelectedPresetName() === name && openai.oai_settings?.preset_settings_openai !== name) {
      throw new Error('TT 未加载目标预设');
    }
    await refreshWrappedRows(manager, openai, name);
    return true;
  } catch (cause) {
    throw Object.assign(new Error('预设「'+name+'」已写入酒馆，但未确认原生列表刷新。请先保留草稿，刷新酒馆后重新选择该预设核对。', {cause}), {name:'PresetRefreshPending'});
  }
}
