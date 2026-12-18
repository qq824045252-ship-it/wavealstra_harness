import assert from 'node:assert/strict';
import {parseHTML} from 'linkedom';
import React,{act} from 'react';
import {DotsRetryApproval,DOTS_RETRY_APPROVAL,DOTS_RETRY_DECLINE} from '../src/renderer/src/components/chat/DotsRetryApproval';
import {dotsForwardingDenied,dotsRetryApprovalInput} from '../src/main/dots/DotsFollowUpInput';
import {pendingDotsRetryQuestions} from '../src/renderer/src/lib/dotsQuestionPending';
import type {SendCardPromptResult} from '../src/renderer/src/lib/sendCardPromptCore';

const {window}=parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis,{window,document:window.document,HTMLElement:window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});

const buttons=()=>[...document.querySelectorAll('button')];
const allow=()=>buttons().find(button=>button.textContent==='允许重试')!;
const decline=()=>buttons().find(button=>button.textContent==='不重试')!;

async function main(){
  // 按钮发的字面量必须正是主进程认的授权原话，否则点了也没用。
  const approved=dotsRetryApprovalInput([{id:'dots-user-approve',entryId:1,text:DOTS_RETRY_APPROVAL}]);
  assert.equal(approved?.text,DOTS_RETRY_APPROVAL,'「允许」被主进程当成重试授权');
  assert.equal(dotsRetryApprovalInput([{id:'dots-user-decline',entryId:2,text:DOTS_RETRY_DECLINE}]),undefined,'「不重试」不会被误当授权');
  assert(dotsForwardingDenied(DOTS_RETRY_DECLINE),'「不重试」留在当前对话，不去碰原任务');

  const {createRoot}=await import('react-dom/client');
  const root=createRoot(document.getElementById('root')!);

  let release:((result:SendCardPromptResult)=>void)|undefined;
  const sent:string[]=[];
  const send=(text:string)=>new Promise<SendCardPromptResult>(resolve=>{sent.push(text);release=resolve;});
  await act(async()=>root.render(<DotsRetryApproval key="sending" send={send}/>));
  assert.equal(buttons().length,2,'提问旁边给出两个回答入口');
  assert.equal(allow().disabled,false);
  assert(document.body.textContent?.includes('回答会作为你的消息发给 Dots。'),'先说清点按钮等于发一条消息');

  await act(async()=>allow().click());
  assert.deepEqual(sent,[DOTS_RETRY_APPROVAL],'点一次只发一条授权原话');
  assert(allow().disabled&&decline().disabled,'发送中两个入口都锁住，不会重复确认');
  assert(document.body.textContent?.includes('正在发送回答…'));
  await act(async()=>allow().click());
  assert.deepEqual(sent,[DOTS_RETRY_APPROVAL],'锁定期间重复点击不再发消息');

  await act(async()=>release?.({ok:true}));
  assert(document.body.textContent?.includes('已发送，等待 Dots 回应…'));
  assert(allow().disabled,'已发送后不再重复发同一条授权');

  // 通道拒绝（例如准入校验没通过）把原因交给卡片显示，并恢复可点状态。
  const sends:string[]=[];
  const refused=(text:string)=>{sends.push(text);return Promise.resolve<SendCardPromptResult>({ok:false,code:'send_failed',reason:'原任务已暂停或问题已经结束'});};
  await act(async()=>root.render(<DotsRetryApproval key="refused" send={refused}/>));
  await act(async()=>decline().click());
  assert.deepEqual(sends,[DOTS_RETRY_DECLINE]);
  const alert=document.querySelector('[role="alert"]');
  assert(alert?.textContent?.includes('原任务已暂停或问题已经结束'),'通道拒绝要露出来，不能假装已回答');
  assert.equal(allow().disabled,false,'拒绝后可以重来');

  // 意外抛错同样兜住。
  const throwing=(text:string)=>{sends.push(text);return Promise.reject(new Error('渲染层意外异常'));};
  await act(async()=>root.render(<DotsRetryApproval key="throwing" send={throwing}/>));
  await act(async()=>allow().click());
  assert(document.querySelector('[role="alert"]')?.textContent?.includes('渲染层意外异常'));

  // 历史里的提问不能再被当成「还在等你回答」：之后有用户消息就算回答过。
  const ask={id:'msg-durable-549',role:'assistant' as const,createdAt:1,blocks:[],dotsDelivery:{deliveryKey:'k',operationId:'o',taskId:'t',sourceMessageId:'s',title:'t',kind:'question' as const,retryApproval:true as const,text:'是否允许在原任务中再试这一步？',artifacts:[]}};
  const typed={id:'user-answer',role:'user' as const,createdAt:2,blocks:[],dotsDelivery:undefined};
  assert.deepEqual([...pendingDotsRetryQuestions([typed,ask])],['msg-durable-549'],'最新提问带授权标记，给出回答入口');
  assert.deepEqual([...pendingDotsRetryQuestions([typed,ask,{...typed,id:'user-later',createdAt:3}])],[],'用户已回过一句就不再重复确认');
  assert.deepEqual([...pendingDotsRetryQuestions([typed,{...ask,id:'q-plain',dotsDelivery:{...ask.dotsDelivery,retryApproval:undefined}}])],[],
    '没有授权标记的提问（例如换数据源）只按自由文本回答');
  assert.deepEqual([...pendingDotsRetryQuestions([typed,{...ask,id:'q-streaming',streaming:true}])],[],'还在生成的提问不给确认');

  await act(async()=>root.unmount());
  console.log('PASS Dots 重试确认：授权原话对齐主进程、发送中锁住、失败可见');
}
void main().catch(e=>{console.error(e);process.exitCode=1;});
