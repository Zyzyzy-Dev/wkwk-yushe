// 预设更新编辑器 · 导入时将旧 entryGrouping 转为柏宝箱共享分组格式，不改动正文、开关或顺序。
import { findPromptOrderEntry, validatePreset } from './core.js';

export function prepareEditorPreset(preset) {
  return withImportedPromptGroups(validatePreset(preset));
}

const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const identifier = value => typeof value === 'string' && value.length > 0 ? value : null;
const groupIdentifier = value => identifier(value) || (typeof value === 'number' && Number.isFinite(value) ? String(value) : null);

function groupingEntries(value) {
  if (Array.isArray(value)) return value;
  if (!isRecord(value)) return [];
  for (const key of ['groups', 'entries', 'entryGroups', 'items']) {
    if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

// 柏宝箱在标准分组全部解除时会尝试重读旧记录。用户明确解除分组时也移除对应的旧记录。
export function removeLegacyPromptGroup(preset, groupId) {
  const raw = preset.extensions.entryGrouping;
  const entries = groupingEntries(raw);
  if (!entries.length) return;
  const sourceIds = new Map();
  readLegacyGroups(preset, entries, sourceIds);
  if (![...sourceIds.values()].includes(groupId)) return;
  const remaining = [];
  for (const [index, entry] of entries.entries()) {
    const id = sourceIds.get(index);
    if (id === groupId) continue;
    // 删除前面的记录后，其他无 ID／重 ID 组仍沿用导入时分配的标识。
    remaining.push(id && groupIdentifier(entry.id) !== id ? { ...entry, id } : entry);
  }
  if (Array.isArray(raw)) preset.extensions.entryGrouping = remaining;
  else {
    const key = Object.keys(raw).find(key => raw[key] === entries);
    preset.extensions.entryGrouping = { ...raw, [key]: remaining };
  }
}

// 标准记录存在（包括明确清空）即为编辑后的权威数据，旧格式不能让已删分组复活。
export function withImportedPromptGroups(preset) {
  if (!isRecord(preset) || !Array.isArray(preset.prompts) || !isRecord(preset.extensions)) return preset;
  const extensions = preset.extensions;
  const toolkit = extensions.baibaiToolkit;
  if (isRecord(toolkit?.presetPromptGroups)) return preset;
  if (toolkit != null && !isRecord(toolkit)) return preset;
  const entries = groupingEntries(extensions.entryGrouping);
  if (!entries.length) return preset;
  const state = readLegacyGroups(preset, entries);
  return state ? {
    ...preset,
    extensions: { ...extensions, baibaiToolkit: { ...toolkit, presetPromptGroups: state } },
  } : preset;
}

function readLegacyGroups(preset, entries, sourceIds) {
  const prompts = preset.prompts.filter(prompt => isRecord(prompt) && identifier(prompt.identifier));
  const promptIds = new Set(prompts.map(prompt => prompt.identifier));
  // findPromptOrderEntry 在缺少 prompt_order 时会补数组，因此只给它一次性包装对象。
  const order = findPromptOrderEntry({ prompts, prompt_order: preset.prompt_order })?.order || [];
  const orderedIds = [...new Set(order.map(item => identifier(typeof item === 'string' ? item : item?.identifier))
    .filter(id => id && promptIds.has(id)))];
  if (!orderedIds.length) return null;

  const positions = new Map(orderedIds.map((id, index) => [id, index]));
  const reserved = new Set(entries.filter(isRecord).map(entry => groupIdentifier(entry.id)).filter(Boolean));
  const usedGroupIds = new Set();
  const assigned = new Map();
  const groups = [];
  for (const [sourceIndex, entry] of entries.entries()) {
    if (!isRecord(entry)) continue;
    let members;
    if (Array.isArray(entry.memberIdentifiers)) {
      // 显式空列表或失效成员也不回退到旧范围，以免误收两端之间的其他条目。
      members = entry.memberIdentifiers.filter(id => identifier(id) && positions.has(id));
    } else {
      const start = positions.get(identifier(entry.startIdentifier));
      const end = positions.get(identifier(entry.endIdentifier));
      if (start == null || end == null) continue;
      const exclusive = typeof entry.mode === 'string' && entry.mode.toLowerCase() === 'exclusive';
      const from = Math.min(start, end) + (exclusive ? 1 : 0);
      const to = Math.max(start, end) - (exclusive ? 1 : 0);
      members = from <= to ? orderedIds.slice(from, to + 1) : [];
    }
    members = [...new Set(members)].filter(id => !assigned.has(id));
    if (!members.length) continue;
    let id = groupIdentifier(entry.id);
    if (!id || id === '__ungrouped' || usedGroupIds.has(id)) {
      const base = `entry-group-${sourceIndex + 1}`;
      id = base;
      for (let suffix = 2; reserved.has(id) || usedGroupIds.has(id); suffix += 1) id = `${base}-${suffix}`;
    }
    usedGroupIds.add(id);
    sourceIds?.set(sourceIndex, id);
    const name = typeof entry.name === 'string' || typeof entry.name === 'number' ? String(entry.name) : '';
    groups.push({ id, name: name || '未命名分组', order: groups.length, collapsed: true, enabled: true });
    for (const member of members) assigned.set(member, { groupId: id });
  }
  if (!groups.length) return null;

  // fromEntries 正确保留 __proto__ 等合法条目 ID，不调用普通对象的原型 setter。
  const metadata = Object.fromEntries(orderedIds.filter(id => assigned.has(id)).map(id => [id, assigned.get(id)]));
  return { groups, prompts: metadata };
}
