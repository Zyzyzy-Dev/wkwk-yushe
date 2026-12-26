// 用户人设工作台：底稿与参考对比、锁定段落、AI 候选审阅及手动保存；不切换宿主人设。
import { sourceOffset, displayOffset, applyEditorText } from '../editor-text.js';

import { diffLines, buildRows, createIdentifier } from '../../preset/core.js';

import { buildSearchRows } from '../../preset/ui/search-highlight.js';

import { makePersonaDraftInput, assertPersonaCandidateCurrent } from '../draft.js';
import { createPersonaMaterialPicker } from './persona-material-picker.js';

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
  let refreshingProfiles = false, connectionReady = false, fetchingModels = false;
  let connectionNeedsAttention = false;
  let personas = [], currentId = null, source = null, originalDescription = '', description = '', name = '新用户人设', locks = [], history = [], revision = 0;
  let personaLabels = new Map(), compareTimer = null, comparedTarget, comparedDraft, compareRows, chosenCompareTarget = false;
  const composingAreas = new Set();
  const compositionHistory = new Set();
  let referenceText = '';
  let selected = {
    start: 0,
    end: 0
  }, selectionMode = false, referenceId = '', candidate = null, candidateBase = null, previousCandidate = null, materialsDirty = false;
  const sessionId = createIdentifier();
  const candidates = [];
  function clearCandidates() {
    candidates.length = 0;
    candidate = null;
    candidateBase = null;
    previousCandidate = null;
  }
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
      locks: copy(locks),
      referenceId,
      referenceText,
      referenceSelection: selectionOf(reference),
      selected: {
        ...selected
      }
    };
  }
  function remember(area) {
    if (composingAreas.has(area)) {
      if (compositionHistory.has(area)) return;
      compositionHistory.add(area);
    }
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
    clearCandidates();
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
  function captureInput(previous = previousCandidate) {
    const excerpt = useReference.checked ? reference.value : '';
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
      references: excerpt.trim() ? [ {
        id: 'reference',
        name: referenceMode.value === 'style' ? '写法样本' : personas.find(item => item.id === referenceId)?.name || '参考设定',
        description: excerpt,
        kind: referenceMode.value
      } ] : [],
      character: materialPicker.capture(),
      previousCandidate: previous
    });
  }
  function candidateCurrent() {
    if (!candidate) return false;
    try {
      assertPersonaCandidateCurrent(captureInput(candidateBase.previousCandidate), candidate);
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
  function materialChange() {
    previousCandidate = null;
    inputChange();
  }
  function referenceChange() {
    if (useReference.checked) materialChange();
    else inputChange();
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
    announce('已锁定选中文字。点正文旁的 🔒 即可解锁。');
  }
  function paintLocks() {
    lockList.replaceChildren();
    lockPins.replaceChildren();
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
      const remove = button('🔒', () => unlock(index));
      remove.setAttribute('aria-label', '解锁第 ' + (index + 1) + ' 段');
      const pin = button('🔒', () => unlock(index), 'pcm-persona-lock-pin');
      pin.title = '解锁第 ' + (index + 1) + ' 段';
      pin.setAttribute('aria-label', pin.title);
      pin.tabIndex = -1;
      lockPins.append(pin);
      item.append(excerpt, remove);
      lockList.append(item);
    });
    lockDetails.hidden = !locks.length;
    lockSummary.textContent = '已锁定 ' + locks.length + ' 段';
    paintLockOverlay();
  }
  function unlock(index) {
    if (loading || saving || !locks[index]) return;
    remember();
    locks.splice(index, 1);
    invalidate();
    paintLocks();
    editor.focus();
  }
  function paintControls() {
    const busy = loading || saving;
    for (const control of [ sourceSelect, newButton, refreshButton, editor, referenceSelect, referenceRefresh, reference, referenceMode, compareToggle, compareTarget, instruction, scope, lockButton, undoButton, revertButton, timeoutInput, outputInput ]) control.disabled = busy;
    apiProfile.disabled = busy || refreshingProfiles || !apiProfile.options.length;
    refreshProfilesButton.disabled = busy || refreshingProfiles;
    for (const control of [modelInput, modelSelect, urlInput, keyInput]) control.disabled = busy || !connectionReady;
    fetchModels.disabled = busy || !connectionReady || fetchingModels;
    undoButton.disabled = busy || !history.length || !!composingAreas.size;
    revertButton.disabled = busy || description === originalDescription;
    lockButton.disabled = busy || selected.end <= selected.start;
    scope.options[1].disabled = selected.end <= selected.start;
    scope.value = selectionMode ? 'selection' : 'all';
    useReference.disabled = busy;
    generateButton.disabled = busy || !!task || materialPicker.pending || !connectionReady;
    chooseApiButton.hidden = !connectionNeedsAttention || connectionSettings.open;
    cancelButton.hidden = !task;
    saveButton.disabled = busy || !!task || !!candidate || !source || description === originalDescription;
    copyButton.disabled = busy || !!task || !!candidate || !description.trim();
    acceptButton.disabled = busy || !!task || !candidateCurrent();
    continueButton.disabled = busy || !!task || !candidate;
    rerollButton.disabled = continueButton.disabled || materialPicker.pending || !connectionReady;
    count.textContent = description.length + ' 字' + (description !== originalDescription ? ' · 未保存' : '');
    if (selected.end > selected.start) count.textContent += ' · 已选 ' + (selected.end - selected.start) + ' 字';
    saveButton.textContent = saving ? '正在保存…' : '保存到原人设';
    generateButton.textContent = task ? '正在生成…' : previousCandidate ? '基于候选继续微调' : '生成';
    element.setAttribute('aria-busy', String(loading || saving || !!task));
  }
  function syncCompareScroll(area, backdrop) {
    backdrop.scrollTop = area.scrollTop;
    backdrop.scrollLeft = area.scrollLeft;
  }
  function sizeTextMirror(area, backdrop) {
    const style = getComputedStyle(area);
    for (const prop of [ 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textIndent', 'textTransform', 'textAlign', 'direction', 'tabSize', 'whiteSpace', 'overflowWrap', 'wordBreak' ]) backdrop.style[prop] = style[prop];
    // 使用文本框的客户区，滚动条、手动调整大小及窄屏换行都与可编辑正文对齐。
    backdrop.style.width = area.clientWidth + 'px';
    backdrop.style.height = area.clientHeight + 'px';
    backdrop.style.left = area.offsetLeft + area.clientLeft + 'px';
    backdrop.style.top = area.offsetTop + area.clientTop + 'px';
    for (const edge of [ 'Top', 'Right', 'Bottom', 'Left' ]) backdrop.style['padding' + edge] = style['padding' + edge];
  }
  function paintLockOverlay() {
    if (disposed) return;
    const showSelection = editorWrap.contains(document.activeElement) && selected.end > selected.start && !composingAreas.has(editor)
      && !locks.some(lock => selected.start < lock.end && selected.end > lock.start);
    lockButton.hidden = !showSelection || loading || saving;
    lockPins.hidden = composingAreas.has(editor) || loading || saving;
    lockMirror.replaceChildren();
    if (composingAreas.has(editor) || (!locks.length && !showSelection)) return;
    sizeTextMirror(editor, lockMirror);
    const ranges = locks.map(lock => ({...lock, locked: true}));
    if (showSelection) ranges.push(selected);
    ranges.sort((a, b) => a.start - b.start);
    let offset = 0;
    let selectedMark;
    for (const range of ranges) {
      const start = displayOffset(description, range.start), end = displayOffset(description, range.end);
      lockMirror.append(document.createTextNode(editor.value.slice(offset, start)));
      const mark = node('mark', range.locked ? 'pcm-persona-locked-text' : 'pcm-persona-selected-text', editor.value.slice(start, end));
      lockMirror.append(mark);
      if (!range.locked) selectedMark = mark;
      offset = end;
    }
    // A trailing newline occupies a line in a textarea, including during scroll.
    lockMirror.append(document.createTextNode(editor.value.slice(offset) + '\u200b'));
    syncCompareScroll(editor, lockMirror);
    positionLockButtons(selectedMark);
  }
  function positionLockButtons(mark = lockMirror.querySelector('.pcm-persona-selected-text')) {
    const viewport = lockMirror.getBoundingClientRect();
    const wrap = editorWrap.getBoundingClientRect();
    const visibleRects = item => [...item.getClientRects()].filter(rect => rect.bottom > viewport.top && rect.top < viewport.bottom
      && rect.right >= viewport.left && rect.left <= viewport.right);
    const marks = lockMirror.querySelectorAll('.pcm-persona-locked-text');
    [...lockPins.children].forEach((pin, index) => {
      const rect = marks[index] && visibleRects(marks[index]).at(-1);
      pin.hidden = !rect;
      if (!rect) return;
      pin.style.left = Math.max(viewport.left, Math.min(rect.right, viewport.right - pin.offsetWidth)) - wrap.left + 'px';
      pin.style.top = Math.max(viewport.top, Math.min(rect.top, viewport.bottom - pin.offsetHeight)) - wrap.top + 'px';
    });
    if (lockButton.hidden || !mark) return;
    const visible = visibleRects(mark);
    if (!visible.length || !viewport.width) {
      lockButton.style.top = '4px';
      lockButton.style.left = '4px';
      return;
    }
    const first = visible[0];
    const width = lockButton.offsetWidth, height = lockButton.offsetHeight;
    const left = Math.max(viewport.left + 2, Math.min(first.left, viewport.right - width - 2));
    const top = first.top - height >= viewport.top ? first.top - height : Math.min(first.bottom, viewport.bottom - height);
    lockButton.style.left = left - wrap.left + 'px';
    lockButton.style.top = Math.max(viewport.top, top) - wrap.top + 'px';
  }
  function paintCompareSide(area, backdrop, side) {
    sizeTextMirror(area, backdrop);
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
    paintLockOverlay();
    const enabled = compareToggle.getAttribute('aria-pressed') === 'true', withReference = compareTarget.value === 'reference';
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
    if (compareToggle.getAttribute('aria-pressed') === 'true' && !composingAreas.size) compareTimer = setTimeout(paintCompare, 150);
  }
  function paintCandidate() {
    for (const control of [candidateTabs, candidateState, candidateNote, candidateChanges, candidateActions]) control.hidden = !candidate;
    emptySchemeTitle.hidden = !!candidate;
    candidateTabs.replaceChildren();
    candidates.forEach((option, index) => {
      const tab = button('方案 ' + (index + 1), () => {
        candidate = option.result;
        candidateBase = option.input;
        previousCandidate = null;
        paintCandidate();
        paintControls();
        candidateTabs.children[index]?.focus();
      });
      tab.setAttribute('aria-pressed', String(option.result === candidate));
      candidateTabs.append(tab);
    });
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
    editor.value = description;
    locks = [];
    history = [];
    selected = {
      start: 0,
      end: 0
    };
    selectionMode = false;
    clearCandidates();
    materialsDirty = false;
    revision++;
    sourceSelect.value = source?.id || '';
    paintLocks();
    paintCandidate();
    paintCompare();
    paintControls();
    announce(force ? '' : source ? '已切换到「' + labelFor(source) + '」。' : '已新建空白人设草稿。');
  }
  function fillPersonaSelect(select, {referencePicker: referencePicker = false} = {}) {
    const value = select.value;
    select.replaceChildren(new Option(referencePicker ? '选择参考人设' : '空白新建', ''));
    for (const item of personas) select.append(new Option(labelFor(item), item.id));
    select.value = value;
  }
  async function refreshPersonas({initial: initial = false, refreshReference = false} = {}) {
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
        if (refreshReference) {
          const item = personas.find(persona => persona.id === referenceId);
          if (item) {
            const normalized = (item.description || '').replace(/\r\n?/g, '\n');
            if (referenceText !== normalized) {
              remember();
              reference.value = referenceText = normalized;
              referenceChange();
              paintCompare();
            }
            paintReferenceIdentity();
          }
          announce(referenceId && !item ? '原参考已不在酒馆列表中，参考正文已保留。' : '参考列表已刷新。');
        } else if (source && !personas.some(item => item.id === source.id)) announce('原人设已不在酒馆列表中；草稿保留，可另存为新的人设。'); else announce('人设列表已刷新，当前草稿保留。');
      }
    } catch (error) {
      report(error);
    } finally {
      loading = false;
      paintControls();
      paintLockOverlay();
    }
  }
  function selectReference() {
    if (referenceId === referenceSelect.value && !referenceText) return;
    remember();
    referenceId = referenceSelect.value;
    const item = personas.find(item => item.id === referenceId);
    reference.value = item?.description || '';
    referenceText = reference.value;
    paintReferenceIdentity();
    referenceChange();
    paintCompare();
  }
  function paintReferenceIdentity() {
    referenceSelect.value = referenceId;
    const item = personas.find(item => item.id === referenceId);
    referenceSelect.title = item ? labelFor(item) : '选择参考人设，或直接在正文里输入';
  }
  async function generate() {
    if (task || saving || loading || materialPicker.pending || !connectionReady) return;
    const input = captureInput();
    if (!input.instruction?.trim()) throw Error('先写下生成或微调要求，例如身份、性格、语气，以及想保留的细节。');
    if (useReference.checked && !input.references.length) throw Error('请先选择或填写参考人设，或关闭「读取参考人设」。');
    if (materialPicker.enabled && !input.character) throw Error('请先选择角色和要读取的内容，或关闭「读取角色卡」。');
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
        ...selectedConnection(),
        model: modelInput.value.trim() || undefined,
        timeoutMinutes: timeoutMinutes,
        outputTokens: outputTokens,
        overrides: overrides(),
        input: input
      });
      if (disposed || task !== token) return;
      candidate = result;
      candidateBase = input;
      candidates.push({ result, input });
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
    assertPersonaCandidateCurrent(captureInput(candidateBase.previousCandidate), candidate);
    const text = candidate.description, nextLocks = relocateLocks(text);
    if (text === description) {
      clearCandidates();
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
      editor.value = description;
      clearCandidates();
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
  const backButton = button('', () => leave(onBack), 'pcm-persona-back pcm-persona-round');
  backButton.innerHTML = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 10 9-7 9 7M5 9v11h5v-6h4v6h5V9"/></svg>';
  backButton.setAttribute('aria-label', '返回首页');
  backButton.title = '返回首页';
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
  sourceSelect.setAttribute('aria-label', '选择人设底稿');
  sourceSelect.addEventListener('change', () => void chooseSource(sourceSelect.value).catch(report));
  const newButton = button('新建空白人设', () => chooseSource(''));
  const refreshButton = button('刷新列表', () => refreshPersonas());
  sourceBar.append(field('选择人设底稿', sourceSelect), newButton, refreshButton);
  const columns = node('div', 'pcm-persona-columns');
  const draftColumn = node('section', 'pcm-persona-column'), referenceColumn = node('section', 'pcm-persona-column pcm-persona-reference');
  draftColumn.setAttribute('aria-label', '人设主稿区域');
  referenceColumn.setAttribute('aria-label', '参考资料区域');
  const editor = node('textarea', 'pcm-persona-editor');
  editor.setAttribute('aria-label', '人设主稿正文');
  editor.spellcheck = false;
  editor.placeholder = '从空白开始填写人设，或在上方选择已有的人设作为底稿。';
  const editorWrap = node('div', 'pcm-persona-editwrap'), editorBackdrop = node('pre', 'pcm-persona-backdrop');
  const lockMirror = node('pre', 'pcm-persona-backdrop pcm-persona-lock-mirror');
  const lockPins = node('div', 'pcm-persona-lock-pins');
  lockMirror.setAttribute('aria-hidden', 'true');
  editorBackdrop.setAttribute('aria-hidden', 'true');
  editorWrap.append(editorBackdrop, lockMirror, editor, lockPins);
  editor.addEventListener('scroll', () => {
    syncCompareScroll(editor, lockMirror);
    positionLockButtons();
  });
  editor.addEventListener('input', () => {
    try {
      const next = applyEditorText(description, editor.value), nextSelection = editorSelection(next), nextLocks = mapEdit(description, next);
      if (description !== next) remember(editor);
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
    paintLockOverlay();
  };
  for (const event of [ 'select', 'keyup', 'mouseup', 'touchend' ]) editor.addEventListener(event, updateSelection);
  const editorActions = node('div', 'pcm-persona-actions');
  const lockButton = button('锁定', lockSelection, 'pcm-persona-lock-float');
  lockButton.addEventListener('pointerdown', event => event.preventDefault());
  editorWrap.append(lockButton);
  editorWrap.addEventListener('focusin', paintLockOverlay);
  editorWrap.addEventListener('focusout', () => queueMicrotask(paintLockOverlay));
  function undoEdit() {
    if (loading || saving || composingAreas.size) return;
    const previous = history.pop();
    if (!previous) return;
    description = previous.description;
    locks = copy(previous.locks);
    selected = previous.selected;
    editor.value = description;
    showSelection(selected);
    if (selected.end <= selected.start) selectionMode = false;
    referenceId = previous.referenceId;
    referenceText = previous.referenceText;
    reference.value = referenceText;
    reference.setSelectionRange(previous.referenceSelection.start, previous.referenceSelection.end);
    paintReferenceIdentity();
    invalidate();
    paintLocks();
    paintCompare();
    announce('已撤回上一步编辑。');
  }
  const undoButton = button('↶', undoEdit, 'pcm-persona-round pcm-persona-undo');
  undoButton.title = '撤回';
  undoButton.setAttribute('aria-label', '撤回');
  title.after(undoButton);
  const revertButton = button('恢复原文', async () => {
    if (description === originalDescription) return;
    if (!await ask('恢复到载入时或最近一次保存的正文？此操作可撤回。')) return;
    commit(originalDescription, {
      nextLocks: [],
      message: '已恢复原文，可撤回。'
    });
  });
  const count = node('small', 'pcm-persona-count');
  editorActions.append(count, revertButton);
  const lockList = node('div', 'pcm-persona-locks');
  const lockDetails = node('details', 'pcm-persona-lock-details'), lockSummary = node('summary');
  lockDetails.append(lockSummary, lockList);
  draftColumn.append(node('h3', '', '人设主稿'), sourceBar, editorWrap, editorActions, lockDetails);
  const referenceSelect = node('select');
  referenceSelect.setAttribute('aria-label', '参考人设');
  referenceSelect.addEventListener('change', selectReference);
  const reference = node('textarea', 'pcm-persona-editor');
  reference.setAttribute('aria-label', '参考人设正文');
  reference.spellcheck = false;
  reference.placeholder = '选择另一份人设，或在这里粘贴想借用的文字。';
  const referenceWrap = node('div', 'pcm-persona-editwrap'), referenceBackdrop = node('pre', 'pcm-persona-backdrop');
  referenceBackdrop.setAttribute('aria-hidden', 'true');
  referenceWrap.append(referenceBackdrop, reference);
  reference.addEventListener('input', () => {
    if (referenceText === reference.value) return;
    remember(reference);
    referenceText = reference.value;
    referenceId = '';
    paintReferenceIdentity();
    referenceChange();
    scheduleCompare();
  });
  const referenceMode = node('select');
  referenceMode.setAttribute('aria-label', 'AI 参考方式');
  referenceMode.append(new Option('只参考人设写法，不参考人设实际内容', 'style'), new Option('参考人设的写法与实际内容，根据底稿、角色卡适配', 'facts'));
  referenceMode.addEventListener('change', referenceChange);
  const referenceHeading = node('div', 'pcm-persona-column-head');
  const compareToggle = button('查看差异', () => {
    compareToggle.setAttribute('aria-pressed', String(compareToggle.getAttribute('aria-pressed') !== 'true'));
    paintCompare();
  }, 'pcm-persona-diff-button');
  compareToggle.setAttribute('aria-pressed', 'false');
  referenceHeading.append(node('h3', '', '参考与借用'), compareToggle);
  const compareOptions = node('div', 'pcm-persona-compare-options');
  compareOptions.hidden = true;
  const compareTarget = node('select');
  compareTarget.setAttribute('aria-label', '对比对象');
  compareTarget.append(new Option('参考正文 ↔ 当前草稿', 'reference'), new Option('原始正文 ↔ 当前草稿', 'original'));
  compareTarget.addEventListener('change', () => { chosenCompareTarget = true; paintCompare(); });
  const compareHint = node('small', 'pcm-persona-hint');
  compareOptions.append(compareTarget, compareHint);
  const referenceBar = node('div', 'pcm-persona-sourcebar');
  const referenceRefresh = button('刷新列表', () => refreshPersonas({ refreshReference: true }));
  referenceBar.append(field('参考人设', referenceSelect), referenceRefresh);
  referenceColumn.append(referenceHeading, referenceBar, referenceWrap, compareOptions);
  columns.append(draftColumn, referenceColumn);
  for (const [area, backdrop] of [ [ editor, editorBackdrop ], [ reference, referenceBackdrop ] ]) {
    area.addEventListener('scroll', () => syncCompareScroll(area, backdrop));
  }
  for (const area of [editor, reference]) {
    area.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z'
        && !event.isComposing && !composingAreas.has(area)) {
        event.preventDefault();
        undoEdit();
      }
    });
    area.addEventListener('beforeinput', event => {
      if (event.inputType === 'historyUndo') {
        event.preventDefault();
        undoEdit();
      }
    });
    area.addEventListener('compositionstart', () => {
      composingAreas.add(area);
      paintControls();
      paintLockOverlay();
      scheduleCompare();
    });
    area.addEventListener('compositionend', () => {
      composingAreas.delete(area);
      compositionHistory.delete(area);
      paintControls();
      paintLockOverlay();
      scheduleCompare();
    });
  }
  const compareObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(paintCompare) : null;
  compareObserver?.observe(editor);
  compareObserver?.observe(reference);
  window.addEventListener('resize', paintCompare, { signal: rootAbort.signal });
  const ai = node('details', 'pcm-persona-ai');
  ai.open = true;
  ai.append(node('summary', '', 'AI生成'));
  const materialPicker = createPersonaMaterialPicker({
    host, root: element, node, button, field, onChange: materialChange, onStateChange: paintControls
  });
  const useReference = node('input');
  useReference.type = 'checkbox';
  const referenceModeField = field('AI如何参考', referenceMode);
  referenceModeField.hidden = true;
  useReference.addEventListener('change', () => {
    referenceModeField.hidden = !useReference.checked;
    materialChange();
  });
  materialPicker.element.insertBefore(referenceModeField, materialPicker.element.children[1]);
  const referenceCheck = field('读取参考人设', useReference);
  referenceCheck.classList.add('pcm-persona-material-check');
  materialPicker.element.insertBefore(referenceCheck, referenceModeField);
  const apiRow = node('div', 'pcm-persona-api');
  const apiProfile = node('select');
  let expectedSource, localModels = false;
  apiProfile.setAttribute('aria-label', 'API 方案');
  apiProfile.addEventListener('change', () => void refreshConnection());
  const refreshProfilesButton = button('刷新方案', refreshProfiles);
  function selectedConnection() {
    const option = apiProfile.selectedOptions[0];
    return {profileId: option.value, profileVersion: option.dataset.version, expectedSource};
  }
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
    if (!connectionReady || fetchingModels) return;
    const turn = ++modelRevision;
    fetchingModels = true;
    paintControls();
    modelSelect.hidden = true;
    connectionHint.textContent = '正在拉取模型…';
    try {
      const models = await host.request('ai-stitch-models', {
        ...selectedConnection(),
        overrides: overrides()
      });
      if (disposed || turn !== modelRevision) return;
      modelSelect.replaceChildren(new Option('选择模型', ''), ...models.map(id => new Option(id, id)));
      modelSelect.value = modelInput.value;
      modelSelect.hidden = !models.length;
      connectionHint.textContent = models.length ? (localModels ? '酒馆列表有 ' : '已拉取 ') + models.length + ' 个模型，可直接下拉选择。' : '没有返回模型，请手动填写。';
    } catch (error) {
      if (!disposed && turn === modelRevision) connectionHint.textContent = '拉取失败：' + error.message;
    } finally {
      if (!disposed && turn === modelRevision) {
        fetchingModels = false;
        paintControls();
      }
    }
  });
  const profileRow = node('div', 'pcm-persona-api-profile');
  profileRow.append(field('API 方案', apiProfile), refreshProfilesButton);
  apiRow.append(profileRow, field('本次模型', modelInput), fetchModels, modelSelect);
  const connectionHint = node('small', 'pcm-persona-hint');
  const connectionSettings = node('details', 'pcm-persona-connection');
  connectionSettings.append(node('summary', '', 'API 设置'), apiRow, connectionHint);
  connectionSettings.addEventListener('toggle', paintControls);
  const urlInput = node('input');
  urlInput.setAttribute('aria-label', '本次 API 地址');
  urlInput.placeholder = '留空沿用连接';
  const keyInput = node('input');
  let manualKeyHint = '';
  keyInput.type = 'password';
  keyInput.autocomplete = 'new-password';
  keyInput.setAttribute('aria-label', '本次 API 密钥');
  keyInput.placeholder = '留空沿用连接';
  for (const area of [ urlInput, keyInput ]) area.addEventListener('input', () => {
    modelRevision++;
    fetchingModels = false;
    modelSelect.hidden = true;
    if (manualKeyHint) connectionHint.textContent = keyInput.value ? '本次使用手填密钥，原方案和聊天连接保持不变。' : manualKeyHint;
    paintControls();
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
  const addressField = field('本次 API 地址', urlInput);
  connectionFields.append(addressField, field('本次密钥', keyInput), field('等待时间（分钟）', timeoutInput), field('输出上限（tokens）', outputInput));
  connectionSettings.append(connectionFields);
  function overrides() {
    if (urlInput.readOnly) return {};
    return {
      ...urlInput.value.trim() ? {
        url: urlInput.value.trim()
      } : {},
      ...keyInput.value ? {
        key: keyInput.value
      } : {}
    };
  }
  function clearConnection() {
    expectedSource = undefined;
    manualKeyHint = '';
    localModels = false;
    connectionReady = false;
    connectionNeedsAttention = false;
    fetchingModels = false;
    modelRevision++;
    modelSelect.hidden = true;
    modelSelect.replaceChildren();
    urlInput.value = '';
    keyInput.value = '';
    urlInput.readOnly = keyInput.readOnly = false;
    addressField.firstChild.textContent = '本次 API 地址';
    urlInput.setAttribute('aria-label', '本次 API 地址');
    fetchModels.textContent = '拉取模型';
    modelInput.value = '';
    urlInput.placeholder = keyInput.placeholder = '留空沿用连接';
    paintControls();
  }
  async function refreshConnection() {
    const turn = ++connectionRevision;
    clearConnection();
    connectionHint.textContent = '正在读取连接…';
    try {
      const info = await host.request('ai-stitch-connection', selectedConnection());
      if (disposed || turn !== connectionRevision) return;
      expectedSource = info.source;
      localModels = info.localModels;
      modelInput.value = info.model || '';
      if (info.sourceLabel) {
        urlInput.readOnly = keyInput.readOnly = true;
        addressField.firstChild.textContent = '聊天补全来源';
        urlInput.setAttribute('aria-label', '聊天补全来源');
        urlInput.value = info.sourceLabel;
        keyInput.placeholder = info.maskedSecret || '匿名连接';
        if (info.localModels) fetchModels.textContent = '酒馆模型';
      } else {
        urlInput.placeholder = info.url || '留空沿用连接';
        manualKeyHint = info.keyHint || '';
        keyInput.placeholder = manualKeyHint ? '请填写本次密钥' : info.maskedSecret || '留空沿用连接';
      }
      connectionReady = true;
      connectionHint.textContent = manualKeyHint || (info.sourceLabel ? '本次使用 ' + info.sourceLabel + '，不会切换聊天连接。'
        : info.url ? '本次使用 ' + info.url : '将使用所选连接生成。');
    } catch (error) {
      if (!disposed && turn === connectionRevision) {
        connectionNeedsAttention = true;
        connectionHint.textContent = '连接读取失败：' + error.message;
      }
    } finally {
      if (!disposed && turn === connectionRevision) paintControls();
    }
  }
  async function refreshProfiles() {
    if (refreshingProfiles) return;
    const previousId = apiProfile.value;
    refreshingProfiles = true;
    connectionRevision++;
    clearConnection();
    connectionHint.textContent = '正在读取 API 管理中的方案…';
    try {
      const {profiles, folders} = await host.request('persona-api-profiles');
      if (disposed) return;
      const remaining = new Map(profiles.map(profile => [profile.id, profile]));
      const options = document.createDocumentFragment();
      options.append(new Option('酒馆当前连接', ''));
      const appendGroup = (name, ids) => {
        const group = document.createElement('optgroup');
        group.label = name;
        for (const id of ids) {
          const profile = remaining.get(id);
          if (!profile) continue;
          const option = new Option(profile.name, id);
          option.dataset.version = profile.version;
          group.append(option);
          remaining.delete(id);
        }
        if (group.childElementCount) options.append(group);
      };
      for (const folder of folders) appendGroup(folder.name, folder.items);
      appendGroup('API 管理 · 未分组', remaining.keys());
      apiProfile.replaceChildren(options);
      apiProfile.value = previousId;
      if (apiProfile.selectedIndex < 0) {
        const missing = new Option('原方案已删除，请重新选择', previousId);
        missing.disabled = true;
        apiProfile.prepend(missing);
        missing.selected = true;
        connectionNeedsAttention = true;
        connectionHint.textContent = '原方案已从 API 管理中删除，请选择其他方案。';
        return;
      }
      void refreshConnection();
    } catch (error) {
      if (!disposed) {
        connectionNeedsAttention = true;
        connectionHint.textContent = '读取 API 方案失败，请点「刷新方案」重试。' + error.message;
      }
    } finally {
      refreshingProfiles = false;
      if (!disposed) paintControls();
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
  const promptActions = node('details', 'pcm-persona-prompt-templates');
  promptActions.append(node('summary', '', '常用要求'));
  for (const [text, value] of [ [ '补充细节', '保留已有事实，补充能用于互动的性格细节与说话习惯，避免空泛标签。' ], [ '精简整理', '保留身份、经历和重要关系，合并重复描述，精简表述。' ], [ '调整语气', '保留已有设定，调整文字表达，让人设更自然、更便于角色扮演。' ] ]) promptActions.append(button(text, () => {
    instruction.value = value;
    inputChange();
    instruction.focus();
  }));
  const generateButton = button('生成', generate, 'pcm-primary'), cancelButton = button('取消生成', () => cancelGeneration());
  const generateActions = node('div', 'pcm-persona-actions');
  const chooseApiButton = button('检查 API 方案', () => {
    connectionSettings.open = true;
    (apiProfile.disabled ? refreshProfilesButton : apiProfile).focus();
  });
  generateActions.append(promptActions, chooseApiButton, generateButton, cancelButton);
  const aiLayout = node('div', 'pcm-persona-ai-layout');
  const aiSettings = node('div', 'pcm-persona-ai-settings');
  const aiResults = node('div', 'pcm-persona-ai-results');
  const scopeSettings = node('details');
  scopeSettings.append(node('summary', '', '微调范围'), scope);
  aiSettings.append(materialPicker.element, connectionSettings, scopeSettings);
  aiResults.append(field('要求', instruction), generateActions);
  aiLayout.append(aiSettings, aiResults);
  ai.append(aiLayout);
  const candidatePanel = node('section', 'pcm-persona-candidate');
  candidatePanel.setAttribute('aria-label', 'AI 人设候选');
  const candidateTabs = node('div', 'pcm-persona-candidate-tabs');
  candidateTabs.setAttribute('role', 'group');
  candidateTabs.setAttribute('aria-label', '候选方案');
  const emptySchemeTitle = node('h3', '', '方案');
  candidatePanel.append(emptySchemeTitle, candidateTabs);
  const candidateState = node('p', 'pcm-persona-hint');
  const candidateNote = node('p', 'pcm-persona-hint');
  const candidateArea = node('textarea', 'pcm-persona-editor');
  candidateArea.readOnly = true;
  candidateArea.placeholder = '生成的方案会显示在这里。';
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
  const discardButton = button('放弃全部方案', () => {
    clearCandidates();
    paintCandidate();
    paintControls();
    announce('已放弃候选，草稿保留。');
  });
  candidateActions.append(acceptButton, continueButton, rerollButton, discardButton);
  candidatePanel.append(candidateState, candidateNote, candidateArea, candidateChanges, candidateActions);
  const footer = node('footer', 'pcm-persona-footer');
  const saveButton = button('保存到原人设', () => save('update'), 'pcm-primary'), copyButton = button('另存为新人设', () => save('copy'));
  footer.append(status, saveButton, copyButton);
  aiResults.append(candidatePanel);
  body.append(columns, ai);
  const mobileNav = node('nav', 'pcm-persona-section-nav');
  mobileNav.setAttribute('aria-label', '工作台区段');
  for (const [label, section] of [['人设主稿',draftColumn],['参考人设',referenceColumn],['AI生成',ai]]) {
    mobileNav.append(button(label, () => section.scrollIntoView({block:'start'})));
  }
  element.append(header, mobileNav, body, footer);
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
  paintLocks();
  paintCandidate();
  paintControls();
  void refreshPersonas({
    initial: true
  });
  void refreshProfiles();
  return {
    element: element,
    requestClose: requestClose,
    hasDirty: dirty,
    refresh: refreshPersonas,
    destroy() {
      if (disposed) return;
      disposed = true;
      materialPicker.destroy();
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
