// 浏览器文本框将 CRLF 显示为 LF。草稿始终保留酒馆原文，选区与编辑在两种坐标间转换。
export function sourceOffset(text, displayOffset) {
  let offset = displayOffset;
  for (let index = text.indexOf('\r\n'); index !== -1 && index < offset; index = text.indexOf('\r\n', index + 2)) offset++;
  return offset;
}

export function displayOffset(text, offset) {
  return text.slice(0, offset).replaceAll('\r\n', '\n').length;
}

export function applyEditorText(source, display) {
  if (!source.includes('\r')) return display;
  const before = source.replace(/\r\n?/g, '\n');
  if (display === before) return source;
  let start = 0, end = before.length, nextEnd = display.length;
  while (start < end && start < nextEnd && before[start] === display[start]) start++;
  while (end > start && nextEnd > start && before[end - 1] === display[nextEnd - 1]) { end--; nextEnd--; }
  const newline = source.match(/\r\n|[\r\n]/)[0];
  return source.slice(0, sourceOffset(source, start)) + display.slice(start, nextEnd).replaceAll('\n', newline) + source.slice(sourceOffset(source, end));
}
