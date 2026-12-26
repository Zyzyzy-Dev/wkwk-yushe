// 只接收聊天补全中的第一份正文。酒馆转发流时不一定保留响应类型，兼容返回普通 JSON 的接口。
export async function readStitchStream(response, fail, textParts) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', plain = false, bytes = 0, content = '', reason, usage, done = false;
  let lines = [];
  function append(text) {
    if (text != null && typeof text !== 'string' && !Array.isArray(text)) fail('AiFormat');
    content += textParts(text);
    if (content.length > 4 * 1024 * 1024) fail('AiFormat');
  }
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
    // 酒馆透明转发这些来源的 SSE。仅提取文本，不拼入思考块、签名或工具参数。
    if (Array.isArray(chunk?.candidates) || chunk?.promptFeedback || chunk?.usageMetadata) {
      const block = chunk.promptFeedback?.blockReason;
      if (block && block !== 'BLOCK_REASON_UNSPECIFIED') fail('AiFilter');
      const candidate = chunk.candidates?.find(item=>(item.index ?? 0)===0);
      append(candidate?.content?.parts);
      if (candidate?.finishReason) reason = candidate.finishReason;
      if (chunk.usageMetadata) usage = {completion_tokens:chunk.usageMetadata.candidatesTokenCount};
      return;
    }
    switch (chunk?.type) {
      case 'content_block_start':
        if (chunk.content_block?.type==='text') append(chunk.content_block.text);
        return;
      case 'content_block_delta':
        if (chunk.delta?.type==='text_delta') append(chunk.delta.text);
        return;
      case 'message_delta':
        if (chunk.delta?.stop_reason) reason = chunk.delta.stop_reason;
        return;
      case 'message_stop': done = true; return;
      case 'content-delta': append(chunk.delta?.message?.content?.text); return;
      case 'message-end':
        reason = chunk.delta?.finish_reason;
        usage = chunk.delta?.usage ?? usage;
        done = true;
        return;
      case 'ping': case 'message_start': case 'content_block_stop':
      case 'message-start': case 'content-start': case 'content-end':
      case 'citation-start': case 'citation-end': case 'tool-plan-delta': return;
    }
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
    append(text);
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
