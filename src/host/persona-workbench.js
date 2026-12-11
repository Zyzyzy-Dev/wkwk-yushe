// 用户人设工作台原生桥：读写人设正文，另按角色头像 ID 只读获取 AI 材料。
import {createIdentifier} from '../features/preset/core.js';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const fingerprint = value => JSON.stringify(value, (_key, item) => object(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const MAX_DESCRIPTION = 1000000;
const CHARACTER_FIELDS = [
  ['description','角色描述'], ['personality','角色性格'], ['scenario','情景'], ['mes_example','对话示例'],
  ['creator_notes','作者备注'], ['system_prompt','角色系统提示'], ['post_history_instructions','历史后提示'],
];

function readMaterialEntries(entries, embedded) {
  const seen = new Set();
  return Object.entries(entries).flatMap(([key,entry]) => {
    if (!object(entry) || typeof entry.content !== 'string' || !entry.content.trim()) return [];
    const identifier = embedded ? entry.id : entry.uid;
    const hasId = typeof identifier === 'string' && identifier !== '' || Number.isSafeInteger(identifier);
    const preferredId = String(hasId ? identifier : key);
    let id = preferredId;
    for (let suffix = 2; seen.has(id); suffix++) id = preferredId + '-' + suffix;
    seen.add(id);
    const title = [entry.comment,entry.name].find(value => typeof value === 'string' && value.trim());
    return [{id,name:title || '未命名条目 ' + seen.size,content:entry.content,enabled:embedded ? entry.enabled !== false : entry.disable !== true}];
  });
}

function personaMaps(power) {
  if (!object(power) || !object(power.personas) || !object(power.persona_descriptions)) {
    throw new Error('当前酒馆未提供完整的人设资料，请等待酒馆加载完成后重试');
  }
  return {names:power.personas, descriptions:power.persona_descriptions};
}

function personaScope(power) {
  const maps = personaMaps(power);
  return {personas:maps.names, persona_descriptions:maps.descriptions, default_persona:power.default_persona ?? null};
}

function personaRow(power, id) {
  const maps = personaMaps(power), descriptor = maps.descriptions[id];
  if (!own(maps.names,id) || typeof maps.names[id] !== 'string' || !object(descriptor)
    || (descriptor.description !== undefined && typeof descriptor.description !== 'string')) {
    throw new Error('这份人设的原生资料不完整，请在酒馆人设管理中核对后重新载入');
  }
  return {id, name:maps.names[id], title:typeof descriptor.title === 'string' ? descriptor.title : '', description:descriptor.description ?? ''};
}

function validatePayload(payload) {
  if (!object(payload) || !['update','copy'].includes(payload.mode)) throw new Error('人设保存方式无效');
  if (typeof payload.description !== 'string' || payload.description.length > MAX_DESCRIPTION) throw new Error('人设正文无效或过长，未保存');
  const id = payload.id === null || payload.id === undefined || payload.id === '' ? null : payload.id;
  if (id !== null && (typeof id !== 'string' || !id || /[\\/\x00-\x1f]/.test(id))) throw new Error('人设 ID 无效，未保存');
  if (payload.mode === 'update' && !id) throw new Error('请先选择要保存的人设');
  if (id && typeof payload.originalDescription !== 'string') throw new Error('缺少原始人设正文，请重新载入后保存');
  const name = payload.mode === 'copy' && typeof payload.name === 'string' ? payload.name.trim() : null;
  if (payload.mode === 'copy' && (!name || name.length > 200)) throw new Error('请输入 1 至 200 字的人设名称');
  return {mode:payload.mode, id, originalDescription:id ? payload.originalDescription : null, description:payload.description, name};
}

function copyDescriptor(source, description) {
  // 与 ST 原生复制相同：带入注入配置和世界书，副本不继承角色绑定、默认人设或收藏。
  return {description, position:source?.position ?? 0, depth:source?.depth ?? 2, role:source?.role ?? 0,
    lorebook:source?.lorebook ?? '', title:source?.title ?? ''};
}

/** 可注入宿主和 IO 的独立处理器，用于隔离验收；正常入口使用下方 handlePersonaRequest。 */
export function createPersonaRequestHandler(env, options = {}) {
  const requestFetch = options.fetch || ((...args) => globalThis.fetch(...args));
  const now = options.now || Date.now;
  const pause = options.sleep || (ms => new Promise(resolve => setTimeout(resolve,ms)));
  const readTimeoutMs = options.readTimeoutMs ?? 10000, verifyBudgetMs = options.verifyBudgetMs ?? 20000;
  const saveTimeoutMs = options.saveTimeoutMs ?? 20000;
  const notifyTimeoutMs = options.notifyTimeoutMs ?? 3000;
  const verifyDelays = options.verifyDelays || [0,250,750,1500,1500,3000,5000,7000];
  const makeId = options.makeId || (() => 'wkwk-persona-' + createIdentifier() + '.png');
  let serial = Promise.resolve(), pending = null, avatarUncertain = null;

  async function waitNative(promise,label,timeoutMs) {
    let timer;
    try {return await Promise.race([promise,new Promise((_resolve,reject) => {
      timer = setTimeout(() => reject(new Error(label)),timeoutMs);
    })]);}
    finally {clearTimeout(timer);}
  }

  function headers(multipart = false) {
    if (typeof env.script?.getRequestHeaders !== 'function') throw new Error('当前酒馆未提供人设保存接口');
    return env.script.getRequestHeaders(multipart ? {omitContentType:true} : undefined);
  }

  async function request(url, body, label, {multipart=false, timeoutMs=readTimeoutMs, blob=false, get=false} = {}) {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(),Math.max(1,timeoutMs));
    try {
      const response = await requestFetch(url,{method:get ? 'GET' : 'POST',
        ...(get ? {} : {headers:headers(multipart),body:multipart ? body : JSON.stringify(body)}),
        cache:'no-cache',signal:abort.signal});
      if (!response.ok) throw new Error(label + '失败（HTTP ' + response.status + '）');
      return blob ? await response.blob() : await response.json();
    } catch (error) {
      if (abort.signal.aborted) throw new Error(label + '超时，请保持酒馆在前台后核对');
      throw error;
    } finally {clearTimeout(timer);}
  }

  async function readAvatars(timeoutMs) {
    const result = await request('/api/avatars/get',{},'人设头像列表读取',{timeoutMs});
    if (!Array.isArray(result) || !result.every(id => typeof id === 'string' && id && !/[\\/\x00-\x1f]/.test(id))) throw new Error('酒馆返回的人设头像列表无效');
    return [...new Set(result)];
  }

  async function readSettings(timeoutMs) {
    const data = await request('/api/settings/get',{},'人设保存核验',{timeoutMs});
    if (data?.bootstrap?.partial) throw new Error('酒馆设置尚未完整加载，无法核验人设保存结果');
    const settings = typeof data?.settings === 'string' ? JSON.parse(data.settings) : data?.settings;
    if (!object(settings) || typeof settings.user_avatar !== 'string' || typeof settings.power_user?.persona_description !== 'string') {
      throw new Error('酒馆未返回完整设置，无法核验人设保存结果');
    }
    personaMaps(settings.power_user);
    return settings;
  }

  function assertLive(expected) {
    if (fingerprint(personaScope(env.power_user)) !== expected) throw new Error('原生人设在操作期间又发生变化，草稿已保留，请重新载入后核对');
  }

  function assertDisk(settings,expected) {
    if (fingerprint(personaScope(settings.power_user)) !== expected) {
      throw new Error('原生人设有未保存修改，或已在其他页面被更改；请等待酒馆保存完成后重新载入，未写入本次草稿');
    }
  }

  function assertSource(input, avatars) {
    if (!input.id) return null;
    if (!avatars.includes(input.id)) throw new Error('来源人设的头像已不存在，请重新选择人设');
    const source = personaRow(env.power_user,input.id);
    if (source.description !== input.originalDescription) throw new Error('来源人设正文已被修改，草稿已保留，请重新载入后核对');
    if (env.personas.user_avatar === input.id && env.power_user.persona_description !== source.description) {
      throw new Error('当前人设正在使用不同的临时正文，请先在酒馆核对，再重新载入后保存');
    }
    return source;
  }

  async function list() {
    const avatars = await readAvatars(), maps = personaMaps(env.power_user);
    const rows = avatars.filter(id => own(maps.names,id) && object(maps.descriptions[id])).map(id => {
      const row = personaRow(env.power_user,id);
      if (typeof env.script?.getThumbnailUrl === 'function') row.avatarUrl = env.script.getThumbnailUrl('persona',id);
      return row;
    });
    return {personas:rows,currentId:typeof env.personas?.user_avatar === 'string' ? env.personas.user_avatar : null};
  }

  function characterRows() {
    const rows = env.script?.characters ?? globalThis.SillyTavern?.getContext?.()?.characters;
    if (!Array.isArray(rows)) throw new Error('当前酒馆未提供角色列表');
    return rows.filter(row => typeof row?.avatar === 'string' && row.avatar && row.avatar !== 'none');
  }

  function characterSummary(row) {
    const result = {id:row.avatar,name:row.name || row.data?.name || '未命名角色'};
    if (typeof env.script?.getThumbnailUrl === 'function') result.avatarUrl = env.script.getThumbnailUrl('avatar',row.avatar);
    return result;
  }

  async function characterMaterial(id) {
    const selected = characterRows().find(row => row.avatar === id);
    if (!selected) throw new Error('未找到选中的角色，请刷新列表后重试');
    const row = selected.shallow ? await request('/api/characters/get',{avatar_url:id},'角色卡读取') : selected;
    if (!object(row) || row.avatar !== id || row.shallow) throw new Error('酒馆未返回所选角色的完整资料，请重试');
    const fields = CHARACTER_FIELDS.flatMap(([field,label]) => {
      const value = row.data?.[field] ?? row[field];
      const content = Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()).join('\n\n') : value;
      return typeof content === 'string' && content.trim() ? [{id:field,label,content}] : [];
    });
    const main = row.data?.extensions?.world;
    const fileName = id.replace(/\.[^.]+$/, '');
    const world = await env.getWorld?.();
    const charLore = (world?.world_info ?? world?.getWorldInfoSettings?.()?.world_info)?.charLore;
    const extra = Array.isArray(charLore) ? charLore.find(item => item?.name === fileName)?.extraBooks : null;
    const names = [...new Set([main,...(Array.isArray(extra) ? extra : [])].filter(name => typeof name === 'string' && name.trim()))];
    const warnings = [];
    if (!world && env.getWorld) warnings.push('当前酒馆无法读取角色的附加世界书');
    const books = [];
    const results = await Promise.allSettled(names.map(name => request('/api/worldinfo/get',{name},'世界书读取')));
    for (const [index,result] of results.entries()) {
      const name = names[index];
      if (result.status === 'fulfilled' && object(result.value?.entries)) {
        books.push({name,entries:readMaterialEntries(result.value.entries,false)});
      } else {
        warnings.push('未能读取世界书「' + name + '」' + (result.status === 'rejected' ? '：' + result.reason.message : ''));
      }
    }
    const embedded = row.data?.character_book;
    const embeddedName = (typeof embedded?.name === 'string' && embedded.name.trim() && embedded.name) || '角色卡内嵌世界书';
    if (!main && Array.isArray(embedded?.entries) && !names.includes(embeddedName)) {
      books.unshift({name:embeddedName,entries:readMaterialEntries(embedded.entries,true)});
    }
    return {character:{...characterSummary(row),fields,books},warnings};
  }

  async function verify(record) {
    if (!record.saveSettled) throw new Error('原生人设保存请求仍在等待响应，草稿已保留，请稍后重新核验，勿重复保存');
    const deadline = now() + verifyBudgetMs;
    let detail = '回读内容与本次修改不一致';
    for (const delay of verifyDelays) {
      if (now() + delay >= deadline) break;
      if (delay) await pause(delay);
      assertLive(record.expected);
      const remaining = deadline - now();
      if (remaining <= 0) break;
      try {
        const settings = await readSettings(remaining);
        assertLive(record.expected);
        const matches = fingerprint(personaScope(settings.power_user)) === record.expected;
        const activeMatches = settings.user_avatar !== record.result.id || settings.power_user.persona_description === record.result.description;
        if (matches && (record.active || record.created ? activeMatches : true)) return;
        detail = '回读内容与本次修改不一致';
      } catch (error) {detail = error.message;}
    }
    throw new Error('人设保存请求已发出，但尚未确认成功（' + detail + '）。草稿已保留，请先重新核验或刷新酒馆核对，勿重复新建副本');
  }

  async function notifySaved(record) {
    const warnings = [];
    // 不调用 setUserAvatar 或 setPersonaDescription：后者还会归一化旧注入位置。
    const doc = env.document || globalThis.document;
    if (env.personas.user_avatar === record.result.id && env.power_user.persona_description === record.result.description) {
      const field = doc?.querySelector?.('#persona_description');
      if (field && field.value === record.originalDescription) field.value = record.result.description;
    }
    for (const item of doc?.querySelectorAll?.('.avatar-container[data-avatar-id]') || []) {
      if (item.getAttribute('data-avatar-id') !== record.result.id) continue;
      const text = item.querySelector('.ch_description');
      if (text) {text.textContent = record.result.description; text.classList.toggle('text_muted',!record.result.description);}
    }
    try {
      const name = env.script.event_types?.[record.created ? 'PERSONA_CREATED' : 'PERSONA_UPDATED'];
      if (name && typeof env.script.eventSource?.emit === 'function') {
        await waitNative(env.script.eventSource.emit(name,record.created
          ? {avatarId:record.result.id,name:record.result.name,description:record.result.description,title:record.title,
            ...(record.sourceId ? {duplicatedFromAvatarId:record.sourceId} : {})}
          : record.result.id),'人设事件通知超时',notifyTimeoutMs);
      }
    } catch {warnings.push('原生人设事件通知失败，已保存的正文不受影响');}
    try {
      // 原生渲染会顺便初始化缺失资料；存在这样的头像时不由工作台触发额外写入。
      const avatars = await readAvatars(), maps = personaMaps(env.power_user);
      if (avatars.every(id => own(maps.names,id) && maps.names[id]) && typeof env.personas.getUserAvatars === 'function') {
        await waitNative(env.personas.getUserAvatars(true),'原生人设列表刷新超时',notifyTimeoutMs);
      }
    } catch {warnings.push('原生人设列表刷新失败，可关闭后重新打开人设管理');}
    return warnings.length ? {...record.result,warning:warnings.join('；')} : record.result;
  }

  async function save(payload) {
    const input = validatePayload(payload), requestKey = fingerprint(input);
    if (avatarUncertain) throw new Error('创建头像的请求已发出，但后续保存尚未完成（' + avatarUncertain + '）。草稿已保留，请刷新酒馆核对这份人设后再保存，勿重复新建副本');
    if (pending) {
      await verify(pending);
      const previous = pending; pending = null;
      if (previous.requestKey === requestKey) return notifySaved(previous);
      await notifySaved(previous);
      throw new Error('上一份人设保存现已核验成功（' + previous.result.name + '）。当前草稿又有变化，尚未继续保存；请先重新载入已保存的人设再核对，避免重复创建副本');
    }
    if (typeof env.script?.saveSettings !== 'function') throw new Error('当前酒馆未提供人设保存接口');
    const avatars = await readAvatars(), source = assertSource(input,avatars);
    const before = fingerprint(personaScope(env.power_user));
    assertDisk(await readSettings(),before);
    assertLive(before);
    assertSource(input,avatars);
    if (input.mode === 'update' && input.description === input.originalDescription) {
      return {id:source.id,name:source.name,description:source.description,verified:true,unchanged:true};
    }
    let id = input.id, name = source?.name, descriptor, created = input.mode === 'copy';
    if (created) {
      id = makeId(); name = input.name;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+\.png$/.test(id) || avatars.includes(id)
        || own(env.power_user.personas,id) || own(env.power_user.persona_descriptions,id)) throw new Error('无法生成独立的人设 ID，未保存');
      descriptor = copyDescriptor(source ? env.power_user.persona_descriptions[input.id] : null,input.description);
      const avatarUrl = source && typeof env.personas.getUserAvatar === 'function'
        ? env.personas.getUserAvatar(source.id) : env.script.default_user_avatar;
      if (typeof avatarUrl !== 'string' || !avatarUrl) throw new Error('酒馆未提供可用的默认人设头像');
      const blob = await request(avatarUrl,null,'来源人设头像读取',{blob:true,get:true});
      assertLive(before);
      const form = new FormData(); form.append('avatar',blob,'avatar.png'); form.append('overwrite_name',id);
      // 头像与 settings.json 是两次写入，不能谎称它们属于同一事务。失败后保留独立 ID 以免重复创建。
      avatarUncertain = id;
      try {
        const uploaded = await request('/api/avatars/upload',form,'人设副本头像保存',{multipart:true});
        if (uploaded?.path !== id) throw new Error('人设头像保存返回了不同 ID');
        const afterUpload = await readAvatars();
        if (!afterUpload.includes(id)) throw new Error('未在酒馆头像目录确认新建人设');
        assertDisk(await readSettings(),before);
        assertLive(before);
        assertSource(input,avatars);
      } catch (error) {
        throw new Error('人设尚未完整创建（' + error.message + '）。头像请求已发出，ID：' + id + '；草稿已保留，请刷新酒馆核对，勿重复新建副本');
      }
    }
    const maps = personaMaps(env.power_user);
    if (created) {maps.names[id] = name; maps.descriptions[id] = descriptor;}
    else {descriptor = maps.descriptions[id]; descriptor.description = input.description;}
    const active = env.personas.user_avatar === id;
    if (active) env.power_user.persona_description = input.description;
    const record = {requestKey,created,sourceId:input.id,originalDescription:input.originalDescription,active,title:descriptor.title ?? '',saveSettled:false,
      expected:fingerprint(personaScope(env.power_user)),result:{id,name,description:input.description,verified:true}};
    pending = record; avatarUncertain = null;
    // 原生 saveSettings 会吞掉部分 HTTP 失败，也可能只安排延后保存；只能用服务器回读判定成功。
    try {
      const saving = Promise.resolve(env.script.saveSettings());
      record.saveStarted = true;
      saving.then(() => {record.saveSettled = true;},() => {record.saveSettled = true;});
      await waitNative(saving,'等待酒馆保存响应超时',saveTimeoutMs);
    }
    catch (error) {
      // 同步抛错时也允许后续纯回读，但不再尝试第二次写入。
      if (!record.saveStarted) record.saveSettled = true;
      throw new Error('人设保存请求已发出但结果未确认（' + error.message + '）。草稿已保留，请先核验或刷新酒馆核对');
    }
    await verify(record);
    pending = null;
    return notifySaved(record);
  }

  return function handle(method,payload = {}) {
    if (method === 'persona-character-list') return Promise.resolve().then(() => ({characters:characterRows().map(characterSummary)}));
    if (method === 'persona-character-material') return characterMaterial(payload?.id);
    const run = () => method === 'persona-list' ? list() : method === 'persona-save' ? save(payload)
      : Promise.reject(new Error('未知的人设工作台请求'));
    const result = serial.then(run); serial = result.catch(() => {});
    return result;
  };
}

let nativeHandler;
export async function handlePersonaRequest(method,payload) {
  if (!nativeHandler) nativeHandler = Promise.all([import('/script.js'),import('/scripts/power-user.js'),import('/scripts/personas.js')])
    .then(([script,power,personas]) => createPersonaRequestHandler({script,power_user:power.power_user,personas,
      getWorld:() => import('/scripts/world-info.js').catch(() => null)}))
    .catch(error => {nativeHandler = null; throw new Error('当前酒馆无法加载原生人设接口：' + error.message);});
  return (await nativeHandler)(method,payload);
}
