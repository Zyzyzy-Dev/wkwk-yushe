// 聊天补全来源切换。只同步连接面板及模型，不触发会重写生成参数、自动提交密钥的原生 change。
import { sourceConfig, connectionFields, sameConnection, secretScope } from '../features/api/api-sources.js';

export function readSourceConnection(openai, source) {
  const settings = openai.oai_settings, config = sourceConfig(source);
  const connection = connectionFields(source,settings);
  // 代理名称只信任酒馆当前选中并与连接参数一致的方案。
  delete connection.proxyName;
  if (config.proxy && settings.reverse_proxy) {
    const selected = openai.selected_proxy;
    if (!selected?.name || selected.url !== settings.reverse_proxy || (selected.password || '') !== (settings.proxy_password || '')) {
      throw Error('请先在酒馆中保存并选中当前代理方案');
    }
    connection.proxyName = selected.name;
  }
  if (source === 'azure_openai') {
    let url;
    try { url = new URL(connection.azure_base_url); } catch {}
    if (!url || !['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !connection.azure_deployment_name) {
      throw Error('请先在酒馆中设置不含凭据的 Azure 地址和部署名称');
    }
  }
  if (source === 'workers_ai' && !connection.workers_ai_account_id) throw Error('请先在酒馆设置 Cloudflare 账户');
  if (source === 'vertexai' && !['express','full'].includes(connection.vertexai_auth_mode)) throw Error('请先在酒馆选择 Vertex AI 验证方式');
  return connection;
}

export function assertSourceAvailable(source) {
  const config = sourceConfig(source);
  const select = globalThis.document?.querySelector('#chat_completion_source');
  if (!config || (select && !Array.from(select.options).some(o=>o.value===source && !o.disabled))) {
    throw Error('此酒馆版本没有启用方案所需的聊天补全来源');
  }
}

export function assertSourceMatch(openai, profile, mode) {
  assertSourceAvailable(profile.source);
  if (profile.source !== 'custom' && !sameConnection(profile.source,profile.connection,readSourceConnection(openai,profile.source))) {
    throw Error('此来源的代理、区域或账户设置有变化，请在酒馆恢复原设置，或重新保存当前连接');
  }
  if (mode !== 'model') {
    const key = secretScope(profile.source,profile.connection);
    if (key && document.getElementById(key)?.value?.trim()) throw Error('原生 API 密钥输入框有未保存内容，请先保存或清空后再切换');
  }
}

export function sourceStatusBody(source, settings, connection, id) {
  const config = sourceConfig(source);
  if (!config.discover || connection.proxyName) return null;
  const body = {chat_completion_source:source, secret_id:id || undefined};
  if (source === 'custom') return {...body,custom_url:settings.custom_url,custom_include_headers:settings.custom_include_headers || ''};
  for (const field of config.fields) body[field] = settings[field];
  return body;
}

const setVisible = (el, visible) => {
  if (globalThis.jQuery) globalThis.jQuery(el).toggle(visible);
  else el.style.display = visible ? '' : 'none';
};

// 和酒馆的模型列表一样，排除这些来源返回的非聊天模型，仍允许选中手填的模型。
export function chatModels(source, models) {
  switch (source) {
    case 'aimlapi': return models.filter(item=>item.type === 'chat-completion');
    case 'mistralai': return models.filter(item=>item.capabilities?.completion_chat);
    case 'electronhub': return models.filter(item=>item.endpoints?.includes('/v1/chat/completions'));
    case 'chutes': return models.filter(item=>!item.id.toLowerCase().includes('affine'));
    default: return models;
  }
}

function renderModel(control, model, models) {
  if (control.tagName === 'SELECT') {
    // 刷新时只清理盒子补入的选项，保留原生分组、静态模型和其他扩展添加的选项。
    if (models) for (const item of control.querySelectorAll('option[data-pcm-model]')) item.remove();
    const values = new Set(Array.from(control.options,o=>o.value));
    const group = control.querySelector('#google_other_models, #openai_external_category') || control;
    const append = (id,label) => {
      if (!id || values.has(id)) return;
      const option = new Option(label || id,id);
      option.dataset.pcmModel = '';
      group.append(option);
      values.add(id);
    };
    for (const item of models || []) append(item.id,item.name);
    append(model);
  }
  control.value = model;
  if (control.tagName === 'SELECT') globalThis.jQuery?.(control).trigger('change.select2');
}

export function syncSourceForm(openai, source, changed, models) {
  const config = sourceConfig(source), settings = openai.oai_settings;
  if (changed) {
    const select = document.querySelector('#chat_completion_source');
    if (!select) throw Error('未找到酒馆聊天补全来源，请刷新后重试');
    select.value = source;
    if (select.value !== source) throw Error('酒馆无法选择此聊天补全来源');
    globalThis.jQuery?.(select).trigger('change.select2');
    for (const el of document.querySelectorAll('#openai_api [data-source], #range_block_openai [data-source], #openai_settings [data-source], #openai_api-presets [data-source]')) {
      const matches = el.dataset.source.split(',').includes(source);
      setVisible(el, el.dataset.sourceMode === 'except' ? !matches : matches);
    }
    if (source === 'vertexai') for (const el of document.querySelectorAll('#vertexai_form [data-mode]')) {
      setVisible(el,el.dataset.mode === settings.vertexai_auth_mode);
    }
    const section = document.querySelector('#pollinations_key_section');
    if (source === 'pollinations' && section) setVisible(section,settings.pollinations_endpoint !== 'anonymous');
  }
  if (source !== 'custom' && config) {
    const control = document.querySelector(config.selector);
    if (!control) throw Error('找不到该来源的模型选项，请先在酒馆中确认来源可用');
    renderModel(control, settings[config.model] || '', models);
  }
}

export function refreshSourceFlags(openai) {
  const flags = {image:openai.isImageInliningSupported,video:openai.isVideoInliningSupported,audio:openai.isAudioInliningSupported};
  const ctx = globalThis.SillyTavern?.getContext?.();
  if (ctx?.isToolCallingSupported) flags.function = () => ctx.isToolCallingSupported();
  for (const [name,read] of Object.entries(flags)) {
    const el=document.getElementById(name === 'function' ? 'openai_function_calling_supported' : 'openai_'+name+'_inlining_supported');
    if (el && read) {try {el.dataset.ccToggle=String(!!read());} catch {}}
  }
}

// 发送正常的来源和模型通知，避免触发原生连接按钮重复检查。
export function notifySource(openai,script,changed,modelChanged) {
  const source = openai.oai_settings.chat_completion_source;
  refreshSourceFlags(openai);
  const emit = (type,value) => {
    if (!type) return;
    try { Promise.resolve(script.eventSource?.emit(type,value)).catch(()=>{}); } catch {}
  };
  if (changed) emit(script.event_types?.CHATCOMPLETION_SOURCE_CHANGED,source);
  if (modelChanged) emit(script.event_types?.CHATCOMPLETION_MODEL_CHANGED,openai.oai_settings[sourceConfig(source).model]);
}
