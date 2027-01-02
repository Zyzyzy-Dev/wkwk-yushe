// 预设更新编辑器 · 酒馆宿主桥：与 host/ 下原生列表适配共同封装主 document/API。
import {EDITOR_PREFERENCES_KEY,normalizeEditorPreferences} from '../features/preset/editor-preferences.js';
import { installNativeGroups } from './native-groups.js';
import { installPluginWindow } from './plugin-window.js';
import { handleAiStitch } from './ai-stitch.js';
import { handlePersonaRequest } from './persona-workbench.js';
import { exportPresetFile } from './preset-export.js';
import {presetCreateIO, saveImportedPreset} from './preset-create.js';
import {refreshSavedTtPreset, refreshWrappedRows} from './tt-preset-refresh.js';
import {presetSummaries,readCatalogPreset} from './preset-catalog.js';
import {downloadJsonFile} from './json-download.js';
import {buildSnapshotShare, readSnapshotShare, makeImportedSnapshots, MAX_SNAPSHOT_SHARE_COUNT} from '../features/snapshot/snapshot-share.js';
import {previewSnapshotShare, shareBookIndex, shareBookChecks, assertNoShareConflicts, assertSharedSwitches, sharePresetIndexes, sharePresetChecks} from './snapshot-share-checks.js';
import {snapshotPresetNames, saveRetargetedSnapshots, watchSnapshotPresetRenames} from './snapshot-preset-rename.js';
import {withPresetHelperBinding} from './preset-helper-binding.js';
import { readSnapshotReasoning, snapshotReasoningEnvironment } from './snapshot-reasoning.js';
import { manageReasoningTemplate } from './reasoning-templates.js';
import { captureSnapshotReasoning, normalizeSnapshotReasoning, sameSnapshotReasoning } from '../features/snapshot/snapshot-reasoning.js';
import { readHostDiagnostics } from '../shared/diagnostics.js';
import { clone } from '../shared/clone.js';
import { API_BINDINGS_KEY, bindApiSnapshot, isApiProfileActive } from '../features/api/api-bindings.js';
// 扩展菜单入口、外层 dialog/iframe 外壳、preset-manager/openai 动态读取与保存、
// PRESET_CHANGED 订阅转发、主题变量与 TauriTavern IME 高度转发。
import { applyPresetToMemory, shouldRefreshActivePreset } from '../features/preset/core.js';
import { captureSnapshot, normalizeSnapshotName, planSnapshotRestore, resolveSnapshotBinding, snapshotOrder, validateSnapshot, snapshotPresetEditor, snapshotScope, selectSnapshotScope } from '../features/snapshot/snapshot.js';
import { captureWorldEntries, restoreWorldEntries, captureRegexSwitches, restoreRegexSwitches, capturePresetRegex, normalizePresetRegex, restorePresetRegex, validateSnapshotResources, normalizeSnapshotResources, regexEditor } from '../features/snapshot/snapshot-resources.js';
import { createIdentifier } from '../features/preset/core.js';
import {validateLibraryFolders,moveLibraryItems,removeLibraryFolder,libraryFingerprint} from '../shared/library-folders.js';
import { normalizeWorkbenchBook } from '../features/worldbook/worldbook-workbench.js';
import { createWorkbenchSaveIO } from './worldbook-persistence.js';
import { sourceConfig, secretScope } from '../features/api/api-sources.js';
import { readSourceConnection, assertSourceMatch, assertSourceAvailable, sourceStatusBody, syncSourceForm, notifySource, refreshSourceFlags, chatModels } from './api-source-switch.js';
import { API_STORE_KEY, API_ADDITIONAL_FIELDS, normalizeApiAdditional, normalizeApiProfile, planApiSwitch, readNativeApiProfiles, maskApiSecret } from '../features/api/api-manager.js';

// Track native worldbook writes from module startup, not only after a workbench window opens.
// Other URLs, the fetch receiver/arguments, and the exact returned Promise are left untouched.
const workbenchWorldWrites = installWorkbenchWorldWriteGuard();

function installWorkbenchWorldWriteGuard() {
  const original = globalThis.fetch;
  const state = {pending: new Set(), uncertain: false, fetch: null, accepted: null, version: 0};
  const probes = new WeakMap();
  function guardedFetch(...args) {
    const probe = args[0] && typeof args[0] === 'object' && probes.get(args[0]);
    if (probe) {probe.seen = true; return Promise.resolve(new Response('{}'));}
    let tracked = false;
    try {
      const input = args[0], url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
      tracked = url.origin === location.origin && url.pathname === '/api/worldinfo/edit';
    } catch { /* Native fetch owns input validation and its original error behavior. */ }
    if (!tracked) return Reflect.apply(original, this, args);
    state.version++;
    let finish;
    const pending = new Promise(resolve => {finish = resolve;});
    state.pending.add(pending);
    const done = () => {state.pending.delete(pending); finish();};
    let request;
    try {request = Reflect.apply(original, this, args);}
    catch (error) {state.uncertain = true; done(); throw error;}
    // A network error/abort has no confirmed server completion. Keep future overwrites blocked until reload.
    Promise.resolve(request).then(response => response.clone().arrayBuffer()).catch(() => {state.uncertain = true;}).then(done);
    return request;
  }
  state.fetch = guardedFetch;
  state.accepted = guardedFetch;
  state.verify = async () => {
    const candidate = globalThis.fetch;
    if (candidate === state.accepted) return;
    // Verify delegation without contacting or writing to the server. A wrapper that
    // bypasses this guard cannot prove tracking continuity and remains blocked.
    const request = new Request('data:application/json,{}'), probe = {seen:false};
    probes.set(request, probe);
    try {
      await withSnapshotTimeout(Promise.resolve().then(() => Reflect.apply(candidate, globalThis, [request])), '请求链检查超时', 2000);
      if (!probe.seen || globalThis.fetch !== candidate) throw new Error('Untracked fetch');
      state.accepted = candidate;
    } catch {
      throw new Error('世界书保存请求追踪链发生变化，无法确认是否有未完成的写入；请刷新酒馆后重试。若仍出现，请排查网络请求相关扩展');
    } finally {probes.delete(request);}
  };
  globalThis.fetch = guardedFetch;
  return state;
}

async function awaitWorkbenchWorldWrites() {
  await workbenchWorldWrites.verify();
  await withSnapshotTimeout((async () => {
    while (workbenchWorldWrites.pending.size) await Promise.all([...workbenchWorldWrites.pending]);
  })(), '原生世界书仍在保存，尚未覆盖写入；请等待完成后重试');
  if (workbenchWorldWrites.uncertain) throw new Error('有世界书写入请求异常，无法确认服务器已完成保存；请核对数据并刷新酒馆后重试');
}

async function stableWorkbenchWorldRead(read) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await awaitWorkbenchWorldWrites();
    const version = workbenchWorldWrites.version;
    const value = await read();
    // A native POST can start while the GET is in flight. Drain it and repeat the GET before trusting it.
    if (version === workbenchWorldWrites.version && globalThis.fetch === workbenchWorldWrites.accepted && !workbenchWorldWrites.uncertain) return value;
  }
  throw new Error('原生世界书持续发生写入，无法取得稳定数据；请稍后重试');
}

const APP_ID = 'preset-compare-migrator';
let nativeGroupController = null;
const APP_TITLE = '预设更新编辑器';
// SillyTavern is the canonical host. TauriTavern integration is optional and
// lives behind runtime detection so the standard web path has no Tauri dependency.
const CONNECT_MESSAGE = `${APP_ID}:connect`;
const POST_MESSAGE_TARGET = location.origin === 'null' ? '*' : location.origin;
const THEME_VARIABLES = [
  '--SmartThemeBorderColor',
  '--SmartThemeBlurTintColor',
  '--SmartThemeBodyColor',
  '--mainFontFamily',
  '--monoFontFamily',
];



function readPresetByName(manager, name) {
  const { presets, preset_names: names } = manager.getPresetList();
  let index = -1;
  if (Array.isArray(names)) index = names.indexOf(name);
  else if (names && typeof names === 'object' && names[name] !== undefined) index = Number(names[name]);
  return index >= 0 && index < presets.length ? presets[index] : null;
}

function readPresetWithLiveHelper(manager,name,settings){
  const stored=readPresetByName(manager,name);
  if(!stored)return null;
  // 按需加载的占位项没有助手绑定。导出或保存前先取得同名来源，读取失败时停止操作。
  if(stored.__tavernSprintPreset?.collection==='openai'){
    return readCatalogPreset(manager,{},name).then(source=>withLiveHelper(manager,name,settings,source));
  }
  return withLiveHelper(manager,name,settings,stored);
}

function withLiveHelper(manager,name,settings,stored){
  // 助手立即写活动设置，随后才延迟写预设列表；仅同名且设置仍属于该预设时读取。
  const activeName=String(manager.getSelectedPresetName?.()||'');
  if(activeName===name&&String(settings?.preset_settings_openai||name)===name&&settings?.extensions&&typeof settings.extensions==='object'){
    return withPresetHelperBinding(stored,settings);
  }
  return stored;
}

async function getPresetManager() {
  const module = await import('/scripts/preset-manager.js');
  const manager = module.getPresetManager?.('openai');
  if (!manager) throw new Error('当前酒馆版本未提供 OpenAI 预设管理接口');
  return manager;
}

async function listTavernPresets() {
  const manager=await getPresetManager();
  return presetSummaries(manager.getPresetList());
}

const PERSONA_ENTRY_KEY = 'preset_compare_persona_entry';
async function handleRequest(method, payload, controller) {
  if (method === 'persona-entry-preferences') return snapshotSerial(async () => {
    const [{extension_settings}, script] = await Promise.all([import('/scripts/extensions.js'), import('/script.js')]);
    const previous = extension_settings[PERSONA_ENTRY_KEY];
    if (typeof payload?.showPersonaEntry === 'boolean' && payload.showPersonaEntry !== (previous !== false)) {
      extension_settings[PERSONA_ENTRY_KEY] = payload.showPersonaEntry;
      try { script.saveSettingsDebounced(); }
      catch (error) {
        if (previous === undefined) delete extension_settings[PERSONA_ENTRY_KEY];
        else extension_settings[PERSONA_ENTRY_KEY] = previous;
        throw error;
      }
      syncPersonaEntry(controller, payload.showPersonaEntry);
    }
    return {showPersonaEntry: extension_settings[PERSONA_ENTRY_KEY] !== false};
  }, false);
  if (method === 'preset-editor-preferences') return snapshotSerial(async () => {
    const [{extension_settings},script]=await Promise.all([import('/scripts/extensions.js'),import('/script.js')]);
    const next=normalizeEditorPreferences(extension_settings[EDITOR_PREFERENCES_KEY],payload);
    if(payload && Object.keys(next).some(key=>typeof payload[key]==='boolean')){
      extension_settings[EDITOR_PREFERENCES_KEY]=next;script.saveSettingsDebounced();editorEntrySync?.(next);
    }
    return next;
  },false);
  if (method === 'diagnostics-context') return readHostDiagnostics({
    tauri: Boolean(globalThis.__TAURITAVERN__),
    versionText: document.getElementById('version_display')?.textContent || document.getElementById('version_display_welcome')?.textContent || '',
  });
  if (method === 'preset-entry-tokens') {
    const {getTokenizerModel, countTokensOpenAIAsync} = await import('/scripts/tokenizers.js');
    if (typeof countTokensOpenAIAsync !== 'function' || typeof payload?.content !== 'string' || typeof payload.role !== 'string') return null;
    const model = getTokenizerModel();
    // 酒馆异步接口已扣除消息尾部的固定开销。不要再手动扣减或同步请求。
    const count = await countTokensOpenAIAsync({role: payload.role, content: payload.content});
    return model === getTokenizerModel() && Number.isSafeInteger(count) && count >= 0 ? count : null;
  }
  if (method === 'snapshot-share-download') {
    const bundle = payload?.bundle;
    const snapshots = readSnapshotShare(bundle);
    const title = snapshots.length === 1 ? Array.from(snapshots[0].name).slice(0,50).join('') : snapshots.length+'份快照';
    const {download} = await import('/scripts/utils.js');
    return downloadJsonFile(download, {format:bundle.format,version:bundle.version,snapshots}, '酒馆盒子-'+title+'.json');
  }
  if (method === 'export-preset') {
    // 下载必须在主窗口调用酒馆接口，由 ST/TT 选择各自的下载实现。
    const [{download}, openai] = await Promise.all([
      import('/scripts/utils.js'), import('/scripts/openai.js'),
    ]);
    return exportPresetFile(payload, download, {settingsToUpdate:openai.settingsToUpdate,
      readSourcePreset: async name => readPresetWithLiveHelper(await getPresetManager(), name,openai.oai_settings),
    });
  }
  if (method === 'persona-list') return handlePersonaRequest(method, payload);
  if (method === 'persona-character-list' || method === 'persona-character-material') return handlePersonaRequest(method, payload);
  if (method === 'persona-save') return snapshotSerial(() => handlePersonaRequest(method, payload), false);
  if (method === 'persona-api-profiles' || method === 'persona-generate' || method === 'persona-cancel') return handleAiStitch(method, payload);
  if (method.startsWith('ai-stitch-')) return method === 'ai-stitch-create' || method === 'ai-stitch-verify' ? snapshotSerial(() => handleAiStitch(method,payload)) : handleAiStitch(method,payload);
  if (method === 'api-manager-apply' && payload?.mode === 'both') return snapshotSerial(async () => {
    const {extension_settings} = await import('/scripts/extensions.js');
    const link = (extension_settings[API_BINDINGS_KEY] || []).find(item => item.apiId === payload.id);
    if (!link) return handleApiManagerRequest(method, payload);
    const env = await snapshotEnvironment();
    const snapshot = snapshotStore(env).snapshots.find(item => item.id === link.snapshotId);
    if (!snapshot) throw new Error('绑定快照已删除，请取消绑定后重试');
    return applyLinkedSnapshot(env, snapshot, {...payload, contextKey:snapshotContext(env).key}, false);
  });
  if (method.startsWith('api-manager-')) return snapshotSerial(() => handleApiManagerRequest(method, payload || {}), !['api-manager-source-options','api-manager-native-list','api-manager-list','api-manager-links','api-manager-models','api-manager-preflight'].includes(method));
  if (method === 'workbench-read-worldbook' || method === 'workbench-save-worldbook') {
    // Share the resource queue with snapshot writes so the two features cannot overwrite each other.
    return snapshotSerial(() => handleWorkbenchWorldbook(method, payload || {}));
  }
  if (method.startsWith('snapshot-')) return handleSnapshotRequest(method, payload || {});
  if (method === 'list-worldbooks' || method === 'read-worldbook') {
    const module = await import('/scripts/world-info.js');
    const names = Array.isArray(module.world_names) ? module.world_names : [];
    if (method === 'list-worldbooks') return [...names];
    const name = String(payload?.name || '');
    if (!names.includes(name)) throw new Error('该世界书不存在，请重新读取列表');
    if (typeof module.loadWorldInfo !== 'function') throw new Error('当前酒馆不支持读取世界书，请导入世界书 JSON');
    const data = await module.loadWorldInfo(name);
    if (!data?.entries) throw new Error('世界书读取失败，请重试或导入世界书 JSON');
    return clone(data);
  }
  if (method === 'list-presets') return listTavernPresets();
  if (method === 'create-preset' || method === 'verify-created-preset') return snapshotSerial(async () => {
    let io;
    try {
      const [manager,script]=await Promise.all([getPresetManager(),import('/script.js')]);
      io=presetCreateIO(manager,(url,body)=>readSnapshotPersistence({script},url,body,{timeoutMs:20000}));
    } catch(error) {
      error.name='PresetNotWritten';
      throw error;
    }
    return saveImportedPreset(io,payload,method==='verify-created-preset');
  },false);
  if (method === 'read-preset') {
    const [manager,openai]=await Promise.all([getPresetManager(),import('/scripts/openai.js')]);
    return readCatalogPreset(manager,openai,String(payload?.name||''),async body=>{
      const script=await import('/script.js');
      return readSnapshotPersistence({script},'/api/settings/get',body,{timeoutMs:20000,label:'酒馆预设'});
    });
  }
  if (method === 'save-preset') {
    const name = String(payload?.name || '');
    const preset = payload?.preset;
    if (!name || !preset || !Array.isArray(preset.prompts)) throw new Error('预设名称或数据无效');
    const manager = await getPresetManager();
    const openai=await import('/scripts/openai.js');
    const source=await readPresetWithLiveHelper(manager,name,openai.oai_settings);
    if(!source)throw new Error('来源预设已不存在，请重新载入后保存');
    const saved = withPresetHelperBinding(preset,source);
    const savedResult=()=>{
      const fresh=readPresetByName(manager,name);
      if(globalThis.__TAURITAVERN__ && fresh) controller.trackTtPreset(manager,openai,fresh);
      return clone(fresh);
    };
    // TT 写入和应用分两步，写完再检查面板是否已冻结。普通酒馆仍走原生保存。
    const activeName = typeof manager.getSelectedPresetName === 'function'
      ? String(manager.getSelectedPresetName() || '') : '';
    const active=shouldRefreshActivePreset(activeName, name);
    if (active && !(globalThis.__TAURITAVERN__ && typeof manager.updateList === 'function')) {
      await manager.savePreset(name, saved);
    } else {
      await manager.savePreset(name, saved, { skipUpdate: true });
      if (active && await refreshSavedTtPreset(manager,openai,name,saved,withSnapshotTimeout)) {
        return savedResult();
      }
      // 非活动预设只同步缓存，不切换当前选择。
      const current=readPresetByName(manager,name);
      // 保留 Tavern Sprint 管理的对象引用，已回收时让下次读取走宿主，避免永久占用缓存。
      if(current?.__tavernSprintPreset?.collection==='openai')return clone(saved);
      if(globalThis.__tavernSprintPresetCatalog && Array.isArray(current?.prompts)){
        for(const key of Object.keys(current))if(!Object.hasOwn(saved,key))delete current[key];
        Object.defineProperties(current,Object.getOwnPropertyDescriptors(saved));
        return clone(current);
      }
      const { presets, preset_names: names } = manager.getPresetList();
      applyPresetToMemory(presets, names, name, saved);
    }
    return savedResult();
  }
  throw new Error(`未知宿主请求：${method}`);
}

