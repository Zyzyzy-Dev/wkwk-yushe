// 预设编辑器的静态用量。正文、可见行和后台总量共享限流与缓存，回包只更新数字。
import {collectTokenParts,createTotalJob,messageKey,tokenMessage} from './token-total.js';
const LIMIT = 3, CACHE_SIZE = 256, INPUT_DELAY = 320;

export function createEntryTokens(request, Observer = globalThis.IntersectionObserver) {
  const bindings = new WeakMap(), displayed = new WeakMap(), waiting = new Set(), pending = new Map(), cache = new Map();
  const totals = new Map();
  let closed = false;
  const observer = Observer && new Observer(entries => {
    for (const {target, isIntersecting} of entries) {
      const item = bindings.get(target);
      if (!item) continue;
      if (!target.isConnected) { detach(target); continue; }
      if (isIntersecting) enqueue(item);
      else waiting.delete(item);
    }
  });

  function detach(cell) {
    const old = bindings.get(cell);
    if (!old) return;
    clearTimeout(old.timer);
    waiting.delete(old);
    bindings.delete(cell);
    observer?.unobserve(cell);
  }

  function display(item, count) {
    if (closed || bindings.get(item.cell) !== item) return;
    const {cell, detail} = item;
    detach(cell);
    const valid = Number.isSafeInteger(count) && count >= 0;
    if (valid) displayed.set(cell, {message:item.message, draft:item.draft});
    const prefix = detail && item.draft ? '草稿 ' : '';
    cell.textContent = valid ? prefix + (detail ? '约 ' + count + ' tokens' : String(count)) : '—';
    cell.title = valid ? (item.draft ? '未提交草稿，' : '') + '静态估算约 ' + count + ' tokens，按角色和正文统计，未展开宏' : '酒馆分词器暂不可用';
    cell.setAttribute('aria-label', cell.title);
  }

  function enqueue(item) {
    if (closed || bindings.get(item.cell) !== item) return;
    item.key = messageKey(item.message);
    if (cache.has(item.key)) return display(item, cache.get(item.key));
    for (const total of totals.values()) {
      const count = total.parts?.get(item.key)?.count;
      if (Number.isSafeInteger(count)) return display(item, count);
    }
    const group = pending.get(item.key);
    if (group) { group.add(item); return; }
    waiting.add(item);
    drain();
  }

  function drain() {
    while (!closed && waiting.size && pending.size < LIMIT) {
      // 云酒馆的列表可能仍在排队，先更新正在编辑的正文。
      const item = Array.from(waiting).find(entry => entry.detail) || waiting.values().next().value;
      waiting.delete(item);
      if (!item.cell.isConnected || bindings.get(item.cell) !== item) continue;
      if (cache.has(item.key)) { display(item, cache.get(item.key)); continue; }
      const group = new Set([item]);
      pending.set(item.key, group);
      for (const other of waiting) {
        if (other.key === item.key) { group.add(other); waiting.delete(other); }
      }
      void run(item, group);
    }
    // 留一个名额给新进入视口的行及正在编辑的正文。两个预设轮流取下一项。
    while (!closed && pending.size < LIMIT - 1) {
      let next;
      for (const [label, total] of totals) {
        next = total.job?.next(pending);
        if (!next) continue;
        totals.delete(label);
        totals.set(label,total);
        break;
      }
      if (!next) break;
      const group = new Set();
      pending.set(next.key,group);
      void run(next,group);
    }
  }

  async function run(item, group) {
    let count = null;
    try { count = await request(item.message); } catch { /* 统计失败不打断编辑。 */ }
    if (closed) return;
    pending.delete(item.key);
    if (Number.isSafeInteger(count) && count >= 0) {
      if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value);
      cache.set(item.key, count);
    }
    for (const target of group) display(target, count);
    for (const total of totals.values()) total.job?.accept(item.key, count);
    drain();
  }

  function summarize(label, preset, drafts, editing = false) {
    if (closed || !label) return;
    const previous = totals.get(label);
    clearTimeout(previous?.timer);
    if (!preset) { totals.delete(label); return; }
    const total = {parts:previous?.parts};
    totals.set(label,total);
    const start = () => {
      if (closed || totals.get(label) !== total) return;
      const parts = collectTokenParts(preset,drafts);
      total.job = createTotalJob(label,parts,total.parts,cache);
      total.parts = parts;
      drain();
    };
    if (editing) {
      label.textContent = '总 Token …';
      total.timer = setTimeout(start, INPUT_DELAY);
    } else start();
  }

  function bind(cell, prompt, draft, editing = false) {
    if (closed || !cell) return;
    detach(cell);
    const detail = cell.classList.contains('pcm-detail-tokens');
    const message = tokenMessage(prompt, draft);
    const previous = displayed.get(cell);
    displayed.delete(cell);
    if (!message) {
      cell.textContent = '—';
      cell.title = prompt.marker ? '动态注入条目，无法静态统计' : '没有可统计的正文';
      cell.setAttribute('aria-label', cell.title);
      return;
    }
    const changed = message.content !== prompt.content || message.role !== (prompt.role || 'system');
    if (previous && previous.message.content === message.content && previous.message.role === message.role && previous.draft === changed) {
      displayed.set(cell, previous);
      return;
    }
    const item = {cell, detail, draft: changed, message};
    bindings.set(cell, item);
    cell.textContent = '…';
    cell.title = '等待统计 Token 数';
    cell.setAttribute('aria-label', cell.title);
    const watch = () => {
      if (closed || bindings.get(cell) !== item) return;
      if (observer) observer.observe(cell);
      else queueMicrotask(() => { if (cell.isConnected && cell.getClientRects().length) enqueue(item); });
    };
    if (editing) item.timer = setTimeout(watch, INPUT_DELAY);
    else watch();
  }

  return {bind, summarize, dispose() {
    closed = true;
    observer?.disconnect();
    for (const total of totals.values()) clearTimeout(total.timer);
    totals.clear();
    waiting.clear();
    pending.clear();
    cache.clear();
  }};
}
