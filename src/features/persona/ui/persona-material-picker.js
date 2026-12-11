// 选择本轮人设生成使用的角色、角色资料和世界书，开关只作用于本工作台。
export function createPersonaMaterialPicker({ host, root, node, button, field, onChange, onStateChange }) {
  let loaded, fieldIds = new Set(), entryIds = new Set(), turn = 0, trigger, pending = false;
  const excludedBooks = new Set();
  const enabled = node('input');
  enabled.type = 'checkbox';
  const status = node('small', 'pcm-persona-hint');
  const details = node('details', 'pcm-persona-materials');
  details.open = true;
  const dialog = node('dialog', 'pcm-persona-material-dialog');
  const heading = node('h3');
  heading.id = 'pcm-persona-material-heading';
  dialog.setAttribute('aria-labelledby', heading.id);
  const content = node('div', 'pcm-persona-material-content');
  const close = button('×', () => dialog.close(), 'pcm-persona-material-close');
  close.setAttribute('aria-label', '关闭');
  close.title = '关闭';
  const search = node('input');
  search.type = 'search';
  search.placeholder = '搜索角色';
  search.setAttribute('aria-label', '搜索角色');
  const header = node('header', 'pcm-persona-material-header');
  header.append(heading, close, search);
  dialog.append(header, content);
  root.append(dialog);

  function show(title, opener, searchable) {
    trigger = opener;
    heading.textContent = title;
    content.replaceChildren();
    content.scrollTop = 0;
    search.value = '';
    search.hidden = !searchable;
    search.oninput = null;
    dialog.showModal();
    if (searchable) search.focus();
    else close.focus();
    return ++turn;
  }

  function sync() {
    actionRow.hidden = !enabled.checked;
    status.hidden = !enabled.checked || !status.textContent;
    choose.disabled = !enabled.checked || pending;
    configure.disabled = !enabled.checked || pending || !loaded;
  }

  function entryKey(book, entry) {
    return JSON.stringify([book.name, entry.id]);
  }

  const choose = button('选择角色', async () => {
    const request = show('选择角色', choose, true);
    content.textContent = '正在读取角色列表…';
    try {
      const { characters } = await host.request('persona-character-list');
      if (request !== turn || !dialog.open) return;
      const render = () => {
        const query = search.value.trim().toLocaleLowerCase();
        const list = characters.filter(item => item.name.toLocaleLowerCase().includes(query));
        content.replaceChildren();
        content.scrollTop = 0;
        for (const item of list) content.append(button(item.name, async () => {
          if (request !== turn || !dialog.open) return;
          const selection = ++turn;
          pending = true;
          search.hidden = true;
          sync();
          onStateChange();
          content.textContent = '正在读取角色卡和世界书…';
          try {
            const { character, warnings } = await host.request('persona-character-material', { id: item.id });
            if (selection !== turn || !dialog.open) return;
            loaded = character;
            fieldIds = new Set(character.fields.filter(isOptionalField).map(item => item.id));
            excludedBooks.clear();
            entryIds = new Set(character.books.flatMap(book => book.entries
              .filter(entry => entry.enabled !== false).map(entry => entryKey(book, entry))));
            choose.textContent = character.name;
            choose.setAttribute('aria-label', '选择角色：' + character.name);
            status.textContent = (warnings || []).join(' · ');
            onChange();
            dialog.close();
          } catch (error) {
            if (selection === turn && dialog.open) content.textContent = '读取失败：' + error.message;
          } finally {
            if (selection === turn) {
              pending = false;
              sync();
              onStateChange();
            }
          }
        }));
        if (!list.length) content.textContent = '没有匹配的角色。';
      };
      search.oninput = render;
      render();
    } catch (error) {
      if (request === turn && dialog.open) content.textContent = '读取失败：' + error.message;
    }
  });

  function isOptionalField(item) {
    return !['description', 'first_mes', 'alternate_greetings'].includes(item.id);
  }

  // 阅读正文和选择材料是两个独立操作，键盘也能单独聚焦每个按钮。
  function materialRow(title, body, { book = false, selected, change }) {
    const row = node('div', book ? 'pcm-persona-book' : 'pcm-persona-material-entry');
    const bar = node('div', 'pcm-persona-material-bar');
    const reveal = node('button', 'pcm-persona-material-title', title);
    reveal.type = 'button';
    body.hidden = !book;
    reveal.setAttribute('aria-expanded', String(book));
    reveal.addEventListener('click', () => {
      body.hidden = !body.hidden;
      reveal.setAttribute('aria-expanded', String(!body.hidden));
    });
    const toggle = node('input');
    toggle.type = 'checkbox';
    toggle.checked = selected;
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', (book ? '读取世界书 ' : '读取 ') + title);
    toggle.addEventListener('change', () => {
      change(toggle.checked);
      onChange();
    });
    const hitArea = node('label', 'pcm-persona-material-switch');
    hitArea.append(toggle);
    bar.append(reveal, hitArea);
    row.append(bar, body);
    return row;
  }

  function entryRow(item, title, selection, key) {
    const body = node('div', 'pcm-persona-material-text');
    // 折叠时只显示标题，首次展开再填入可能很长的正文。
    const row = materialRow(title, body, {
      selected: selection.has(key),
      change(checked) {
        if (checked) selection.add(key);
        else selection.delete(key);
      }
    });
    row.querySelector('button').addEventListener('click', () => { body.textContent = item.content; }, {once:true});
    return row;
  }

  function bookRow(book) {
    const entries = node('div', 'pcm-persona-book-entries');
    for (const entry of book.entries) entries.append(entryRow(entry, entry.name, entryIds, entryKey(book, entry)));
    if (!book.entries.length) entries.append(node('p', 'pcm-persona-hint', '此世界书没有条目。'));
    const applyBookState = active => {
      for (const toggle of entries.querySelectorAll('input')) toggle.disabled = !active;
    };
    const active = !excludedBooks.has(book.name);
    applyBookState(active);
    return materialRow(book.name, entries, { book:true, selected:active, change(checked) {
      if (checked) excludedBooks.delete(book.name);
      else excludedBooks.add(book.name);
      applyBookState(checked);
    } });
  }

  const configure = button('世界书设置', () => {
    show('世界书设置', configure, false);
    const section = node('details', 'pcm-persona-material-section');
    section.open = true;
    section.append(node('summary', '', '角色世界书'));
    for (const book of loaded.books) section.append(bookRow(book));
    if (!loaded.books.length) section.append(node('p', 'pcm-persona-hint', '此角色没有关联世界书。'));
    content.append(section);
    const optionalFields = loaded.fields.filter(isOptionalField);
    if (optionalFields.length) {
      const other = node('details', 'pcm-persona-material-section');
      other.append(node('summary', '', '其他角色资料'));
      for (const item of optionalFields) other.append(entryRow(item, item.label, fieldIds, item.id));
      content.append(other);
    }
  });

  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    turn++;
    pending = false;
    sync();
    onStateChange();
    trigger?.focus();
  });
  enabled.addEventListener('change', () => {
    sync();
    onChange();
  });
  const actionRow = node('div', 'pcm-persona-actions pcm-persona-material-actions');
  const chooseField = field('选择角色卡', choose);
  chooseField.classList.add('pcm-persona-material-character');
  actionRow.append(chooseField, configure);
  const enabledField = field('读取角色卡', enabled);
  enabledField.classList.add('pcm-persona-material-check');
  details.append(node('summary', '', '材料设置'), enabledField, actionRow, status);
  sync();
  return {
    element: details,
    get enabled() { return enabled.checked; },
    get pending() { return pending; },
    capture() {
      if (!enabled.checked || !loaded) return null;
      const fields = loaded.fields.filter(item => item.id === 'description' || fieldIds.has(item.id));
      const books = loaded.books.filter(book => !excludedBooks.has(book.name)).map(book => ({
        name: book.name,
        entries: book.entries.filter(entry => entryIds.has(entryKey(book, entry)))
          .map(({ id, name, content }) => ({ id, name, content }))
      })).filter(book => book.entries.length);
      return fields.length || books.length ? { id: loaded.id, name: loaded.name, fields, books } : null;
    },
    destroy() {
      turn++;
      dialog.remove();
    }
  };
}