async function handleApiManagerRequest(method, payload) {
  const [openai, script, extensions, secrets] = await Promise.all([
    import('/scripts/openai.js'), import('/script.js'), import('/scripts/extensions.js'), import('/scripts/secrets.js'),
  ]);
  const settings = openai.oai_settings;
  const store = extensions.extension_settings[API_STORE_KEY] ?? { version: 1, profiles: [] };
  if (store.version !== 1 || !Array.isArray(store.profiles)) throw new Error('API 方案库格式不受支持，请更新插件');
  let key = 'api_key_custom';
  const post = async (action, body) => {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(`/api/secrets/${action}`, { method: 'POST', headers: script.getRequestHeaders(), body: JSON.stringify(body), signal: controller.signal });
      if (!response.ok) throw new Error(`密钥管理请求失败（${response.status}），请核对酒馆密钥管理器`);
      return action === 'read' || action === 'write' ? await response.json() : null;
    } finally { clearTimeout(timer); }
  };
  const scopedKeys = (state, scope) => {
    if (!scope) return [];
    const list = state[scope];
    if (list != null && !Array.isArray(list)) throw new Error('当前酒馆不支持多密钥管理，请升级酒馆');
    // Never return the value field: it may be unmasked when the server allows key exposure.
    return (list || []).map(item => ({ id: item.id, label: item.label, active: !!item.active, masked: maskApiSecret(item.value) }));
  };
  const readKeys = async () => key ? scopedKeys(await post('read', {}),key) : [];
  const activeId = list => list.find(item => item.active)?.id || '';
  let generationLocked = false;
  const idle = () => {
    if (generationLocked) return;
    if (script.isGenerating?.() || script.is_send_press) throw new Error('正在生成，请结束生成后再操作 API');
  };
  const lockGeneration = () => {
    idle();
    if (typeof script.setSendButtonState !== 'function') throw new Error('当前酒馆缺少生成保护接口，请更新酒馆');
    script.setSendButtonState(true); generationLocked = true;
  };
  const unlockGeneration = () => { if (generationLocked) { script.setSendButtonState(false); generationLocked = false; } };
  const ready = () => {
    idle();
    if (script.main_api !== 'openai') throw new Error('请先在酒馆将 API 类型选为「聊天补全」');
  };
  const rotate = async id => {
    await post('rotate', { key, id });
    if (activeId(await readKeys()) !== id) throw new Error('密钥切换未生效，请检查密钥是否已被删除');
    await secrets.readSecretState();
    if (Array.isArray(secrets.secret_state?.[key]) && activeId(secrets.secret_state[key]) !== id) throw new Error('原生密钥显示未同步，请刷新后核对');
  };
  const persist = async profiles => {
    extensions.extension_settings[API_STORE_KEY] = { ...store, profiles };
    script.saveSettingsDebounced();
  };
  if (method === 'api-manager-links') {
    const snapshots = extensions.extension_settings[SNAPSHOT_KEY]?.snapshots || [];
    return {preferences:clone(extensions.extension_settings.preset_compare_api_entries || {}), links:clone(extensions.extension_settings[API_BINDINGS_KEY] || []), snapshots:snapshots.map(({id,name})=>({id,name})), profiles:store.profiles.map(({id,name})=>({id,name}))};
  }
  if (method === 'api-manager-bind') {
    const links = extensions.extension_settings[API_BINDINGS_KEY] || [];
    let next;
    if (payload.cancel) next = links.filter(link => payload.apiId ? link.apiId !== payload.apiId : link.snapshotId !== payload.snapshotId);
    else {
      if (!store.profiles.some(item=>item.id===payload.apiId)) throw new Error('API 方案已删除');
      if (!(extensions.extension_settings[SNAPSHOT_KEY]?.snapshots || []).some(item=>item.id===payload.snapshotId)) throw new Error('快照已删除');
      next = bindApiSnapshot(links, payload.apiId, payload.snapshotId);
    }
    extensions.extension_settings[API_BINDINGS_KEY] = next; script.saveSettingsDebounced(); return {links:clone(next)};
  }
  if(method==='api-manager-preferences'){
    const old=extensions.extension_settings.preset_compare_api_entries||{};
    const next={quickReply:!!old.quickReply,floating:!!old.floating};
    for(const key of ['quickReply','floating']) if(typeof payload[key]==='boolean')next[key]=payload[key];
    extensions.extension_settings.preset_compare_api_entries=next;script.saveSettingsDebounced();apiEntrySync?.(next);return next;
  }
  const current = state => {
    const source = settings.chat_completion_source, config = sourceConfig(source);
    assertSourceAvailable(source);
    const connection = readSourceConnection(openai,source);
    return {source,model:settings[config.model] || '',connection,
      ...(source === 'custom' ? {additional:normalizeApiAdditional(settings)} : {}),
      secretId:activeId(scopedKeys(state,secretScope(source,connection)))};
  };
  if (method === 'api-manager-source-options') {
    const profile = normalizeApiProfile(store.profiles.find(item=>item.id===payload.id));
    assertSourceMatch(openai,profile,'model');
    key = secretScope(profile.source,profile.connection);
    const control = document.querySelector(sourceConfig(profile.source).selector);
    return {keys:await readKeys(), models:Array.from(control?.options || [],o=>o.value).filter(Boolean)};
  }
  if (method === 'api-manager-models') {
    const profile = normalizeApiProfile({ name: '模型查询', model: 'query', connection: { custom_url: payload.url } });
    const body = { chat_completion_source: 'openai', reverse_proxy: profile.connection.custom_url, proxy_password: String(payload.newSecret || ''), custom_include_headers: payload.additional === undefined ? '' : normalizeApiAdditional(payload.additional).custom_include_headers };
    if (!payload.newSecret && payload.secretId) {
      if (!(await readKeys()).some(item => item.id === payload.secretId)) throw new Error('所选密钥已不存在，请重新选择');
      // Native /status can address a vault entry without rotating the active key or exposing its value.
      delete body.reverse_proxy; delete body.proxy_password;
      Object.assign(body, { chat_completion_source: 'custom', custom_url: profile.connection.custom_url, secret_id: String(payload.secretId) });
    }
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/api/backends/chat-completions/status', { method: 'POST', headers: script.getRequestHeaders(), body: JSON.stringify(body), signal: controller.signal });
      if (!response.ok) throw new Error(`拉取模型失败（${response.status}），请检查地址和密钥`);
      const result = await response.json(), models = result?.data ?? result?.models;
      if (!Array.isArray(models) || result?.error) throw new Error('未取得模型列表，请检查地址和密钥，或手动填写模型名称');
      return [...new Set(models.map(item => typeof item === 'string' ? item : item?.id).filter(item => typeof item === 'string' && item.length > 0 && item.length <= 500))].sort();
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('拉取模型超时，请重试或手动填写');
      if (error instanceof TypeError) throw new Error('拉取模型网络失败，请检查连接');
      throw error;
    } finally { clearTimeout(timer); }
  }
  if(method==='api-manager-folders'||method==='api-manager-folder-delete'){
    const previous=extensions.extension_settings[API_STORE_KEY];
    const previousLinks=extensions.extension_settings[API_BINDINGS_KEY];
    const removal=method==='api-manager-folder-delete'?removeLibraryFolder(store.folders,payload,store.profiles):null;
    const folders=removal?.folders||validateLibraryFolders(store.folders,payload.expected,payload.folders,store.profiles);
    const profiles=removal?.items||store.profiles,next={...store,folders,profiles};
    const links=removal?(previousLinks||[]).filter(link=>!removal.removed.has(link.apiId)):previousLinks||[];
    extensions.extension_settings[API_STORE_KEY]=next;
    if(removal?.removed.size)extensions.extension_settings[API_BINDINGS_KEY]=links;
    try{await script.saveSettings();}catch(error){
      if(previous===undefined)delete extensions.extension_settings[API_STORE_KEY];else extensions.extension_settings[API_STORE_KEY]=previous;
      if(previousLinks===undefined)delete extensions.extension_settings[API_BINDINGS_KEY];else extensions.extension_settings[API_BINDINGS_KEY]=previousLinks;
      throw error;
    }
    // Native saveSettings may resolve before disk is updated. Never undo an accepted write on readback failure.
    let verified=false;
    try{
      const saved=await readSnapshotPersistence({script},'/api/settings/get',{}, {label:'API 分组保存核验'});
      const settings=typeof saved.settings==='string'?JSON.parse(saved.settings):saved.settings;
      verified=!saved.bootstrap?.partial&&libraryFingerprint(settings?.extension_settings?.[API_STORE_KEY])===libraryFingerprint(next)
        &&libraryFingerprint(settings?.extension_settings?.[API_BINDINGS_KEY]||[])===libraryFingerprint(links);
    }catch{}
    return {folders,verified,removedIds:removal?[...removal.removed]:[]};
  }
  if (method === 'api-manager-list') {
    const state = await post('read', {});
    let active, reason;
    if (script.main_api === 'openai') {
      try { active = current(state); } catch (error) { reason = error.message; }
    } else reason = '请先在酒馆选择「聊天补全」';
    return {folders:clone(store.folders||[]), preferences:clone(extensions.extension_settings.preset_compare_api_entries || {}),
      profiles:clone(store.profiles), activeIds:store.profiles.filter(p=>isApiProfileActive(p,active)).map(p=>p.id),
      links:clone(extensions.extension_settings[API_BINDINGS_KEY] || []), keys:scopedKeys(state,'api_key_custom'),
      current:active, supported:!!active, reason};
  }
  if (method === 'api-manager-native-list' || method === 'api-manager-native-import') {
    const state = await post('read', {});
    const entries = readNativeApiProfiles(extensions.extension_settings.connectionManager?.profiles ?? [], state, source=>{
      assertSourceAvailable(source);
      return readSourceConnection(openai,source);
    });
    if (method === 'api-manager-native-list') return entries;
    if (!Array.isArray(payload.ids) || !payload.ids.length || payload.ids.length > 500) throw new Error('请选择要导入的酒馆方案（最多 500 个）');
    const selected = [...new Set(payload.ids)].map(id => {
      const entry = entries.find(item => item.id === id);
      if (!entry || entry.error) throw new Error('酒馆方案已改变或无法导入，请重新打开列表：' + (entry?.error || '方案已删除'));
      return entry.profile;
    });
    if (store.profiles.length + selected.length > 500) throw new Error('最多保存 500 个 API 方案');
    await persist([...store.profiles, ...selected]);
    return { count: selected.length };
  }
  if (method === 'api-manager-delete') {
    if(store.folders)store.folders=moveLibraryItems(store.folders,[payload.id],'');
    extensions.extension_settings[API_BINDINGS_KEY] = (extensions.extension_settings[API_BINDINGS_KEY] || []).filter(link=>link.apiId!==payload.id);
    await persist(store.profiles.filter(item => item.id !== payload.id));
    return true;
  }
  if (method === 'api-manager-save') {
    idle();
    const state = await post('read', {});
    if (payload.capture) ready();
    const profile = normalizeApiProfile(payload.capture ? { ...current(state), name: payload.name, id: payload.id } : payload.profile);
    key = secretScope(profile.source,profile.connection);
    if (profile.source !== 'custom') {
      assertSourceMatch(openai,profile,'both');
      if (payload.newSecret?.trim()) throw Error('非自定义来源请先在酒馆保存密钥');
      if (key && !profile.secretId) throw Error('该来源还没有活动密钥，请先在酒馆连接后再保存');
    }
    const keys = scopedKeys(state,key);
    if (!payload.newSecret?.trim() && profile.secretId && !keys.some(item => item.id === profile.secretId)) throw new Error('所选密钥已不存在，请重新选择');
    if (store.profiles.length >= 500 && !store.profiles.some(item => item.id === profile.id)) throw new Error('最多保存 500 个 API 方案');
    // New keys go only to the native vault. Restore its previous active key before saving the profile.
    if (typeof payload.newSecret === 'string' && payload.newSecret.trim()) {
      ready();
      lockGeneration();
      let previous = activeId(keys);
      try {
        if (!previous) previous = (await post('write', { key, value: '', label: '酒馆盒子 · 无密钥' })).id;
        if (!previous) throw new Error('无法保存原密钥状态');
        const result = await post('write', { key, value: payload.newSecret.trim(), label: profile.name });
        if (!result.id) throw new Error('密钥保存失败');
        profile.secretId = result.id;
      } finally {
        try { if (previous) await rotate(previous); }
        catch { throw new Error('新密钥操作后恢复原活动密钥失败，请先在酒馆密钥管理器核对当前密钥；方案尚未保存'); }
        finally { unlockGeneration(); }
      }
    }
    profile.updatedAt = Date.now();
    const profiles = [...store.profiles], index = profiles.findIndex(item => item.id === profile.id);
    if (index < 0) profiles.push(profile); else profiles[index] = profile;
    await persist(profiles);
    return { id: profile.id };
  }
  if (method === 'api-manager-apply' || method === 'api-manager-preflight') {
    ready();
    const saved = store.profiles.find(item => item.id === payload.id);
    if (!saved) throw new Error('API 方案不存在，请刷新列表');
    const profile = normalizeApiProfile(saved);
    const plan = planApiSwitch(settings, profile, payload.mode);
    const {source} = profile, changed = source !== settings.chat_completion_source;
    key = plan.secretKey;
    assertSourceMatch(openai,profile,payload.mode);
    const before = clone(settings), keys = await readKeys();
    let previous = activeId(keys), target = plan.secretId;
    if (target !== null && keys.length && !previous) throw new Error('原生密钥库没有活动密钥，请先在酒馆密钥管理器选择一个');
    if (target && !keys.some(item => item.id === target)) throw new Error('方案引用的密钥已被删除或不属于当前酒馆，请编辑方案重新选择');
    ready();
    if (JSON.stringify(settings) !== JSON.stringify(before)) throw new Error('酒馆设置已变化，请重试');
    assertSourceMatch(openai,profile,payload.mode);
    if (source === 'custom' && payload.mode !== 'model' && before.custom_url !== plan.patch.custom_url && !Object.hasOwn(plan.patch, 'custom_include_headers') && String(settings.custom_include_headers || '').trim()) throw new Error('当前连接使用自定义请求头。目标旧方案未保存附加参数，请先编辑该方案的附加参数后再跨地址切换');
    if (method === 'api-manager-preflight') return true;
    // Abort pending native model discovery before it can choose a default model on response.
    const previousStatus = script.online_status;
    let fieldsApplied = false;
    lockGeneration();
    try {
      script.cancelStatusCheck?.('酒馆盒子独立切换 API');
      if (target !== null) {
        if (!target && previous) {
          const result = await post('write', { key, value: '', label: '酒馆盒子 · 无密钥' });
          target = result.id;
          if (!target) throw new Error('无法启用无密钥连接');
        }
        if (target && target !== previous) await rotate(target);
      }
      ready();
      if (JSON.stringify(settings) !== JSON.stringify(before)) throw new Error('切换期间酒馆设置已被外部修改，未覆盖新设置');
      assertSourceMatch(openai,profile,payload.mode);
      Object.assign(settings, plan.patch);
      fieldsApplied = true;
      syncSourceForm(openai,source,changed);
      // Assign DOM values without input/change: those events can reapply presets or clamp generation parameters.
      for (const [field, selector] of [['custom_url', '#custom_api_url_text'], ['custom_model', '#custom_model_id'], ...API_ADDITIONAL_FIELDS.map(key => [key, '#'+key])]) {
        if (Object.hasOwn(plan.patch, field)) { const control = document.querySelector(selector); if (control) control.value = settings[field]; }
      }
      if (payload.mode !== 'model' && Array.isArray(openai.model_list)) openai.model_list.splice(0);
      if (source === 'custom' && payload.mode !== 'model') {
        for (const select of document.querySelectorAll('.model_custom_select')) select.replaceChildren(new Option(settings.custom_model, settings.custom_model, true, true));
      } else if (source === 'custom') {
        for (const select of document.querySelectorAll('.model_custom_select')) {
          if (![...select.options].some(option => option.value === settings.custom_model)) select.append(new Option(settings.custom_model, settings.custom_model));
          if (select.tagName === 'SELECT') select.value = settings.custom_model;
        }
      }
      script.saveSettingsDebounced();
      const applied = JSON.stringify(settings), connectionKey = target === null ? previous : target;
      if (changed || source !== 'custom') notifySource(openai,script,changed,payload.mode !== 'api');
      if (script.main_api !== 'openai' || JSON.stringify(settings) !== applied) return { mode:payload.mode, connection:{ok:false,message:'连接已被外部修改，请刷新核对'} };
      // Check the new connection once without native model-selection events or preset reapplication.
      // A network failure does not undo the user's successful configuration switch.
      const body = sourceStatusBody(source, settings, profile.connection, connectionKey);
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
      let connection, discoveredModels;
      if (!body) {
        clearTimeout(timer);
        connection = {ok:true, message:'未发送连接检查，可在酒馆中发送测试消息验证', status:'未验证，请发送测试消息'};
      } else try {
        const response = await fetch('/api/backends/chat-completions/status', {
          method: 'POST', headers: script.getRequestHeaders(), signal: controller.signal, cache: 'no-cache',
          body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error('连接检查失败（'+response.status+'），请检查地址和密钥');
        const result = await response.json();
        if (!result || result.error) throw new Error('连接检查失败，请检查地址和密钥');
        if (Array.isArray(result.data)) {
          const seen = new Set();
          discoveredModels = chatModels(source, result.data.flatMap(model => {
            const item = typeof model === 'string' ? { id: model } : model;
            if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) return [];
            seen.add(item.id); return [{ ...item }];
          }));
        }
        connection = result.bypass ? { ok: true, message: '已执行连接，服务端跳过验证', status: 'Status check bypassed' }
          : { ok: true, message: '连接检查通过', status: '有效的' };
      } catch (error) {
        connection = { ok: false, message: error.name === 'AbortError' ? '连接检查超时，可稍后重试' : '连接检查失败，请检查地址、密钥或网络', status: 'no_connection' };
      } finally { clearTimeout(timer); }
      // Do not let a late response overwrite the status of a connection changed outside this plugin.
      if (script.main_api === 'openai' && JSON.stringify(settings) === applied) {
        let verifiedKeys;
        try {
          verifiedKeys = await readKeys();
        } catch {
          return { mode: payload.mode, connection: { ok: false, message: '无法核对当前密钥，请刷新核对连接' } };
        }
        if (activeId(verifiedKeys) === connectionKey && script.main_api === 'openai' && JSON.stringify(settings) === applied) {
          try {
            // Publish discovery only after both configuration and secret identity are still current.
            // Keep a manually entered model even when the service does not advertise it; never fire change.
            if (discoveredModels) {
              if (Array.isArray(openai.model_list)) {
                openai.model_list.splice(0);
                for (const model of discoveredModels) openai.model_list.push(model);
              }
              if (source !== 'custom') {
                syncSourceForm(openai,source,false,discoveredModels);
                refreshSourceFlags(openai);
              } else {
                const ids = [...new Set([settings.custom_model || '', ...discoveredModels.map(model => model.id)])];
                for (const select of document.querySelectorAll('.model_custom_select')) {
                  select.replaceChildren();
                  // The native class is shared by SELECT and DATALIST; only SELECT has add()/value.
                  for (const id of ids) select.append(new Option(id || 'None', id, false, id === (settings.custom_model || '')));
                  if (select.tagName === 'SELECT') select.value = settings.custom_model || '';
                }
              }
            }
          } catch {
            connection = { ...connection, message: `${connection.message}；模型列表同步失败，请刷新酒馆界面` };
          }
          // Model UI errors cannot prevent native connection completion or masquerade as key errors.
          try {
            script.setOnlineStatus?.(connection.status);
            script.resultCheckStatus?.();
          } catch {
            return { mode: payload.mode, connection: { ok: false, message: '连接状态同步失败，请刷新酒馆后重试' } };
          }
        } else connection = { ok: false, message: '连接已被外部修改，请刷新核对' };
      } else connection = { ok: false, message: '连接已被外部修改，请刷新核对' };
      return { mode: payload.mode, connection };
    } catch (error) {
      // Roll back only our own field writes; leave any external edits intact.
      if (fieldsApplied) for (const [field, value] of Object.entries(plan.patch)) if (settings[field] === value) settings[field] = before[field];
      for (const [field, selector] of [['custom_url', '#custom_api_url_text'], ['custom_model', '#custom_model_id'], ...API_ADDITIONAL_FIELDS.map(key => [key, '#'+key])]) {
        const control = document.querySelector(selector); if (control && Object.hasOwn(plan.patch, field)) control.value = settings[field];
      }
      if (fieldsApplied && settings.chat_completion_source === before.chat_completion_source) {
        try { syncSourceForm(openai,before.chat_completion_source,changed); } catch {}
      }
      if (target && target !== previous) {
        try {
          if (activeId(await readKeys()) === target) {
            if (previous) await rotate(previous);
            else { await post('delete', { key, id: target }); await secrets.readSecretState(); }
          }
        } catch { throw new Error('切换未完成且密钥恢复失败，请在酒馆密钥管理器核对当前密钥后重试'); }
      }
      script.saveSettingsDebounced();
      if (previousStatus !== undefined) script.setOnlineStatus?.(previousStatus);
      throw error;
    } finally { unlockGeneration(); }
  }
  throw new Error('未知 API 管理操作');
}

