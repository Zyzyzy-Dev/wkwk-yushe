// 酒馆助手「预设条目更多按钮」给副本分配新 ID。只在明确的复制点击之后核对这一次插入。
import { memberGroup, UNGROUPED } from '../features/preset/native-groups.js';

export function capturePromptCopy(id, state, order, prompts) {
    if (!id || !Array.isArray(state?.groups) || !Array.isArray(order) || !Array.isArray(prompts)) return null;
    if (!state.prompts || !Object.hasOwn(state.prompts, id)) return null;
    const groupId = memberGroup(state, 'preset', id);
    if (groupId === UNGROUPED) return null;
    const ids = order.map(item => item?.identifier);
    const index = ids.indexOf(id);
    const known = new Set(prompts.map(item => item?.identifier));
    if (index < 0 || !known.has(id) || known.size !== prompts.length || new Set(ids).size !== ids.length) return null;
    return { id, index, groupId, ids, known };
}

export function copiedPromptId(copy, state, order, prompts) {
    if (!copy || !Array.isArray(state?.groups) || !Array.isArray(prompts) || !Array.isArray(order)) return null;
    const { id, ids, index, groupId, known } = copy;
    if (order.length !== ids.length + 1 || memberGroup(state, 'preset', id) !== groupId) return null;
    const next = order[index + 1]?.identifier;
    if (typeof next !== 'string' || !next || known.has(next) || ids.includes(next) || Object.hasOwn(state.prompts, next)) return null;
    // 不接管排序、批量插入、已有的未使用条目或其他工具已明确分组的条目。
    if (!ids.every((old, i) => order[i > index ? i + 1 : i]?.identifier === old)) return null;
    const source = prompts.find(item => item?.identifier === id);
    const target = prompts.find(item => item?.identifier === next);
    if (!source || !target || source.name !== target.name || source.content !== target.content || source.role !== target.role) return null;
    return next;
}
