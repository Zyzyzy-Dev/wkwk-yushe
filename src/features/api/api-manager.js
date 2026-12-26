// API 方案的数据校验与字段级切换计划；不访问宿主、不保存密钥明文或预设快照。
import { API_SOURCES, sourceConfig, connectionFields, secretScope } from './api-sources.js';
export { API_SOURCES };
import { createIdentifier } from '../preset/core.js';

export const API_ADDITIONAL_FIELDS = ['custom_include_body', 'custom_exclude_body', 'custom_include_headers'];

// 方案字段来自用户文件与原生配置，可能带无原型对象；String/Number 直接作用会抛异常。
const asText = value => {
  if (!value) return '';
  try { return String(value); } catch { return ''; }
};
const asNumber = value => {
  try { return Number(value); } catch { return NaN; }
};

export function normalizeApiAdditional(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('附加参数格式无效');
  return Object.fromEntries(API_ADDITIONAL_FIELDS.map(key => {
    const text = value[key] ?? '';
    if (typeof text !== 'string' || text.length > 100000) throw new Error('附加参数必须是文本，且每项不能超过 100000 字符');
    return [key, text];
  }));
}
export const API_STORE_KEY = 'preset_compare_api_manager';
export function maskApiSecret(value) {
  const text = typeof value === 'string' ? value : '';
  return text.length > 10 ? `••••••••${text.slice(-3)}` : '••••••••';
}


export function normalizeApiProfile(value) {
  if (!value || typeof value !== 'object') throw new Error('API 方案格式无效');
  const source = asText(value.source) || 'custom';
  const config = sourceConfig(source);
  if (!config) throw new Error('此 API 来源暂不支持');
  const name = asText(value.name).trim();
  const model = asText(value.model).trim();
  if (!name || name.length > 100) throw new Error('方案名称需为 1–100 个字符');
  if (!model || model.length > 500 || /[\r\n\0]/.test(model)) throw new Error('请输入有效的模型名称');
  const connection = source === 'custom' ? {custom_url:asText(value.connection?.custom_url ?? value.apiUrl).trim()} : connectionFields(source,value.connection);
  if (source === 'custom') {
    let url;
    try { url = new URL(connection.custom_url); } catch { throw new Error('请输入完整的 API 地址（http:// 或 https://）'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('API 地址必须为 HTTP(S)，不能包含账号、密码、查询参数或片段');
  }
  // 空数组之类的值能骗过 || 兜底产出空 id，非有限时间戳也会顺着方案列表传下去，这里一并夹住。
  const updatedAt = asNumber(value.updatedAt);
  return { id: asText(value.id) || createIdentifier(), name, source, model, connection,
    ...(source !== 'custom' || value.additional === undefined ? {} : { additional: normalizeApiAdditional(value.additional) }),
    secretId: secretScope(source,connection) ? asText(value.secretId) : '', updatedAt: Number.isFinite(updatedAt) && updatedAt ? updatedAt : Date.now() };
}

export function planApiSwitch(settings, profile, mode) {
  if (!['api', 'model', 'both'].includes(mode)) throw new Error('请选择仅切 API、仅切模型或 API＋模型');
  const item = normalizeApiProfile(profile), config = API_SOURCES[item.source];
  const changeSource = settings.chat_completion_source !== item.source;
  if (changeSource && mode === 'model') throw new Error('仅切模型不能更换来源，请使用 API＋模型');
  const patch = changeSource ? { chat_completion_source:item.source } : {};
  if (mode !== 'model' && item.source === 'custom') Object.assign(patch, item.connection);
  if (mode !== 'api') patch[config.model] = item.model;
  if (mode !== 'model' && item.additional) Object.assign(patch, item.additional);
  const secretKey = secretScope(item.source,item.connection);
  if (item.source !== 'custom' && secretKey && !item.secretId && mode !== 'model') throw Error('此方案缺少密钥，请先在酒馆连接后重新保存');
  return { patch, secretKey, secretId: mode === 'model' || !secretKey ? null : item.secretId };
}

export function importApiProfiles(value) {
  // Read data only: the script's content/buttons/snapshot fields are never executed or restored.
  const candidates = value?.profiles ?? value?.apiQuickSwitcher?.schemes ?? value?.data?.apiQuickSwitcher?.schemes;
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 500) throw new Error('文件中没有可导入的 API 方案（最多 500 个）');
  return candidates.map(item => normalizeApiProfile({ ...item, id: createIdentifier() }));
}

// Native Connection Manager stores command arguments; never execute its commands or copy settings.
export function readNativeApiProfiles(profiles, keys, readConnection) {
  if (!Array.isArray(profiles)) throw new Error('酒馆连接配置列表格式无效');
  return profiles.map(item => {
    const id = typeof item?.id === 'string' ? item.id : '';
    const name = typeof item?.name === 'string' ? item.name : '未命名方案';
    try {
      if (!id || profiles.filter(other => other?.id === id).length !== 1) throw new Error('方案标识缺失或重复');
      // 酒馆 /api 对 Google AI Studio 返回 google，实际设置和密钥使用 makersuite。
      const source = item.api === 'google' ? 'makersuite' : item.api === 'oai' ? 'openai' : item.api;
      if (item.mode !== 'cc' || typeof source !== 'string' || !sourceConfig(source)) throw new Error('仅支持酒馆可用的聊天补全来源');
      if (source !== 'custom') {
        if (!readConnection || Array.isArray(keys)) throw Error('请在酒馆连接该来源后保存当前设置');
        const connection = readConnection(source);
        if (sourceConfig(source).fields.length) throw Error('此来源有专属连接设置，请在酒馆选中后用「保存当前设置」');
        if (sourceConfig(source).proxy && (item.proxy && item.proxy !== 'None' || connection.proxyName)) throw Error('代理方案请在酒馆选中后用「保存当前设置」');
        if (['api','model','secret-id'].some(field=>item.exclude?.includes(field) || typeof item[field] !== 'string' || !item[field].trim())) {
          throw Error('原生方案缺少来源、模型或密钥引用');
        }
        const key = secretScope(source,connection);
        if (!keys[key]?.some(k=>k.id === item['secret-id'])) throw Error('该来源的密钥已不存在');
        return {id,name,profile:normalizeApiProfile({name,source,model:item.model,connection,secretId:item['secret-id']})};
      }
      for (const field of ['api', 'api-url', 'model', 'secret-id']) {
        if (item.exclude?.includes(field) || typeof item[field] !== 'string' || !item[field].trim()) {
          throw new Error('原生方案未保存完整的来源、URL、模型和密钥引用');
        }
      }
      if (!(Array.isArray(keys) ? keys : keys.api_key_custom || []).some(key => key.id === item['secret-id'])) throw new Error('方案引用的自定义 API 密钥已不存在');
      const profile = normalizeApiProfile({ name, source: 'custom', model: item.model,
        connection: { custom_url: item['api-url'] }, secretId: item['secret-id'] });
      return { id, name, profile };
    } catch (error) { return { id, name, error: error.message }; }
  });
}