function workbenchWorldName(value) {
  if (typeof value !== 'string' || !value || value !== value.trim() || new TextEncoder().encode(value).length > 200
    || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(value) || /[. ]$/.test(value)
    || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(value)) {
    throw new Error('世界书名称无效：请使用不含路径或特殊字符的简短名称');
  }
  return value;
}

function sameWorkbenchJSON(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a), other = Object.keys(b);
  return keys.length === other.length && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && sameWorkbenchJSON(a[key], b[key]));
}

function assertWorkbenchCache(world, name, base, create = false) {
  const cache = world.worldInfoCache;
  if (!cache || !['has', 'get', 'set'].every(key => typeof cache[key] === 'function')) throw new Error('当前酒馆不支持安全同步世界书缓存，请更新酒馆');
  if (cache.has(name) && (create || !sameWorkbenchJSON(cache.get(name), base))) {
    throw new Error('世界书「' + name + '」存在原生未保存修改或缓存冲突，请先核对并处理原生编辑器的修改，再重新载入');
  }
}

async function workbenchDiskNames(env, options) {
  const data = await readSnapshotPersistence(env, '/api/settings/get', {}, options);
  if (!Array.isArray(data.world_names) || !data.world_names.every(name => typeof name === 'string')) throw new Error('无法核验世界书列表，请重试');
  return data.world_names;
}

function workbenchEditorName(world) {
  const selected = document.querySelector('#world_editor_select')?.value;
  return selected !== undefined && selected !== '' ? world.world_names?.[Number(selected)] : undefined;
}

async function syncWorkbenchBook(env, name, data, previous, create) {
  // Never replace a native edit made by another extension while the HTTP request was in flight.
  assertWorkbenchCache(env.world, name, previous, create);
  env.world.worldInfoCache.set(name, clone(data));
  if (workbenchEditorName(env.world) === name) {
    if (typeof env.world.showWorldEditor !== 'function') throw new Error('无法刷新原生世界书编辑器，请关闭并重新打开原生编辑器');
    // Refresh only the already selected book: this replaces editor event closures without mounting/selecting a book.
    await env.world.showWorldEditor(name);
  }
}

async function handleWorkbenchWorldbook(method, payload) {
  const name = workbenchWorldName(payload.name);
  const [script, world] = await Promise.all([import('/script.js'), import('/scripts/world-info.js')]);
  const env = {script, world};
  // Android local servers may need longer to enumerate settings/presets and read large books.
  // Keep disk existence checks: the native get endpoint returns an empty book for missing files.
  if (method === 'workbench-read-worldbook') {
    // 官方 /get 只在文件缺失时返回空 entries。非空有效正文即为文件存在的证据，
    // 不为读取一本书额外下载所有预设/设置；空书仍查磁盘目录，区分空文件与缺失。
    const book = await readSnapshotPersistence(env, '/api/worldinfo/get', {name}, {timeoutMs:45000, label:'世界书正文'});
    if (!book?.entries || typeof book.entries !== 'object' || !Object.keys(book.entries).length) {
      const names = await workbenchDiskNames(env, {timeoutMs:45000, label:'世界书列表'});
      if (!names.includes(name)) throw new Error('该世界书不存在，请重新读取列表');
    }
    normalizeWorkbenchBook(book);
    assertWorkbenchCache(world, name, book);
    world.worldInfoCache.set(name, clone(book));
    // The raw disk object is the CAS baseline; normalization must not change it.
    return {name, book: clone(book)};
  }
  const persistence = createWorkbenchSaveIO(env);
  const names = await persistence.names();
  if (typeof payload.create !== 'boolean') throw new Error('请明确选择覆盖保存或另存世界书');
  const create = payload.create, book = normalizeWorkbenchBook(payload.book), base = payload.base;
  const exists = list => list.some(value => value.toLocaleLowerCase() === name.toLocaleLowerCase());
  if (create && (exists(names) || exists(world.world_names || []))) throw new Error('同名世界书已存在，请使用其他名称');
  if (!create && !names.includes(name)) throw new Error('该世界书不存在，不能覆盖保存，请重新载入或另存');
  if (!create) normalizeWorkbenchBook(base);
  assertWorkbenchCache(world, name, base, create);
  if (create && typeof world.updateWorldInfoList !== 'function') throw new Error('当前酒馆不支持刷新世界书列表，请更新酒馆');
  if (workbenchEditorName(world) === name && typeof world.showWorldEditor !== 'function') throw new Error('当前酒馆不支持安全刷新原生世界书编辑器');
  // Block ordinary native editor input while checking and writing; restore its previous state even on failure.
  const editor = document.getElementById('WorldInfo'), wasInert = editor?.inert;
  if (editor) editor.inert = true;
  let synced = false;
  try {
    if (world.worldInfoCache.has(name)) {
      // Native saveWorldInfo caches first and debounces the POST. Even a reverted edit can leave an old
      // equal-to-base save queued. Let that timer run before the final check, without cancelling other books.
      const {debounce_timeout} = await import('/scripts/constants.js');
      const delay = debounce_timeout?.relaxed;
      if (!Number.isFinite(delay) || delay < 0 || delay > 10000) throw new Error('无法确认原生世界书延迟保存状态，请更新酒馆后重试');
      await new Promise(resolve => setTimeout(resolve, delay + 100));
    }
    // The debounce only tells us when a POST starts. Wait for all real responses, including slow old saves.
    await awaitWorkbenchWorldWrites();
    if (create) {
      if (exists(await stableWorkbenchWorldRead(() => persistence.names()))) throw new Error('同名世界书已存在，请使用其他名称');
    } else {
      const current = await stableWorkbenchWorldRead(() => persistence.read('/api/worldinfo/get', {name}, '保存前世界书内容检查'));
      if (!sameWorkbenchJSON(current, base)) throw new Error('世界书「' + name + '」已被外部修改，保存冲突；请重新载入或另存');
    }
    assertWorkbenchCache(world, name, base, create);
    // The native API has no atomic compare-and-swap. Check as late as possible and serialize all plugin writes.
    await persistence.write('/api/worldinfo/edit', {name, data: book}, '世界书写入');
    await awaitWorkbenchWorldWrites();
    const persisted = await stableWorkbenchWorldRead(() => persistence.read('/api/worldinfo/get', {name}, '世界书保存后核验'));
    normalizeWorkbenchBook(persisted);
    await syncWorkbenchBook(env, name, persisted, base, create);
    synced = true;
    if (!sameWorkbenchJSON(persisted, book)) throw new Error('世界书保存后读回数据不一致，未确认保存成功；草稿已保留，请重新载入核验');
    if (create) {
      await world.updateWorldInfoList();
      if (!world.world_names?.includes(name)) throw new Error('世界书已写入，但列表刷新失败；请刷新后核验，勿重复覆盖');
    }
    const event = script.event_types?.WORLDINFO_UPDATED;
    if (event) await script.eventSource.emit(event, name, clone(persisted));
    const finalBook = await stableWorkbenchWorldRead(() => persistence.read('/api/worldinfo/get', {name}, '世界书保存后最终核验'));
    if (!sameWorkbenchJSON(finalBook, persisted)) throw new Error('世界书保存后又发生外部修改，未确认保存成功；请重新载入核验');
    assertWorkbenchCache(world, name, persisted);
    return {name, book: clone(persisted)};
  } catch (error) {
    if (persistence.writeAttempted && !synced) {
      // A timeout/HTTP error may happen after the server wrote the book. Read back only; never roll back over newer data.
      try {
        const actual = await persistence.read('/api/worldinfo/get', {name}, '世界书异常后核验');
        normalizeWorkbenchBook(actual);
        await syncWorkbenchBook(env, name, actual, base, create);
      } catch { /* Keep the original error and any concurrent native edits. The UI keeps its draft. */ }
    }
    throw error;
  } finally {
    if (editor) editor.inert = wasInert;
  }
}

// 设置快照保存当前开关与挂载，扩展资源按稳定标识恢复；不覆盖预设或世界书正文。
const SNAPSHOT_KEY = 'preset_compare_snapshots';
// 仅记录本页的未确认保存；不写入用户设置，也不把无法回读当成落盘成功。
const snapshotPersistenceStatus = new WeakMap();
let snapshotQueue = Promise.resolve();
let snapshotBusy = 0;
let snapshotEpoch = 0;
let snapshotNotify = () => {};
let snapshotInstalled = false;
let snapshotAutoTimer = null;
let snapshotAutoPending = false;
let snapshotAutoToken = 0;
let snapshotPresetLoads = 0;
const snapshotPresetWaiters = new Set();

async function snapshotEnvironment() {
  const [script, openai, extensions, world, manager] = await Promise.all([
    import('/script.js'), import('/scripts/openai.js'), import('/scripts/extensions.js'),
    import('/scripts/world-info.js'), getPresetManager(),
  ]);
  return {script, openai, extensions, world, manager};
}

function snapshotStore(env) {
  const settings = env.extensions.extension_settings;
  if (!settings || typeof settings !== 'object') throw new Error('酒馆设置尚未就绪');
  settings[SNAPSHOT_KEY] ??= {version: 1, snapshots: [], characterBindings: {}};
  const store = settings[SNAPSHOT_KEY];
  if (store.version !== 1 || !Array.isArray(store.snapshots) || !store.characterBindings || typeof store.characterBindings !== 'object' || Array.isArray(store.characterBindings)) throw new Error('快照库格式不受支持，请保留数据并更新插件');
  return store;
}

function snapshotLocation(env) {
  const ctx = globalThis.SillyTavern?.getContext?.() || {};
  const group = ctx.groupId;
  const character = !group ? (env.script.characters || ctx.characters || [])[env.script.this_chid ?? ctx.characterId] : null;
  const characterKey = character?.avatar || '';
  const chatId = env.script.getCurrentChatId?.() ?? ctx.chatId;
  const scope = JSON.stringify([group || '', characterKey, chatId ?? '', snapshotEpoch]);
  const presetName = String(env.manager.getSelectedPresetName?.() || env.openai.oai_settings?.preset_settings_openai || '');
  return {ctx,group,character,characterKey,chatId,scope,presetName};
}

function snapshotContext(env, includeResources = false) {
  const {ctx,group,character,characterKey,chatId,scope,presetName}=snapshotLocation(env);
  const metadata = env.script.chat_metadata || ctx.chatMetadata;
  const store = snapshotStore(env);
  const context = {
    key: JSON.stringify([scope, presetName]), scope, characterKey, presetName,
    characterName: character?.name || (group ? '群聊' : '未选择角色'),
    chatName: chatId == null || chatId === '' ? '未打开聊天' : String(chatId),
    canBindChat: Boolean((characterKey || group) && chatId != null && chatId !== '' && metadata),
    canBindCharacter: Boolean(characterKey),
    chatBindingId: metadata?.[SNAPSHOT_KEY]?.snapshotId || null,
    characterBindingId: characterKey && Object.hasOwn(store.characterBindings, characterKey) ? store.characterBindings[characterKey] : null,
  };
  // 只有列表和编辑页展示当前资源。事务中的聊天／预设核对无需反复遍历正则正文。
  if (!includeResources) return context;
  context.resources = snapshotResourceSummary(env, context);
  const permissions = env.extensions.extension_settings;
  context.regexAuthorization = [
    context.resources.regex.preset.length && !permissions.preset_allowed_regex?.openai?.includes(presetName) ? '预设正则尚未在酒馆授权启用，快照只恢复条目开关。' : '',
    context.resources.regex.character.length && !permissions.character_allowed_regex?.includes(characterKey) ? '角色正则尚未在酒馆授权启用，快照只恢复条目开关。' : '',
  ].filter(Boolean);
  return context;
}

function snapshotCharacter(env) {
  const ctx = globalThis.SillyTavern?.getContext?.() || {};
  return ctx.groupId ? null : (env.script.characters || ctx.characters || [])[env.script.this_chid ?? ctx.characterId];
}
function snapshotRegexSources(env, preset = env.openai.oai_settings) {
  return {global:env.extensions.extension_settings.regex || [], preset:preset?.extensions?.regex_scripts || [], character:snapshotCharacter(env)?.data?.extensions?.regex_scripts || []};
}
function snapshotWorldSettings(env) {return env.world.world_info || env.world.getWorldInfoSettings?.().world_info;}
function snapshotResourceSummary(env, context) {
  const fileName = context.characterKey.replace(/\.[^.]+$/, '');
  const world = snapshotWorldSettings(env);
  const chatBook = (env.script.chat_metadata || globalThis.SillyTavern?.getContext?.().chatMetadata)?.[env.world.METADATA_KEY || 'world_info'];
  const sources = snapshotRegexSources(env);
  return {
    worlds:{global:selectedSnapshotWorlds(env), character:fileName ? [...(world?.charLore?.find(item=>item.name===fileName)?.extraBooks || [])] : [], chat:context.canBindChat && typeof chatBook==='string' && chatBook ? [chatBook] : []},
    regex:Object.fromEntries(Object.entries(sources).map(([scope,scripts])=>[scope,captureRegexSwitches(scripts)])),
  };
}
async function snapshotReadBooks(env, names, context, includeContent=false) {
  const books=[];
  if (!Array.isArray(names) || names.some(name=>typeof name!=='string')) throw new Error('世界书列表无效');
  for (const name of new Set(names)) {
    assertSnapshotScope(env,context.scope,context.presetName);
    if (!env.world.world_names?.includes(name)) throw new Error('找不到世界书「'+name+'」');
    if (typeof env.world.loadWorldInfo!=='function') throw new Error('酒馆未提供世界书读取接口');
    const data=await withSnapshotTimeout(env.world.loadWorldInfo(name),'世界书读取超时，请检查连接后重试');
    assertSnapshotScope(env,context.scope,context.presetName);
    const book=captureWorldEntries(name,data);
    if(includeContent){const content=new Map(Object.entries(data.entries).map(([key,entry])=>[String(entry.uid??key),String(entry.content??'')]));for(const entry of book.entries)entry.content=content.get(entry.uid)||'';}
    books.push(book);
  }
  return books;
}
async function snapshotCaptureResources(env, context, scope = {worlds:true,regex:true}, options) {
  const resources=clone(snapshotResourceSummary(env,context));
  resources.version=2;resources.worlds={global:scope.worlds ? resources.worlds.global : []};
  resources.regex={global:scope.regex ? resources.regex.global : [],preset:[],character:[]};
  resources.worldEntries=await snapshotReadBooks(env,resources.worlds.global,context);
  return validateSnapshotResources(resources, options);
}
function snapshotPresetDraft(env, presetName, orderCharacterId) {
  const selected=snapshotContext(env).presetName===presetName;
  const preset=selected ? env.openai.oai_settings : readPresetByName(env.manager,presetName);
  if (!preset) throw new Error('找不到预设「'+presetName+'」');
  const draft=captureSnapshot({name:'新快照',presetName,settings:preset,orderCharacterId,groupState:selected?snapshotGroups(env):preset.extensions?.baibaiToolkit?.presetPromptGroups,worldNames:[]});
  const groups=selected?snapshotGroups(env):preset.extensions?.baibaiToolkit?.presetPromptGroups;
  const view=regexEditor(preset.extensions?.regex_scripts||[],snapshotRegexGroups(env,'preset',presetName,preset));
  return {...draft,presetRegex:capturePresetRegex(preset.extensions?.regex_scripts || [],{apiId:'openai',presetName}),editor:{...snapshotPresetEditor(draft,preset,groups),regex:{preset:view.entries},regexGroups:{preset:view.groups}}};
}

