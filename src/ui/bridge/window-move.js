// 在内页捕获标题栏手势。用屏幕坐标计算位移，避免窗口本身移动后反向拉回。
const headers = '.pcm-home-top,.pcm-header,.pcm-persona-header,.pcm-snapshot-header,.pcm-wb-header';
const controls = 'button,input,select,textarea,label,a,[role=button],[contenteditable],.pcm-proj-list,[data-action]';

export function installWindowMove(dialog, host, quick) {
  dialog.toggleAttribute('data-movable', !quick);
  const actions = dialog.querySelector('.pcm-window-actions');
  if (!actions || actions.querySelector('.pcm-window-move')) return;
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'pcm-window-move';
  handle.title = '拖动移动窗口，方向键微调，双击或按 Home 恢复默认位置和大小';
  handle.setAttribute('aria-label', '移动酒馆盒子窗口');
  actions.prepend(handle);
  const send = (phase, dx, dy) => host.notify('window-move', {phase, dx, dy});
  let drag;
  // 只在抓住标题栏期间阻止惯性滚动，避免快速松手后首次点击酒馆被吞掉。
  const preventFling = event => { if (event.cancelable) event.preventDefault(); };
  const finish = () => {
    if (!drag) return;
    const {header, capture, id} = drag;
    drag = null;
    capture.removeEventListener('touchmove', preventFling);
    header.classList.remove('pcm-moving');
    if (capture.hasPointerCapture(id)) capture.releasePointerCapture(id);
    window.removeEventListener('blur', finish);
    send('end');
  };
  dialog.addEventListener('pointerdown', event => {
    if (drag || !event.isPrimary || event.button !== 0 || !dialog.hasAttribute('data-movable')) return;
    const header = event.target.closest(headers);
    if (!header || (event.target !== handle && event.target.closest(controls))) return;
    event.preventDefault();
    const capture = event.target === handle ? handle : header;
    capture.setPointerCapture(event.pointerId);
    if (event.pointerType === 'touch') capture.addEventListener('touchmove', preventFling, {passive:false});
    drag = {id:event.pointerId, header, capture, x:event.screenX, y:event.screenY};
    header.classList.add('pcm-moving');
    window.addEventListener('blur', finish);
    send('start');
  });
  dialog.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    // 端口投递已是异步，内页不额外等下一帧再交给外窗。
    send('move', event.screenX - drag.x, event.screenY - drag.y);
  });
  for (const type of ['pointerup','pointercancel','lostpointercapture']) {
    dialog.addEventListener(type, event => { if (drag?.id === event.pointerId) finish(); });
  }
  dialog.addEventListener('close', finish);
  handle.addEventListener('dblclick', () => send('reset'));
  handle.addEventListener('keydown', event => {
    if (event.key === 'Home') { event.preventDefault(); send('reset'); return; }
    const delta = {ArrowLeft:[-12,0], ArrowRight:[12,0], ArrowUp:[0,-12], ArrowDown:[0,12]}[event.key];
    if (!delta) return;
    event.preventDefault();
    send('start'); send('move', ...delta); send('end');
  });
}
