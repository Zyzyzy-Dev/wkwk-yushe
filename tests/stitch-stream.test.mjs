// 模拟酒馆转发聊天补全的分块、断流和错误，不访问模型或酒馆。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readGenerationText} from '../src/host/generation-response.js';

const event = chunk => 'data: '+JSON.stringify(chunk)+'\r\n\r\n';
const delta = (content,finish_reason) => event({choices:[{delta:{content},finish_reason}]});
const read = body => readGenerationText(new Response(body),16384,true);

test('跨字节中文、心跳与多候选只拼接第一份正文，不夹入思考过程',async()=>{
 const text = ': keepalive\r\n\r\n' + event({choices:[{index:1,delta:{content:'其他'}},{index:0,delta:{reasoning_content:'思考'}}]})
  +delta('{"开头":"')+delta([{text:'忽略',thought:true},{text:'灯🌼'}])+delta('"}','stop')
  +event({choices:[],usage:{completion_tokens:15}})+'data: [DONE]\n\n';
 const bytes = new TextEncoder().encode(text);
 const body = new ReadableStream({start(controller){for(const byte of bytes)controller.enqueue(Uint8Array.of(byte));controller.close();}});
 assert.equal(await read(body),'{"开头":"灯🌼"}');
});
test('完整结束即可返回，不等待长连接关闭，支持接口忽略流式选项',async()=>{
 let cancelled=false;
 const body=new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(delta('正文')+'data: [DONE]\n\n'));},cancel(){cancelled=true;}});
 assert.equal(await read(body),'正文');
 assert.equal(cancelled,true);
 assert.equal(await read(delta('不含结束哨兵','stop')),'不含结束哨兵');
 assert.equal(await read(JSON.stringify({choices:[{message:{content:'整份'}}]})),'整份');
});
test('半途断开、返回错误、截断、过滤和拒绝不能变成可用方案',async()=>{
 const secret='PRIVATE_TEXT';
 for(const [body,name] of [
  [delta('{}'),'AiStreamInterrupted'],
  [delta('{}')+'data: '+secret+'\n\n','AiFormat'],
  [delta('{}')+event({error:{message:secret,code:502}}),'AiBadGateway'],
  [delta('{}','length')+event({choices:[],usage:{completion_tokens:18}}),'AiLength'],
  [delta('{}','content_filter'),'AiFilter'],
  [event({choices:[{delta:{refusal:secret}}]}),'AiRefusal'],
  [new ReadableStream({start(controller){controller.error(Error(secret));}}),'AiStreamInterrupted'],
 ])await assert.rejects(read(body),e=>{
   assert.equal(e.name,name);assert.doesNotMatch(e.message,/PRIVATE_TEXT/);
   if(name==='AiLength')assert.equal(e.completionTokens,18);
   return true;
 });
});
test('直返与酒馆包装的错误均保留固定分类，不复制返回内容',async()=>{
 for(const [status,message,name] of [[502,'PRIVATE_TEXT','AiBadGateway'],[504,'PRIVATE_TEXT','AiGatewayTimeout'],[200,'Gateway Time-out','AiGatewayTimeout'],[200,'Bad Gateway','AiBadGateway'],[200,'Service Unavailable','AiConnection']]){
  const response=new Response(JSON.stringify({error:{message}}),{status});
  await assert.rejects(readGenerationText(response,16384,true),e=>e.name===name&&!e.message.includes('PRIVATE_TEXT'));
 }
});
