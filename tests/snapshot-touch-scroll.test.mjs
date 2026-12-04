// 使用真实的对话框触摸处理，核对快照的原生滚动和预设编辑器的外层补偿。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const app = readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
const start = app.indexOf('let outerScrollTouch=');
const end = app.indexOf('function onRowContextMenu(', start);
assert.ok(start >= 0 && end > start);
const bind = new Function('document', 'APP_ID', 'touchDrag', 'regexDrag',
  app.slice(start, end) + '\nreturn [onOuterScrollTouchStart,onOuterScrollTouchMove,onOuterScrollTouchEnd];');

function swipe(ancestors) {
  const dialog = {scrollTop:40, clientHeight:440, scrollHeight:1200};
  const [begin, move, finish] = bind({getElementById:() => dialog}, 'test', null, null);
  const target = {closest:selectors => selectors.split(',').some(s => ancestors.includes(s)) ? target : null};
  const event = {target, touches:[{clientY:240}], prevented:false, stopped:false,
    preventDefault(){this.prevented=true;}, stopPropagation(){this.stopped=true;}};
  begin(event);
  event.touches[0].clientY -= 100;
  move(event);
  finish();
  return [dialog.scrollTop,event.prevented,event.stopped];
}

test('快照内长正文、分组列表及页面空白上的滑动交给浏览器', () => {
  const page = ['.pcm-snapshot-manager','.pcm-snapshots','.pcm-dialog'];
  for (const content of [['pre','.pcm-snapshot-preset-content','.pcm-snapshot-preset-rows'], ['summary','.pcm-snapshot-preset-rows'], []]) {
    assert.deepEqual(swipe([...content,...page]), [40,false,false]);
  }
});

test('普通预设编辑器保留标题上的外层手势与条目列表的独立滚动', () => {
  assert.deepEqual(swipe(['.pcm-pane-head','.pcm-app','.pcm-dialog']), [140,true,true]);
  assert.deepEqual(swipe(['.pcm-list','.pcm-app','.pcm-dialog']), [40,false,false]);
});
