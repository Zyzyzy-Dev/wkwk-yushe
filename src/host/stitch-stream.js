// 只接收聊天补全中的第一份正文。酒馆转发流时不一定保留响应类型，兼容返回普通 JSON 的接口。
export async function readStitchStream(response, fail, textParts) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', plain = false, bytes = 0, content = '', reason, usage, done = false;
  let lines = [];
  function dispatch() {
    if (!lines.length) return;
    const payload = lines.join('\n').trim();
    lines = [];
    if (!payload) return;
    if (payload === '[DONE]') { done = true; return; }
    let chunk;
    try { chunk = JSON.parse(payload); } catch { fail('AiFormat'); }
    if (chunk?.error || chunk?.quota_error || /^[45]\d\d$/.test(chunk?.code)) return chunk;
    if (chunk?.usage) usage = chunk.usage;
    if (!Array.isArray(chunk?.choices)) {
      if (chunk?.usage) return;
      fail('AiFormat');
    }
    const choice = chunk.choices.find(item => (item?.index ?? 0) === 0);
    if (!choice) return;
    const delta = choice.delta ?? choice.message;
    if (delta?.refusal) fail('AiRefusal');
    if (choice.finish_reason) reason = choice.finish_reason;
    const text = delta?.content ?? choice.text;
    if (text != null && typeof text !== 'string' && !Array.isArray(text)) fail('AiFormat');
    content += textParts(text);
    if (content.length > 4 * 1024 * 1024) fail('AiFormat');
  }
  try {
    while (!done) {
      let part;
      try { part = await reader.read(); } catch { fail('AiStreamInterrupted'); }
      bytes += part.value?.byteLength ?? 0;
      if (bytes > 64 * 1024 * 1024) fail('AiFormat');
      buffer += decoder.decode(part.value, {stream: !part.done});
      if (!plain && !lines.length && !content && /^\s*\{/.test(buffer)) plain = true;
      if (!plain) {
        const rows = buffer.split(/\r?\n/);
        buffer = part.done ? '' : rows.pop();
        if (part.done) rows.push('');
        for (const line of rows) {
          if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
          else if (!line.trim()) {
            const error = dispatch();
            if (error) return error;
            if (done) break;
          } else if (!/^(?::|event:|id:|retry:)/.test(line)) fail('AiFormat');
        }
      }
      if (part.done) break;
    }
    if (plain) {
      try { return JSON.parse(buffer); } catch { fail('AiFormat'); }
    }
    if (!done && !reason) fail('AiStreamInterrupted');
    return {choices:[{message:{content}, finish_reason:reason}], usage};
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
