// 缝合和人设共用的连接选择器。展开时才读取该来源，只在点选具体方案后改变连接。
const sources = { native: '酒馆连接方案', plugin: '插件中的API管理方案' };
const current = '酒馆当前连接';

function makeButton(text) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  if (text) button.setAttribute('aria-label', text);
  return button;
}

export function createGenerationPicker({ host, label, initial, onSelect }) {
  const field = document.createElement('span'), trigger = makeButton('');
  const panel = document.createElement('div'), useCurrent = makeButton(current);
  field.className = 'pcm-gen-picker';
  trigger.className = 'menu_button pcm-gen-trigger';
  trigger.setAttribute('aria-label', label);
  trigger.setAttribute('aria-expanded', 'false');
  field.append(trigger);
  panel.className = 'pcm-gen-options';
  panel.hidden = true;
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', label);
  panel.append(useCurrent);
  const groups = new Map();
  let selected = initial?.profileId ? initial : { profileId: '' };
  let expanded, revision = 0;

  function paint() {
    const name = selected.profileId ? selected.name : current;
    trigger.textContent = selected.profileId ? (selected.profileKind === 'native' ? '酒馆 · ' : '插件 · ') + name : current;
    trigger.title = selected.profileId ? sources[selected.profileKind] + ' / ' + name : current;
    trigger.setAttribute('aria-description', trigger.title);
    useCurrent.setAttribute('aria-pressed', String(!selected.profileId));
    for (const [kind, group] of groups) group.button.classList.toggle('is-selected', kind === selected.profileKind);
  }
  function collapse() {
    revision++;
    expanded = undefined;
    for (const { button, list } of groups.values()) {
      button.setAttribute('aria-expanded', 'false');
      list.hidden = true;
      list.replaceChildren();
    }
  }
  function close() {
    collapse();
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', escape, true);
  }
  function outside(event) {
    if (!panel.contains(event.target) && !field.contains(event.target)) close();
  }
  function escape(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
    trigger.focus({ preventScroll: true });
  }
  function choose(kind, item) {
    if (trigger.matches(':disabled')) return;
    selected = item ? { profileKind: kind, profileId: item.id, profileVersion: item.version, name: item.name } : { profileId: '' };
    close();
    paint();
    trigger.focus({ preventScroll: true });
    onSelect(selected);
  }
  function renderList(kind, list, { profiles, folders }) {
    list.replaceChildren();
    if (!profiles.length) {
      list.textContent = kind === 'native' ? '酒馆尚未保存连接方案' : '插件中尚未保存 API 方案';
      return;
    }
    const remaining = new Set(profiles), byId = new Map(profiles.map(p => [p.id, p]));
    function section(title, items) {
      const rows = items.filter(item => remaining.has(item));
      if (!rows.length) return;
      if (title) {
        const heading = document.createElement('small');
        heading.textContent = title;
        list.append(heading);
      }
      for (const item of rows) {
        if (!remaining.delete(item)) continue;
        const option = makeButton(item.name);
        option.setAttribute('aria-pressed', String(kind === selected.profileKind && item.id === selected.profileId));
        if (item.error) {
          const reason = document.createElement('small');
          reason.textContent = item.error;
          option.setAttribute('aria-description', item.error);
          option.append(reason);
          option.disabled = true;
        } else option.addEventListener('click', () => choose(kind, item));
        list.append(option);
      }
    }
    for (const folder of folders) section(folder.name, folder.items.map(id => byId.get(id)));
    section(folders.length ? '未分组' : '', [...remaining]);
  }
  async function toggle(kind) {
    const previous = expanded;
    collapse();
    if (kind === previous) return;
    expanded = kind;
    const turn = revision, { button, list } = groups.get(kind);
    button.setAttribute('aria-expanded', 'true');
    list.hidden = false;
    list.textContent = '正在读取方案…';
    try {
      const catalog = await host.request('ai-stitch-connections', { catalog: kind });
      if (turn === revision) renderList(kind, list, catalog);
    } catch (error) {
      if (turn === revision) list.textContent = '读取失败，请收起后重试。' + error.message;
    }
  }
  for (const [kind, title] of Object.entries(sources)) {
    const button = makeButton(title), list = document.createElement('div');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => toggle(kind));
    list.hidden = true;
    list.className = 'pcm-gen-list';
    list.setAttribute('aria-live', 'polite');
    groups.set(kind, { button, list });
    panel.append(button, list);
  }
  useCurrent.addEventListener('click', () => choose());
  trigger.addEventListener('click', () => {
    if (!panel.hidden) return close();
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('click', outside, true);
    document.addEventListener('keydown', escape, true);
  });
  paint();
  return {
    field, panel, close,
    focus() { trigger.focus(); },
    get disabled() { return trigger.disabled; },
    set disabled(value) { trigger.disabled = value; if (value && !panel.hidden) close(); },
    selection() {
      const { profileId, profileKind, profileVersion } = selected;
      return profileId ? { profileId, profileKind, profileVersion } : { profileId: '' };
    },
    async refresh() {
      close();
      if (!selected.profileId) return;
      const { profiles } = await host.request('ai-stitch-connections', { catalog: selected.profileKind });
      const item = profiles.find(p => p.id === selected.profileId);
      if (!item) throw Error('原方案已删除，请重新选择');
      if (item.error) throw Error(item.error);
      selected = { ...selected, profileVersion: item.version, name: item.name };
      paint();
    },
  };
}