function snapshotRegexGroups(env,scope,presetName,preset) {
  const key=scope==='global'?'global':scope==='character'?'scoped:'+(snapshotCharacter(env)?.avatar||'none'):'preset:openai:'+presetName;
  const scopes=env.extensions.extension_settings.baiBaiToolkit?.regexListGroups?.scopes;
  // 活动预设使用柏宝箱的实时分组；其他预设读取其可移植分组，不初始化宿主设置。
  if(scope==='preset'&&presetName!==env.manager.getSelectedPresetName?.())return preset?.extensions?.baibaiToolkit?.regexGroups||scopes?.[key]||null;
  return scopes?.[key]||(scope==='preset'?preset?.extensions?.baibaiToolkit?.regexGroups:null);
}
async function readSnapshotEditor(env, payload) {
  const context=snapshotContext(env,!payload.presetName && !payload.names);
  assertSnapshotContext(env,payload.contextKey);
  await waitSnapshotPreset(env,context);await settleBaiBai(env,context);assertSnapshotIdle(env);
  if(payload.presetName)return snapshotPresetDraft(env,payload.presetName,snapshotSettings(env).orderCharacterId);
  if(payload.names)return snapshotReadBooks(env,payload.names,context,true);
  const existing=snapshotStore(env).snapshots.find(s=>s.id===payload.id);
  if(payload.id&&!existing)throw new Error('快照已删除，请刷新');
  const warnings=[],draft=existing?clone(existing):snapshotPresetDraft(env,context.presetName,snapshotSettings(env).orderCharacterId);
  draft.scope=existing?snapshotScope(existing):{preset:true,worlds:true,regex:true,reasoning:true,presetRegex:true};
  let reasoning;
  try {
    reasoning=await readSnapshotReasoning(existing?.reasoning);
    draft.reasoning=reasoning.binding || reasoning.current;
  } catch(error) {
    reasoning={error:error.message};
    if(!existing)draft.scope.reasoning=false;
  }
  if (!draft.scope.preset) {
    const current=snapshotPresetDraft(env,context.presetName,snapshotSettings(env).orderCharacterId);
    for (const key of ['presetName','orderCharacterId','entries','groups']) draft[key]=current[key];
  }
  delete draft.regex;delete draft.editor;
  if(!draft.resources){
    draft.resources=await snapshotCaptureResources(env,context,undefined,{editing:true});
    if(existing){
      warnings.push('旧快照未保存世界书条目配置和正则，本次已从当前设置补齐；请检查后保存。');
      draft.resources.worlds.global=[...draft.worldNames];
      draft.resources.worldEntries=await snapshotReadBooks(env,draft.worldNames,context);
      const preset=draft.presetName===context.presetName?env.openai.oai_settings:readPresetByName(env.manager,draft.presetName);
      draft.resources.regex.preset=captureRegexSwitches(preset?.extensions?.regex_scripts||[]);
    }else draft.worldNames=[...draft.resources.worlds.global];
  }
  if(draft.resources.worlds.character?.length||draft.resources.worlds.chat?.length)warnings.push('快照现在仅保存全局世界书，旧版角色与聊天附加挂载不再应用。');
  // 编辑时可查看并取消有问题的世界书；保存、分享和应用仍严格校验所选范围。
  draft.resources=normalizeSnapshotResources(draft.resources,{editing:true});
  const preset=draft.presetName===context.presetName?env.openai.oai_settings:readPresetByName(env.manager,draft.presetName);
  if(!preset)throw new Error('找不到预设「'+draft.presetName+'」');
  if (!draft.scope.regex) draft.resources.regex={global:captureRegexSwitches(snapshotRegexSources(env,preset).global),preset:[],character:[]};
  const groups=draft.presetName===context.presetName?snapshotGroups(env):preset.extensions?.baibaiToolkit?.presetPromptGroups;
  const editor={...snapshotPresetEditor(draft,preset,groups),regex:{},regexGroups:{}};
  if(!draft.scope.presetRegex)draft.presetRegex=capturePresetRegex(preset.extensions?.regex_scripts||[],{apiId:'openai',presetName:draft.presetName});
  // 已启用的新能力保持原记录；定义变化需用户明确重新读取，不用新内容冒充旧开关。
  const presetView=regexEditor(preset.extensions?.regex_scripts||[],snapshotRegexGroups(env,'preset',draft.presetName,preset),draft.presetRegex?.switches||[]);
  editor.regex.preset=presetView.entries;editor.regexGroups.preset=presetView.groups;
  for(const [scope,scripts] of [['global',snapshotRegexSources(env,preset).global]]){
    const view=regexEditor(scripts,snapshotRegexGroups(env,scope,draft.presetName,preset),draft.resources.regex[scope]);
    editor.regex[scope]=view.entries;editor.regexGroups[scope]=view.groups;
  }
  const available=draft.resources.worlds.global.filter(name=>env.world.world_names.includes(name));
  editor.worldEntries=await snapshotReadBooks(env,available,context,true);
  for(const name of draft.resources.worlds.global)if(!available.includes(name))warnings.push('世界书「'+name+'」已缺失，可取消挂载后保存。');
  assertSnapshotContext(env,payload.contextKey);
  const {preset_names}=env.manager.getPresetList();
  return clone({draft,editor,reasoning,presets:Array.isArray(preset_names)?preset_names:Object.keys(preset_names||{}),worldNames:env.world.world_names||[],context,warnings});
}

function assertSnapshotContext(env, key) {
  if (!key || snapshotContext(env).key !== key) throw new Error('当前聊天或预设已切换，请重新操作');
}

function assertSnapshotScope(env, scope, presetName) {
  const current = snapshotContext(env);
  if (current.scope !== scope || (presetName && current.presetName !== presetName)) {
    const error = new Error('聊天或预设已切换，已取消过期的快照操作');
    error.name = 'SnapshotContextChanged';
    throw error;
  }
}

function assertSnapshotIdle(env) {
  if (env.script.isGenerating?.() || env.script.is_send_press) {
    const error = new Error('正在生成回复，请结束后再应用快照');
    error.name = 'SnapshotGenerationActive';
    throw error;
  }
}

function snapshotSettings(env) {
  if (env.script.main_api !== 'openai') throw new Error('请先切换到聊天补全（Chat Completion）模式');
  const settings = env.openai.oai_settings;
  if (settings?.preset_settings_openai !== snapshotContext(env).presetName) throw new Error('预设尚未加载完成，请稍后重试');
  const manager = env.openai.promptManager;
  const orderCharacterId = manager?.activeCharacter?.id ?? manager?.configuration?.promptOrder?.dummyId;
  snapshotOrder(settings, orderCharacterId);
  return {settings, orderCharacterId};
}

function baiBaiState() {
  const value = globalThis.__baiBaiToolkitExtensionInstalled;
  return value && typeof value === 'object' ? value : null;
}

function snapshotGroups(env) {
  if (nativeGroupController?.owns('preset')) return env.openai.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups || null;
  const bai = baiBaiState();
  const name = snapshotLocation(env).presetName;
  if (bai?.presetPromptGroupRuntimePresetName === name && Array.isArray(bai.presetPromptGroupRuntimeState?.groups)) return bai.presetPromptGroupRuntimeState;
  return env.openai.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups || null;
}

function selectedSnapshotWorlds(env) {
  const value = env.world.selected_world_info ?? env.world.getWorldInfoSettings?.().world_info?.globalSelect;
  if (!Array.isArray(value)) throw new Error('无法读取当前全局世界书挂载');
  return [...value];
}

async function snapshotList(env) {
  const store = snapshotStore(env), context = snapshotContext(env,true);
  try {context.reasoning=(await readSnapshotReasoning()).current;} catch(error) {context.reasoningError=error.message;}
  try {context.presetNames = snapshotPresetNames(env.manager);} catch {context.presetNames = null;}
  const active = resolveSnapshotBinding(store, context.canBindChat ? context.chatBindingId : null, context.characterKey);
  return clone({snapshots: store.snapshots, folders:store.folders||[], context, activeBinding: active ? {id: active.snapshot.id, name: active.snapshot.name, source: active.source} : null, busy: snapshotBusy > 0, persistence: snapshotPersistenceStatus.get(store) || null});
}

async function readSnapshotPersistence(env, url, body, {timeoutMs = 8000, label} = {}) {
  const getHeaders = env.script.getRequestHeaders || globalThis.SillyTavern?.getContext?.().getRequestHeaders;
  if (typeof getHeaders !== 'function') throw new Error('酒馆未提供保存核验接口，请更新酒馆后重试');
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const response = await fetch(url, {method: 'POST', headers: getHeaders(), body: JSON.stringify(body), cache: 'no-cache', signal: abort.signal});
    if (!response.ok) throw new Error(label ? label+'读取失败（HTTP '+response.status+'），请检查酒馆服务后重试' : '保存后读取失败，请检查服务器连接');
    return await response.json();
  } catch (error) {
    const importHint = label?.startsWith('世界书') ? '，或导入世界书 JSON' : '';
    if (label && abort.signal.aborted) throw new Error(label+'读取超时（'+Math.ceil(timeoutMs/1000)+' 秒），请保持酒馆在前台后重试'+importHint);
    if (label && error.name === 'AbortError') throw new Error(label+'读取被中断，请保持酒馆在前台后重试'+importHint);
    throw error;
  } finally {clearTimeout(timer);}
}

async function saveSnapshotSettings(env, verifySwitches = false, reasoning = null, {allowUnverified = false, verifyOnly = false} = {}) {
  // JSON object key order is not persisted content; array order and values remain significant.
  const fingerprint = data => JSON.stringify(data, (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  const store = snapshotStore(env), expectedStore = fingerprint(store);
  const expectedLinks = fingerprint(env.extensions.extension_settings[API_BINDINGS_KEY] || []);
  // 保存快照库与应用快照是不同操作；后者仍要求完整核验，不能以待核验代替成功。
  const canKeepUnverified = allowUnverified && !verifySwitches && !reasoning;
  const unverified = detail => {
    const status = {verified:false, message:'保存请求已提交，但暂时无法确认保存结果；当前页面保留改动，请勿重复创建，可稍后重新核验。'+detail};
    snapshotPersistenceStatus.set(store, status);
    return status;
  };
  const settings = env.openai.oai_settings;
  const expectedOrder = verifySwitches ? fingerprint(settings.prompt_order) : null;
  const expectedGroups = verifySwitches ? fingerprint(settings.extensions?.baibaiToolkit?.presetPromptGroups || null) : null;
  const expectedWorlds = verifySwitches ? fingerprint(selectedSnapshotWorlds(env)) : null;
  const expectedResources = verifySwitches ? fingerprint({global:env.extensions.extension_settings.regex || [],preset:settings.extensions?.regex_scripts || [],charLore:snapshotWorldSettings(env)?.charLore || []}) : null;
  const expectedReasoning = reasoning?.current();
  if (!verifyOnly) await env.script.saveSettings();
  // Native saveSettings can return before a debounced save, or swallow a write failure.
  // Wait by reading only: never retry a write that could overwrite another editor's changes.
  // 请求与重试共用 20 秒预算；正常读取一旦匹配即返回。
  const deadline = Date.now() + 20000;
  let mismatch = '未确认快照保存成功：回读内容与本次快照不一致。请等待酒馆完成保存后重试；若持续出现，请刷新后核对快照是否存在';
  let unreadable = null;
  for (const delay of [0, 250, 750, 1500, 1500, 3000, 5000, 7000]) {
    if (Date.now() + delay >= deadline) break;
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    let persisted;
    try {
      const result = await readSnapshotPersistence(env, '/api/settings/get', {}, {timeoutMs: remaining, label: '快照保存核验'});
      persisted = typeof result?.settings === 'string' ? JSON.parse(result.settings) : result?.settings;
      if (result?.bootstrap?.partial || !persisted || typeof persisted !== 'object' || Array.isArray(persisted)
        || !persisted.extension_settings || typeof persisted.extension_settings !== 'object' || Array.isArray(persisted.extension_settings)) throw new Error('保存核验返回的数据不完整');
      unreadable = null;
    } catch (error) {
      if (!canKeepUnverified) throw error;
      unreadable = error;
      continue;
    }
    if (fingerprint(persisted?.extension_settings?.[SNAPSHOT_KEY]) !== expectedStore) {
      mismatch = '未确认快照保存成功：回读内容与本次快照不一致。请等待酒馆完成保存后重试；若持续出现，请刷新后核对快照是否存在';
    } else if (fingerprint(persisted.extension_settings[API_BINDINGS_KEY] || []) !== expectedLinks) {
      mismatch = '未确认快照 API 绑定关系保存成功，请刷新后核对';
    } else if (verifySwitches && (fingerprint(persisted?.oai_settings?.prompt_order) !== expectedOrder
      || fingerprint(persisted?.oai_settings?.extensions?.baibaiToolkit?.presetPromptGroups || null) !== expectedGroups
      || fingerprint(persisted?.world_info_settings?.world_info?.globalSelect || []) !== expectedWorlds)) {
      mismatch = '未确认开关和世界书保存成功，请检查当前设置后重试';
    } else if (verifySwitches && fingerprint({global:persisted?.extension_settings?.regex || [],preset:persisted?.oai_settings?.extensions?.regex_scripts || [],charLore:persisted?.world_info_settings?.world_info?.charLore || []}) !== expectedResources) {
      mismatch = '未确认正则和角色附加世界书保存成功';
    } else if (reasoning && (!reasoning.matches(expectedReasoning) || !sameSnapshotReasoning(persisted?.power_user?.reasoning, expectedReasoning))) {
      mismatch = '未确认自动解析设置保存成功，请核对当前设置后重试';
    } else {
      snapshotPersistenceStatus.delete(store);
      return {verified:true};
    }
  }
  if (canKeepUnverified && (unreadable || verifyOnly)) return unverified(unreadable ? '（保存结果读取暂不可用）' : mismatch);
  throw new Error(mismatch);
}

async function saveSnapshotMetadata(env, context, metadata, verifyWorld = false) {
  const expected = JSON.stringify(metadata[SNAPSHOT_KEY] || null);
  const worldKey=env.world.METADATA_KEY || 'world_info', expectedWorld=metadata[worldKey] || null;
  await env.script.saveMetadata();
  assertSnapshotScope(env, context.scope);
  const group = !context.characterKey;
  const body = group ? {id: context.chatName} : {ch_name: context.characterName, avatar_url: context.characterKey, file_name: context.chatName};
  const persisted = await readSnapshotPersistence(env, group ? '/api/chats/group/get' : '/api/chats/get', body);
  assertSnapshotScope(env, context.scope);
  if (!Array.isArray(persisted) || JSON.stringify(persisted[0]?.chat_metadata?.[SNAPSHOT_KEY] || null) !== expected) throw new Error('未确认聊天绑定保存成功，请检查连接并重新绑定');
  if (verifyWorld && (persisted[0]?.chat_metadata?.[worldKey] || null)!==expectedWorld) throw new Error('未确认聊天世界书保存成功');
}

async function writeSnapshotResource(env, url, body, label) {
  const getHeaders=env.script.getRequestHeaders || globalThis.SillyTavern?.getContext?.().getRequestHeaders;
  if (typeof getHeaders!=='function') throw new Error('酒馆未提供资源保存接口');
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),8000);
  try {
    const response=await fetch(url,{method:'POST',headers:getHeaders(),body:JSON.stringify(body),signal:abort.signal});
    if (!response.ok) throw new Error(label+'保存失败（HTTP '+response.status+'）');
  } catch (cause) {
    if (!abort.signal.aborted) throw cause;
    const error=new Error(label+'保存等待超时（8 秒），请先核对酒馆中的保存结果',{cause});
    error.name='TimeoutError';
    throw error;
  } finally {clearTimeout(timer);}
}
async function writeSnapshotBook(env, name, data) {
  // 直接调用原生端点以检查 HTTP 状态，避免 saveWorldInfo 取消其他书的共享延迟保存。
  await writeSnapshotResource(env,'/api/worldinfo/edit',{name,data},'世界书「'+name+'」');
  const persisted=await readSnapshotPersistence(env,'/api/worldinfo/get',{name});
  if (JSON.stringify(persisted)!==JSON.stringify(data)) throw new Error('世界书「'+name+'」保存核验失败');
  env.world.worldInfoCache.set(name,clone(data));
  const event=env.script.event_types?.WORLDINFO_UPDATED;
  if (event) await env.script.eventSource.emit(event,name,clone(data));
  const selected=document.querySelector('#world_editor_select')?.value;
  if (selected!==undefined && selected!=='' && env.world.world_names[Number(selected)]===name) await env.world.showWorldEditor?.(name);
}
function patchSnapshotRegexArray(current, saved, scope) {
  // 保留原生正则列表事件闭包引用的对象；仅改变开关，不替换表达式与排序。
  const states=new Map(captureRegexSwitches(saved).map(item=>[item.id,item.enabled]));
  const records=captureRegexSwitches(current);
  for (let i=0;i<current.length;i++) if(states.has(records[i].id)) {
    current[i].disabled=!states.get(records[i].id);
    const container=document.getElementById(({global:'saved_regex_scripts',preset:'saved_preset_scripts',character:'saved_scoped_scripts'})[scope]);
    const row=container && [...container.querySelectorAll('[id]')].find(node=>node.id===current[i].id);
    const checkbox=row?.querySelector('.disable_regex');if(checkbox)checkbox.checked=current[i].disabled;
  }
  return current;
}
function rollbackSnapshotRegexArray(current, before, after, scope) {
  const old=new Map(before.map(item=>[item.id,item.enabled]));
  const expected=new Map(captureRegexSwitches(after).map(item=>[item.id,item.enabled]));
  const restore=captureRegexSwitches(current).filter(item=>old.has(item.id)&&old.get(item.id)!==expected.get(item.id)&&item.enabled===expected.get(item.id)).map(item=>({...item,enabled:old.get(item.id)}));
  patchSnapshotRegexArray(current,restoreRegexSwitches(restore,current).scripts,scope);
}
function journalPresetRegex(current, after, owner, journal) {
  // 按对象及定义持有修改所有权；失败时不覆盖第三方替换的规则或新增字段。
  const changes=current.map((script,i)=>({script,before:script.disabled,had:Object.hasOwn(script,'disabled'),after:after[i].disabled,fingerprint:capturePresetRegex([script],owner).switches[0].definitionFingerprint}));
  journal.push(async()=>{
    for(const change of changes){
      if(!current.includes(change.script)||change.script.disabled!==change.after||capturePresetRegex([change.script],owner).switches[0].definitionFingerprint!==change.fingerprint)continue;
      if(change.had)change.script.disabled=change.before;else delete change.script.disabled;
    }
    patchSnapshotRegexArray(current,current,'preset');
  });
}
function syncSnapshotRegexCaches(env, context, plans, journal) {
  const runtime=baiBaiState()?.regexQuickOperationOptimization;
  if(!runtime)return;
  const seen=new Set(Object.values(snapshotRegexSources(env)).flat());
  for(const scope of Object.keys(plans)){
    const key=scope==='global'?'global':scope==='preset'?'preset:openai:'+context.presetName:'scoped:'+context.characterKey;
    const arrays=[],pending=runtime.pendingRegexScriptSaves?.get?.(key);
    if(Array.isArray(pending?.scripts))arrays.push(pending.scripts);
    // Vue 模型只同步仍对应当前宿主条目的副本，分组归属与顺序保持原样。
    const list=runtime.vueManager?.state?.lists?.[scope==='character'?'scoped':scope];
    for(const group of list?.groups||[])if(Array.isArray(group.scripts))arrays.push(group.scripts);
    for(const array of arrays){
      const records=array.filter(record=>{if(seen.has(record))return false;seen.add(record);return true;});
      if(!records.length)continue;
      const owner={apiId:'openai',presetName:context.presetName};
      // Rollback owns only switches. Never clone reactive UI/cache metadata merely
      // to retain the previous enabled state; preset records journal their fields.
      const before=scope==='preset'?null:captureRegexSwitches(records),after=scope==='preset'?restorePresetRegex(capturePresetRegex(plans[scope].scripts,owner),records,owner).scripts:restoreRegexSwitches(captureRegexSwitches(plans[scope].scripts),records).scripts;
      if(scope==='preset')journalPresetRegex(records,after,owner,journal);
      else journal.push(async()=>rollbackSnapshotRegexArray(records,before,after,scope));
      patchSnapshotRegexArray(records,after,scope);
    }
  }
}
function syncSnapshotOriginalBook(env, data, saved) {
  if (!data.originalData || typeof env.world.setWIOriginalDataValue!=='function') return;
  const restored=new Map(saved.entries.map(item=>[item.uid,item.settings]));
  for (const [key,entry] of Object.entries(data.entries)) {
    const uid=entry.uid ?? key, settings=restored.get(String(uid));
    if (!settings) continue;
    for (const [field,path] of Object.entries(env.world.originalWIDataKeyMap || {})) {
      if (!['content','comment','enabled'].includes(field) && Object.hasOwn(settings,field)) env.world.setWIOriginalDataValue(data,uid,path,entry[field]);
    }
    if (Object.hasOwn(settings,'disable')) env.world.setWIOriginalDataValue(data,uid,'enabled',!entry.disable);
    if (Object.hasOwn(settings,'position')) env.world.setWIOriginalDataValue(data,uid,'position',entry.position===0?'before_char':'after_char');
  }
}
async function writeSnapshotCharacterRegex(env, character, scripts) {
  await writeSnapshotResource(env,'/api/characters/merge-attributes',{avatar:character.avatar,data:{extensions:{regex_scripts:scripts}}},'角色正则');
  const persisted=await readSnapshotPersistence(env,'/api/characters/get',{avatar_url:character.avatar});
  if (JSON.stringify(persisted?.data?.extensions?.regex_scripts || [])!==JSON.stringify(scripts)) throw new Error('角色正则保存核验失败');
  character.data ??= {};character.data.extensions ??= {};
  character.data.extensions.regex_scripts=patchSnapshotRegexArray(character.data.extensions.regex_scripts || [],scripts,'character');
  if (character.json_data) {
    const json=JSON.parse(character.json_data);json.data ??= {};json.data.extensions ??= {};json.data.extensions.regex_scripts=clone(scripts);character.json_data=JSON.stringify(json);
    if (snapshotCharacter(env)===character) {const input=document.querySelector('#character_json_data');if(input)input.value=character.json_data;}
  }
}
async function prepareSnapshotResources(env, snapshot, context, allowMissingWorlds) {
  if (!snapshot.resources) return null;
  const resources=normalizeSnapshotResources(snapshot.resources);
  const scope=snapshotScope(snapshot);
  if (env.script.menu_type==='create') throw new Error('请先退出角色创建界面再应用快照');
  if (!context.canBindCharacter && resources.regex.character.length) throw new Error('此快照包含角色正则，请先打开角色');
  if (scope.worlds && !snapshotWorldSettings(env)) throw new Error('世界书挂载设置尚未就绪');
  if (resources.worldEntries.length && typeof env.world.worldInfoCache?.set!=='function') throw new Error('当前酒馆不支持同步世界书缓存，请更新酒馆');
  const books=[],warnings=[];
  for (const saved of resources.worldEntries) {
    if (!env.world.world_names.includes(saved.name)) {if(allowMissingWorlds)continue;throw new Error('找不到世界书「'+saved.name+'」');}
    // 等待原生编辑器的延迟保存，避免快照写入随后被旧缓存覆盖。
    let current, disk;const deadline=Date.now()+3500;
    do {
      assertSnapshotScope(env,context.scope,context.presetName);
      current=await withSnapshotTimeout(env.world.loadWorldInfo(saved.name),'世界书读取超时，请检查连接后重试');
      disk=await readSnapshotPersistence(env,'/api/worldinfo/get',{name:saved.name});
      if (JSON.stringify(current)===JSON.stringify(disk)) break;
      if (Date.now()>=deadline) throw new Error('世界书「'+saved.name+'」仍有未保存修改，请保存后重试');
      await new Promise(resolve=>setTimeout(resolve,100));
    } while (true);
    if (snapshot.importedShare===true) assertNoShareConflicts(shareBookChecks(saved,shareBookIndex(current)));
    const plan=restoreWorldEntries(saved,current);syncSnapshotOriginalBook(env,plan.data,saved);
    if (plan.missing.length) warnings.push(saved.name+' 已跳过缺失条目：'+plan.missing.join('、'));
    // The verified disk read is already detached JSON, including current content.
    books.push({name:saved.name,before:disk,after:plan.data});
  }
  assertSnapshotScope(env,context.scope,context.presetName);
  return {resources,books,warnings,scope};
}
async function applySnapshotResources(env, prepared, context, journal) {
  if (!prepared) return [];
  const {resources,books,warnings,scope:included}=prepared;
  const guard=()=>{assertSnapshotScope(env,context.scope,context.presetName);assertSnapshotIdle(env);};
  const sources=snapshotRegexSources(env), regexPlans={};
  if (included.regex) {
  for (const scope of ['global']) {
    regexPlans[scope]=restoreRegexSwitches(resources.regex[scope],sources[scope]);
    if (regexPlans[scope].missing.length) warnings.push('已跳过缺失的'+({global:'全局',preset:'预设',character:'角色'}[scope])+'正则：'+regexPlans[scope].missing.join('、'));
  }
  const previousGlobal=captureRegexSwitches(sources.global);
  journal.push(async()=>{
    // 回滚持有的原始记录引用，不把整个新聊天/新预设设置替换成旧副本。
    // 正则只有两种状态：若已被外部改回原值，不再写入。
    if(env.extensions.extension_settings.regex===sources.global)rollbackSnapshotRegexArray(sources.global,previousGlobal,regexPlans.global.scripts,'global');


  });
  syncSnapshotRegexCaches(env,context,regexPlans,journal);
  env.extensions.extension_settings.regex=patchSnapshotRegexArray(sources.global,regexPlans.global.scripts,'global');

  }
  for (const book of books) {
    guard();
    if (JSON.stringify(book.before)===JSON.stringify(book.after)) continue;
    journal.push(async()=>{
      const current=await readSnapshotPersistence(env,'/api/worldinfo/get',{name:book.name});
      if(JSON.stringify(current)===JSON.stringify(book.before)){env.world.worldInfoCache.set(book.name,clone(book.before));return;}
      if(JSON.stringify(current)!==JSON.stringify(book.after))throw new Error('世界书已被外部修改，保留新内容');
      await writeSnapshotBook(env,book.name,book.before);
    });
    await writeSnapshotBook(env,book.name,book.after);guard();
  }
  return warnings;
}

