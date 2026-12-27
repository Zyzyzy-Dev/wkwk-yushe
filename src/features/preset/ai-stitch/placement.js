// 缝合以当前预设的执行列表为准。列表位置、条目开关和分组开关分开判断。
import {findPromptOrderEntry} from '../core.js';

export const stitchEntryEnabled=(prompt,row)=>typeof row?.enabled==='boolean'?row.enabled:prompt.enabled!==false;

export function stitchPositions(base){
 const meta=base.extensions?.baibaiToolkit?.presetPromptGroups;
 const groups=new Map((meta?.groups||[]).map(g=>[g.id,g]));
 const prompts=new Map(base.prompts.map(p=>[p.identifier,p]));
 const order=findPromptOrderEntry(base)?.order||[],positions=new Map();
 function add(id,row){
  const p=prompts.get(id);
  if(!p||positions.has(id))return;
  const label=p.name||id,groupId=meta?.prompts?.[id]?.groupId??null,group=groups.get(groupId);
  const enabled=stitchEntryEnabled(p,row),groupEnabled=group?.enabled!==false;
  const active=!!row&&enabled&&groupEnabled;
  function issue(variable){
   if(!row)return '目标条目未注入：'+label;
   if(groupId&&!group)return '目标分组已失效：'+label;
   if(variable&&!enabled)return '目标条目已禁用：'+label;
   if(variable&&!groupEnabled)return '目标分组已禁用：'+group.name+' / '+label;
   if(p.marker)return '目标是系统占位条目：'+label;
   // 酒馆在按照聊天深度插入消息之前，先按列表顺序求值变量。
   if(p.injection_position>0&&!(variable&&p.injection_position===1))return '目标位于聊天中，不能用列表相邻证明正文位置：'+label+'（深度 '+p.injection_depth+'，顺序 '+p.injection_order+'）';
   if(p.injection_trigger?.length)return '目标具有生成触发条件：'+label+'（'+p.injection_trigger.join('、')+'）';
   return null;
  }
  positions.set(id,{id,label,groupId,groupName:group?.name,enabled,groupEnabled,active,anchorIssue:issue(false),variableIssue:issue(true)});
 }
 for(const row of order)add(typeof row==='string'?row:row.identifier,row);
 for(const id of prompts.keys())add(id);
 return positions;
}

export function stitchAnchorIssue(base,id,{variable=false}={}){
 const position=stitchPositions(base).get(id);
 if(!position)return '目标条目已不存在：'+id;
 return variable?position.variableIssue:position.anchorIssue;
}

// 待处理方案只能沿用明确的位置线索。没有可辨认的分区时留给用户选择。
export function suggestedPosition(positions,item){
 const matches=p=>p&&!p.anchorIssue&&(item.groupId==null||p.groupId===item.groupId);
 const anchor=positions.get(item.anchorId);
 if(matches(anchor))return anchor;
 const refs=Array.isArray(item.referenceIds)?item.referenceIds.map(id=>positions.get(id)).filter(matches):[];
 if(refs.length&&new Set(refs.map(p=>p.groupId)).size===1)return refs[0];
 if(item.groupId)return [...positions.values()].filter(matches).at(-1);
}

export function originalStitchItem(source,item,position,placement,{manual=false}={}){
 if(!position||position.anchorIssue||!['before','after'].includes(placement))throw Error('请选择可插入的位置');
 const pending=item.mode==='pending',prefix='按原文插入，未改写材料或补建变量。';
 const note=manual?'已手动选择位置':pending?'AI 未给出完整方案，已根据分区或参考条目建议位置':'根据 AI 建议的分区和参考条目定位';
 const explanation=[item.reason,item.adaptation].filter(t=>typeof t==='string'&&t.trim()).join(' ');
 const reuse=manual&&item.mode==='direct'&&item.adaptedContent===source.content&&typeof item.adaptation==='string'&&item.adaptation.startsWith(prefix);
 return {
  sourceId:source.id,mode:'direct',anchorId:position.id,groupId:position.groupId,placement,
  role:!pending&&['system','user','assistant'].includes(item.role)?item.role:'system',
  ...(typeof item.name==='string'&&item.name.trim()?{name:item.name}:{}),
  ...(typeof item.module==='string'&&item.module.trim()&&item.module.length<=60?{module:item.module}:{}),
  adaptedContent:source.content,referenceIds:[position.id],reason:note,
  adaptation:reuse?item.adaptation:prefix+(explanation?' AI 原建议：'+explanation:''),
 };
}
