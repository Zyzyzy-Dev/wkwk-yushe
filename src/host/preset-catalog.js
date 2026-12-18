// 酒馆预设目录可能先有名称、后有正文。列表只传名称与已知条目数，选中时再按名称读取。
import {clone, validatePreset} from '../features/preset/core.js';

function indexFor(names,name) {
  if (Array.isArray(names)) return names.indexOf(name);
  if (!names || !Object.hasOwn(names,name)) return -1;
  const value=names[name];
  if (typeof value!=='number' && !(typeof value==='string' && /^\d+$/.test(value))) return -1;
  return Number.isSafeInteger(Number(value)) ? Number(value) : -1;
}

export function presetSummaries({preset_names:names,presets}) {
  const entries=Array.isArray(names) ? names.map((name,i)=>[name,i]) : Object.entries(names||{});
  const summary=new Map();
  for (const [name,key] of entries) {
    if (typeof name!=='string' || !name) continue;
    const index=Array.isArray(names)?key:indexFor(names,name);
    if (index<0) continue;
    const prompts=presets?.[index]?.prompts;
    summary.set(name,Array.isArray(prompts)?prompts.length:null);
  }
  return [...summary];
}

function parsedPreset(value) {
  if (typeof value==='string') {
    try { value=JSON.parse(value); } catch { throw Error('预设文件格式有误，无法读取条目。'); }
  }
  return validatePreset(value);
}

function fromResponse(data,name) {
  if (data?.name===name && data.preset!=null) return parsedPreset(data.preset);
  // 普通酒馆忽略单项请求参数，返回完整目录。用本次响应的名字重新定位，不能用旧下标。
  const names=data?.openai_setting_names,values=data?.openai_settings;
  if (!data?.bootstrap?.partial && Array.isArray(names) && Array.isArray(values) && names.length===values.length) {
    const index=names.indexOf(name);
    if (index>=0 && names.lastIndexOf(name)===index && values[index]!=null) return parsedPreset(values[index]);
  }
  throw Error('酒馆没有返回所选预设，请重新打开列表后再试。');
}

export async function readCatalogPreset(manager,openai,name,request) {
  const {preset_names:names,presets}=manager.getPresetList();
  const index=indexFor(names,name);
  if (!name || index<0 || !Array.isArray(presets)) throw Error('预设已不存在，请重新打开列表。');
  const original=presets[index];
  if (Array.isArray(original?.prompts)) return clone(original);

  let loaded;
  const sprint=original?.__tavernSprintPreset?.collection==='openai';
  if (sprint) {
    // Tavern Sprint 可能在返回正文前就把数组还原为原占位项。使用返回值，不向其缓存写入副本。
    if (typeof manager.getCompletionPresetByNameAsync!=='function') {
      throw Error('预设按需读取接口不可用，请刷新酒馆或将 Tavern Sprint 的预设正文加载改回酒馆默认。');
    }
    try { loaded=await manager.getCompletionPresetByNameAsync(name); }
    catch { throw Error('Tavern Sprint 未能读取所选预设，请重试或刷新酒馆。'); }
  } else if (typeof original==='string') {
    loaded=parsedPreset(original);
  } else if (original==null && typeof openai.ensureOpenAIPreset==='function') {
    // 使用宿主的单项读取方法，避免切换聊天预设或一次加载整库。
    try { await openai.ensureOpenAIPreset(name); }
    catch { throw Error('酒馆未能读取该预设，请重新选择或检查预设文件。'); }
  } else {
    loaded=fromResponse(await request({view:'openai-preset',name}),name);
  }
  const current=manager.getPresetList();
  if (current.presets!==presets || indexFor(current.preset_names,name)!==index) {
    throw Error('读取期间酒馆预设列表已变化，请重新选择。');
  }
  const live=presets[index];
  if (Array.isArray(live?.prompts)) return clone(live);
  if (sprint && live===original) return clone(parsedPreset(loaded));
  if (!loaded || live!==original) throw Error('预设内容尚未就绪，请稍后再试。');
  // 只补齐仍为空的原位置，供后续保存、导出读取同一份来源。绝不覆盖已加载的修改。
  if (live==null || typeof live==='string') presets[index]=loaded;
  return clone(loaded);
}
