// 预设编辑偏好：仅接受布尔开关，导入折叠只初始化编辑器视图，不写入预设元数据。
export const EDITOR_PREFERENCES_KEY = 'preset_compare_editor_preferences';
export const EDITOR_DEFAULTS = Object.freeze({defaultSingleColumn:false, rememberLastLayout:false, collapseGroups:false, quickReply:false, floating:false, creatorMode:false, showEntryTokens:false, overwriteSameIdOnDrop:true});

export function normalizeEditorPreferences(value, patch) {
  const preferences = Object.fromEntries(Object.entries(EDITOR_DEFAULTS).map(([key, fallback]) =>
    [key, typeof patch?.[key] === 'boolean' ? patch[key] : typeof value?.[key] === 'boolean' ? value[key] : fallback]));
  if (preferences.rememberLastLayout) preferences.defaultSingleColumn = false;
  return preferences;
}

// 兼容已有的单栏偏好，三个选项始终作为一次设置变更提交。
export function editorLayoutChoice(preferences) {
  return preferences.rememberLastLayout ? 'remember' : preferences.defaultSingleColumn ? 'single' : 'dual';
}

export function editorLayoutPatch(choice) {
  return {defaultSingleColumn:choice === 'single', rememberLastLayout:choice === 'remember'};
}

// 快捷入口始终恢复手选布局，首页可选择共用同一记录。没有记录时使用双栏。
export function initialEditorSide({fromShortcut, preferredSingleSide, defaultSingleColumn, rememberLastLayout}, state) {
  if (fromShortcut || rememberLastLayout) return preferredSingleSide === 'old' || preferredSingleSide === 'new' ? preferredSingleSide : null;
  if (!defaultSingleColumn) return null;
  return state.new && !state.old ? 'new' : 'old';
}

export function initializeImportedGroups(collapsed, side, preset, enabled) {
  const prefix = `g:${side}:`;
  for (const key of Object.keys(collapsed)) if (key.startsWith(prefix)) delete collapsed[key];
  const groups=preset?.extensions?.baibaiToolkit?.presetPromptGroups?.groups;
  for (const group of Array.isArray(groups) ? groups : []) {
    if (group?.id != null) collapsed[prefix + group.id] = !!enabled;
  }
}