function applySnapshotPresetRegex(env, saved, context, journal) {
  const owner={apiId:'openai',presetName:context.presetName},current=snapshotRegexSources(env).preset;
  const native=env.manager.readPresetExtensionField?.({path:'regex_scripts'});
  if(typeof env.manager.readPresetExtensionField!=='function'||JSON.stringify(native??[])!==JSON.stringify(current))throw new Error('预设正则执行源未就绪，请等待酒馆加载完成后重试');
  const plan=restorePresetRegex(saved,current,owner);
  journalPresetRegex(current,plan.scripts,owner,journal);
  syncSnapshotRegexCaches(env,context,{preset:plan},journal);
  patchSnapshotRegexArray(current,plan.scripts,'preset');
  const warnings=[];
  if(plan.missing.length)warnings.push('已跳过缺失的预设正则：'+plan.missing.join('、'));
  if(current.length&&!env.extensions.extension_settings.preset_allowed_regex?.openai?.includes(context.presetName))warnings.push('预设正则开关已切换，但此预设尚未在酒馆授权启用；请通过酒馆授权后使用。');
  return warnings;
}

function snapshotSerial(action, notify = true) {
  const run = snapshotQueue.then(async () => {
    snapshotBusy++;
    try { return await action(); }
    finally { snapshotBusy--; if (notify) snapshotNotify(typeof notify === 'object' ? notify : undefined); }
  });
  snapshotQueue = run.catch(() => {});
  return run;
}

async function withSnapshotTimeout(promise, message, ms = 8000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {timer = setTimeout(() => reject(new Error(message)), ms);})]); }
  finally { clearTimeout(timer); }
}

async function settleBaiBai(env, context) {
  const regex=baiBaiState()?.regexQuickOperationOptimization;
  if(regex?.regexChangesSavePromise)await withSnapshotTimeout(regex.regexChangesSavePromise,'柏宝箱仍在保存正则，请稍后重试');
  if(regex?.vueManager?.dragging||regex?.regexChangesSaveInFlight)throw new Error('柏宝箱正则正在调整，请稍后重试');
  const vue = baiBaiState()?.__baiBaiToolkitPresetVueListManager;
  if (vue?.pendingChangesSavePromise) await withSnapshotTimeout(vue.pendingChangesSavePromise, '柏宝箱仍在保存，请稍后重试');
  const writing = vue?.openAiPresetSaveRequestStates?.get?.(context.presetName)?.promise;
  if (writing) await withSnapshotTimeout(writing, '柏宝箱仍在写入预设，请稍后重试');
  assertSnapshotScope(env, context.scope, context.presetName);
  // 正在拖拽的排序尚未落盘时不抓取中间状态；由用户松开后重试。
  if (vue?.state?.dragging || vue?.pendingOrderSave || vue?.saveFrame != null || vue?.saveTimer != null) throw new Error('预设条目正在排序，请松开拖拽并稍后重试');
}

async function waitSnapshotPreset(env, context) {
  if(typeof env.openai.getPresetApplicationPromise==='function')await withSnapshotTimeout(env.openai.getPresetApplicationPromise(),'酒馆预设仍在加载，请加载完成后重试');
  if (snapshotPresetLoads > 0) {
    let resolve;
    try {
      await withSnapshotTimeout(new Promise(done => {resolve = done; snapshotPresetWaiters.add(done);}), '酒馆预设仍在加载，请加载完成后重试');
    } finally {snapshotPresetWaiters.delete(resolve);}
  }
  assertSnapshotScope(env, context.scope, context.presetName);
}

async function selectSnapshotPreset(env, name, scope, waitRegex = false) {
  if (snapshotContext(env).presetName === name) return;
  const {preset_names: names} = env.manager.getPresetList();
  const value = Array.isArray(names) ? names.indexOf(name) : (Object.hasOwn(names || {}, name) ? names[name] : undefined);
  if (value === undefined || value === -1) throw new Error('找不到预设「'+name+'」，请点击快照卡片上预设名称旁的警示标志重新指定预设');
  const complete=waitRegex&&typeof env.openai.getPresetApplicationPromise==='function';
  const events = env.script.eventSource, type = waitRegex&&!complete?env.script.event_types?.PRESET_CHANGED:env.script.event_types?.OAI_PRESET_CHANGED_AFTER;
  if (!events?.on || !type || !env.manager.selectPreset) throw new Error('当前酒馆不支持等待预设切换，请手动选择预设后重试');
  let listener, timer;
  try {
    await new Promise((resolve, reject) => {
      listener = (event) => {
        if(waitRegex&&!complete&&event&&(event.apiId!=='openai'||event.name!==name))return;
        try { assertSnapshotScope(env, scope, name); resolve(); } catch (error) { reject(error); }
      };
      events.on(type, listener);
      timer = setTimeout(() => reject(new Error('预设加载超时，请确认酒馆预设状态后重试')), 8000);
      try { env.manager.selectPreset(String(value)); } catch (error) { reject(error); }
    });
    if(complete)await withSnapshotTimeout(env.openai.getPresetApplicationPromise(),'预设正则列表仍在加载，请完成后重试');
    assertSnapshotScope(env, scope, name);
  } finally {
    clearTimeout(timer);
    if (listener) (events.removeListener || events.off)?.call(events, type, listener);
  }
}

function snapshotWorldSelection(env, names) {
  const catalog = env.world.world_names;
  if (!Array.isArray(catalog)) throw new Error('全局世界书列表尚未就绪');
  if (!Array.isArray(names) || names.some(name => !catalog.includes(name))) throw new Error('要挂载的世界书已不存在，请刷新快照列表后重试');
  selectedSnapshotWorlds(env);
  if (!snapshotWorldSettings(env)) throw new Error('无法读取全局世界书设置');
  const select = document.getElementById('world_info');
  const options = [...(select?.options || [])], available = new Set(options.map(option => option.value));
  const ready = !!select && catalog.every((_, index) => available.has(String(index)));
  const native = !ready || typeof env.world.onWorldInfoChange !== 'function';
  if (native && typeof env.world.updateWorldInfoSettings !== 'function') throw new Error('酒馆全局世界书选择器尚未就绪');
  return {select, options, native, values:new Set(names.map(name => String(catalog.indexOf(name))))};
}

function sameSnapshotWorlds(actual, expected) {
  return actual.length === expected.length && actual.every(name => expected.includes(name));
}

// TT 可暂时卸载关闭的世界书面板。仅等该面板恢复后同步一次外观，不监听整页或重新应用快照。
let snapshotWorldUiWatch = null;
function syncSnapshotWorldSelector(env) {
  snapshotWorldUiWatch?.disconnect();
  snapshotWorldUiWatch = null;
  const sync = () => {
    const select = document.getElementById('world_info'), catalog = env.world.world_names;
    if (!select || !Array.isArray(catalog)) return false;
    const options = [...select.options], available = new Set(options.map(option => option.value));
    if (!catalog.every((_, index) => available.has(String(index)))) return false;
    const names = selectedSnapshotWorlds(env);
    for (const option of options) option.selected = names.includes(catalog[Number(option.value)]);
    globalThis.jQuery?.(select)?.trigger?.('change.select2');
    return true;
  };
  if (sync()) return;
  const root = document.getElementById('WorldInfo') || document.getElementById('world_info');
  if (!root || typeof MutationObserver === 'undefined') return;
  const observer = new MutationObserver(() => {
    try {
      if (!sync()) return;
    } catch (error) {
      console.warn(`[${APP_ID}] world selector refresh unavailable`, error);
    }
    observer.disconnect();
    if (snapshotWorldUiWatch === observer) snapshotWorldUiWatch = null;
  });
  snapshotWorldUiWatch = observer;
  observer.observe(root, {childList:true, subtree:true});
}

function setSnapshotWorlds(env, names) {
  const {select, options, native, values} = snapshotWorldSelection(env, names);
  if (native) {
    // 原生数据接口不依赖面板 DOM；不传其他设置，也不直接修改导出的 live binding。
    env.world.updateWorldInfoSettings({}, [...names]);
  } else {
    for (const option of options) option.selected = values.has(option.value);
    env.world.onWorldInfoChange('__notSlashCommand__');
  }
  if (!sameSnapshotWorlds(selectedSnapshotWorlds(env), names)) throw new Error('未确认全局世界书挂载已切换');
  // 取消原生挂载的延迟同步，再由现有事务保存并读盘核验；角色附加书等字段保留。
  env.world.flushPendingWorldInfoSettings?.();
  snapshotWorldSettings(env).globalSelect = selectedSnapshotWorlds(env);
  if (native) {
    syncSnapshotWorldSelector(env);
    const type = env.script?.event_types?.WORLDINFO_SETTINGS_UPDATED;
    if (type) {
      // 与原生选择框相同，仅发设置变更通知；监听器失败不代表挂载或持久化失败。
      try {Promise.resolve(env.script.eventSource?.emit(type)).catch(error => console.warn(`[${APP_ID}] world settings notification failed`, error));}
      catch (error) {console.warn(`[${APP_ID}] world settings notification failed`, error);}
    }
    return;
  }
  snapshotWorldUiWatch?.disconnect();
  snapshotWorldUiWatch = null;
  // 仅通知 Select2 更新选择外观，避免重复触发酒馆挂载处理。
  globalThis.jQuery?.(select)?.trigger?.('change.select2');
}

// 同步当前预设的所有活动副本和已存在的待保存副本，不创建或清除其他预设的待保存任务。
function patchSnapshotSwitches(env, plan, orderCharacterId, undo) {
  const changed = new WeakSet();
  const write = (object, enabled) => {
    if (!object || changed.has(object) || object.enabled === enabled) return;
    changed.add(object);
    const before = object.enabled, had = Object.hasOwn(object, 'enabled');
    undo.push(() => {if(object.enabled!==enabled)return;if (had) object.enabled = before; else delete object.enabled;});
    object.enabled = enabled;
  };
  const entries = new Map(plan.entries.map(item => [item.identifier, item.enabled]));
  const groups = new Map(plan.groups.map(item => [item.id, item.enabled]));
  const patchOrder = lists => {
    for (const node of Array.isArray(lists) ? lists : []) if (String(node?.character_id) === String(orderCharacterId)) {
      for (const item of node.order || []) if (entries.has(item?.identifier)) write(item, entries.get(item.identifier));
    }
  };
  const patchGroups = state => {for (const group of state?.groups || []) if (groups.has(String(group.id))) write(group, groups.get(String(group.id)));};
  const settings = env.openai.oai_settings, service = env.openai.promptManager?.serviceSettings;
  patchOrder(settings.prompt_order); patchOrder(service?.prompt_order);
  patchGroups(settings.extensions?.baibaiToolkit?.presetPromptGroups); patchGroups(service?.extensions?.baibaiToolkit?.presetPromptGroups);
  const bai = baiBaiState(), name = snapshotContext(env).presetName;
  if (bai?.presetPromptGroupRuntimePresetName === name) patchGroups(bai.presetPromptGroupRuntimeState);
  const vue = bai?.__baiBaiToolkitPresetVueListManager;
  patchOrder(vue?.pendingPresetPromptServiceSaves?.get?.(name)?.promptOrder);
  const pendingGroup = vue?.pendingPresetPromptGroupSaves?.get?.(name);
  patchGroups(pendingGroup?.groupState);
  if (pendingGroup) {
    const previous = pendingGroup.syncKey;
    undo.push(() => {pendingGroup.syncKey = previous;});
    pendingGroup.syncKey = `${name}:${JSON.stringify(pendingGroup.groupState)}`;
  }
  // Vue 可持有成员镜像；在重绘前同步，防止延迟排序保存重新带回旧开关。
  const patchItems = items => {
    for (const item of Array.isArray(items) ? items : []) {
      if (item.type === 'group') {
        if (groups.has(String(item.groupId))) {write(item, groups.get(String(item.groupId))); write(item.group, groups.get(String(item.groupId)));}
        patchItems(item.items);
      } else {
        const id = item.prompt?.identifier || item.identifier || item.id;
        if (entries.has(id)) {write(item, entries.get(id)); write(item.orderEntry, entries.get(id));}
      }
    }
  };
  patchItems(vue?.state?.items);
}

async function refreshSnapshotPrompts(env) {
  if (snapshotPresetLoads > 0) {
    const error = new Error('预设正在重新加载，请完成后重新应用快照');
    error.name = 'SnapshotContextChanged';
    throw error;
  }
  // 这里只重绘开关（柏宝箱也通过 render hook 同步列表）。原生切换已发出生命周期事件；
  // 再发 AFTER 会让刚启动的预设脚本执行离开预设的清理，移除悬浮入口但仍显示启用。
  await env.openai.promptManager?.render?.(false);
}

