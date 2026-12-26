// 聊天补全来源与原生模型、密钥的对应关系。只识别明确列出的来源，禁止把未知来源当作 custom。
const names = {
  custom:'自定义（兼容 OpenAI）', openai:'OpenAI', claude:'Claude', openrouter:'OpenRouter',
  makersuite:'Google AI Studio', vertexai:'Google Vertex AI', deepseek:'DeepSeek', ai21:'AI21',
  mistralai:'MistralAI', cohere:'Cohere', perplexity:'Perplexity', groq:'Groq', electronhub:'Electron Hub',
  chutes:'Chutes', nanogpt:'NanoGPT', aimlapi:'AI/ML API', xai:'xAI (Grok)', pollinations:'Pollinations',
  moonshot:'Moonshot AI', fireworks:'Fireworks AI', cometapi:'CometAPI', azure_openai:'Azure OpenAI',
  zai:'Z.AI', siliconflow:'SiliconFlow', workers_ai:'Cloudflare Workers AI', minimax:'MiniMax',
};
// 这些值由酒馆管理。保存时记录连接范围，切换前要求一致，避免将密钥发送至不同地址或账户。
const fields = {
  custom:['custom_url'], azure_openai:['azure_base_url','azure_deployment_name','azure_api_version'],
  workers_ai:['workers_ai_account_id'], vertexai:['vertexai_auth_mode','vertexai_region','vertexai_express_project_id'],
  pollinations:['pollinations_endpoint'], siliconflow:['siliconflow_endpoint'], minimax:['minimax_endpoint'], zai:['zai_endpoint'],
};
const proxySources = new Set(['claude','openai','mistralai','makersuite','vertexai','deepseek','xai','zai','moonshot']);
const noDiscovery = new Set(['claude','ai21','vertexai','perplexity','zai','minimax']);
export const API_SOURCES = Object.freeze(Object.fromEntries(Object.entries(names).map(([source,label])=>{
  const base = source === 'makersuite' ? 'google' : source;
  return [source, { label, model:base+'_model', secret:'api_key_'+source,
    selector:source === 'custom' ? '#custom_model_id' : source === 'azure_openai' ? '#azure_openai_model' : '#model_'+base+'_select',
    fields:fields[source] || [], proxy:proxySources.has(source), discover:!noDiscovery.has(source) }];
})));
export const sourceConfig = source => Object.hasOwn(API_SOURCES,source) ? API_SOURCES[source] : null;

export function connectionFields(source, value = {}) {
  const config = sourceConfig(source);
  if (!config) throw Error('此聊天补全来源暂不支持');
  const result = {};
  for (const key of config.fields) {
    const entry = value?.[key] ?? '';
    if (typeof entry !== 'string') throw Error('连接设置格式无效，请在酒馆重新保存当前设置');
    result[key] = entry.trim();
  }
  if (config.proxy && value?.proxyName) {
    if (typeof value.proxyName !== 'string') throw Error('代理方案名称无效');
    result.proxyName = value.proxyName;
  }
  return result;
}

export function secretScope(source, connection) {
  const config = sourceConfig(source);
  if (!config) throw Error('此聊天补全来源暂不支持');
  if (config.proxy && connection?.proxyName) return null;
  if (source === 'pollinations' && connection?.pollinations_endpoint === 'anonymous') return null;
  if (source === 'vertexai' && connection?.vertexai_auth_mode === 'full') return 'vertexai_service_account_json';
  return config.secret;
}

export function sameConnection(source, left, right) {
  if (!sourceConfig(source)) return false;
  if (source === 'custom') return typeof left?.custom_url === 'string' && typeof right?.custom_url === 'string'
    && left.custom_url.replace(/\/$/, '') === right.custom_url.replace(/\/$/, '');
  return sourceConfig(source).fields.every(field=>(left?.[field] || '') === (right?.[field] || ''))
    && (left?.proxyName || '') === (right?.proxyName || '');
}

export function supportsIndependentApi(profile) {
  // 反向代理方案只记录了名称，不能仅凭名称确定本次材料的接收地址。
  return !!sourceConfig(profile.source || 'custom') && !profile.connection?.proxyName;
}
