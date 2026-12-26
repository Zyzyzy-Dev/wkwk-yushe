// 人设与预设缝合共用的生成响应处理。只传出正文或固定提示，避免转发服务商错误中的密钥、地址和输入材料。
import {readStitchStream} from './stitch-stream.js';
const failures = {
  AiAuth: '接口认证失败，请核对所选连接的密钥。',
  AiAccess: '接口拒绝访问，请检查账号和模型的使用权限。',
  AiQuota: '接口提示可用额度不足，请检查余额或配额。',
  AiRate: '接口限制了本次请求，请稍后再试或检查配额。',
  AiContext: '请求超出模型可用的上下文长度，请减少材料或调低输出上限。',
  AiRequest: '接口未接受生成请求，请核对模型和请求参数。',
  AiNotFound: '找不到接口或模型，请核对连接地址和模型名称。',
  AiConnection: '生成服务连接失败或暂时不可用，请检查连接或稍后重试。',
  AiGatewayTimeout: '酒馆或上游服务返回超时。单独调长盒子的等待时间可能无效。',
  AiBadGateway: '酒馆或网关未能取得有效回复，请查看酒馆后台的本次请求记录。',
  AiStreamInterrupted: '流式回复中途断开，未采用未完成的方案。请检查连接或关闭流式接收后再试。',
  AiProvider: '生成接口返回了错误，具体原因请查看酒馆后台的本次请求记录。',
  AiLength: '模型报告已达到长度限制，输出被截断。可在模型允许的范围内提高输出上限，或缩短本次生成内容。',
  AiFilter: '接口明确提示内容被过滤，本次未生成可用方案。',
  AiRefusal: '模型拒绝了本次生成请求。',
  AiEmpty: '接口没有返回可用正文，请核对模型及酒馆后台的返回结果。',
  AiFormat: '无法识别生成接口的返回格式，请检查所选连接是否支持聊天补全。',
};

// 酒馆可能用成功状态包裹上游错误，仅保留状态短语和 quota_error。
function providerFailure(data, status) {
  const error = data?.error;
  const message = typeof error === 'string' ? error : error?.message ?? data?.message;
  const fields = [error?.type, error?.code, error?.status, data?.code, message, status]
    .filter(value => typeof value === 'string' || typeof value === 'number')
    .map(value => String(value).slice(0, 256).trim().toLowerCase());
  const matches = pattern => fields.some(value => pattern.test(value));
  if (data?.quota_error === true || matches(/^(insufficient_quota|insufficient_balance|payment required|402|insufficient balance\b.*)$/)) return 'AiQuota';
  if (matches(/^(context_length_exceeded|context_window_exceeded|(this model's )?maximum context length\b.*)$/)) return 'AiContext';
  if (matches(/^(content_filter|content_policy_violation|content_filtered|safety)$/)) return 'AiFilter';
  if (matches(/^(invalid_api_key|authentication_error|unauthorized|401|invalid api key\b.*|incorrect api key\b.*)$/)) return 'AiAuth';
  if (matches(/^(forbidden|permission_denied|permission_error|403)$/)) return 'AiAccess';
  if (matches(/^(too many requests|rate_limit_exceeded|rate_limit_error|429)$/)) return 'AiRate';
  if (matches(/^(model_not_found|not found|404)$/)) return 'AiNotFound';
  if (matches(/^(bad request|invalid_request_error|400|413|payload too large|422)$/)) return 'AiRequest';
  if (matches(/^(408|504|524|request timeout|gateway time[- ]?out|a timeout occurred|etimedout)$/)) return 'AiGatewayTimeout';
  if (matches(/^(502|bad gateway)$/)) return 'AiBadGateway';
  if (matches(/^(5\d\d|internal server error|service unavailable|econnrefused|enotfound)$/)) return 'AiConnection';
  return 'AiProvider';
}

function textParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => !part?.thought && typeof part?.text === 'string'
    && (!part.type || part.type === 'text' || part.type === 'output_text'))
    .map(part => part.text).join('');
}

export async function readGenerationText(response, limit, stream = false) {
  let data;
  function fail(name) {
    const used = data?.usage?.completion_tokens ?? data?.usage?.output_tokens ?? data?.usage?.tokens?.output_tokens ?? data?.usageMetadata?.candidatesTokenCount;
    const status = response.ok ? '' : 'HTTP ' + response.status + ' · ';
    const error = new Error(status + failures[name]);
    error.name = name;
    if (Number.isSafeInteger(used) && used >= 0 && used <= 100000000) {
      error.completionTokens = used;
      error.message += ' 接口报告输出 ' + used + ' tokens。';
    }
    if (name === 'AiLength') error.message += ' 本次设置上限 ' + limit + ' tokens。';
    throw error;
  }
  if (stream && response.ok && response.body) {
    data = await readStitchStream(response, fail, textParts);
  } else {
    const raw = await response.text();
    if (raw.trim()) {
      try {
        data = JSON.parse(raw);
      } catch {
        if (response.ok) fail('AiFormat');
      }
    }
  }
  const code = data?.code;
  const errorCode = (typeof code === 'number' || typeof code === 'string') && /^[45]\d\d$/.test(code);
  if (!response.ok || data?.error || data?.quota_error === true || errorCode) {
    fail(providerFailure(data, response.status));
  }
  const choice = data?.choices?.[0];
  const candidate = data?.candidates?.[0];
  const reason = choice?.finish_reason ?? candidate?.finishReason ?? data?.stop_reason ?? data?.finish_reason;
  const block = data?.promptFeedback?.blockReason;
  if ((block && block !== 'BLOCK_REASON_UNSPECIFIED') || ['content_filter', 'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(reason)) fail('AiFilter');
  if (reason === 'length' || reason === 'max_tokens' || reason === 'MAX_TOKENS') fail('AiLength');
  if (reason === 'refusal' || choice?.message?.refusal) fail('AiRefusal');
  if (['ERROR','ERROR_TOXIC','ERROR_LIMIT','ERROR_SERVER','ERROR_USER','ERROR_CHATBOT','ERROR_TIMEOUT'].includes(reason)) fail('AiProvider');

  let content;
  // 酒馆的 Claude 包装只把首个块放进 choices，原始 content 可能以思考块开头。
  if (choice && Array.isArray(data.content) && data.content.some(part=>part?.type==='text')) content = data.content;
  else if (choice && Array.isArray(data.responseContent?.parts)) content = data.responseContent.parts;
  else if (choice) content = choice.message?.content ?? choice.text;
  else if (candidate) content = candidate.content?.parts;
  else if (Array.isArray(data?.message?.content)) content = data.message.content;
  else if (Array.isArray(data?.content)) content = data.content;
  else if (data && !Array.isArray(data.choices) && !Array.isArray(data.candidates) && Object.keys(data).length) fail('AiFormat');
  const text = textParts(content);
  if (!text.trim()) fail('AiEmpty');
  // 只解开包住整份结果的代码块，正文仍由各自的严格校验器解析。
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(text.trim());
  return fenced ? fenced[1] : text;
}