async function applySettingsSnapshot(env, snapshot, payload, automatic = false) {
  snapshot=selectSnapshotScope(snapshot);
  if(snapshot.resources)snapshot={...snapshot,resources:normalizeSnapshotResources(snapshot.resources)};
  validateSnapshot(snapshot);
  const reasoning = snapshot.reasoning === undefined ? null : await snapshotReasoningEnvironment();
  const included=snapshotScope(snapshot);
  const context = snapshotContext(env);
  assertSnapshotContext(env, payload.contextKey);
  await waitSnapshotPreset(env, context);
  const current = included.preset ? snapshotSettings(env) : {settings:env.openai.oai_settings};
  assertSnapshotIdle(env);
  const targetName = included.preset ? snapshot.presetName : context.presetName;
  const targetPreset = included.preset ? readPresetByName(env.manager, targetName) : current.settings;
  if (included.preset && !targetPreset) throw new Error('找不到预设「'+snapshot.presetName+'」，请点击快照卡片上预设名称旁的警示标志重新指定预设');
  if (snapshot.importedShare===true) assertSharedSwitches(env,snapshot,context.presetName,()=>snapshotGroups(env),current.orderCharacterId);
  if (included.worlds && !Array.isArray(env.world.world_names)) throw new Error('全局世界书列表尚未就绪');
  if(included.presetRegex)restorePresetRegex(snapshot.presetRegex,(context.presetName===targetName?current.settings:targetPreset)?.extensions?.regex_scripts||[],{apiId:'openai',presetName:targetName});
  // 先在当前/目标数据上验证节点，不能先切换预设再发现这份快照不可恢复。
  planSnapshotRestore(snapshot, {settings: context.presetName === snapshot.presetName ? current.settings : targetPreset, orderCharacterId: current.orderCharacterId, groupState: null, worldNames: env.world.world_names});
  const allWorldNames=snapshot.resources ? [...new Set(Object.values(snapshot.resources.worlds).flat())] : snapshot.worldNames;
  const missingWorldNames = allWorldNames.filter(name => !env.world.world_names.includes(name));
  if (missingWorldNames.length && !payload.allowMissingWorlds) {
    if (automatic) throw new Error('快照「'+snapshot.name+'」缺少世界书：'+missingWorldNames.join('、')+'；已保留当前设置');
    return {warnings: [], needsConfirmation: true, missingWorldNames};
  }
  if (included.worlds) snapshotWorldSelection(env, snapshot.worldNames.filter(name => env.world.world_names.includes(name)));
  const prepared=await prepareSnapshotResources(env,snapshot,context,payload.allowMissingWorlds);
  await settleBaiBai(env, context);
  await selectSnapshotPreset(env, targetName, context.scope, included.presetRegex);
  const target = snapshotContext(env);
  await waitSnapshotPreset(env, target);
  await settleBaiBai(env, target);
  const {settings, orderCharacterId} = included.preset ? snapshotSettings(env) : {settings:env.openai.oai_settings};
  if (snapshot.importedShare===true) assertSharedSwitches(env,snapshot,targetName,()=>snapshotGroups(env),orderCharacterId);
  const plan = planSnapshotRestore(snapshot, {settings, orderCharacterId, groupState: snapshotGroups(env), worldNames: env.world.world_names});
  assertSnapshotIdle(env);
  const worldsBefore = selectedSnapshotWorlds(env);
  assertSnapshotScope(env, context.scope, targetName);
  const switchUndos=[], journal=[];
  let resourceWarnings=[],worldsApplied=false;
  let step='同步预设开关';
  try {
    if (included.preset) patchSnapshotSwitches(env,plan,orderCharacterId,switchUndos);
    step='同步预设正则';
    if(included.presetRegex)resourceWarnings.push(...applySnapshotPresetRegex(env,snapshot.presetRegex,target,journal));
    step='同步世界书和全局正则';
    resourceWarnings.push(...await applySnapshotResources(env,prepared,target,journal));
    assertSnapshotScope(env,context.scope,targetName);
    if (included.worlds) {worldsApplied=true;setSnapshotWorlds(env, plan.worldNames);}
    step='应用推理设置';
    if (reasoning) journal.push(reasoning.apply(snapshot.reasoning));
    step='保存并核对酒馆设置';
    await saveSnapshotSettings(env, true, reasoning);
    assertSnapshotScope(env, context.scope, targetName);
    step='刷新预设列表';
    if (included.preset) await refreshSnapshotPrompts(env);
    assertSnapshotScope(env, context.scope, targetName);
  } catch (cause) {
    // DOMException 的 message 和 name 可以是只读属性。收集恢复结果，保留最初抛出的异常。
    const reason = value => value?.message || (typeof value === 'string' && value) || value?.name || '未知错误';
    const recoveryIssues = [];
    for (const rollback of [...switchUndos,...journal].reverse()) {
      try {
        const pending=rollback();
        if (pending) await pending;
      }
      catch (failure) {recoveryIssues.push('部分设置恢复失败：'+reason(failure));}
    }
    try {
      if(worldsApplied&&sameSnapshotWorlds(selectedSnapshotWorlds(env),plan.worldNames))setSnapshotWorlds(env,worldsBefore);
      const rollbackContext=snapshotContext(env);await waitSnapshotPreset(env,rollbackContext);
      await saveSnapshotSettings(env,true,reasoning);
      if(included.preset&&rollbackContext.scope===context.scope&&rollbackContext.presetName===targetName)await refreshSnapshotPrompts(env);
    } catch (failure) {
      recoveryIssues.push('恢复未完成，请检查当前开关：'+reason(failure));
    }
    let presetStatus='当前预设无法确认';
    try {
      const name=snapshotLocation(env).presetName;
      if (name) presetStatus='当前预设为「'+name+'」';
    } catch { /* 获取预设名失败时仍要报告应用失败的原因。 */ }
    const message=cause?.name==='DataCloneError' ? step+'时无法复制配置。'+reason(cause) : reason(cause);
    const error=new Error([message,...recoveryIssues,presetStatus+'，未确认快照全部应用'].join('；'),{cause});
    error.name=cause?.name || 'Error';
    if (error.name==='SnapshotContextChanged' && (journal.length || recoveryIssues.length)) error.name='SnapshotPartialApply';
    throw error;
  }
  const warnings = resourceWarnings;
  if (plan.missingEntries.length) warnings.push('已跳过不存在的条目：'+plan.missingEntries.join('、'));
  if (plan.missingGroups.length) warnings.push('分组未能恢复（未安装柏宝箱或分组已变更）：'+plan.missingGroups.join('、'));
  if (snapshot.groups.length && env.extensions.extension_settings.baiBaiToolkit?.presetGroupingEnabled === false && !nativeGroupController?.owns('preset')) warnings.push('柏宝箱的预设分组功能已关闭，分组总开关暂不参与生成');
  if (missingWorldNames.length) warnings.push('未挂载缺失世界书：'+missingWorldNames.join('、'));
  return {warnings};
}

// Called only inside the shared queue; invoke low-level operations to avoid recursive binding/queue deadlock.
async function applyLinkedSnapshot(env, snapshot, payload, automatic = false) {
  const link = (env.extensions.extension_settings[API_BINDINGS_KEY] || []).find(item=>item.snapshotId===snapshot.id);
  if (!link) return applySettingsSnapshot(env,snapshot,payload,automatic);
  const scope = snapshotContext(env).scope;
  await handleApiManagerRequest('api-manager-preflight', {id:link.apiId, mode:'both'});
  const result = await applySettingsSnapshot(env,snapshot,payload,automatic);
  if (result.needsConfirmation) return result;
  try {
    assertSnapshotScope(env, scope);
    const api = await handleApiManagerRequest('api-manager-apply', {id:link.apiId, mode:'both'});
    if (!api.connection.ok) result.warnings.push(api.connection.message);
    return {...result, ...api};
  } catch (error) {
    throw new Error('快照已应用，但绑定 API 未完成：'+error.message+'。请核对当前设置后重试');
  }
}

function shareDestination(env) {
  const {scope,presetName}=snapshotLocation(env), manager=env.openai.promptManager;
  const order=manager?.activeCharacter?.id ?? manager?.configuration?.promptOrder?.dummyId;
  const hasOrder=typeof order==='string' && order!=='' || Number.isFinite(order);
  const orderId=hasOrder ? order : 100001;
  return {activeName:presetName,hasOrder,orderId,key:JSON.stringify([scope,presetName,hasOrder,orderId,env.script.main_api])};
}

async function handleSnapshotRequest(method, payload) {
  // User recovery actions invalidate queued automatic work before joining the queue.
  if (method === 'snapshot-delete' || (method === 'snapshot-folder-delete'&&payload.deleteItems===true) || method === 'snapshot-apply' || (method === 'snapshot-bind' && payload.id === null)) {
    snapshotAutoPending = false;
    snapshotAutoToken++;
    clearTimeout(snapshotAutoTimer);
  }
  if (method === 'snapshot-list') {await snapshotQueue; return snapshotList(await snapshotEnvironment());}
  if (method === 'snapshot-preset-options') {
    await snapshotQueue;
    return snapshotPresetNames((await snapshotEnvironment()).manager);
  }
  if (method === 'snapshot-share-export') {
    await snapshotQueue;
    const ids=payload.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length>MAX_SNAPSHOT_SHARE_COUNT || new Set(ids).size!==ids.length) throw new Error('请选择 1–'+MAX_SNAPSHOT_SHARE_COUNT+' 份不同的快照');
    const snapshots=snapshotStore(await snapshotEnvironment()).snapshots;
    const byId=new Map(snapshots.map(item=>[item.id,item]));
    return buildSnapshotShare(ids.map(id=>{
      if (!byId.has(id)) throw new Error('所选快照已删除，请刷新列表');
      return byId.get(id);
    }));
  }
  if (method === 'snapshot-share-preview') {
    const snapshots=readSnapshotShare(payload.bundle);
    await snapshotQueue;
    const env=await snapshotEnvironment(), destination=shareDestination(env);
    const checkContext=()=>{
      if (shareDestination(env).key!==destination.key) throw new Error('聊天、预设或条目节点已切换，请重新预检分享文件');
    };
    const result=await previewSnapshotShare(snapshots,env,{
      ...destination,checkContext,
      activeGroups:()=>{
        if (snapshotPresetLoads>0) throw new Error('当前预设仍在加载');
        return snapshotGroups(env);
      },
      readReasoning:readSnapshotReasoning,
      readBook:(name,remaining)=>withSnapshotTimeout(env.world.loadWorldInfo(name),'世界书读取超时',remaining),
    });
    return {...result,contextKey:destination.key};
  }
  if (method === 'snapshot-reasoning-read') {
    await snapshotQueue;
    const existing = snapshotStore(await snapshotEnvironment()).snapshots.find(item => item.id === payload.id);
    if (!existing) throw new Error('快照已删除，请刷新列表');
    return readSnapshotReasoning(existing.reasoning);
  }
  if (['snapshot-editor','snapshot-draft-preset','snapshot-draft-worlds'].includes(method)) {await snapshotQueue;return readSnapshotEditor(await snapshotEnvironment(),payload);}
  return snapshotSerial(async () => {
    const env = await snapshotEnvironment(), store = snapshotStore(env);
    const context = snapshotContext(env);
    const existing = store.snapshots.find(item => item.id === payload.id);
    if (method === 'snapshot-verify') {
      if (snapshotPersistenceStatus.has(store)) await saveSnapshotSettings(env, false, null, {allowUnverified:true, verifyOnly:true});
      const result = await snapshotList(env); result.busy = false;
      return result;
    }
    if(method==='snapshot-reasoning-template'){
      assertSnapshotContext(env,payload.contextKey);assertSnapshotIdle(env);
      return manageReasoningTemplate(payload,env.script.getRequestHeaders||globalThis.SillyTavern?.getContext?.().getRequestHeaders,async()=>saveSnapshotSettings(env,false,await snapshotReasoningEnvironment()));
    }
    if (method === 'snapshot-apply') {
      if (!existing) throw new Error('快照已删除，请刷新列表');
      assertSnapshotContext(env, payload.contextKey);
      snapshotAutoPending = false;
      snapshotAutoToken++;
      return applyLinkedSnapshot(env, existing, payload);
    }
    if (method === 'snapshot-retarget-preset') {
      assertSnapshotContext(env,payload.contextKey);
      const {oldName,newName} = payload;
      if (!existing || existing.presetName!==oldName || !snapshotScope(existing).preset) throw Error('快照的预设已变化，请刷新后重新选择');
      const active = context.presetName===newName && env.script.main_api==='openai';
      if (active) {await waitSnapshotPreset(env,context);await settleBaiBai(env,context);assertSnapshotContext(env,payload.contextKey);}
      const names = snapshotPresetNames(env.manager);
      if (names.includes(oldName)) throw Error('原预设「'+oldName+'」已可用，快照可以直接应用。');
      const preset = readPresetByName(env.manager,newName);
      if (!preset || names.filter(name=>name===newName).length!==1) throw Error('目标预设已不存在或名称重复，请重新选择');
      const settings = active ? env.openai.oai_settings : preset;
      const groups = active ? snapshotGroups(env) : settings.extensions?.baibaiToolkit?.presetPromptGroups;
      await saveRetargetedSnapshots(store,new Set([existing.id]),oldName,newName,
        ()=>saveSnapshotSettings(env,false,null,{allowUnverified:true}),candidate=>{
          assertNoShareConflicts(sharePresetChecks(candidate,sharePresetIndexes(settings,groups,candidate.orderCharacterId)),'目标预设的条目或分组有冲突，请核对后重新选择。');
          if (snapshotScope(candidate).presetRegex) restorePresetRegex(candidate.presetRegex,settings.extensions?.regex_scripts||[],{apiId:'openai',presetName:newName});
        });
    } else if (method === 'snapshot-share-import') {
      const destination=shareDestination(env);
      if (payload.contextKey!=null && destination.key!==payload.contextKey) throw new Error('聊天、预设或条目节点已切换，请重新预检分享文件');
      const previous=store.snapshots;
      const imported=makeImportedSnapshots(payload.bundle,previous,destination.orderId);
      store.snapshots=[...previous,...imported.map(snapshot=>({...snapshot,importedShare:true}))];
      try {await saveSnapshotSettings(env,false,null,{allowUnverified:true});}
      catch (error) {store.snapshots=previous;throw error;}
    } else if (method === 'snapshot-save' || method === 'snapshot-save-draft') {
      assertSnapshotContext(env, payload.contextKey);
      if (payload.id && !existing) throw new Error('快照已删除，请重新保存');
      if (method==='snapshot-save-draft' && existing && Object.hasOwn(payload,'originalPresetName') &&
          payload.originalPresetName!==(snapshotScope(existing).preset ? existing.presetName : null)) throw Error('快照所需预设已更改，请重新打开详情后保存');
      await waitSnapshotPreset(env, context);
      await settleBaiBai(env, context);
      assertSnapshotContext(env, payload.contextKey);
      assertSnapshotIdle(env);
      // 覆盖当前设置沿用目标快照的范围；只有详情编辑才显式修改已有范围。
      const included=method==='snapshot-save'&&existing ? snapshotScope(existing) : snapshotScope({scope:method==='snapshot-save-draft' ? payload.draft?.scope : payload.scope,resources:{}});
      const {settings, orderCharacterId} = included.preset ? snapshotSettings(env) : {settings:env.openai.oai_settings,orderCharacterId:null};
      let snapshot;
      if (method==='snapshot-save-draft') {
        snapshot=selectSnapshotScope({...clone(payload.draft),scope:included});
        if (!snapshot || typeof snapshot!=='object') throw new Error('快照草稿无效');
        snapshot.id=existing?.id || createIdentifier();snapshot.name=normalizeSnapshotName(payload.name);
        snapshot.createdAt=existing?.createdAt || Date.now();snapshot.updatedAt=Date.now();
        snapshot.resources=normalizeSnapshotResources(snapshot.resources);
        // 只保留快照字段，不持久化前端携带的预览正文或分组归属。
        snapshot=Object.fromEntries(['id','name','presetName','orderCharacterId','createdAt','updatedAt','entries','groups','worldNames','resources','scope','reasoning','presetRegex'].filter(key=>snapshot[key]!==undefined).map(key=>[key,snapshot[key]]));
        if(included.presetRegex)snapshot.presetRegex=normalizePresetRegex(snapshot.presetRegex,{apiId:'openai',presetName:snapshot.presetName});
        if(included.reasoning)snapshot.reasoning=normalizeSnapshotReasoning(snapshot.reasoning);
        snapshot.entries=snapshot.entries.map(({identifier,name,enabled})=>({identifier,name,enabled}));
        snapshot.groups=snapshot.groups.map(({id,name,enabled})=>({id,name,enabled}));
        snapshot.worldNames=[...snapshot.resources.worlds.global];
        validateSnapshot(snapshot);
        const preset=readPresetByName(env.manager,snapshot.presetName);
        if(included.preset&&!preset)throw new Error('所选预设不存在');
        if(included.presetRegex)restorePresetRegex(snapshot.presetRegex,(snapshot.presetName===context.presetName?settings:preset)?.extensions?.regex_scripts||[],{apiId:'openai',presetName:snapshot.presetName});
        planSnapshotRestore(snapshot,{settings:preset,orderCharacterId,groupState:null,worldNames:env.world.world_names});
        if (!context.canBindCharacter && snapshot.resources.regex.character.length) throw new Error('请先打开角色再保存角色正则');
      } else {
        snapshot = included.preset ? captureSnapshot({id: existing?.id, name: payload.name, presetName: context.presetName, settings, orderCharacterId, groupState: snapshotGroups(env), worldNames: included.worlds ? selectedSnapshotWorlds(env) : []}) : {id:existing?.id||createIdentifier(),name:normalizeSnapshotName(payload.name),presetName:context.presetName,orderCharacterId:null,entries:[],groups:[],createdAt:Date.now(),updatedAt:Date.now()};
        snapshot.scope=included;
        if(included.reasoning){
          const current=(await snapshotReasoningEnvironment()).current();
          // An unchanged v1 scope continues to capture only the original five fields.
          snapshot.reasoning=existing?.reasoning?.version===1?captureSnapshotReasoning(current):current;
        }
        snapshot.resources=await snapshotCaptureResources(env,context,included);
        if(included.presetRegex){assertSnapshotContext(env,payload.contextKey);snapshot.presetRegex=capturePresetRegex(snapshotRegexSources(env).preset,{apiId:'openai',presetName:context.presetName});}
        snapshot.worldNames=[...snapshot.resources.worlds.global];
        validateSnapshot(snapshot);
      }
      assertSnapshotContext(env,payload.contextKey);
      if (existing) snapshot.createdAt = existing.createdAt;
      if (existing?.favorite === true) snapshot.favorite = true;
      if (method==='snapshot-save-draft' && existing?.importedShare===true) snapshot.importedShare=true;
      const previous = store.snapshots;
      store.snapshots = existing ? previous.map(s => s.id === existing.id ? snapshot : s) : [...previous, snapshot];
      try {await saveSnapshotSettings(env, false, null, {allowUnverified:true});} catch (error) {store.snapshots = previous; throw error;}
    } else if (method === 'snapshot-reasoning-save') {
      if (!existing) throw new Error('快照已删除，请刷新列表');
      const next = {...existing};
      if (payload.config === null) delete next.reasoning;
      else next.reasoning = normalizeSnapshotReasoning(payload.config);
      next.scope={...snapshotScope(existing),reasoning:payload.config!==null};
      validateSnapshot(next);
      const previous = store.snapshots;
      store.snapshots = previous.map(item => item === existing ? next : item);
      try {await saveSnapshotSettings(env, false, null, {allowUnverified:true});} catch (error) {store.snapshots = previous; throw error;}
    } else if(method==='snapshot-folder-delete'){
      const next=removeLibraryFolder(store.folders,payload,store.snapshots);
      const before={folders:store.folders,snapshots:store.snapshots,characterBindings:store.characterBindings};
      const previousLinks=env.extensions.extension_settings[API_BINDINGS_KEY];
      store.folders=next.folders;store.snapshots=next.items;
      if(next.removed.size){
        store.characterBindings=Object.fromEntries(Object.entries(store.characterBindings).filter(([,id])=>!next.removed.has(id)));
        env.extensions.extension_settings[API_BINDINGS_KEY]=(previousLinks||[]).filter(link=>!next.removed.has(link.snapshotId));
      }
      try{await saveSnapshotSettings(env,false,null,{allowUnverified:true});}catch(error){
        Object.assign(store,before);
        if(previousLinks===undefined)delete env.extensions.extension_settings[API_BINDINGS_KEY];else env.extensions.extension_settings[API_BINDINGS_KEY]=previousLinks;
        throw error;
      }
    } else if(method==='snapshot-folders'){
      const previous=store.folders;store.folders=validateLibraryFolders(previous,payload.expected,payload.folders,store.snapshots);
      try{await saveSnapshotSettings(env,false,null,{allowUnverified:true});}catch(error){if(previous===undefined)delete store.folders;else store.folders=previous;throw error;}
    } else if (method === 'snapshot-rename') {
      if (!existing) throw new Error('快照已删除');
      const previous = existing.name;
      existing.name = normalizeSnapshotName(payload.name);
      try {await saveSnapshotSettings(env, false, null, {allowUnverified:true});} catch (error) {existing.name = previous; throw error;}
    } else if (method === 'snapshot-favorite') {
      if (!existing) throw new Error('快照已删除，请刷新列表');
      if (typeof payload.favorite !== 'boolean') throw new Error('收藏状态无效');
      if ((existing.favorite === true) !== payload.favorite) {
        const previous=store.snapshots, next={...existing};
        if(payload.favorite)next.favorite=true;else delete next.favorite;
        store.snapshots=previous.map(snapshot=>snapshot===existing?next:snapshot);
        try {await saveSnapshotSettings(env, false, null, {allowUnverified:true});} catch (error) {store.snapshots=previous;throw error;}
      }
    } else if (method === 'snapshot-delete') {
      if (!existing) throw new Error('快照已删除');
      const before = clone(store);
      const previousLinks = env.extensions.extension_settings[API_BINDINGS_KEY];
      env.extensions.extension_settings[API_BINDINGS_KEY] = (previousLinks || []).filter(link=>link.snapshotId!==payload.id);
      store.snapshots = store.snapshots.filter(s => s.id !== payload.id);
      if(store.folders)store.folders=moveLibraryItems(store.folders,[payload.id],'');
      for (const key of Object.keys(store.characterBindings)) if (store.characterBindings[key] === payload.id) delete store.characterBindings[key];
      try {await saveSnapshotSettings(env, false, null, {allowUnverified:true});} catch (error) {Object.assign(store, before); env.extensions.extension_settings[API_BINDINGS_KEY]=previousLinks; throw error;}
      // 其他聊天的引用在加载时视为失效；不遍历或改写用户的聊天文件。
    } else if (method === 'snapshot-bind') {
      assertSnapshotContext(env, payload.contextKey);
      if (payload.id !== null && !existing) throw new Error('快照已删除');
      if (payload.target === 'character') {
        if (!context.canBindCharacter) throw new Error('请先打开一个角色');
        const before = store.characterBindings[context.characterKey];
        if (payload.id === null) delete store.characterBindings[context.characterKey];
        else Object.defineProperty(store.characterBindings, context.characterKey, {value: payload.id, writable: true, configurable: true, enumerable: true});
        try {await saveSnapshotSettings(env, false, null, {allowUnverified:true});} catch (error) {if (before === undefined) delete store.characterBindings[context.characterKey]; else store.characterBindings[context.characterKey] = before; throw error;}
      } else if (payload.target === 'chat') {
        if (!context.canBindChat) throw new Error('请先打开并保存当前聊天');
        const metadata = env.script.chat_metadata || globalThis.SillyTavern?.getContext?.().chatMetadata;
        const before = metadata[SNAPSHOT_KEY];
        if (payload.id === null) delete metadata[SNAPSHOT_KEY];
        else metadata[SNAPSHOT_KEY] = {snapshotId: payload.id};
        try {await saveSnapshotMetadata(env, context, metadata);} catch (error) {if (before === undefined) delete metadata[SNAPSHOT_KEY]; else metadata[SNAPSHOT_KEY] = before; throw error;}
      } else throw new Error('无效绑定目标');
    } else throw new Error('未知快照操作');
    const result = await snapshotList(env); result.busy = false;
    return result;
  }, method === 'snapshot-favorite' ? {favoriteId:payload.id} : true);
}

