// 首页预设编辑与人设工作台共用设置弹窗，按各自的偏好逐项保存。
import {normalizeEditorPreferences,editorLayoutChoice,editorLayoutPatch} from '../editor-preferences.js';

export function openPersonaSettings({parent,host}) {
  openSettings({parent,host,title:'人设工作台设置',method:'persona-entry-preferences',
    normalize:value=>({showPersonaEntry:value?.showPersonaEntry!==false}),
    options:`<div class="pcm-editor-setting">
      <div class="pcm-editor-setting-row"><span id="pcm-persona-entry-label">显示「人设工作台」快捷按钮</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="true" aria-labelledby="pcm-persona-entry-label" aria-describedby="pcm-persona-entry-description" data-editor-preference="showPersonaEntry"><span></span></button></div>
      <small id="pcm-persona-entry-description">关闭后，酒馆「用户设定管理」里的按钮会隐藏，仍可从酒馆盒子首页进入。</small>
    </div>`});
}

export function openEditorSettings({parent,host,onPreferences,initial}) {
  openSettings({parent,host,onPreferences,initial,title:'预设编辑设置',method:'preset-editor-preferences',
    normalize:normalizeEditorPreferences,options:`
      <div class="pcm-editor-setting" role="group" aria-label="从首页进入预设编辑时的默认布局">
        <div class="pcm-editor-layout">
          <label class="pcm-editor-setting-row"><span id="pcm-default-dual-label">默认双栏</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="true" aria-labelledby="pcm-default-dual-label" data-editor-preference="layout" data-choice="dual"><span></span></button></label>
          <label class="pcm-editor-setting-row"><span id="pcm-default-single-label">默认单栏</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="false" aria-labelledby="pcm-default-single-label" data-editor-preference="layout" data-choice="single"><span></span></button></label>
          <label class="pcm-editor-setting-row"><span id="pcm-remember-layout-label">记住上次布局</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="false" aria-labelledby="pcm-remember-layout-label" data-editor-preference="layout" data-choice="remember"><span></span></button></label>
        </div>
        <small>仅影响首页入口。选「记住上次布局」后，刷新酒馆也会保留手动选择。快捷入口始终记住布局。</small>
      </div>
      <div class="pcm-editor-setting">
        <div class="pcm-editor-setting-row"><span id="pcm-tokens-label">显示条目 Token 数</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="false" aria-labelledby="pcm-tokens-label" aria-describedby="pcm-tokens-description" data-editor-preference="showEntryTokens"><span></span></button></div>
        <small id="pcm-tokens-description">总数估算已启用、已注入的条目，含折叠组和草稿。酒馆分词器会读取这些条目及可见条目的角色与正文，不展开宏，不调用模型生成。</small>
      </div>
      <div class="pcm-editor-setting"><div class="pcm-editor-setting-row"><span id="pcm-collapse-setting-label">导入预设时，预设分组默认折叠</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="false" aria-labelledby="pcm-collapse-setting-label" data-editor-preference="collapseGroups"><span></span></button></div></div>
      <div class="pcm-editor-setting"><div class="pcm-editor-setting-row"><span id="pcm-overwrite-setting-label">同 ID／同名覆盖</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="true" aria-labelledby="pcm-overwrite-setting-label" aria-describedby="pcm-overwrite-setting-description" data-editor-preference="overwriteSameIdOnDrop"><span></span></button></div><small id="pcm-overwrite-setting-description">跨预设拖入条目：开启时覆盖可靠同 ID 或两侧唯一且完全同名的条目；关闭时，遇到同 ID／同名创建编号副本。匹配有歧义时始终保留原条目。</small></div>
      <div class="pcm-editor-setting"><div>开启预设编辑快捷入口：</div><div class="pcm-editor-shortcuts"><button type="button" class="pcm-api-entry-toggle" aria-pressed="false" data-editor-preference="floating">悬浮球</button><button type="button" class="pcm-api-entry-toggle" aria-pressed="false" data-editor-preference="quickReply">快速回复</button></div></div>
      <div class="pcm-editor-setting"><div class="pcm-editor-setting-row"><span id="pcm-creator-setting-label">创作者模式</span><button type="button" class="pcm-setting-switch" role="switch" aria-checked="false" aria-labelledby="pcm-creator-setting-label" aria-describedby="pcm-creator-setting-description" data-editor-preference="creatorMode"><span></span></button></div><small id="pcm-creator-setting-description">开启后在预设条目正文中选中文字后会显示符号工具栏，可以快捷添加对应符号</small></div>
    `});
}

