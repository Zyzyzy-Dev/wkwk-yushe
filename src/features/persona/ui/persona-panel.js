// 用户人设工作台：底稿与参考对比、锁定段落、AI 候选审阅及手动保存；不切换宿主人设。
import { sourceOffset, displayOffset, applyEditorText } from '../editor-text.js';

import { diffLines, buildRows, createIdentifier } from '../../preset/core.js';

import { buildSearchRows } from '../../preset/ui/search-highlight.js';

import { makePersonaDraftInput, assertPersonaCandidateCurrent } from '../draft.js';

const node = (tag, cls = '', text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = String(text);
  return el;
};

const copy = value => JSON.parse(JSON.stringify(value));

const baseLabelFor = persona => [ persona.name || '未命名人设', persona.title ].filter(Boolean).join(' · ');

const selectionOf = area => ({
  start: area.selectionStart,
  end: area.selectionEnd
});

export function createPersonaPanel({host: host, onBack: onBack = () => {}, onClose: onClose = () => {}, toast: toast, confirm: confirm, prompt: prompt, initialPersonaId: initialPersonaId, onCycleTheme: onCycleTheme, themeIcon: themeIcon = ''}) {
  const element = node('main', 'pcm-persona-workbench');
  element.setAttribute('aria-label', '人设工作台');
  let disposed = false, loading = true, saving = false, modalPending = false, task = null, connectionRevision = 0, modelRevision = 0;
  let personas = [], currentId = null, source = null, originalDescription = '', description = '', name = '新用户人设', locks = [], history = [], revision = 0;
  let personaLabels = new Map(), compareTimer = null, comparedTarget, comparedDraft, compareRows, chosenCompareTarget = false;
  const composingAreas = new Set();
  let selected = {
    start: 0,
    end: 0
  }, selectionMode = false, referenceId = '', candidate = null, candidateBase = null, previousCandidate = null, materialsDirty = false;
  const sessionId = createIdentifier();
  const rootAbort = new AbortController;
  function labelFor(persona) {
    return personaLabels.get(persona.id) || baseLabelFor(persona);
  }
  function rebuildPersonaLabels() {
    const groups = new Map();
    for (const persona of personas) {
      const label = baseLabelFor(persona);
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(persona);
    }
    personaLabels = new Map();
    for (const [label, items] of groups) items.forEach((item, index) => {
      personaLabels.set(item.id, label + (items.length > 1 ? '（同名 ' + (index + 1) + '/' + items.length + '）' : ''));
    });
  }
  function button(text, fn, cls = '') {
    const b = node('button', 'menu_button' + (cls ? ' ' + cls : ''), text);
    b.type = 'button';
    b.addEventListener('click', event => {
      event.stopPropagation();
      Promise.resolve().then(fn).catch(report);
    });
    return b;
  }
  function field(text, input) {
    const label = node('label', 'pcm-persona-field');
    label.append(node('span', '', text), input);
    return label;
  }
  function announce(message, kind = '') {
    if (disposed) return;
    status.textContent = message;
    status.classList.toggle('is-error', kind === 'error');
    if (kind && toast) {
      if (typeof toast === 'function') toast(message, kind); else toast[kind]?.(message);
    }
  }
  function report(error) {
    announce(error?.message || String(error), 'error');
  }
  async function ask(message) {
    return confirm ? !!await confirm(message) : false;
  }
  function dirty() {
    return description !== originalDescription || !source && !!description.trim() || !!candidate || materialsDirty;
  }
  function snapshot() {
    return {
      description: description,
      name: name,
      locks: copy(locks),
      selected: {
        ...selected
      }
    };
  }
  function remember() {
    history.push(snapshot());
    if (history.length > 60) history.shift();
  }
  function invalidate() {
    revision++;
    materialsDirty = true;
    previousCandidate = null;
    paintCandidate();
    paintControls();
  }
  function commit(next, {nextLocks: nextLocks = locks, selection: selection = {
    start: 0,
    end: 0
  }, message: message} = {}) {
    if (description === next && JSON.stringify(locks) === JSON.stringify(nextLocks)) return;
    remember();
    description = next;
    locks = copy(nextLocks);
    selected = {
      ...selection
    };
    editor.value = description;
    showSelection(selected);
    candidate = null;
    candidateBase = null;
    invalidate();
    paintLocks();
    paintCompare();
    if (message) announce(message);
  }
  function editorSelection(text) {
    return {
      start: sourceOffset(text, editor.selectionStart),
      end: sourceOffset(text, editor.selectionEnd)
    };
  }
  function showSelection(range) {
    editor.setSelectionRange(displayOffset(description, range.start), displayOffset(description, range.end));
  }
  function referenceExcerpt() {
    const {start: start, end: end} = selectionOf(reference);
    return start === end ? reference.value : reference.value.slice(start, end);
  }
  function captureInput() {
    return makePersonaDraftInput({
      sessionId: sessionId,
      revision: revision,
      name: name,
      description: description,
      instruction: instruction.value,
      selection: selectionMode ? {
        ...selected
      } : null,
      locks: copy(locks),
      references: referenceExcerpt().trim() ? [ {
        id: 'reference',
        name: referenceMode.value === 'style' ? '写法样本' : personas.find(item => item.id === referenceId)?.name || '参考设定',
        description: referenceExcerpt(),
        kind: referenceMode.value
      } ] : [],
      previousCandidate: previousCandidate
    });
  }
  function candidateCurrent() {
    if (!candidate) return false;
    try {
      assertPersonaCandidateCurrent(captureInput(), candidate);
      return true;
    } catch {
      return false;
    }
  }
  function inputChange() {
    materialsDirty = true;
    paintCandidate();
    paintControls();
  }
  function lockMessage() {
    return '所选修改碰到了锁定段落；先移除该段锁定后再编辑。';
  }
  // 单次编辑范围由公共前后缀求出，锁区外偏移会跟随输入移动；锁区内的手动修改必须先解锁。
    function mapEdit(oldText, nextText) {
    let start = 0;
    while (start < oldText.length && start < nextText.length && oldText[start] === nextText[start]) start++;
    let oldEnd = oldText.length, newEnd = nextText.length;
    while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === nextText[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const delta = newEnd - oldEnd;
    const nextLocks = locks.map(lock => {
      if (oldEnd <= lock.start) return {
        ...lock,
        start: lock.start + delta,
        end: lock.end + delta
      };
      if (start >= lock.end) return {
        ...lock
      };
      throw Error(lockMessage());
    });
    return nextLocks;
  }
  function lockSelection() {
    const {start: start, end: end} = selected;
    if (end <= start) throw Error('请先在人设草稿中选中要保留的文字。');
    if (locks.some(lock => start < lock.end && end > lock.start)) throw Error('这段文字与已有锁定重叠，请重新选择。');
    remember();
    locks.push({
      start: start,
      end: end,
      text: description.slice(start, end)
    });
    locks.sort((a, b) => a.start - b.start);
    invalidate();
    paintLocks();
    announce('已锁定选中文字，AI 微调和手动借入会保留这一段。');
  }
  function paintLocks() {
    lockList.replaceChildren();
    locks.forEach((lock, index) => {
      const item = node('div', 'pcm-persona-lock');
      const excerpt = node('button', 'pcm-persona-lock-excerpt', '🔒 ' + lock.text);
      excerpt.type = 'button';
      excerpt.title = lock.text;
      excerpt.addEventListener('click', () => {
        editor.focus();
        showSelection(lock);
        selected = {
          start: lock.start,
          end: lock.end
        };
        paintControls();
      });
      const remove = button('解锁', () => {
        remember();
        locks.splice(index, 1);
        invalidate();
        paintLocks();
      });
      remove.setAttribute('aria-label', '解锁第 ' + (index + 1) + ' 段');
      item.append(excerpt, remove);
      lockList.append(item);
    });
    lockEmpty.hidden = !!locks.length;
  }
  function paintIdentity() {
    sourceIdentity.replaceChildren();
    if (source?.avatarUrl) {
      const avatar = node('img', 'pcm-persona-avatar');
      avatar.src = source.avatarUrl;
      avatar.alt = '';
      sourceIdentity.append(avatar);
    }
    sourceIdentity.append(node('strong', '', source ? source.name || '未命名人设' : '空白新建'), node('small', '', source ? [ source.title, currentId === source.id ? '酒馆当前人设' : '' ].filter(Boolean).join(' · ') : '填写名称和正文后可另存到酒馆'));
  }
  function paintControls() {
    const busy = loading || saving;
    for (const control of [ sourceSelect, newButton, refreshButton, nameInput, editor, referenceSelect, reference, referenceMode, compareToggle, compareTarget, instruction, scope, lockButton, undoButton, revertButton, borrowButton, apiProfile, modelInput, fetchModels, modelSelect, timeoutInput, outputInput, urlInput, keyInput ]) control.disabled = busy;
    undoButton.disabled = busy || !history.length;
    revertButton.disabled = busy || description === originalDescription;
    borrowButton.disabled = busy || !reference.value.trim();
    lockButton.disabled = busy || selected.end <= selected.start;
    scope.options[1].disabled = selected.end <= selected.start;
    scope.value = selectionMode ? 'selection' : 'all';
    generateButton.disabled = busy || !!task;
    cancelButton.hidden = !task;
    saveButton.disabled = busy || !!task || !!candidate || !source || description === originalDescription;
    copyButton.disabled = busy || !!task || !!candidate || !description.trim();
    footerHint.textContent = candidate ? '请先采用或放弃候选，再保存草稿。' : '确认草稿内容后，手动保存到酒馆。';
    acceptButton.disabled = busy || !!task || !candidateCurrent();
    rerollButton.disabled = continueButton.disabled = busy || !!task || !candidate;
    count.textContent = description.length + ' 字' + (description !== originalDescription ? ' · 未保存' : '');
    selectedLabel.textContent = selected.end > selected.start ? '已选 ' + (selected.end - selected.start) + ' 字' : '先在草稿中选中文字，可局部微调或锁定';
    saveButton.textContent = saving ? '正在保存…' : '保存到原人设';
    generateButton.textContent = task ? '正在生成…' : previousCandidate ? '基于候选继续微调' : '生成候选';
    element.setAttribute('aria-busy', String(loading || saving || !!task));
  }
  function syncCompareScroll(area, backdrop) {
    backdrop.scrollTop = area.scrollTop;
    backdrop.scrollLeft = area.scrollLeft;
  }
  function paintCompareSide(area, backdrop, side) {
    const style = getComputedStyle(area);
    for (const prop of [ 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform', 'textAlign', 'direction', 'tabSize', 'whiteSpace', 'overflowWrap', 'wordBreak' ]) backdrop.style[prop] = style[prop];
    // 使用文本框的客户区，滚动条、手动调整大小及窄屏换行都与可编辑正文对齐。
    backdrop.style.width = area.clientWidth + 'px';
    backdrop.style.height = area.clientHeight + 'px';
    backdrop.style.left = area.offsetLeft + area.clientLeft + 'px';
    backdrop.style.top = area.offsetTop + area.clientTop + 'px';
    for (const edge of [ 'Top', 'Right', 'Bottom', 'Left' ]) backdrop.style['padding' + edge] = style['padding' + edge];
    const rows = buildSearchRows(compareRows, side, '');
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const line = node('span', row.t === ' ' ? 'ctx' : (row.t === '-' ? 'del' : 'add') + (row.paired ? ' paired' : ''));
      for (const segment of row.segs) line.append(segment.t === ' ' ? document.createTextNode(segment.text) : node('span', segment.t === '-' ? 'd' : 'a', segment.text));
      fragment.append(line);
    }
    backdrop.replaceChildren(fragment);
    syncCompareScroll(area, backdrop);
  }
  function paintCompare() {
    clearTimeout(compareTimer);
    if (disposed) return;
    if (!chosenCompareTarget) compareTarget.value = reference.value.trim() ? 'reference' : 'original';
    const enabled = compareToggle.checked, withReference = compareTarget.value === 'reference';
    compareOptions.hidden = !enabled;
    editorWrap.classList.toggle('is-comparing', enabled);
    referenceWrap.classList.toggle('is-comparing', enabled && withReference);
    if (!enabled || composingAreas.size) {
      editorBackdrop.replaceChildren();
      referenceBackdrop.replaceChildren();
      return;
    }
    const target = withReference ? reference.value : originalDescription.replace(/\r\n?/g, '\n');
    if (comparedTarget !== target || comparedDraft !== editor.value || !compareRows) {
      comparedTarget = target;
      comparedDraft = editor.value;
      compareRows = buildRows(diffLines(target, editor.value));
    }
    paintCompareSide(editor, editorBackdrop, 'new');
    if (withReference) paintCompareSide(reference, referenceBackdrop, 'old');
    else referenceBackdrop.replaceChildren();
    const removed = compareRows.filter(row => row.t === '-').length;
    compareHint.textContent = compareRows.every(row => row.t === ' ') ? '两份正文相同。' : withReference ? '绿色：草稿新增或修改；红色：参考中被替换或删除的文字。' : '绿色：草稿相对原文新增或修改的文字。' + (removed ? ' 原文有 ' + removed + ' 行被替换或删除。' : '');
  }
  function scheduleCompare() {
    clearTimeout(compareTimer);
    // 装饰层不参与输入；输入法组合期间暂不绘制，避免旧标记与正在输入的字错位。
    editorBackdrop.replaceChildren();
    referenceBackdrop.replaceChildren();
    if (compareToggle.checked && !composingAreas.size) compareTimer = setTimeout(paintCompare, 150);
  }
  function paintCandidate() {
    candidatePanel.hidden = !candidate;
    if (!candidate) {
      candidateArea.value = '';
      candidateDiff.replaceChildren();
      candidateState.textContent = '';
      return;
    }
    candidateArea.value = candidate.description;
    candidateNote.textContent = candidate.note || '';
    const fresh = candidateCurrent();
    candidateState.textContent = fresh ? '候选尚未采用。核对后可加入草稿。' : '草稿或微调条件已改变，此候选不能直接采用；可据此继续微调。';
    candidateState.classList.toggle('is-error', !fresh);
    acceptButton.disabled = loading || saving || !!task || !fresh;
    candidateDiff.replaceChildren();
    for (const [kind, text] of diffLines(candidateBase?.description ?? description, candidate.description)) candidateDiff.append(node('span', kind === '+' ? 'pcm-persona-diff-add' : kind === '-' ? 'pcm-persona-diff-remove' : '', (kind === ' ' ? '  ' : kind + ' ') + text + '\n'));
  }
  async function cancelGeneration(message = '已取消生成，草稿和已有候选保留。') {
    const id = task?.id;
    task = null;
    if (id) void host.request('ai-stitch-cancel', {
      id: id
    }).catch(() => {});
    paintControls();
    if (message) announce(message);
  }
  async function leave(callback) {
    if (saving) {
      announce('正在保存，请等待结果后再离开。');
      return false;
    }
    if (modalPending) return false;
    modalPending = true;
    try {
      if ((dirty() || task) && !await ask(task ? '正在生成人设候选。取消生成并放弃未保存内容，离开工作台？' : '有未保存的人设草稿或候选。放弃这些内容并离开工作台？')) return false;
      if (disposed) return false;
      await cancelGeneration('');
      callback();
      return true;
    } finally {
      modalPending = false;
    }
  }
  async function requestClose() {
    return leave(onClose);
  }
  async function chooseSource(id, {force: force = false} = {}) {
    if (saving) return;
    if (!force && (dirty() || task) && !await ask('放弃当前未保存草稿和候选，载入另一份人设？')) {
      sourceSelect.value = source?.id || '';
      return;
    }
    if (disposed) return;
    await cancelGeneration('');
    source = personas.find(item => item.id === id) || null;
    originalDescription = source?.description || '';
    description = originalDescription;
    name = source?.name || '新用户人设';
    nameInput.value = name;
    editor.value = description;
    locks = [];
    history = [];
    selected = {
      start: 0,
      end: 0
    };
    selectionMode = false;
    candidate = null;
    candidateBase = null;
    previousCandidate = null;
    materialsDirty = false;
    revision++;
    sourceSelect.value = source?.id || '';
    paintIdentity();
    paintLocks();
    paintCandidate();
    paintCompare();
    paintControls();
    announce(source ? '已载入 ' + labelFor(source) + '，可在草稿中修改。' : '已新建空白人设草稿。');
  }
  function fillPersonaSelect(select, {referencePicker: referencePicker = false} = {}) {
    const value = select.value;
    select.replaceChildren(new Option(referencePicker ? '选择参考人设' : '空白新建', ''));
    for (const item of personas) select.append(new Option(labelFor(item), item.id));
    select.value = value;
  }
  async function refreshPersonas({initial: initial = false} = {}) {
    if (saving) return;
    loading = true;
    paintControls();
    try {
      const result = await host.request('persona-list');
      if (disposed) return;
      personas = Array.isArray(result) ? result : result.personas || [];
      currentId = Array.isArray(result) ? null : result.currentId;
      rebuildPersonaLabels();
      fillPersonaSelect(sourceSelect);
      fillPersonaSelect(referenceSelect, {
        referencePicker: true
      });
      if (initial) {
        const wanted = initialPersonaId || currentId;
        await chooseSource(personas.some(item => item.id === wanted) ? wanted : '', {
          force: true
        });
      } else {
        sourceSelect.value = source?.id || '';
        referenceSelect.value = referenceId;
        if (source && !personas.some(item => item.id === source.id)) announce('原人设已不在酒馆列表中；草稿保留，可另存为新的人设。'); else announce('人设列表已刷新，当前草稿保留。');
      }
    } catch (error) {
      report(error);
    } finally {
      loading = false;
      paintControls();
    }
  }
  function selectReference() {
    referenceId = referenceSelect.value;
    const item = personas.find(item => item.id === referenceId);
    reference.value = item?.description || '';
    referenceName.textContent = item ? labelFor(item) : '手动参考文本';
    referenceIdentity.replaceChildren();
    if (item?.avatarUrl) {
      const avatar = node('img', 'pcm-persona-avatar');
      avatar.src = item.avatarUrl;
      avatar.alt = '';
      referenceIdentity.append(avatar);
    }
    inputChange();
    paintCompare();
  }
  function borrow() {
    let start = selected.start, end = selected.end;
    const sourceRange = selectionOf(reference), text = reference.value.slice(sourceRange.start, sourceRange.end) || reference.value;
    if (!text.trim()) throw Error('请先选择参考人设，或粘贴参考文字。');
    const next = description.slice(0, start) + text + description.slice(end);
    const nextLocks = mapEdit(description, next);
    commit(next, {
      nextLocks: nextLocks,
      selection: {
        start: start,
        end: start + text.length
      },
      message: '已借入参考文字到草稿，可撤回。'
    });
    editor.focus();
  }
  async function generate() {
    if (task || saving || loading) return;
    const input = captureInput();
    if (!input.instruction?.trim()) throw Error('先写下生成或微调要求，例如身份、性格、语气，以及想保留的细节。');
    const timeoutMinutes = Number(timeoutInput.value), outputTokens = Number(outputInput.value);
    if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 60) throw Error('等待时间请填写 1–60 分钟的整数。');
    if (!Number.isInteger(outputTokens) || outputTokens < 1024 || outputTokens > 131072) throw Error('输出上限请填写 1024–131072 之间的整数。');
    const token = {
      id: createIdentifier(),
      input: input
    };
    task = token;
    paintControls();
    announce('正在生成候选，可继续查看材料或取消。');
    try {
      const result = await host.request('persona-generate', {
        id: token.id,
        profileId: apiProfile.value,
        model: modelInput.value.trim() || undefined,
        timeoutMinutes: timeoutMinutes,
        outputTokens: outputTokens,
        overrides: overrides(),
        input: input
      });
      if (disposed || task !== token) return;
      candidate = result;
      candidateBase = input;
      candidatePanel.hidden = false;
      paintCandidate();
      announce(candidateCurrent() ? '候选已返回，请核对差异后采用。' : '候选已返回，但生成期间内容发生变化；可据此继续微调。');
    } catch (error) {
      if (!disposed && task === token) report(error);
    } finally {
      if (task === token) {
        task = null;
        paintControls();
      }
    }
  }
  // 按服务端分段的长度映射锁区位置；重复原句也始终锁住原来那一段。
    function relocateLocks(next) {
    const input = candidateBase, {start: start, end: end} = input.selection ?? {
      start: 0,
      end: description.length
    };
    const protectedRanges = input.locks.filter(lock => lock.start < end && lock.end > start).map(lock => ({
      start: Math.max(start, lock.start),
      end: Math.min(end, lock.end)
    }));
    const locations = [];
    let cursor = start;
    protectedRanges.forEach((range, index) => {
      cursor += candidate.parts[index].text.length;
      locations.push({
        ...range,
        newStart: cursor
      });
      cursor += range.end - range.start;
    });
    const delta = next.length - description.length;
    return locks.map(lock => {
      let newStart;
      if (lock.start < start) newStart = lock.start; else if (lock.start >= end) newStart = lock.start + delta; else {
        const range = locations.find(range => range.start <= lock.start && range.end >= Math.min(lock.end, end));
        if (!range) throw Error('候选锁定位置校验失败，请重新生成。');
        newStart = range.newStart + lock.start - range.start;
      }
      const result = {
        ...lock,
        start: newStart,
        end: newStart + lock.text.length
      };
      if (next.slice(result.start, result.end) !== lock.text) throw Error('候选没有完整保留锁定文字，请重新生成。');
      return result;
    });
  }
  function acceptCandidate() {
    if (!candidate) return;
    assertPersonaCandidateCurrent(captureInput(), candidate);
    const text = candidate.description, nextLocks = relocateLocks(text);
    if (text === description) {
      candidate = null;
      candidateBase = null;
      previousCandidate = null;
      paintCandidate();
      paintControls();
      announce('候选与当前草稿相同，已完成核对。');
      return;
    }
    commit(text, {
      nextLocks: nextLocks,
      message: '候选已加入草稿。可以继续修改、撤回，或手动保存到酒馆。'
    });
  }
  async function save(mode) {
    if (saving || loading || task || candidate) return;
    if (!description.trim()) throw Error('人设正文不能为空。');
    if (mode === 'update' && !source) throw Error('请先选择要保存的原人设。');
    const capture = {
      id: source?.id || null,
      originalDescription: originalDescription,
      description: description,
      name: name
    };
    if (mode === 'update' && !await ask('把当前草稿保存到「' + labelFor(source) + '」？')) return;
    if (mode === 'copy') {
      const entered = prompt ? await prompt('新用户人设的名称', name + (source ? '（副本）' : '')) : name;
      if (entered === null || entered === undefined) return;
      capture.name = String(entered).trim();
      if (!capture.name) throw Error('新用户人设名称不能为空。');
    }
    if (disposed) return;
    saving = true;
    paintControls();
    announce('正在保存人设并核对结果…');
    try {
      const result = await host.request('persona-save', {
        ...capture,
        mode: mode
      });
      if (disposed) return;
      source = {
        ...mode === 'update' ? source : {},
        ...result,
        id: result.id,
        name: result.name || capture.name,
        description: result.description ?? capture.description
      };
      originalDescription = source.description;
      description = source.description;
      name = source.name;
      nameInput.value = name;
      editor.value = description;
      candidate = null;
      candidateBase = null;
      previousCandidate = null;
      materialsDirty = false;
      history = [];
      revision++;
      const existing = personas.findIndex(item => item.id === source.id);
      if (existing >= 0) personas[existing] = source; else personas.push(source);
      rebuildPersonaLabels();
      fillPersonaSelect(sourceSelect);
      fillPersonaSelect(referenceSelect, {
        referencePicker: true
      });
      sourceSelect.value = source.id;
      paintIdentity();
      paintCandidate();
      paintCompare();
      announce((mode === 'update' ? '已保存到原人设。' : '已另存为新的人设。') + (result.warning || ''), result.warning ? 'warning' : 'success');
    } catch (error) {
      report(error);
    } finally {
      saving = false;
      paintControls();
    }
  }
  const header = node('header', 'pcm-persona-header');
  const backButton = button('首页', () => leave(onBack), 'pcm-persona-back');
  backButton.setAttribute('aria-label', '返回首页');
  const title = node('h2', '', '人设工作台');
  const closeButton = button('×', requestClose, 'pcm-persona-close');
  closeButton.setAttribute('aria-label', '关闭插件');
  header.append(backButton, title);
  if (onCycleTheme) {
    const theme = button('', onCycleTheme);
    theme.innerHTML = themeIcon;
    theme.dataset.themeToggle = '';
    theme.setAttribute('aria-label', '切换配色');
    header.append(theme);
  }
  header.append(closeButton);
  const status = node('p', 'pcm-persona-status', '正在读取酒馆人设…');
  status.setAttribute('role', 'status');
  const body = node('div', 'pcm-persona-body');
  const sourceBar = node('div', 'pcm-persona-sourcebar');
  const sourceSelect = node('select');
  sourceSelect.setAttribute('aria-label', '底稿人设');
  sourceSelect.addEventListener('change', () => void chooseSource(sourceSelect.value).catch(report));
  const newButton = button('空白新建', () => chooseSource(''));
  const refreshButton = button('刷新列表', () => refreshPersonas());
  sourceBar.append(field('底稿', sourceSelect), newButton, refreshButton);
  const columns = node('div', 'pcm-persona-columns');
  const draftColumn = node('section', 'pcm-persona-column'), referenceColumn = node('section', 'pcm-persona-column pcm-persona-reference');
  draftColumn.setAttribute('aria-label', '人设草稿区域');
  referenceColumn.setAttribute('aria-label', '参考资料区域');
  const sourceIdentity = node('div', 'pcm-persona-identity');
  const nameInput = node('input');
  nameInput.setAttribute('aria-label', '人设名称');
  nameInput.value = name;
  nameInput.maxLength = 200;
  nameInput.addEventListener('input', () => {
    name = nameInput.value;
    inputChange();
  });
  const editor = node('textarea', 'pcm-persona-editor');
  editor.setAttribute('aria-label', '人设草稿正文');
  editor.spellcheck = false;
  editor.placeholder = '从空白开始填写人设，或在上方选择已有的人设作为底稿。';
  const editorWrap = node('div', 'pcm-persona-editwrap'), editorBackdrop = node('pre', 'pcm-persona-backdrop');
  editorBackdrop.setAttribute('aria-hidden', 'true');
  editorWrap.append(editorBackdrop, editor);
  editor.addEventListener('input', () => {
    try {
      const next = applyEditorText(description, editor.value), nextSelection = editorSelection(next), nextLocks = mapEdit(description, next);
      remember();
      description = next;
      locks = nextLocks;
      selected = nextSelection;
      invalidate();
      paintLocks();
      scheduleCompare();
    } catch (error) {
      editor.value = description;
      showSelection(selected);
      report(error);
    }
  });
  const updateSelection = () => {
    if (disposed) return;
    selected = editorSelection(description);
    if (selected.end <= selected.start) selectionMode = false;
    paintControls();
    paintCandidate();
  };
  for (const event of [ 'select', 'keyup', 'mouseup', 'touchend' ]) editor.addEventListener(event, updateSelection);
  const editorActions = node('div', 'pcm-persona-actions');
  const lockButton = button('锁定选中段落', lockSelection);
  const undoButton = button('撤回', () => {
    const previous = history.pop();
    if (!previous) return;
    description = previous.description;
    name = previous.name;
    locks = copy(previous.locks);
    selected = previous.selected;
    editor.value = description;
    nameInput.value = name;
    candidate = null;
    candidateBase = null;
    invalidate();
    paintLocks();
    paintCompare();
    announce('已撤回上一步草稿修改。');
  });
  const revertButton = button('恢复原文', async () => {
    if (description === originalDescription) return;
    if (!await ask('恢复到载入时或最近一次保存的正文？此操作可撤回。')) return;
    commit(originalDescription, {
      nextLocks: [],
      message: '已恢复原文，可撤回。'
    });
  });
  const count = node('small', 'pcm-persona-count');
  editorActions.append(lockButton, undoButton, revertButton, count);
  const selectedLabel = node('small', 'pcm-persona-hint');
  const lockList = node('div', 'pcm-persona-locks'), lockEmpty = node('small', 'pcm-persona-hint', '选中喜欢的原句后可以锁定，微调时会逐字保留。');
  draftColumn.append(node('h3', '', '人设草稿'), sourceIdentity, field('人设名称（用于新建或另存）', nameInput), editorWrap, editorActions, selectedLabel, lockEmpty, lockList);
  const referenceSelect = node('select');
  referenceSelect.setAttribute('aria-label', '参考人设');
  referenceSelect.addEventListener('change', selectReference);
  const referenceIdentity = node('div', 'pcm-persona-identity');
  const referenceName = node('small', 'pcm-persona-reference-name', '手动参考文本');
  const reference = node('textarea', 'pcm-persona-editor');
  reference.setAttribute('aria-label', '参考人设正文');
  reference.spellcheck = false;
  reference.placeholder = '选择另一份人设，或在这里粘贴想借用的文字。';
  const referenceWrap = node('div', 'pcm-persona-editwrap'), referenceBackdrop = node('pre', 'pcm-persona-backdrop');
  referenceBackdrop.setAttribute('aria-hidden', 'true');
  referenceWrap.append(referenceBackdrop, reference);
  reference.addEventListener('select', inputChange);
  reference.addEventListener('input', () => {
    referenceId = '';
    referenceSelect.value = '';
    referenceName.textContent = '手动参考文本';
    referenceIdentity.replaceChildren();
    inputChange();
    scheduleCompare();
  });
  const referenceMode = node('select');
  referenceMode.setAttribute('aria-label', 'AI 参考方式');
  referenceMode.append(new Option('只参考写法，不带入参考人设的事实', 'style'), new Option('参考设定与写法，可结合底稿改编', 'facts'));
  referenceMode.addEventListener('change', inputChange);
  const borrowButton = button('借入选中文字', borrow);
  borrowButton.title = '参考框未选中文字时借入全文；插入草稿光标处，或替换草稿中选中的文字。';
  const referenceHeading = node('div', 'pcm-persona-column-head'), compareLabel = node('label', 'pcm-persona-diff-toggle');
  const compareToggle = node('input');
  compareToggle.type = 'checkbox';
  compareToggle.setAttribute('role', 'switch');
  compareToggle.addEventListener('change', paintCompare);
  compareLabel.append(compareToggle, node('span', '', '正文差异'));
  referenceHeading.append(node('h3', '', '参考与借用'), compareLabel);
  const compareOptions = node('div', 'pcm-persona-compare-options');
  compareOptions.hidden = true;
  const compareTarget = node('select');
  compareTarget.setAttribute('aria-label', '对比对象');
  compareTarget.append(new Option('参考正文 ↔ 当前草稿', 'reference'), new Option('原始正文 ↔ 当前草稿', 'original'));
  compareTarget.addEventListener('change', () => { chosenCompareTarget = true; paintCompare(); });
  const compareHint = node('small', 'pcm-persona-hint');
  compareOptions.append(compareTarget, compareHint);
  referenceColumn.append(referenceHeading, compareOptions, field('参考人设', referenceSelect), referenceIdentity, referenceName, referenceWrap, field('交给 AI 时如何参考', referenceMode), borrowButton, node('small', 'pcm-persona-hint', '借入会替换草稿中选中的文字；草稿未选中时插入光标处。可撤回。'));
  columns.append(draftColumn, referenceColumn);
  for (const [area, backdrop] of [ [ editor, editorBackdrop ], [ reference, referenceBackdrop ] ]) {
    area.addEventListener('scroll', () => syncCompareScroll(area, backdrop));
    area.addEventListener('compositionstart', () => { composingAreas.add(area); scheduleCompare(); });
    area.addEventListener('compositionend', () => { composingAreas.delete(area); scheduleCompare(); });
  }
  const compareObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(paintCompare) : null;
  compareObserver?.observe(editor);
  compareObserver?.observe(reference);
  window.addEventListener('resize', paintCompare, { signal: rootAbort.signal });
  const ai = node('details', 'pcm-persona-ai');
  ai.open = true;
  ai.append(node('summary', '', 'AI 生成与持续微调'));
  const apiRow = node('div', 'pcm-persona-api');
  const apiProfile = node('select');
  apiProfile.setAttribute('aria-label', 'AI 连接');
  apiProfile.addEventListener('change', () => void refreshConnection());
  const modelInput = node('input');
  modelInput.setAttribute('aria-label', '本次模型');
  modelInput.placeholder = '模型名称，可手动填写';
  const modelSelect = node('select');
  modelSelect.setAttribute('aria-label', '已拉取的模型');
  modelSelect.hidden = true;
  modelSelect.addEventListener('change', () => {
    if (modelSelect.value) modelInput.value = modelSelect.value;
  });
  const fetchModels = button('拉取模型', async () => {
    const turn = ++modelRevision;
    fetchModels.disabled = true;
    modelSelect.hidden = true;
    connectionHint.textContent = '正在拉取模型…';
    try {
      const models = await host.request('ai-stitch-models', {
        profileId: apiProfile.value,
        overrides: overrides()
      });
      if (disposed || turn !== modelRevision) return;
      modelSelect.replaceChildren(new Option('选择模型', ''), ...models.map(id => new Option(id, id)));
      modelSelect.value = modelInput.value;
      modelSelect.hidden = !models.length;
      connectionHint.textContent = models.length ? '已拉取 ' + models.length + ' 个模型，可直接下拉选择。' : '没有返回模型，请手动填写。';
    } catch (error) {
      if (!disposed && turn === modelRevision) connectionHint.textContent = '拉取失败：' + error.message;
    } finally {
      if (!disposed && turn === modelRevision) fetchModels.disabled = loading || saving;
    }
  });
  apiRow.append(field('AI 连接', apiProfile), field('本次模型', modelInput), fetchModels, modelSelect);
  const connectionHint = node('small', 'pcm-persona-hint');
  const connectionSettings = node('details', 'pcm-persona-connection');
  connectionSettings.append(node('summary', '', '本次连接与生成选项'));
  const urlInput = node('input');
  urlInput.setAttribute('aria-label', '本次 API 地址');
  urlInput.placeholder = '留空沿用连接';
  const keyInput = node('input');
  keyInput.type = 'password';
  keyInput.autocomplete = 'new-password';
  keyInput.setAttribute('aria-label', '本次 API 密钥');
  keyInput.placeholder = '留空沿用连接';
  for (const area of [ urlInput, keyInput ]) area.addEventListener('input', () => {
    modelRevision++;
    modelSelect.hidden = true;
  });
  const timeoutInput = node('input');
  timeoutInput.type = 'number';
  timeoutInput.min = '1';
  timeoutInput.max = '60';
  timeoutInput.value = '15';
  timeoutInput.setAttribute('aria-label', '生成等待时间（分钟）');
  const outputInput = node('input');
  outputInput.type = 'number';
  outputInput.min = '1024';
  outputInput.max = '131072';
  outputInput.value = '8192';
  outputInput.setAttribute('aria-label', '输出上限');
  const connectionFields = node('div', 'pcm-persona-api');
  connectionFields.append(field('本次 API 地址', urlInput), field('本次密钥', keyInput), field('等待时间（分钟）', timeoutInput), field('输出上限（tokens）', outputInput));
  connectionSettings.append(connectionFields);
  function overrides() {
    return {
      ...urlInput.value.trim() ? {
        url: urlInput.value.trim()
      } : {},
      ...keyInput.value ? {
        key: keyInput.value
      } : {}
    };
  }
  async function refreshConnection() {
    const turn = ++connectionRevision;
    modelRevision++;
    modelSelect.hidden = true;
    modelSelect.replaceChildren();
    urlInput.value = '';
    keyInput.value = '';
    modelInput.value = '';
    connectionHint.textContent = '正在读取连接…';
    try {
      const info = await host.request('ai-stitch-connection', {
        profileId: apiProfile.value
      });
      if (disposed || turn !== connectionRevision) return;
      modelInput.value = info.model || '';
      urlInput.placeholder = info.url || '留空沿用连接';
      keyInput.placeholder = info.maskedSecret || '留空沿用连接';
      connectionHint.textContent = info.url ? '本次沿用 ' + info.url : '请选择可用连接，也可以填写本次地址和密钥。';
    } catch (error) {
      if (!disposed && turn === connectionRevision) connectionHint.textContent = '连接读取失败：' + error.message;
    }
  }
  const scope = node('select');
  scope.setAttribute('aria-label', 'AI 微调范围');
  scope.append(new Option('整份人设', 'all'), new Option('仅草稿中选中文字', 'selection'));
  scope.addEventListener('change', () => {
    selectionMode = scope.value === 'selection';
    inputChange();
    paintControls();
  });
  const instruction = node('textarea', 'pcm-persona-instruction');
  instruction.setAttribute('aria-label', '生成或微调要求');
  instruction.placeholder = '例如：保留身份和经历，只把性格写得更有层次；减少空泛形容词，补上说话习惯。也可以从零描述想要的人设。';
  instruction.addEventListener('input', inputChange);
  const promptActions = node('div', 'pcm-persona-actions');
  for (const [text, value] of [ [ '补充细节', '保留已有事实，补充能用于互动的性格细节与说话习惯，避免空泛标签。' ], [ '精简整理', '保留身份、经历和重要关系，合并重复描述，精简表述。' ], [ '调整语气', '保留已有设定，调整文字表达，让人设更自然、更便于角色扮演。' ] ]) promptActions.append(button(text, () => {
    instruction.value = value;
    inputChange();
    instruction.focus();
  }));
  const generateButton = button('生成候选', generate, 'pcm-primary'), cancelButton = button('取消生成', () => cancelGeneration());
  const generateActions = node('div', 'pcm-persona-actions');
  generateActions.append(field('微调范围', scope), generateButton, cancelButton);
  ai.append(apiRow, connectionHint, connectionSettings, field('生成或微调要求', instruction), promptActions, generateActions, node('small', 'pcm-persona-hint', '生成会发送当前草稿、要求和参考框选中的文字。参考框未选段时会发送整份参考，继续微调时还会带上上一稿。'));
  const candidatePanel = node('section', 'pcm-persona-candidate');
  candidatePanel.hidden = true;
  candidatePanel.setAttribute('aria-label', 'AI 人设候选');
  candidatePanel.append(node('h3', '', '候选预览'));
  const candidateState = node('p', 'pcm-persona-hint');
  const candidateNote = node('p', 'pcm-persona-hint');
  const candidateArea = node('textarea', 'pcm-persona-editor');
  candidateArea.readOnly = true;
  candidateArea.setAttribute('aria-label', '候选正文');
  const candidateChanges = node('details', 'pcm-persona-compare');
  candidateChanges.append(node('summary', '', '查看本轮改动'));
  const candidateDiff = node('pre', 'pcm-persona-diff');
  candidateChanges.append(candidateDiff);
  const candidateActions = node('div', 'pcm-persona-actions');
  const acceptButton = button('采用到草稿', acceptCandidate, 'pcm-primary');
  const continueButton = button('继续微调此候选', () => {
    if (!candidate) return;
    previousCandidate = candidate.description;
    paintCandidate();
    paintControls();
    announce('下次生成会参考这份候选。请补充调整意见后点击「基于候选继续微调」。');
    instruction.focus();
  });
  const rerollButton = button('重新生成', generate);
  const discardButton = button('放弃候选', () => {
    candidate = null;
    candidateBase = null;
    previousCandidate = null;
    paintCandidate();
    paintControls();
    announce('已放弃候选，草稿保留。');
  });
  candidateActions.append(acceptButton, continueButton, rerollButton, discardButton);
  candidatePanel.append(candidateState, candidateNote, candidateArea, candidateChanges, candidateActions);
  const footer = node('footer', 'pcm-persona-footer');
  const footerHint = node('small', 'pcm-persona-hint', '确认草稿内容后，手动保存到酒馆。');
  const saveButton = button('保存到原人设', () => save('update'), 'pcm-primary'), copyButton = button('另存为新人设', () => save('copy'));
  footer.append(footerHint, saveButton, copyButton);
  body.append(sourceBar, columns, ai, candidatePanel);
  element.append(header, status, body, footer);
  element.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      void requestClose();
    }
  });
  // 全局关闭由 app 调用 requestClose；浏览器重载也提醒尚未保存的草稿。
    window.addEventListener('beforeunload', event => {
    if (dirty() || saving || task) {
      event.preventDefault();
      event.returnValue = '';
    }
  }, {
    signal: rootAbort.signal
  });
  paintIdentity();
  paintLocks();
  paintCandidate();
  paintControls();
  void refreshPersonas({
    initial: true
  });
  void host.request('ai-stitch-connections').then(items => {
    if (disposed) return;
    apiProfile.replaceChildren(...items.map(item => new Option(item.name, item.id)));
    return refreshConnection();
  }).catch(error => {
    if (!disposed) connectionHint.textContent = 'AI 连接读取失败：' + error.message;
  });
  return {
    element: element,
    requestClose: requestClose,
    hasDirty: dirty,
    refresh: refreshPersonas,
    destroy() {
      if (disposed) return;
      disposed = true;
      rootAbort.abort();
      clearTimeout(compareTimer);
      compareObserver?.disconnect();
      const id = task?.id;
      task = null;
      if (id) void host.request('ai-stitch-cancel', {
        id: id
      }).catch(() => {});
      keyInput.value = '';
      element.remove();
    }
  };
}