async function installSnapshotBindings(controller) {
  if (snapshotInstalled) return;
  const script = await import('/script.js');
  if (!script.eventSource?.on) return;
  snapshotInstalled = true;
  snapshotNotify = detail => controller.sendEvent('snapshots-changed', detail);
  for (const key of ['PRESET_DELETED','PRESET_RENAMED']) {
    const type = script.event_types?.[key];
    if (type) script.eventSource.on(type, event => {if (event?.apiId==='openai') snapshotNotify();});
  }
  watchSnapshotPresetRenames({
    script, environment:snapshotEnvironment, storeFor:env=>env.extensions.extension_settings?.[SNAPSHOT_KEY],
    diskNames:async (env,expectedStore)=>{
      const data = await readSnapshotPersistence(env,'/api/settings/get',{}, {label:'预设目录'});
      if (data?.bootstrap?.partial || !Array.isArray(data?.openai_setting_names) || !data.openai_setting_names.every(n=>typeof n==='string')) throw Error('预设目录不完整');
      if (expectedStore) {
        const settings = typeof data.settings==='string' ? JSON.parse(data.settings) : data.settings;
        if (libraryFingerprint(settings?.extension_settings?.[SNAPSHOT_KEY])!==libraryFingerprint(expectedStore)) throw Error('本页快照库与服务器不一致，请刷新后核对');
      }
      return data.openai_setting_names;
    },
    serial:snapshotSerial, save:env=>saveSnapshotSettings(env,false,null,{allowUnverified:true}),
    pendingSave:store=>snapshotPersistenceStatus.get(store),
    notify:(level,message)=>globalThis.toastr?.[level]?.(message,'设置快照',{escapeHtml:true}),
  });
  const before = script.event_types?.OAI_PRESET_CHANGED_BEFORE;
  const after = script.event_types?.OAI_PRESET_CHANGED_AFTER;
  const first = (name, handler) => (script.eventSource.makeFirst || script.eventSource.on).call(script.eventSource, name, handler);
  if (before && after) {
    // 原生先改预设名称再异步加载字段；最高优先级记录加载区间，名称相同也必须等待。
    first(before, () => {snapshotPresetLoads++;});
    first(after, () => {
      snapshotPresetLoads = Math.max(0, snapshotPresetLoads - 1);
      if (snapshotPresetLoads === 0) {for (const resolve of snapshotPresetWaiters) resolve(); snapshotPresetWaiters.clear();}
      snapshotNotify();
    });
  } else if (script.event_types?.PRESET_CHANGED) {
    script.eventSource.on(script.event_types.PRESET_CHANGED,event=>{if (event?.apiId==='openai') snapshotNotify();});
  }
  const identity = () => {
    const ctx = globalThis.SillyTavern?.getContext?.() || {};
    const group = ctx.groupId;
    const character = !group ? (script.characters || ctx.characters || [])[script.this_chid ?? ctx.characterId] : null;
    return JSON.stringify([group || '', character?.avatar || '', script.getCurrentChatId?.() ?? ctx.chatId ?? '']);
  };
  let lastIdentity = identity();
  let attemptedToken = null;
  const schedule = (newContext = false) => {
    if (newContext) {
      const next = identity();
      // CHAT_CHANGED is also emitted for refreshes by extensions. Reapplying on
      // every such event can make our own save/refresh recursively apply again.
      if (next === lastIdentity) return;
      lastIdentity = next;
      snapshotEpoch++; snapshotAutoToken++; snapshotAutoPending = true; snapshotNotify();
    }
    clearTimeout(snapshotAutoTimer);
    snapshotAutoTimer = setTimeout(run, 100);
  };
  const run = async () => {
    if (!snapshotAutoPending) return;
    if (script.isGenerating?.() || script.is_send_press) {snapshotAutoTimer = setTimeout(run, 500); return;}
    snapshotAutoPending = false;
    const token = snapshotAutoToken;
    try {
      const env = await snapshotEnvironment(), context = snapshotContext(env);
      if (!context.canBindChat) return;
      const binding = resolveSnapshotBinding(snapshotStore(env), context.chatBindingId, context.characterKey);
      if (!binding) return;
      await snapshotSerial(async () => {
        if (token !== snapshotAutoToken) return;
        assertSnapshotScope(env, context.scope);
        const latestContext = snapshotContext(env);
        const latest = resolveSnapshotBinding(snapshotStore(env), latestContext.chatBindingId, latestContext.characterKey);
        if (!latest) return;
        attemptedToken = token;
        const result = await applyLinkedSnapshot(env, latest.snapshot, {contextKey: latestContext.key}, true);
        if (token !== snapshotAutoToken) return;
        if (result.warnings.length) globalThis.toastr?.warning?.(result.warnings.join('\n'), '设置快照');
        else globalThis.toastr?.success?.('已应用「'+latest.snapshot.name+'」', '设置快照');
      });
    } catch (error) {
      if (error.name === 'SnapshotGenerationActive' && token === snapshotAutoToken) {snapshotAutoPending = true; schedule();}
      else if (token === snapshotAutoToken && error.name !== 'SnapshotContextChanged') globalThis.toastr?.warning?.(error.message, '设置快照未应用');
    }
  };
  if (script.event_types?.CHAT_CHANGED) script.eventSource.on(script.event_types.CHAT_CHANGED, () => schedule(true));
  if (script.event_types?.APP_READY) script.eventSource.on(script.event_types.APP_READY, () => {
    if (identity() !== lastIdentity) schedule(true);
    else if (attemptedToken !== snapshotAutoToken) {snapshotAutoPending = true; schedule();}
  });
  for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED']) if (script.event_types?.[name]) script.eventSource.on(script.event_types[name], () => {if (snapshotAutoPending) schedule();});
  snapshotAutoPending = true;
  schedule();
}

function serializeError(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error),
    stack: error?.stack || '',
    ...(Number.isSafeInteger(error?.completionTokens) ? {completionTokens:error.completionTokens} : {}),
  };
}

function applyImportantStyles(element, styles) {
  for (const [property, value] of Object.entries(styles)) element.style.setProperty(property, value, 'important');
}

function createHostDialog() {
  // ST 将任意 dialog[open] 当成顶层弹窗，并会把酒馆自己的提示移入其中。
  // 宿主只挂普通浮窗，内页的确认框由 iframe 自己管理。
  const dialog = document.createElement('div');
  dialog.id = `${APP_ID}-host`;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'false');
  dialog.setAttribute('aria-label', APP_TITLE);
  applyImportantStyles(dialog, {
    position: 'fixed',
    inset: '0',
    'z-index': '30000',
    'box-sizing': 'border-box',
    'pointer-events': 'auto',
    contain: 'layout paint',
    'max-width': 'calc(100vw - 8px)',
    'max-height': 'calc(100dvh - 8px)',
    'min-width': '0',
    'min-height': '0',
    margin: 'auto',
    padding: '0',
    border: '0',
    overflow: 'hidden',
    background: 'transparent',
    'box-shadow': '0 0 0 1px #8886, 0 8px 26px #0003',
    animation: 'none',
    transition: 'none',
    color: '#ebdbb2',
  });

  const iframe = document.createElement('iframe');
  iframe.id = `${APP_ID}-frame`;
  iframe.title = APP_TITLE;
  iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
  applyImportantStyles(iframe, {
    display: 'block',
    width: '100%',
    height: '100%',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
  });
  dialog.append(iframe);
  document.body.append(dialog);
  return { dialog, iframe };
}

class AppHost {
  constructor() {
    this.dialog = null;
    this.iframe = null;
    this.port = null;
    this.uiReady = false;
    this.openRequested = false;
    this.openId = 0;
    this.tavernEventsBound = false;
    this.environmentBound = false;
    this.ttKeyboard = 0;
    this.surfaceKeyboard = 0;
    this.ttSafeInsets = { top: 0, right: 0, bottom: 0, left: 0 };
    this.environmentFrame = 0;
    this.scheduleEnvironment = () => {};
    this.tauriLayoutCleanup = null;
  }

  open(apiQuick = false, editorQuick = false, personaQuick = false) {
    // 外面仍可点入口。已有编辑窗口时原地唤回，避免重建界面丢掉正在输入的草稿。
    if (this.openRequested && this.dialog?.hasAttribute('data-open')) {
      this.iframe.focus({preventScroll:true});
      this.sendEvent('resume', {apiQuick, editorQuick, personaQuick});
      return;
    }
    this.apiQuick = apiQuick;this.editorQuick=editorQuick;this.personaQuick=personaQuick;
    this.openRequested = true;
    this.openId++;
    if (!this.dialog?.isConnected) this.mount();
    this.sizeWindow(apiQuick);
    // 等内页在实际宽高下完成首帧准备，再展示浮窗。
    this.dialog.setAttribute('data-preparing', '');
    if (this.uiReady) this.sendOpen();
  }

  sendOpen() {
    this.sendEvent('open', {openId:this.openId,apiQuick:this.apiQuick,editorQuick:this.editorQuick,personaQuick:this.personaQuick});
  }

  reveal(openId) {
    if (!this.openRequested || openId !== this.openId) return;
    this.dialog.removeAttribute('data-preparing');
    this.dialog.setAttribute('data-open', '');
    this.iframe?.focus({preventScroll:true});
  }

  requestClose() {
    if (this.uiReady) this.sendEvent('request-close');
    else this.close();
  }

  close() {
    if (!this.openRequested && !this.dialog?.hasAttribute('data-open')) return;
    this.openRequested = false;
    this.dialog?.removeAttribute('data-preparing');
    this.sizeWindow?.stop?.();
    this.dialog?.removeAttribute('data-open');
    // 同一端口先发收尾再接收下次打开，避免异步 close 事件误关重开的页面。
    this.sendEvent('host-closed');
  }