function openSettings({parent,host,onPreferences=()=>{},initial,title,method,normalize,options}) {
  if(parent.querySelector('.pcm-editor-settings'))return;
  const doc=parent.ownerDocument,previous=doc.activeElement;
  const modal=doc.createElement('dialog');modal.className='pcm-modal pcm-editor-settings';modal.setAttribute('aria-label',title);
  modal.innerHTML=`<div class="pcm-modal-box"><header><h2>${title}</h2><button type="button" class="menu_button" data-settings-close aria-label="关闭设置">×</button></header>
    <div class="pcm-editor-settings-options">${options}</div><p class="pcm-editor-settings-status" role="status"></p></div>`;
  const status=modal.querySelector('[role=status]'),controls=[...modal.querySelectorAll('[data-editor-preference]')];
  let preferences=normalize(initial),closed=false,loading=true;
  const pending=new Map();
  const current=key=>pending.get(key)?.value??(key==='layout'?editorLayoutChoice(preferences):preferences[key]);
  // 三个布局开关共用一个待保存项。保存回执到达前立即进入编辑器也采用最后选择。
  function publish(){
    const next={...preferences};
    if(pending.has('layout'))Object.assign(next,pending.get('layout').patch);
    onPreferences(next);
  }
  const readHint=setTimeout(()=>{if(!closed&&loading)status.textContent='正在读取设置…';},400);
  function render(button){
    const {editorPreference:key,choice}=button.dataset;
    const checked=choice===undefined?current(key):String(current(key))===choice;
    button.setAttribute(button.getAttribute('role')==='switch'?'aria-checked':'aria-pressed',String(checked));
    button.setAttribute('aria-disabled',String(loading));
  }
  const finish=()=>{if(closed)return;closed=true;clearTimeout(readHint);parent.removeEventListener('close',finish);modal.close();modal.remove();if(previous?.isConnected)previous.focus({preventScroll:true});};
  for(const button of controls)button.addEventListener('click',async()=>{
    if(loading||closed)return;
    // 宿主按请求顺序保存。连续点击时只显示该项最后一次选择，其他按钮不失焦或变灰。
    const {editorPreference:key,choice}=button.dataset;
    const value=choice??!current(key);
    if(value===current(key))return;
    const change={value,patch:key==='layout'?editorLayoutPatch(value):{[key]:value}};
    const renderKey=()=>controls.forEach(control=>{if(control.dataset.editorPreference===key)render(control);});
    pending.set(key,change);renderKey();status.textContent='';
    if(key==='layout')publish();
    try{
      preferences=normalize(await host.request(method,change.patch));
    }catch(error){if(!closed&&pending.get(key)===change)status.textContent='保存失败：'+error.message;}
    finally{
      if(pending.get(key)===change){pending.delete(key);if(!closed)renderKey();}
      publish();
    }
  });
  controls.forEach(render);
  modal.querySelector('[data-settings-close]').addEventListener('click',finish);
  modal.addEventListener('click',event=>event.stopPropagation());
  modal.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();finish();}});
  modal.addEventListener('cancel',event=>{event.preventDefault();event.stopPropagation();finish();});
  modal.addEventListener('close',finish);parent.addEventListener('close',finish);parent.append(modal);modal.showModal();
  void host.request(method).then(value=>{if(closed)return;preferences=normalize(value);onPreferences(preferences);loading=false;controls.forEach(render);status.textContent='';})
    .catch(error=>{if(!closed)status.textContent='读取失败：'+error.message+'。请关闭后重试。';})
    .finally(()=>clearTimeout(readHint));
}
