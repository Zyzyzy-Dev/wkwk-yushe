// 只控制酒馆盒子的外窗。iframe 的实际可用宽度决定内部排版，拖动方式由输入设备决定。
export function resizedWindow(start, dx, dy, viewport) {
  // 初始仍居中缩放。主动移过位置后固定左上角，右下角单独跟手。
  if (start.anchored) return {
    width: Math.min(viewport.innerWidth - start.left - 4, Math.max(320, Math.round(start.width + dx))),
    height: Math.min(viewport.innerHeight - start.top - 4, Math.max(360, Math.round(start.height + dy))),
  };
  const fit = (size, delta, limit, min) => Math.round(Math.min(Math.max(1, limit - 8), Math.max(min, size + 2 * delta)));
  return {
    width: fit(start.width, dx, viewport.innerWidth, 320),
    height: fit(start.height, dy, viewport.innerHeight, 360),
  };
}

export function movedWindow(rect, dx, dy, viewport) {
  const fit = (value, max) => Math.max(4, Math.min(Math.round(value), max - 4));
  return {
    left: fit(rect.left + dx, viewport.innerWidth - rect.width),
    top: fit(rect.top + dy, viewport.innerHeight - rect.height),
  };
}

export function installPluginWindow(dialog, onSizing = () => {}) {
  const id = '#' + dialog.id;
  const style = document.createElement('style');
  style.textContent = `
    ${id}:not([data-open]) { display:none!important }
    ${id}[data-preparing]:not([data-open]) { display:block!important; visibility:hidden!important; pointer-events:none!important }
    ${id} > .pcm-window-grip {
      all:unset; position:absolute; right:0; bottom:0; width:26px; height:26px; z-index:1;
      cursor:nwse-resize; touch-action:none; user-select:none; -webkit-touch-callout:none;
      clip-path:polygon(100% 0,100% 100%,0 100%); color:rgba(95,95,95,.78);
    }
    ${id} > .pcm-window-grip::before {
      content:''; position:absolute; bottom:1px; right:1px; width:14px; height:14px;
      background:linear-gradient(135deg,transparent 44%,currentColor 46% 51%,transparent 53% 60%,currentColor 62% 67%,transparent 69%);
      filter:drop-shadow(0 1px 0 #fff9);
    }
    ${id} > .pcm-window-grip:is(:hover,:focus-visible,:active) { color:#447d94 }
    ${id}[data-quick] > .pcm-window-grip { display:none!important }
    @media (pointer:coarse) { ${id} > .pcm-window-grip { width:32px; height:32px } }
  `;
  const grip = document.createElement('button');
  grip.type = 'button';
  grip.className = 'pcm-window-grip';
  grip.title = '拖动调整窗口大小，方向键微调，双击或按 Home 恢复默认位置和大小';
  grip.setAttribute('aria-label', '调整酒馆盒子窗口大小');
  dialog.append(style, grip);
  // 避免快速拖动结束后，浏览器将下一次点按当作停止惯性滚动。
  grip.addEventListener('touchmove', event => {
    if (drag && event.cancelable) event.preventDefault();
  }, {passive:false});

  let drag = null, size = null, position = null, moving = null;
  // 主窗口在本机记忆。未移动时保留居中模式，屏幕临时变窄只由 CSS 限制可见范围。
  const geometryKey = dialog.id + '.geometry';
  try {
    const saved = JSON.parse(window.localStorage.getItem(geometryKey));
    const {width, height} = saved?.size ?? {};
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      size = {width:Math.max(320, width), height:Math.max(360, height)};
      const {left, top} = saved.position ?? {};
      if (Number.isFinite(left) && Number.isFinite(top)) position = {left, top};
    }
  } catch { /* 禁用存储或记录损坏时使用默认窗口。 */ }
  function rememberGeometry() {
    if (dialog.hasAttribute('data-quick')) return;
    try {
      if (size) window.localStorage.setItem(geometryKey, JSON.stringify({size, position}));
      else window.localStorage.removeItem(geometryKey);
    } catch { /* 存储不可用时仍保留本页的调整。 */ }
  }
  let frame = 0;
  const set = (name, value) => dialog.style.setProperty(name, value, 'important');
  const centered = 'translate(-50%, -50%)';
  function place() {
    // ST 手机版的 html 带 transform，body 固定，html 高度可能为 0，不能用 inset:0 + auto 居中。
    const pinned = position && !dialog.hasAttribute('data-quick');
    set('margin', '0');
    set('inset', pinned ? 'auto' : '50dvh auto auto 50vw');
    set('transform', pinned ? 'none' : centered);
    if (pinned) moveToPosition();
  }
  function moveToPosition() {
    set('left', `clamp(4px, ${position.left}px, 100vw - ${size.width + 4}px)`);
    set('top', `clamp(4px, ${position.top}px, 100dvh - ${size.height + 4}px)`);
  }
  const apply = () => {
    const quick = dialog.hasAttribute('data-quick');
    const width = quick ? 'min(600px, 96vw)' : size ? size.width + 'px' : 'clamp(94vw, 900px, 100vw - 8px)';
    const height = quick ? 'min(780px, 92dvh)' : size ? size.height + 'px' : 'clamp(94dvh, 740px, 100dvh - 8px)';
    set('width', width);
    set('height', height);
    set('border-radius', quick ? '16px' : '10px');
    place();
  };
  // 同一帧只应用最后一个指针位置，直接改变可见 iframe 的尺寸。
  function resize() {
    frame = 0;
    if (!drag?.next) return;
    const next = drag.next;
    drag.next = null;
    drag.changed = true;
    if (size?.width !== next.width) set('width', next.width + 'px');
    if (size?.height !== next.height) set('height', next.height + 'px');
    size = next;
    if (position) moveToPosition();
  }
  function finishMove() {
    if (!moving) return;
    const {next, width, height} = moving;
    moving = null;
    if (next) {
      position = next;
      size ??= {width:Math.round(width), height:Math.round(height)};
      apply();
      rememberGeometry();
    }
    set('will-change', 'auto');
  }
  const stop = () => {
    finishMove();
    if (!drag) return;
    cancelAnimationFrame(frame);
    resize();
    const { id, changed } = drag;
    drag = null;
    if (changed) rememberGeometry();
    onSizing(false);
    if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id);
    window.removeEventListener('blur', stop);
    window.removeEventListener('resize', stop);
  };
  const reset = () => {
    stop();
    onSizing(true);
    size = position = null;
    apply();
    rememberGeometry();
    onSizing(false);
  };
  function rectOfWindow() {
    const {left, top, width, height} = dialog.getBoundingClientRect();
    return {left, top, width, height, anchored: Boolean(position)};
  }
  grip.addEventListener('pointerdown', event => {
    if (drag || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    finishMove();
    const rect = rectOfWindow();
    if (position) position = {left:rect.left, top:rect.top};
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect };
    onSizing(true);
    window.addEventListener('blur', stop);
    window.addEventListener('resize', stop);
  });
  grip.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    drag.next = resizedWindow(drag.rect, event.clientX - drag.x, event.clientY - drag.y, window);
    if (!frame) frame = requestAnimationFrame(resize);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    grip.addEventListener(type, event => { if (drag?.id === event.pointerId) stop(); });
  }
  grip.addEventListener('dblclick', reset);
  grip.addEventListener('keydown', event => {
    if (event.key === 'Home') { event.preventDefault(); reset(); return; }
    const delta = {ArrowLeft:[-8,0],ArrowRight:[8,0],ArrowUp:[0,-8],ArrowDown:[0,8]}[event.key];
    if (!delta) return;
    event.preventDefault();
    size = resizedWindow(rectOfWindow(), ...delta, window);
    apply();
    rememberGeometry();
  });
  const configure = quick => {
    stop();
    dialog.toggleAttribute('data-quick', quick);
    apply();
  };
  configure.stop = stop;
  configure.move = ({phase, dx, dy} = {}) => {
    if (drag || !dialog.hasAttribute('data-open') || dialog.hasAttribute('data-quick')) return;
    if (phase === 'start') {
      finishMove();
      moving = rectOfWindow();
      set('will-change', 'transform');
      return;
    }
    if (phase === 'end') { finishMove(); return; }
    if (phase === 'reset') { reset(); return; }
    if (!moving || phase !== 'move' || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const next = movedWindow(moving, dx, dy, window);
    if (moving.next?.left === next.left && moving.next?.top === next.top) return;
    // 移动期间只平移已有画面，结束时才提交位置，避免每步都重排酒馆。
    moving.next = next;
    const origin = moving.anchored ? '' : centered + ' ';
    set('transform', `${origin}translate3d(${next.left - moving.left}px,${next.top - moving.top}px,0)`);
  };
  return configure;
}