  mount() {
    const mounted = createHostDialog();
    this.dialog = mounted.dialog;
    this.iframe = mounted.iframe;
    this.sizeWindow = installPluginWindow(this.dialog, active => this.sendEvent('window-sizing', active));
    // 仅 API 快切保留点外部收起。普通窗口不拦截酒馆的点击、键盘和滚动。
    document.addEventListener('pointerdown', event => {
      if (this.apiQuick && this.dialog.hasAttribute('data-open') && !this.dialog.contains(event.target)) this.requestClose();
    }, true);
    this.dialog.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this.requestClose(); }
    });
    this.bindEnvironment();
    this.bindTavernEvents();
    this.prepareIframe();
  }

  async prepareIframe() {
    this.iframe.addEventListener('load', () => this.connect());
    const tauriSetup = this.configureTauriSurface();
    if (tauriSetup) {
      // TauriTavern is an optional enhancement. Never let its adapter block the
      // standard SillyTavern iframe from loading if the host ABI is unavailable.
      await Promise.race([
        tauriSetup,
        new Promise(resolve => setTimeout(resolve, 1_200)),
      ]);
    } else {
      // A late-injected Tauri ABI still gets one non-blocking chance after the
      // standard iframe has started; on normal SillyTavern this remains a no-op.
      setTimeout(() => this.configureTauriSurface(), 1_500);
    }
    this.iframe.src = new URL('../ui/index.html', import.meta.url).href;
  }

  // TT 布局快照统一处理：layout-kit 与硬 ABI 两条订阅路径共用，转发键盘高度与安全区。
  applyTauriLayoutSnapshot(snapshot) {
    const keyboard = snapshot?.ime?.keyboardOffset;
    if (Number.isFinite(keyboard)) this.ttKeyboard = Math.max(0, keyboard);
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const inset = snapshot?.safeInsets?.[side];
      if (Number.isFinite(inset)) this.ttSafeInsets[side] = Math.max(0, inset);
    }
    this.scheduleEnvironment();
  }

  configureTauriSurface() {
    if (!globalThis.__TAURITAVERN__) return null;
    return (async () => {
      // 首选官方 layout-kit（新 TT 提供）。旧版 TT 没有该文件（import 404 抛错），
      // 必须回退到硬 ABI：__TAURITAVERN__.api.layout.subscribe 是旧版 TT 唯一存在的
      // 键盘高度通道——只依赖 layout-kit 会让旧版 TT 的输入法适配整个失效。
      try {
        const layoutKit = await import('/scripts/tauritavern/layout-kit.js');
        await layoutKit.waitForHostReady?.();
        if (layoutKit.applySurface && layoutKit.SURFACE?.ViewportHost) {
          layoutKit.applySurface(this.iframe, layoutKit.SURFACE.ViewportHost);
        } else {
          this.iframe.dataset.ttMobileSurface = 'viewport-host';
        }
        if (layoutKit.subscribeLayout) {
          this.tauriLayoutCleanup = await layoutKit.subscribeLayout(
            snapshot => this.applyTauriLayoutSnapshot(snapshot),
          );
        }
      } catch (error) {
        console.warn(`[${APP_ID}] TauriTavern layout-kit unavailable, falling back to raw layout API`, error);
        try {
          await (globalThis.__TAURITAVERN__.ready ?? globalThis.__TAURITAVERN_MAIN_READY__);
          this.iframe.dataset.ttMobileSurface = 'viewport-host';
          const layout = globalThis.__TAURITAVERN__.api?.layout;
          if (layout && typeof layout.subscribe === 'function') {
            this.tauriLayoutCleanup = await layout.subscribe(
              snapshot => this.applyTauriLayoutSnapshot(snapshot),
            );
          } else {
            console.warn(`[${APP_ID}] TauriTavern layout API unavailable; IME forwarding disabled`);
          }
        } catch (fallbackError) {
          console.warn(`[${APP_ID}] TauriTavern raw layout API failed`, fallbackError);
        }
      }
    })();
  }

  connect() {
    this.port?.close();
    this.lastEnvironment = null;
    const channel = new MessageChannel();
    this.port = channel.port1;
    this.uiReady = false;
    this.port.onmessage = event => this.onPortMessage(event.data);
    this.port.start();
    this.iframe.contentWindow.postMessage({ type: CONNECT_MESSAGE }, POST_MESSAGE_TARGET, [channel.port2]);
  }

  async onPortMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'request') {
      const replyPort = this.port;
      try {
        const value = await handleRequest(message.method, message.payload, this);
        replyPort?.postMessage({ type: 'result', id: message.id, ok: true, value });
      } catch (error) {
        console.error(`[${APP_ID}] host request failed`, message.method, error);
        replyPort?.postMessage({ type: 'result', id: message.id, ok: false, error: serializeError(error) });
      }
      return;
    }
    if (message.type !== 'notify') return;
    if (message.name === 'ready') {
      this.uiReady = true;
      this.bindTavernEvents();
      this.sendEnvironment();
      if (this.openRequested) this.sendOpen();
    } else if (message.name === 'opened') {
      this.reveal(message.payload?.openId);
    } else if (message.name === 'window-move') {
      this.sizeWindow.move(message.payload);
    } else if (message.name === 'open-failed' && message.payload?.openId === this.openId) {
      this.close();
      globalThis.toastr?.error?.('酒馆盒子打开失败，请刷新酒馆后重试。');
    } else if (message.name === 'close') {
      this.close();
    }
  }

  sendEvent(name, payload) {
    if (!this.port) return;
    this.port.postMessage({ type: 'event', name, payload });
  }

  // 保存非活动预设不触发切换。以后用户手动选中时，只为编辑器保存过的同一份对象补刷。
  trackTtPreset(manager, openai, preset) {
    this.ttSavedPresets ??= new WeakSet();
    this.ttSavedPresets.add(preset);
    this.refreshSavedRows = async name => {
      if (this.ttSavedPresets.has(readPresetByName(manager,name))) await refreshWrappedRows(manager,openai,name);
    };
  }

  bindTavernEvents() {
    if (this.tavernEventsBound) return;
    try {
      const context = globalThis.SillyTavern?.getContext?.();
      const eventSource = context?.eventSource || globalThis.eventSource;
      const eventTypes = context?.event_types || globalThis.event_types;
      if (!eventSource || !eventTypes?.PRESET_CHANGED || typeof eventSource.on !== 'function') return;
      eventSource.on(eventTypes.PRESET_CHANGED, data => {
        if (!data || (data.apiId && data.apiId !== 'openai') || !data.name) return;
        this.sendEvent('preset-changed', { apiId: data.apiId || 'openai', name: String(data.name) });
        this.refreshSavedRows?.(data.name).catch(error => console.warn('[preset-compare-migrator] TT 预设条目刷新失败',error));
      });
      for (const event of [eventTypes.CHATCOMPLETION_MODEL_CHANGED, eventTypes.CHATCOMPLETION_SOURCE_CHANGED]) {
        if (event) eventSource.on(event, () => this.sendEvent('preset-tokenizer-changed'));
      }
      this.tavernEventsBound = true;
    } catch (error) {
      console.warn(`[${APP_ID}] SillyTavern preset event bridge unavailable`, error);
    }
  }

  bindEnvironment() {
    if (this.environmentBound) return;
    this.environmentBound = true;
    const schedule = () => {
      if (this.environmentFrame) return;
      this.environmentFrame = requestAnimationFrame(() => {
        this.environmentFrame = 0;
        this.sendEnvironment();
      });
    };
    this.scheduleEnvironment = schedule;
    window.addEventListener('resize', schedule, { passive: true });
    window.visualViewport?.addEventListener('resize', schedule, { passive: true });
    window.visualViewport?.addEventListener('scroll', schedule, { passive: true });
    const observer = new MutationObserver(records => {
      if (records.some(record => record.target !== this.dialog)) schedule();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    // 活跃 IME 表面切换（data-tt-ime-active 只是布尔标记）或其内联 style 变化
    // （--tt-ime-bottom 由 TT 原生桥写在目标元素内联 style 上）都要重发环境快照。
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-tt-ime-active'], subtree: true });
    document.addEventListener('focusin', schedule, true);
    document.addEventListener('focusout', schedule, true);
  }

  environmentSnapshot() {
    const computed = getComputedStyle(document.documentElement);
    const theme = {};
    for (const variable of THEME_VARIABLES) {
      const value = computed.getPropertyValue(variable).trim();
      if (value) theme[variable] = value;
    }
    const cssKeyboard = Number.parseFloat(computed.getPropertyValue('--tt-viewport-bottom-inset'))
      || Number.parseFloat(computed.getPropertyValue('--tt-ime-bottom'))
      || 0;
    const visualKeyboard = window.visualViewport
      ? Math.max(0, window.innerHeight - window.visualViewport.height)
      : 0;
    /* Android TauriTavern 的 --tt-ime-bottom 是 surface-local：iframe 内聚焦时宿主 IME
       控制器在主 document 看到的 focusin 目标是 <iframe>（非可编辑元素），活跃表面被释放、
       布局订阅不再推送键盘高度，:root 上的 CSS 变量通道也为 0——键盘高度只由原生桥
       注入到默认 IME 目标元素的内联 style 上。因此直接从携带者读取：当前活跃 IME 表面
       （data-tt-ime-active）优先，#sheld 兜底（iframe 输入时的实际落点）。 */
    let surfaceKeyboard = 0;
    for (const carrier of [document.querySelector('[data-tt-ime-active]'), document.getElementById('sheld')]) {
      if (!carrier) continue;
      const value = Number.parseFloat(getComputedStyle(carrier).getPropertyValue('--tt-ime-bottom'));
      if (Number.isFinite(value)) surfaceKeyboard = Math.max(surfaceKeyboard, value);
    }
    this.surfaceKeyboard = surfaceKeyboard;
    const safeInsets = {};
    for (const side of ['top', 'right', 'bottom', 'left']) {
      const cssInset = Number.parseFloat(computed.getPropertyValue(`--tt-inset-${side}`)) || 0;
      safeInsets[side] = Math.max(0, this.ttSafeInsets[side] || 0, cssInset);
    }
    return {
      theme,
      safeInsets,
      keyboardOffset: Math.max(this.ttKeyboard, cssKeyboard, surfaceKeyboard, visualKeyboard),
      viewport: {
        layoutHeight: window.innerHeight,
        width: window.visualViewport?.width || window.innerWidth,
        height: window.visualViewport?.height || window.innerHeight,
      },
    };
  }

  sendEnvironment() {
    if (!this.uiReady) return;
    const environment = this.environmentSnapshot();
    const signature = JSON.stringify(environment);
    if (signature === this.lastEnvironment) return;
    this.lastEnvironment = signature;
    this.sendEvent('environment', environment);
  }
}

// API／快照与预设编辑共用入口生命周期，各自保留设置、注册项及位置。
let apiEntrySync = null, editorEntrySync = null;
async function installApiEntries(controller, editor = false) {
  const { extension_settings } = await import('/scripts/extensions.js');
  let preferences = extension_settings[editor ? EDITOR_PREFERENCES_KEY : 'preset_compare_api_entries'] || {};
  const kind=editor?'editor':'api', label=editor?'预设编辑':'API / 设置快照';
  const qrId = APP_ID + '-'+kind+'-qr', ballId = APP_ID + '-'+kind+'-ball', railId = APP_ID + '-'+kind+'-rail';
  const positionKey = APP_ID + '.'+kind+'-ball-position';
  let position = null, drag = null, moved = false;
  try {
    const saved = JSON.parse(localStorage.getItem(positionKey));
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) position = {x:saved.x, y:saved.y};
  } catch { /* 存储不可用或旧值损坏时仍可使用默认位置。 */ }
  const make = (id, text) => {
    const button = document.createElement('button'); button.id = id; button.type = 'button'; button.textContent = text;
    button.title = '打开 '+label; button.setAttribute('aria-label', '打开 '+label);
    applyImportantStyles(button, { display:'inline-flex', visibility:'visible', opacity:'1', 'align-items':'center', 'justify-content':'center',
      'box-sizing':'border-box', margin:'0', padding:'5px 10px', width:'auto', height:'30px', 'min-width':'0', 'min-height':'30px',
      border:'1px solid var(--SmartThemeBorderColor, #888)', 'border-radius':'8px', background:'var(--SmartThemeBlurTintColor, #333)',
      color:'var(--SmartThemeBodyColor, #eee)', font:'13px system-ui', 'white-space':'nowrap', cursor:'pointer', 'pointer-events':'auto' });
    button.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      if (id === ballId && moved) { moved = false; return; }
      controller.open(!editor, editor);
    }); return button;
  };
  const placeBall = () => {
    const button = document.getElementById(ballId); if (!button) return;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0, top = viewport?.offsetTop || 0;
    const width = viewport?.width || innerWidth, height = viewport?.height || innerHeight;
    const x = Math.max(left + 8, Math.min(left + width - 56, position?.x ?? left + width - 64));
    const y = Math.max(top + 8, Math.min(top + height - 56, position?.y ?? top + height - (editor ? 224 : 160)));
    applyImportantStyles(button, {left:x+'px', top:y+'px', right:'auto', bottom:'auto'});
  };
  const syncQrVisibility = () => {
    const qr = document.getElementById(qrId), rail = document.getElementById(railId);
    if (!qr || !rail) return;
    const hidden = document.body.classList.contains('qra-enabled') && qr.classList.contains('qrq-hidden-by-plugin') && !qr.classList.contains('qrq-whitelisted-original');
    const display = hidden ? 'none' : 'flex';
    if (rail.style.display !== display) rail.style.setProperty('display', display, 'important');
  };
  const visibilityObserver = new MutationObserver(syncQrVisibility);
  visibilityObserver.observe(document.body, {attributes:true, attributeFilter:['class'], subtree:true});
  const sync = () => {
    // QR Assistant's public third-party registry (uhhhh15/QR); preserve all other extensions' entries.
    if (!window.qrAssistantExtensionApi) window.qrAssistantExtensionApi = [];
    const registry = window.qrAssistantExtensionApi;
    if (Array.isArray(registry)) {
      const index = registry.findIndex(entry=>entry.dom_id===qrId);
      if (preferences.quickReply && index < 0) registry.push({dom_id:qrId, group_name:'酒馆盒子', button_name:label});
      if (!preferences.quickReply && index >= 0) registry.splice(index,1);
    }
    if (!preferences.quickReply) document.getElementById(railId)?.remove();
    else {
      const form = document.getElementById('send_form');
      if (form && !document.getElementById(railId)) {
        // Own a separate row: native QR visibility/popout/rebuild must not hide this extension's entry.
        const rail = document.createElement('div'); rail.id = railId;
        applyImportantStyles(rail, {display:'flex', visibility:'visible', opacity:'1', 'justify-content':'center',
          'flex':'0 0 100%', 'grid-column':'1 / -1', order:'-1', width:'100%', 'min-height':'34px', padding:'2px', position:'relative', 'box-sizing':'border-box'});
        rail.append(make(qrId, editor ? '预设编辑' : 'API快切')); form.prepend(rail);
      }
    }
    if (!preferences.floating) { document.getElementById(ballId)?.remove(); }
    else if (!document.getElementById(ballId)) {
      const button = make(ballId, editor ? '预设' : 'API');
      applyImportantStyles(button, {position:'fixed', width:'48px', height:'48px', 'border-radius':'50%', 'z-index':'29999',
        'box-shadow':'0 3px 12px #0004', 'touch-action':'none', transform:'none', 'max-width':'48px', 'max-height':'48px'});
      button.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        const rect = button.getBoundingClientRect(); drag = { x:event.clientX, y:event.clientY, left:rect.left, top:rect.top }; moved = false;
        button.setPointerCapture(event.pointerId);
      });
      button.addEventListener('pointermove', event => {
        if (!drag) return;
        const dx = event.clientX-drag.x, dy = event.clientY-drag.y;
        if (Math.hypot(dx,dy)>5) moved = true;
        if (moved) { position = {x:drag.left+dx,y:drag.top+dy}; placeBall(); }
      });
      const finishDrag = () => {
        if (drag && moved) {
          const rect = button.getBoundingClientRect();
          position = {x:rect.left, y:rect.top};
          try { localStorage.setItem(positionKey, JSON.stringify(position)); }
          catch { /* 隐私模式禁用存储时保留本轮位置，不阻断入口。 */ }
        }
        drag = null;
      };
      button.addEventListener('pointerup', finishDrag);
      button.addEventListener('lostpointercapture', finishDrag);
      button.addEventListener('pointercancel', () => {finishDrag();moved=false;});
      document.body.append(button); placeBall();
    }
  };
  const update = next => { preferences=next; sync(); syncQrVisibility(); };
  if(editor)editorEntrySync=update;else apiEntrySync=update;
  const observer = new MutationObserver(() => {if(preferences.quickReply||preferences.floating) sync();});
  observer.observe(document.body, {childList:true,subtree:true});
  window.addEventListener('resize', placeBall);
  window.visualViewport?.addEventListener('resize', placeBall);
  window.visualViewport?.addEventListener('scroll', placeBall);
  sync();
}

function syncPersonaEntry(controller, visible) {
  const existing = document.getElementById(APP_ID + '-persona-button');
  if (!visible) { existing?.remove(); return; }
  const anchor = document.getElementById('personas_backup');
  if (!anchor || existing) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.id = APP_ID + '-persona-button';
  button.className = 'menu_button menu_button_icon';
  button.textContent = '人设工作台';
  button.addEventListener('click', () => controller.open(false, false, true));
  anchor.before(button);
}

function addMenu(controller) {
  const menu = document.getElementById('extensionsMenu');
  if (!menu || document.getElementById(`${APP_ID}-button`)) return false;
  const entry = document.createElement('div');
  entry.id = `${APP_ID}-button`;
  entry.className = 'list-group-item flex-container flexGap5 interactable';
  entry.tabIndex = 0;
  const icon = document.createElement('span');
  icon.className = 'fa-solid fa-code-compare';
  const label = document.createElement('span');
  label.textContent = APP_TITLE;
  entry.append(icon, label);
  const open = () => controller.open();
  entry.addEventListener('click', open);
  entry.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      open();
    }
  });
  menu.append(entry);
  return true;
}

export function installPresetCompareHost() {
  const controller = new AppHost();
  void installNativeGroupControls().catch(error => console.warn(`[${APP_ID}] native groups unavailable`, error));
  void installApiEntries(controller, true).catch(error => console.warn(`[${APP_ID}] Editor entries unavailable`, error));
  void installApiEntries(controller).catch(error => console.warn(`[${APP_ID}] API entries unavailable`, error));
  void installApiQuickCommand().catch(error => console.warn(`[${APP_ID}] API quick command unavailable`, error));
  void installSnapshotBindings(controller).catch(error => console.warn(`[${APP_ID}] snapshot bindings unavailable`, error));
  const installMenu = () => {
    void import('/scripts/extensions.js').then(({extension_settings}) => {
      syncPersonaEntry(controller, extension_settings[PERSONA_ENTRY_KEY] !== false);
    }).catch(error => console.warn(`[${APP_ID}] Persona entry unavailable`, error));
    if (addMenu(controller)) return;
    const observer = new MutationObserver(() => {
      if (addMenu(controller)) observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', installMenu, { once: true });
  else installMenu();
  return controller;
}

async function installNativeGroupControls() {
  const [openai, script, extensions, regex, presetManager] = await Promise.all([
    import('/scripts/openai.js'), import('/script.js'), import('/scripts/extensions.js'),
    import('/scripts/extensions/regex/engine.js'), import('/scripts/preset-manager.js'),
  ]);
  const select = data => ({
    preferences: data.extension_settings?.preset_compare_native_groups || null,
    regexGroups: data.extension_settings?.baiBaiToolkit?.regexListGroups || null,
    globalRegex: data.extension_settings?.regex || [],
    presetGroups: data.oai_settings?.extensions?.baibaiToolkit || null,
  });
  // JSON 对象键序不是保存内容；后端重排键后仍应通过，数组顺序和字段值继续严格核验。
  const fingerprint = data => JSON.stringify(select(data), (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  const saveSettingsChecked = async ({ preferenceKind, settingsAlreadySaved = false } = {}) => {
    // 开关仅核验自身，柏宝箱并行更新分组缓存不应令开关保存误报失败。
    const preferenceOnly = preferenceKind === 'preset' || preferenceKind === 'regex';
    const signature = data => preferenceOnly
      ? data.extension_settings?.preset_compare_native_groups?.[preferenceKind] !== false
      : fingerprint(data);
    const expected = signature({ extension_settings: extensions.extension_settings, oai_settings: openai.oai_settings });
    if (!settingsAlreadySaved) await script.saveSettings();
    // 宿主可能延迟保存；只重读核验，不能重复写入整份设置覆盖其他扩展的新改动。
    const deadline = Date.now() + 8000;
    for (const delay of (preferenceOnly ? [0, 250, 750, 1500] : [0])) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('分组设置保存核验超时，请保持酒馆在前台后重试');
        const result = await readSnapshotPersistence({ script }, '/api/settings/get', {}, { timeoutMs: remaining, label: '分组设置保存核验' });
        const persisted = typeof result?.settings === 'string' ? JSON.parse(result.settings) : result?.settings;
        if (result?.bootstrap?.partial || !persisted || typeof persisted !== 'object' || Array.isArray(persisted)
          || !persisted.extension_settings || typeof persisted.extension_settings !== 'object' || Array.isArray(persisted.extension_settings)) throw new Error('保存核验返回的数据不完整');
        if (signature(persisted) === expected) return;
      } catch (cause) {
        if (!preferenceOnly) throw cause;
        const error = new Error('暂时无法确认分组开关是否已保存，当前页面保留你的选择；刷新后请核对。' + (cause.message || ''));
        error.nativeGroupSaveUnverified = true;
        throw error;
      }
    }
    throw new Error('未确认分组设置已保存，请检查连接后重试');
  };
  const start = () => { nativeGroupController = installNativeGroups({ openai, script, extensions, regex, presetManager, serial: snapshotSerial, saveSettingsChecked }); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}

async function installApiQuickCommand() {
  const [{ SlashCommandParser }, { SlashCommand }, { SlashCommandArgument, SlashCommandNamedArgument, ARGUMENT_TYPE }] = await Promise.all([
    import('/scripts/slash-commands/SlashCommandParser.js'), import('/scripts/slash-commands/SlashCommand.js'), import('/scripts/slash-commands/SlashCommandArgument.js'),
  ]);
  SlashCommandParser.addCommandObject(SlashCommand.fromProps({
    name: 'box-api',
    callback: async (args, value) => {
      await handleRequest('api-manager-apply', { id: String(value || '').trim(), mode: String(args.mode || 'both') });
      return '';
    },
    namedArgumentList: [SlashCommandNamedArgument.fromProps({ name: 'mode', description: 'api 仅切 API / model 仅切模型 / both 两者', typeList: [ARGUMENT_TYPE.STRING], defaultValue: 'both' })],
    unnamedArgumentList: [SlashCommandArgument.fromProps({ description: '酒馆盒子 API 方案 ID', typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
    helpString: '切换酒馆盒子的聊天补全 API 方案，保留预设、正则、世界书及生成参数。可用于原生快速回复按钮。',
  }));
}

// 扩展更新 hook（ST 官方约定，manifest.hooks.update 指向本导出）：
// ST 在「扩展更新」成功后调用，扩展自行决定收尾。这里直接整页刷新，
// 让酒馆重新加载入口/宿主/iframe 全部脚本——比手动 F5 更可靠（无旧模块缓存），
// 也与 JS-Slash-Runner 的「更新成功后刷新页面以生效」同款行为。
export async function reloadAfterUpdate() {
  location.reload();
}
