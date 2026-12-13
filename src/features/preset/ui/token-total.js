// 预设静态总量：同一消息只请求一次，重复使用它的不同条目各计一次。
import {findPromptOrderEntry} from '../core.js';
import {indexPromptOrder, indexedPromptEnabled, indexedPromptInjected} from './list-order-index.js';

const dynamic = new Set(['chatHistory','worldInfoBefore','worldInfoAfter','charDescription',
  'charPersonality','scenario','personaDescription','dialogueExamples']);

export function tokenMessage(prompt, draft) {
  const text = draft?.content ?? prompt.content;
  const content = typeof prompt.content === 'string' && text !== prompt.content &&
    text === prompt.content.replace(/\r\n?/g,'\n') ? prompt.content : text;
  if (prompt.marker || typeof content !== 'string' || !content) return null;
  const role = draft?.role ?? prompt.role;
  return {role: typeof role === 'string' && role || 'system', content};
}

export const messageKey = message => JSON.stringify([message.role, message.content]);

export function collectTokenParts(preset, drafts) {
  const order = findPromptOrderEntry({prompts:preset.prompts, prompt_order:preset.prompt_order});
  const index = indexPromptOrder(order?.order);
  const meta = preset.extensions?.baibaiToolkit?.presetPromptGroups;
  const off = new Set((Array.isArray(meta?.groups) ? meta.groups : [])
    .filter(g => g?.enabled === false).map(g => String(g.id)));
  const parts = new Map();
  for (const prompt of preset.prompts) {
    const id = prompt.identifier;
    if (dynamic.has(id) || !indexedPromptInjected(index,prompt) || !indexedPromptEnabled(index,prompt)) continue;
    const group = meta?.prompts?.[id]?.groupId;
    if (group != null && off.has(String(group))) continue;
    const message = tokenMessage(prompt, drafts?.get(prompt));
    if (!message) continue;
    const key = messageKey(message), part = parts.get(key);
    if (part) part.copies++;
    else parts.set(key,{key, message, copies:1});
  }
  return parts;
}

// 仅保留当前两栏用到的结果。即使超出行缓存上限，过滤、折叠或编辑一条也无需全量重算。
export function createTotalJob(label, parts, previous, cache) {
  let missing = parts.size, sum = 0, failed = false;
  const iterator = parts.values();
  function paint() {
    const text = '总 Token ' + (failed ? '—' : missing ? '…' : sum.toLocaleString('en-US'));
    if (label.textContent !== text) label.textContent = text;
    const hint = failed ? '部分条目统计失败，无法计算总量' : '已启用且已注入的预设条目总量，含草稿，不含动态上下文';
    label.title = hint + (label.hasAttribute('data-dirty') ? ' · 有未导出修改' : '');
  }
  function accept(key, count) {
    const part = parts.get(key);
    if (!part || part.count !== undefined) return;
    part.count = count;
    if (!Number.isSafeInteger(count) || count < 0) failed = true;
    else sum += count * part.copies;
    missing--;
    if (!missing || failed) paint();
  }
  for (const {key} of parts.values()) {
    const count = previous?.get(key)?.count ?? cache.get(key);
    if (count != null) accept(key, count);
  }
  paint();
  return {parts, accept, next(pending) {
    if (failed || !missing) return;
    for (let step = iterator.next(); !step.done; step = iterator.next()) {
      const part = step.value;
      if (part.count === undefined && !pending.has(part.key)) return part;
    }
  }};
}
