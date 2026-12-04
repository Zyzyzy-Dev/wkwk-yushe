// 原生分组的轻量条目索引：只取名称与开关，避免每次刷新逐条扫描整份预设。
export function readNativePresetEntries(manager, order) {
    const prompts = manager.serviceSettings?.prompts;
    let byId;
    if (Array.isArray(prompts)) {
        byId = new Map();
        // 与原生 getPromptById 的 find 语义一致：重复 ID 使用首个条目。
        for (const prompt of prompts) if (prompt && !byId.has(prompt.identifier)) byId.set(prompt.identifier, prompt);
    }
    return order.map(entry => {
        const prompt = byId ? byId.get(entry.identifier) : manager.getPromptById(entry.identifier);
        return { id: String(entry.identifier), name: prompt?.name || entry.identifier, enabled: entry.enabled };
    });
}
