// 本地文件和 AI 缝合共用的酒馆预设新建流程。写入前检查重名，读回核对后更新列表，保持当前选择。
import {clone, equalValues, validatePreset} from '../features/preset/core.js';
import {libraryFingerprint} from '../shared/library-folders.js';

const canonical = name => String(name).normalize('NFC').replace(/\.json$/i,'').toLocaleLowerCase();
export function registerCreatedPreset(presets,names,name,preset){
 let index=Array.isArray(names)?names.indexOf(name):Object.hasOwn(names,name)?Number(names[name]):-1;
 if(index<0){index=presets.length;presets.push(clone(preset));if(Array.isArray(names))names.push(name);else Object.defineProperty(names,name,{value:index,writable:true,configurable:true,enumerable:true});}
 else presets[index]=clone(preset);
 return index;
}
export function validateNewName(name, originalName, names) {
 if(typeof name!=='string'||!name.trim()||name!==name.trim()||new TextEncoder().encode(name).length>200||/[<>:"/\\|?*\x00-\x1f\x80-\x9f]/.test(name)||/[. ]$/.test(name)||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name))throw nameError('请使用有效的预设名称，避开文件名特殊字符，长度不超过 200 字节。');
 if(originalName!=null && canonical(name)===canonical(originalName))throw Error('禁止覆盖原主预设');
 if(names.some(n=>canonical(n)===canonical(name)))throw nameError('酒馆已有同名预设，请换一个名称。');
}

function nameError(message) {
  return Object.assign(new Error(message), {name:'PresetNameError'});
}

async function verifyCreatedPreset({read,sync,tauri},job) {
  let entries;
  try{entries=await read(job.name);}catch(error){throw Error('保存状态待核验：读取预设列表失败（'+(error.message||error.name||'未知读取错误')+'）；请只读复查。');}
  const entry=entries.find(([name])=>name===job.name);
  if(!entry)throw Object.assign(Error('保存状态待核验：磁盘列表尚未找到新预设'+(job.writeError?'；写入请求报告：'+job.writeError:'')+'。请只读复查，勿换名称重复保存。'),{name:'PresetMissing'});
  // TT 会把保存名写入预设顶层。仅当实际名称等于用户确认的名称时，按此转换核对，其余字段严格比较。
  const expected=tauri && entry[1]?.name===job.name ? {...job.preset,name:job.name} : job.preset;
  if(libraryFingerprint(entry[1])!==libraryFingerprint(expected))throw Object.assign(Error('保存状态待核验：已找到新预设，但读回内容与提交内容不一致；未覆盖文件。'),{name:'PresetMismatch'});
  try{await sync(job.name,clone(entry[1]));}catch(error){throw Error('新预设已写入且内容核验通过，但同步原生列表失败（'+(error.message||error.name||'未知同步错误')+'）；只读复查可重试同步，不会再次写入。');}

  job.result=expected;
  return {name:job.name,preset:clone(entry[1])};
}

async function writeNewPreset(io,job) {
  try { await io.write(job.name,clone(job.preset)); }
  catch(error) { job.writeError=error.message||error.name||'未知写入错误'; }
  // 即使没有收到写入回执，文件也可能已落盘。此时只读复查。
  return verifyCreatedPreset(io,job);
}

// 缝合任务可按原事务 ID 复查，不接受重放时更换名称或正文。
export function createOnlyStore(io) {
 const jobs=new Map();let tail=Promise.resolve();
 async function verify(id) {
  const job=jobs.get(id);if(!job)throw Error('没有待核验保存');
  return verifyCreatedPreset(io,job);
 }
 async function run(args) {
  const existing=jobs.get(args.id);if(existing){if(existing.name!==args.name||!equalValues(existing.preset,args.preset))throw Error('保存事务已固定，必须先核验原事务');return existing.result?{name:existing.name,preset:clone(existing.result)}:verify(args.id);}
  try{const disk=await io.read();validateNewName(args.name,args.originalName,disk.map(([n])=>n));}catch(error){error.name='StitchNotWritten';throw error;}
  const job={name:args.name,preset:clone(args.preset)};
  jobs.set(args.id,job);
  return writeNewPreset(io,job);
 }
 return {create(args){const next=tail.then(()=>run(args));tail=next.catch(()=>{});return next;},verify};
}

export function presetCreateIO(manager,post) {
  return {
    tauri:Boolean(globalThis.__TAURITAVERN__),
    async read(target) {
      const data=await post('/api/settings/get',{});
      const names=data?.openai_setting_names,values=data?.openai_settings;
      if(data?.bootstrap?.partial || !Array.isArray(names) || !names.every(n=>typeof n==='string')
        || !Array.isArray(values) || names.length!==values.length)throw Error('酒馆预设目录不完整，请刷新后重试');
      // 查重只需要名称，复查时只解析目标，避免反复解析所有大型预设。
      return names.map((name,i)=>[name,name!==target?null:typeof values[i]==='string'?JSON.parse(values[i]):values[i]]);
    },
    async write(name,preset) {
      const result=await post('/api/presets/save',{name,preset,apiId:'openai'});
      if(result.name!==name)throw Error('服务端改变了保存名称');
    },
    sync(name,preset) {
      const select=document.querySelector('#settings_preset_openai');
      if(!select)throw Error('无法同步原生预设列表');
      const selected=select.value,{presets,preset_names}=manager.getPresetList();
      const index=registerCreatedPreset(presets,preset_names,name,preset);
      if(![...select.options].some(o=>o.textContent===name))select.add(new Option(name,String(index),false,false));
      select.value=selected;
    },
    currentNames() {
      const {preset_names}=manager.getPresetList();
      return Array.isArray(preset_names)?preset_names:Object.keys(preset_names);
    },
  };
}

// 文件导入保留自身的扩展字段，不读取活动预设的绑定，也不把本地文件名当作已存在的酒馆预设。
export async function saveImportedPreset(io,{name,preset},verifyOnly=false) {
  try {
    validatePreset(preset);
    validateNewName(name,null,[]);
    if(!verifyOnly) {
      const entries=await io.read();
      validateNewName(name,null,[...io.currentNames(),...entries.map(([n])=>n)]);
    }
  } catch(error) {
    if(error.name==='PresetNameError')throw error;
    throw Object.assign(Error(error.message||'无法读取预设列表'),{name:'PresetNotWritten'});
  }
  const job={name,preset};
  return verifyOnly?verifyCreatedPreset(io,job):writeNewPreset(io,job);
}
