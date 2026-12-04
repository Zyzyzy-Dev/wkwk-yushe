// 混合换行人设的浏览器选区必须映射回原文，局部手改也须保留其他段落的换行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceOffset,displayOffset,applyEditorText} from '../src/features/persona/editor-text.js';

test('混合 CRLF、CR、LF 和 emoji 的文本框选区与原文往返一致', () => {
  const text = '甲\r\n乙😀\r丙\n丁';
  const display = '甲\n乙😀\n丙\n丁';
  for (let offset = 0; offset <= display.length; offset++) {
    assert.equal(displayOffset(text, sourceOffset(text, offset)), offset);
  }
  assert.equal(text.slice(sourceOffset(text, 2),sourceOffset(text, 5)), '乙😀');
  assert.equal(applyEditorText(text, display),text);
  assert.equal(applyEditorText(text,'甲\n乙😀\n新增\n丙\n丁'),'甲\r\n乙😀\r新增\r\n丙\n丁');
});
