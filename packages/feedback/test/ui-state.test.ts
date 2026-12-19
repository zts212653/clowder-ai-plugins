import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
import {zh} from '../ui/i18n-zh.js';

test('opening a record with no analysis clears fields omitted by JSON transport', async () => {
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  const context=createContext({t:zh,Blob,atob,
    document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},
    el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,crypto:{randomUUID:()=> 'feedback-B'},
    bridge:async()=>true,beforeClose:async()=>{},copyImage:async()=>{},normalizePicture:async()=>{},setTimeout:()=>0,clearTimeout:()=>{},console,
    call:async(input:{feedbackId?:string})=>input.feedbackId ? JSON.parse(JSON.stringify({
      journal:{id:'feedback-B',state:'draft',digest:'digest-B',target:{id:'test'},clientId:'member-B',projectRef:'C:/project-B',report:{title:'bug: B',body:'body B',attachments:[]}},
      revision:1,analysis:undefined,
    })) : new Promise(()=>{}),
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,openRecord})',context);
  Object.assign(actions.state,{busy:false,stage:'history',dirty:false,analysis:{id:'run-A',state:'ready',title:'bug: A',body:'report A'},material:'A material',hash:'A hash',preflight:{attachments:true}});
  await actions.openRecord('feedback-B');
  assert.equal(actions.state.analysis,undefined);
  assert.equal(actions.state.material,undefined);
  assert.equal(actions.state.hash,undefined);
  assert.equal(actions.state.preflight,undefined);
  assert.equal(actions.state.report.body,'body B');
  assert.equal(actions.state.clientId,'member-B');
  assert.equal(actions.state.projectRef,'C:/project-B');
});

test('a prior poll cannot save its report into a newly prepared analysis draft', async () => {
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  const saves: Array<{title:string;body:string}>=[];
  let release!: (value:unknown)=>void;
  const context=createContext({t:zh,Blob,atob,
    document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[],createTextNode:(text:string)=>text},
    el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,crypto:{randomUUID:()=> 'feedback-B'},bridge:async()=>true,beforeClose:async()=>{},copyImage:async()=>{},normalizePicture:async()=>{},setTimeout:()=>0,clearTimeout:()=>{},console,
    call:async(input: {op:string;report:{title:string;body:string}})=>{
      if(input.op==='bootstrap') return new Promise(()=>{});
      if(input.op==='analysis-status') return new Promise(resolve=>{release=resolve;});
      if(input.op==='save') {saves.push(input.report);return{journal:{id:'feedback-B',state:'draft',digest:'digest-B',target:{},report:input.report},revision:2};}
      if(input.op==='prepare-analysis') return{analysis:{id:'run-B',state:'prepared'},hash:'hash-B'};
      if(input.op==='analyze') return{analysis:{id:'run-B',state:'running'}};
      return{attachments:false};
    },
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,refreshAnalysis,prepareAnalysis,analyze})',context);
  Object.assign(actions.state,{busy:false,feedbackId:'feedback-B',stage:'analyzing',analysis:{id:'run-A'},journal:{digest:'digest-A',state:'draft'},report:{title:'new problem B',body:'new body B',attachments:[]}});
  const pending=actions.refreshAnalysis();
  await actions.prepareAnalysis(); await actions.analyze();
  release({analysis:{id:'run-A',state:'ready',title:'old report A',body:'old body A'}});
  await pending;
  assert.equal(actions.state.analysis.id,'run-B');
  assert.equal(actions.state.report.title,'new problem B');
  assert.ok(!saves.some(report=>report.title==='old report A'));
});

test('clearing the description never overwrites a saved draft, and an image or linked thread can stand alone', async () => {
  const status={textContent:''};
  const button={disabled:false};
  const writes:string[]=[];
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  const context=createContext({t:zh,Blob,atob,
    document:{getElementById:node,addEventListener(){},querySelector:(s:string)=>s==='[data-save-draft]'?button:status,querySelectorAll:()=>[]},
    el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,crypto:{randomUUID:()=> 'feedback-C'},
    bridge:async()=>true,beforeClose:async()=>{},copyImage:async()=>{},normalizePicture:async()=>{},setTimeout:()=>0,clearTimeout(){},console,
    call:async(input:{op:string;report:{body:string}})=>{
      if(input.op!=='save')return new Promise(()=>{});
      writes.push(input.report.body);
      return {journal:{id:'feedback-C',state:'draft'},revision:writes.length+1};
    },
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const {state,invalidate,flushDraft,saveReview,configureAnalysis}=runInContext(
    '({state,invalidate,flushDraft,saveReview,configureAnalysis})',context);
  Object.assign(state,{busy:false,stage:'edit',journal:{id:'feedback-C',state:'draft'},revision:1});
  for(const body of ['', '   ']){
    state.report.body=body;invalidate();await flushDraft();
    await assert.rejects(saveReview(false),/请填写描述或添加图片/);
    await assert.rejects(configureAnalysis(),/请填写描述或添加图片/);
    assert.equal(writes.length,0);
    assert.equal(state.revision,1);
    assert.equal(button.disabled,true);
    assert.match(status.textContent,/请填写描述或添加图片/);
  }
  state.report.body='新的描述';invalidate();await flushDraft();
  assert.equal(button.disabled,false);
  state.report.body='';state.report.attachments=[{name:'picture.png'}];invalidate();await flushDraft();
  state.report.attachments=[];state.linkedThread={id:'isolated'};invalidate();await flushDraft();
  assert.deepEqual(writes,['新的描述','','']);
});

test('an earlier save acknowledgement never marks newer input as saved', async () => {
  const status={textContent:''};
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  let release!: (value:unknown)=>void;
  const context=createContext({t:zh,Blob,atob,
    document:{getElementById:node,addEventListener(){},querySelector:()=>status,querySelectorAll:()=>[]},
    el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,crypto:{randomUUID:()=> 'feedback-B'},
    bridge:async()=>true,beforeClose:async()=>{},copyImage:async()=>{},normalizePicture:async()=>{},setTimeout:()=>0,clearTimeout:()=>{},console,
    call:async(input:{op:string})=>input.op==='save'?new Promise(resolve=>{release=resolve;}):new Promise(()=>{}),
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,saveDraft,invalidate})',context);
  Object.assign(actions.state,{busy:false,stage:'edit',dirty:true,report:{title:'bug: B',body:'first',attachments:[]}});
  const pending=actions.saveDraft();
  assert.equal(status.textContent,'正在保存草稿…');
  actions.state.report.body='new input';actions.invalidate();
  await Promise.resolve();release({journal:{state:'draft'},revision:1});await pending;
  assert.equal(actions.state.dirty,true);
  assert.equal(status.textContent,'草稿有更新，将自动保存');
  const latest=actions.saveDraft();await Promise.resolve();release({journal:{state:'draft'},revision:2});await latest;
  assert.equal(actions.state.dirty,false);
  assert.equal(status.textContent,'草稿已保存到反馈记录');
});

test('closing waits for the automatic save of a completed analysis', async () => {
  const messages: string[]=[];
  let closePanel!: () => Promise<void>;
  let release!: (value:unknown)=>void;
  let started!: ()=>void;
  const saving=new Promise<void>(resolve=>{started=resolve;});
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  const context=createContext({t:zh,Blob,atob,
    document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,
    crypto:{randomUUID:()=> 'draft'},setTimeout:()=>0,clearTimeout(){},console,copyImage:async()=>{},normalizePicture:async()=>{},
    bridge:async(type:string)=>{messages.push(type);},beforeClose:async(action:()=>Promise<void>)=>{closePanel=action;},
    call:async(input:{op:string;report:unknown})=>{
      if(input.op==='bootstrap')return{targets:[],clients:[],items:[]};
      if(input.op==='analysis-status')return{analysis:{id:'run',state:'ready',title:'bug: 分析报告',body:'完成的正文'}};
      if(input.op==='save') {
        const saved={journal:{id:'draft',state:'draft',digest:'saved',target:{},report:input.report},revision:2};
        if(!release)return new Promise(resolve=>{release=resolve;started();});
        return saved;
      }
      return{attachments:false};
    },
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  await runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,refreshAnalysis})',context);
  Object.assign(actions.state,{stage:'analyzing',dirty:false,analysis:{id:'run'},journal:{id:'draft',state:'draft',digest:'source',target:{}}});
  const poll=actions.refreshAnalysis();
  await saving;
  const closing=closePanel();
  await Promise.resolve();
  assert.deepEqual(messages,[]);
  release({journal:{id:'draft',state:'draft',digest:'saved',target:{},report:structuredClone(actions.state.report)},revision:1});
  await poll;await closing;
  assert.ok(messages.includes('close'),'the queued close must finish after analysis saving');
});

test('a stale window can preserve its edits as a new draft and then close', async () => {
  let closePanel!:()=>Promise<void>;
  let failCopy=false;
  const messages:string[]=[];
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){},scrollTop:0});
  const context=createContext({t:zh,Blob,atob,document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,
    crypto:{randomUUID:()=> 'copy'},setTimeout:()=>0,clearTimeout(){},console,normalizePicture:async()=>{},copyImage:async()=>{},
    beforeClose:async(action:()=>Promise<void>)=>{closePanel=action;},bridge:async(type:string)=>{messages.push(type);},
    call:async(input:{op:string;feedbackId?:string;report?:unknown})=>{
      if(input.op==='bootstrap')return{targets:[],clients:[],items:[]};
      if(input.feedbackId==='old')throw Object.assign(new Error('草稿版本已变化，请重新打开'),{code:'revision_conflict'});
      if(failCopy)throw new Error('copy storage unavailable');
      return{journal:{id:'copy',state:'draft',target:{id:'clowder'},report:input.report},revision:3};
    }});
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  await runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,saveDraft})',context);
  Object.assign(actions.state,{feedbackId:'old',revision:1,dirty:true,journal:{id:'old',state:'draft',target:{id:'clowder'}},report:{title:'my edit',body:'unsaved contents',attachments:[]}});
  await closePanel();
  assert.deepEqual(messages,['close.cancel']);
  failCopy=true;
  await assert.rejects(actions.saveDraft(true),/copy storage unavailable/);
  assert.equal(actions.state.saveError,'copy storage unavailable');
  failCopy=false;
  await actions.saveDraft(true);
  assert.equal(actions.state.feedbackId,'copy');
  assert.equal(actions.state.report.body,'unsaved contents');
  assert.equal(actions.state.saveError,'');
  await closePanel();
  assert.deepEqual(messages,['close.cancel','close']);
});

test('adding pictures refuses an oversized HTTP envelope before changing the retained draft', async () => {
  const node=()=>({dataset:{},append(){},replaceChildren(){},querySelector(){return undefined;},addEventListener(){},scrollTop:0});
  const context=createContext({t:zh,Blob,atob,
    document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},
    el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,crypto:{randomUUID:()=> 'feedback-wire-budget'},
    bridge:async()=>true,beforeClose:async()=>{},copyImage:async()=>{},setTimeout:()=>0,clearTimeout:()=>{},console,
    normalizePicture:async()=>({mime:'image/png',base64:'a'.repeat(4_000_000),original:{base64:'b'.repeat(4_000_000)}}),
    call:async()=>new Promise(()=>{}),
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,addFiles})',context);
  const file={size:3_000_000,type:'image/png'};
  await actions.addFiles([file]);
  assert.equal(actions.state.report.attachments.length,1);
  await assert.rejects(actions.addFiles([file]),/图片合计过大/);
  assert.equal(actions.state.report.attachments.length,1);
  const medium=Buffer.alloc(1_500_000).toString('base64');
  context.normalizePicture=async()=>({mime:'image/png',base64:medium,original:{base64:medium}});
  actions.state.report.attachments=[];
  await assert.rejects(actions.addFiles([file,file,file,file]),/图片合计过大/);
  assert.equal(actions.state.report.attachments.length,0,'4×1.5 MB rejects the whole batch before changing the draft');
  const large=Buffer.alloc(4_000_000).toString('base64');
  context.normalizePicture=async()=>({mime:'image/png',base64:large,original:{base64:large}});
  actions.state.report.attachments=[];
  await assert.rejects(actions.addFiles([file,file,file]),/图片合计过大/);
  assert.equal(actions.state.report.attachments.length,0,'3×4 MB is rejected before it can exceed the Host bridge');
});

test('legacy analysis settings are adopted, while a different saved context cannot apply an old report',async()=>{
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){},scrollTop:0});
  const writes:Array<{clientId:string;projectRef:string}>=[];
  const context=createContext({t:zh,Blob,atob,document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},el:node,feedbackForm:()=>[],feedbackHistory:node,reportPreview:node,reportReader:node,
    crypto:{randomUUID:()=> 'draft'},beforeClose:async()=>{},bridge:async()=>true,setTimeout:()=>0,clearTimeout(){},console,
    call:async(input:{op:string;clientId:string;projectRef:string;report:unknown})=>{
      if(input.op==='bootstrap')return new Promise(()=>{});
      if(input.op==='save'){writes.push(input);return{journal:{id:'draft',state:'draft',target:{id:'clowder'},report:input.report},revision:2};}
      return{attachments:false};
    }});
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,openRecord})',context);
  Object.assign(actions.state,{busy:false,stage:'history'});
  const journal={id:'draft',state:'draft',digest:'source',target:{id:'clowder'},report:{title:'original',body:'original body',attachments:[]}};
  const analysis={state:'ready',journalDigest:'source',clientId:'old-member',projectRef:'C:/old-project',title:'analyzed',body:'analyzed body'};
  await actions.openRecord('draft',{journal,analysis,revision:1});
  assert.equal(writes[0]?.clientId,'old-member');assert.equal(writes[0]?.projectRef,'C:/old-project');
  await actions.openRecord('draft',{journal:{...journal,clientId:'new-member',projectRef:'C:/new-project'},analysis,revision:3});
  assert.equal(actions.state.report.body,'original body');assert.equal(writes.length,1);
  await actions.openRecord('draft',{journal:{...journal,clientId:'old-member',projectRef:''},analysis:{...analysis,projectRef:''},projectRoot:'C:/runtime',revision:4});
  assert.equal(actions.state.report.body,'analyzed body');assert.equal(writes.length,2);
});

test('a rejected multi-select preserves the saved draft when saving and reopening it', async () => {
  const status={textContent:'草稿已保存到反馈记录'};
  const node=()=>({dataset:{},append(){},replaceChildren(){},querySelector(){return undefined;},addEventListener(){},scrollTop:0});
  const report={kind:'bug',title:'bug: saved',body:'retained description',attachments:[{mime:'image/png',base64:'c2F2ZWQ='}]};
  let journal={id:'saved-draft',state:'draft',digest:'saved-digest',target:{id:'test'},report:structuredClone(report)};
  let saveRequests=0;
  const context=createContext({t:zh,atob,
    document:{getElementById:node,addEventListener(){},querySelector:()=>status,querySelectorAll:()=>[]},
    el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,crypto:{randomUUID:()=> 'saved-draft'},
    bridge:async()=>true,beforeClose:async()=>{},copyImage:async()=>{},Blob,setTimeout:()=>0,clearTimeout:()=>{},console,
    normalizePicture:async()=>({mime:'image/png',base64:'a'.repeat(4_000_000),original:{base64:'b'.repeat(4_000_000)}}),
    call:async(input:{op:string;feedbackId?:string;report?:typeof report})=>{
      if(input.op==='save') {
        assert.ok(input.report);
        saveRequests++;
        journal={...journal,report:structuredClone(input.report)};
        return{journal:structuredClone(journal),revision:2};
      }
      if(input.op==='bootstrap'&&input.feedbackId)return{journal:structuredClone(journal),revision:1};
      return new Promise(()=>{});
    },
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,addFiles,flushDraft,openRecord})',context);
  Object.assign(actions.state,{busy:false,stage:'edit',dirty:false,journal:structuredClone(journal),revision:1,report:structuredClone(report)});
  const file={size:3_000_000,type:'image/png'};

  await assert.rejects(actions.addFiles([file,file]),/图片合计过大/);
  assert.equal(actions.state.report.attachments.length,report.attachments.length);
  assert.equal(JSON.stringify(actions.state.report),JSON.stringify(report));
  assert.equal(actions.state.dirty,false);
  assert.equal(status.textContent,'草稿已保存到反馈记录');
  await actions.flushDraft();
  assert.equal(saveRequests,0);

  actions.state.report={kind:'bug',title:'',body:'',attachments:[]};
  await actions.openRecord('saved-draft');
  assert.equal(JSON.stringify(actions.state.report),JSON.stringify(report));
  assert.equal(actions.state.dirty,false);
});

async function reviewPanel({summary=false,save=async()=>{},view=async()=>{}}:{summary?:boolean;save?:()=>Promise<void>;view?:()=>Promise<void>}={}) {
  const events:string[]=[];
  let close!:()=>Promise<void>;
  const buttons=new Map<string,()=>Promise<void>>();
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  const document={hidden:false,getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[],createTextNode:(text:string)=>text};
  const context=createContext({t:zh,Blob,atob,document,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,
    el:(tag:string,props:{text:string;onClick:()=>Promise<void>})=>{
      if(tag==='button')buttons.set(props.text,props.onClick);
      return node();
    },
    crypto:{randomUUID:()=> 'draft'},setTimeout:()=>0,clearTimeout(){},console,normalizePicture:async()=>{},copyImage:async()=>{},
    beforeClose:async(action:()=>Promise<void>)=>{close=action;},bridge:async(type:string)=>{events.push(type);},
    call:async(input:{op:string;draftOnly?:boolean;revision:number;digest:string;runId:string;report:unknown})=>{
      if(input.op==='bootstrap')return{targets:[],clients:[],items:[]};
      if(input.op==='analysis-status')return{analysis:{id:'run',state:'ready',summary,title:'bug: 测试',body:summary?'摘要正文':'诊断正文',viewed:false}};
      if(input.op==='save'){
        events.push((input.draftOnly?'draft':'save')+'@'+input.revision);
        await save();
        const revision=input.revision+1;
        return{journal:{id:'draft',state:'draft',reviewReady:!input.draftOnly,digest:'d'+revision,target:{},report:structuredClone(input.report)},revision};
      }
      if(input.op==='preflight')events.push('preflight:'+input.digest);
      if(input.op==='view-analysis'){events.push('view:'+input.runId);await view();}
      return{};
    },
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  await runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,refreshAnalysis,saveReview,openRecord,run,render})',context);
  Object.assign(actions.state,{stage:'analyzing',revision:1,analysis:{id:'run'},journal:{id:'draft',state:'draft',digest:'d1',target:{}},
    report:{kind:'bug',title:'测试',body:'原文',attachments:[]}});
  return{...actions,events,buttons,close,document};
}

for(const summary of [false,true])test((summary?'summary':'diagnosis')+' saves once and marks only the visible persisted result read',async()=>{
  const panel=await reviewPanel({summary});
  panel.document.hidden=true;
  await panel.refreshAnalysis();
  assert.deepEqual(panel.events,['save@1','preflight:d2']);
  assert.equal(panel.state.journal.report.body,summary?'摘要正文':'诊断正文');
  panel.document.hidden=false;
  panel.state.preview=false;panel.render();
  await Promise.resolve();
  assert.deepEqual(panel.events,['save@1','preflight:d2']);
  panel.state.preview=true;panel.render();
  await panel.close();
  assert.deepEqual(panel.events,['save@1','preflight:d2','view:run','close']);
  assert.equal(panel.state.analysis.viewed,true);
});

test('manual review retains the editable draft then writes only one full report per change and checks the saved digest',async()=>{
  const panel=await reviewPanel();
  Object.assign(panel.state,{stage:'edit',dirty:true,analysis:undefined});
  await panel.run(panel.saveReview);
  panel.state.report.body='手动编辑';panel.state.dirty=true;
  await panel.run(panel.saveReview);
  assert.deepEqual(panel.events,['draft@1','save@2','preflight:d3','save@3','preflight:d4']);
  assert.equal(panel.state.journal.report.body,'手动编辑');
  await panel.run(panel.saveReview);
  assert.deepEqual(panel.events.slice(5),['preflight:d4']);
});

test('an unsuccessful save leaves the result unread until retry with the same revision succeeds',async()=>{
  let failed=true;
  const panel=await reviewPanel({save:async()=>{if(failed)throw new Error('save unavailable');}});
  await panel.refreshAnalysis();
  assert.deepEqual(panel.events,['save@1']);
  assert.equal(panel.state.saveError,'save unavailable');
  assert.equal(panel.state.routeDirty,true);
  assert.equal(panel.state.analysis.viewed,false);
  failed=false;
  await panel.run(panel.saveReview);
  await panel.close();
  assert.deepEqual(panel.events,['save@1','save@1','preflight:d2','view:run','close']);
});

test('a successful save retry on close does not start a read after the panel has closed',async()=>{
  let failed=true;
  const panel=await reviewPanel({save:async()=>{if(failed)throw new Error('save unavailable');}});
  await panel.refreshAnalysis();
  failed=false;
  await panel.close();
  assert.deepEqual(panel.events,['save@1','save@1','close']);
  assert.equal(panel.state.journal.report.body,'诊断正文');
  assert.equal(panel.state.analysis.viewed,false);
});

test('closing another record never waits for a previous run or marks the new record read',async()=>{
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const panel=await reviewPanel({view:()=>pending});
  await panel.refreshAnalysis();
  await panel.run(()=>panel.openRecord('other',{journal:{id:'other',state:'draft',target:{},report:{title:'',body:'',attachments:[]}},revision:1}));
  const closing=panel.close();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(panel.events.at(-1),'close');
  release();await closing;
  assert.equal(panel.state.analysis,undefined);
});

test('normal close waits for the current read receipt even after the report preview is ready',async()=>{
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  const panel=await reviewPanel({view:()=>pending});
  await panel.refreshAnalysis();
  const closing=panel.close();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(panel.events.at(-1),'view:run');
  release();await closing;
  assert.equal(panel.state.analysis.viewed,true);
  assert.equal(panel.events.at(-1),'close');
});

test('a failed read receipt remains unread and offers a separate retry without saving the report again',async()=>{
  let failed=true;
  const panel=await reviewPanel({view:async()=>{if(failed)throw new Error('receipt unavailable');}});
  await panel.refreshAnalysis();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(panel.state.analysis.viewed,false);
  assert.equal(panel.state.saveError,'');
  assert.equal(panel.state.dirty,false);
  assert.equal(panel.state.journal.report.body,'诊断正文');
  const retry=panel.buttons.get('重试标记已读');
  assert.ok(retry);
  failed=false;
  await retry();await panel.close();
  assert.deepEqual(panel.events,['save@1','preflight:d2','view:run','view:run','close']);
  assert.equal(panel.state.analysis.viewed,true);
});

async function consentPanel() {
  const events: Array<{kind:'call';input:Record<string,unknown>}|{kind:'bridge';type:string;value:unknown}>=[];
  const buttons=new Map<string,Record<string,unknown>>();
  const ariaButtons=new Map<string,Record<string,unknown>>();
  let liveButtons=new Map<string,Record<string,unknown>>();
  let liveAriaButtons=new Map<string,Record<string,unknown>>();
  const radios:Array<{value:string;checked?:boolean;onChange?:()=>Promise<unknown>}>=[];
  const texts:string[]=[];
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0,setAttribute(){}});
  const appNode=node();
  appNode.replaceChildren=()=>{
    buttons.clear();ariaButtons.clear();
    for(const [key,value] of liveButtons)buttons.set(key,value);
    for(const [key,value] of liveAriaButtons)ariaButtons.set(key,value);
    liveButtons=new Map();liveAriaButtons=new Map();
  };
  const document={hidden:false,getElementById:(id:string)=>id==='app'?appNode:node(),addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[],createTextNode:(text:string)=>text};
  const context=createContext({t:zh,Blob,atob,URL,document,
    el:(tag:string,props:Record<string,unknown>={},_children:unknown[]=[])=>{
      if(typeof props.text==='string')texts.push(props.text);
      if(tag==='button'){
        if(typeof props.text==='string')liveButtons.set(props.text,props);
        if(typeof props['aria-label']==='string')liveAriaButtons.set(String(props['aria-label']),props);
      }
      if(tag==='input'&&props.type==='radio'&&props.name==='analysis-member-confirm')radios.push(props as {value:string;checked?:boolean;onChange?:()=>Promise<unknown>});
      return node();
    },
    reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,
    crypto:{randomUUID:()=> 'draft'},setTimeout:()=>0,clearTimeout(){},console,
    normalizePicture:async()=>{},copyImage:async()=>{},beforeClose:async()=>{},
    bridge:async(type:string,value:unknown)=>{events.push({kind:'bridge',type,value});return true;},
    call:async(input:Record<string,unknown>)=>{
      events.push({kind:'call',input});
      const op=input.op;
      if(op==='bootstrap')return{targets:[],clients:[],items:[]};
      if(op==='save')return{journal:{id:'draft',state:'draft',digest:'digest-current',target:{id:'test'},report:structuredClone(input.report)},revision:2};
      if(op==='prepare-analysis')return{material:'MATERIAL-CANARY',hash:`hash-${String(input.clientId)}`,analysis:{id:'run',state:'prepared',clientId:input.clientId,hash:`hash-${String(input.clientId)}`,material:'MATERIAL-CANARY',threadUrl:'https://host.example/thread/1'}};
      if(op==='analyze')return{analysis:{id:'run',state:'running',clientId:input.clientId,hash:input.hash,threadUrl:'https://host.example/thread/1'}};
      if(op==='preflight')return{};
      if(op==='analysis-status')return{analysis:{id:'run',state:'running',clientId:'a',hash:'hash-a'}};
      if(op==='cancel-analysis')return{analysis:{id:'run',state:'cancelled',error:'后端停止原因'}};
      return{};
    },
  });
  const source=await readFile(new URL('../ui/main.js',import.meta.url),'utf8');
  await runInContext(source.replace(/^import[^\n]+\n/gm,''),context);
  const actions=runInContext('({state,render,startNew,openRecord,copyFallbackSummary,exportFallbackSummary,openAnalysisSession,threadIdFromSessionUrl})',context);
  Object.assign(actions.state,{
    busy:false,feedbackId:'draft',revision:1,
    journal:{id:'draft',state:'draft',digest:'digest-current',target:{id:'test'},report:{kind:'bug',title:'bug: 测试',body:'draft body',attachments:[]}},
    report:{kind:'bug',title:'bug: 测试',body:'draft body',attachments:[]},
    clients:[{id:'a',label:'成员甲',model:'model-a'},{id:'b',label:'成员乙',model:'model-b'}],
    linkedClients:undefined,clientId:'a',
    analysis:{id:'run',state:'prepared',clientId:'a',hash:'hash-a',material:'MATERIAL-CANARY',threadUrl:'https://host.example/thread/1'},
    hash:'hash-a',material:'MATERIAL-CANARY',stage:'scope',error:'',linkedThread:undefined,
  });
  const ops=()=>events.filter(event=>event.kind==='call').map(event=>String((event as {input:Record<string,unknown>}).input.op)).filter(op=>op!=='bootstrap');
  const callInput=op=>events.filter(event=>event.kind==='call').map(event=>(event as {input:Record<string,unknown>}).input).find(input=>input.op===op);
  const bridgeCall=type=>events.filter(event=>event.kind==='bridge').map(event=>event as {type:string;value:unknown}).find(event=>event.type===type);
  return{...actions,buttons,ariaButtons,radios,texts,events,ops,callInput,bridgeCall};
}

test('the material preview starts analysis only from an explicit member choice, using that member hash',async()=>{
  const panel=await consentPanel();
  const before=panel.events.filter(event=>event.kind==='bridge').length;
  panel.render();
  assert.equal(panel.ops().includes('analyze'),false,'rendering the preview must not send');
  assert.equal(panel.events.filter(event=>event.kind==='bridge').length,before,'rendering must not open or copy');
  assert.deepEqual(panel.radios.map(radio=>radio.value),['a','b']);
  assert.ok(panel.radios.every(radio=>radio.checked!==true),'no member is preselected');
  await panel.radios.find(radio=>radio.value==='a')!.onChange!();
  assert.deepEqual(panel.ops(),['analyze']);
  assert.equal(panel.callInput('analyze')!.hash,'hash-a');
  assert.equal(panel.callInput('analyze')!.clientId,'a');
  assert.equal((panel.state.analysis as {state:string}).state,'running');
});

test('choosing a different member after the preview re-prepares first so the confirmed hash matches the clicked member',async()=>{
  const panel=await consentPanel();
  panel.render();
  await panel.radios.find(radio=>radio.value==='b')!.onChange!();
  assert.deepEqual(panel.ops(),['prepare-analysis','analyze']);
  assert.equal(panel.callInput('prepare-analysis')!.clientId,'b');
  assert.equal(panel.callInput('analyze')!.hash,'hash-b');
  assert.equal(panel.callInput('analyze')!.clientId,'b');
});

test('analysis in progress keeps one disabled primary action and puts the only stop control in the progress row',async()=>{
  const panel=await consentPanel();
  Object.assign(panel.state,{stage:'analyzing',analysis:{id:'run',state:'running',clientId:'a',hash:'hash-a',progress:'正在分析',threadUrl:'https://host.example/thread/1'}});
  panel.render();
  assert.equal(panel.buttons.get('分析中…')!.disabled,true);
  assert.equal(panel.buttons.has('停止等待，保留草稿'),false,'the stop action must not be a parallel text button');
  const stop=panel.ariaButtons.get('停止等待，保留草稿')!;
  assert.ok(stop,'the stop icon carries the accessible Chinese action name');
  assert.equal(stop.type,'button');
  assert.equal(stop.title,'停止等待，保留草稿');
  assert.equal(stop.disabled,false,'the stop control stays operable beside the disabled primary label');
  assert.match(String(stop.className),/analysis-stop/);
  assert.equal(panel.buttons.get('打开分析会话')!.className,'primary','opening the session is the primary action');
  assert.equal(panel.buttons.get('复制会话链接')!.className,'text','copying stays secondary');
  await panel.buttons.get('打开分析会话')!.onClick!();
  assert.equal(panel.bridgeCall('openThread')!.value,'1');
  assert.equal(panel.bridgeCall('openUrl'),undefined,'the session URL itself is never sent as a navigation target');
  await panel.buttons.get('复制会话链接')!.onClick!();
  assert.equal(panel.bridgeCall('clipboard.text')!.value,'https://host.example/thread/1');
  assert.equal(panel.bridgeCall('download'),undefined);
  const draft=panel.state.report.body;
  await (stop.onClick as ()=>Promise<unknown>)();
  assert.ok(panel.callInput('cancel-analysis'),'the icon uses the existing cancel-analysis operation');
  assert.equal((panel.state.analysis as {state:string}).state,'cancelled');
  assert.equal(panel.state.stage,'scope');
  assert.equal(panel.state.report.body,draft,'stopping keeps the draft');
  assert.match(panel.state.error,/草稿已保留/);
  assert.match(panel.state.error,/不会强制终止/);
});

test('a completed analysis keeps opening and copying in review and edit, then drops them on a new draft',async()=>{
  const panel=await consentPanel();
  const report={kind:'bug',title:'bug: 完成',body:'完成正文',attachments:[]};
  const completed={id:'run',state:'ready',clientId:'a',hash:'hash-a',threadUrl:'https://host.example/thread/42',title:'bug: 完成',body:'完成正文',viewed:true};
  Object.assign(panel.state,{stage:'review',dirty:false,preview:true,reviewView:'report',
    analysis:completed,
    journal:{id:'draft',state:'draft',digest:'digest-current',reviewReady:true,target:{id:'test'},report:{...report}},report:{...report}});
  panel.render();
  assert.ok(panel.buttons.get('打开分析会话'),'the finished report preview keeps the session entry');
  assert.equal(panel.buttons.get('复制会话链接')!.className,'text');
  await panel.buttons.get('打开分析会话')!.onClick!();
  assert.equal(panel.bridgeCall('openThread')!.value,'42');
  assert.equal(panel.bridgeCall('openUrl'),undefined);
  assert.equal(panel.state.feedbackNotice,'已请求宿主打开分析会话。');
  await panel.buttons.get('复制会话链接')!.onClick!();
  assert.equal(panel.bridgeCall('clipboard.text')!.value,'https://host.example/thread/42');
  assert.equal(panel.bridgeCall('download'),undefined,'copying never exports or auto-opens anything');

  panel.state.stage='edit';panel.render();
  assert.ok(panel.buttons.get('打开分析会话'),'returning to edit keeps the same trusted session entry');
  assert.ok(panel.buttons.get('复制会话链接'));
  await panel.buttons.get('打开分析会话')!.onClick!();
  assert.equal(panel.bridgeCall('openThread')!.value,'42');

  await panel.openRecord('other',{journal:{id:'other',state:'draft',digest:'other',target:{id:'test'},report:{kind:'bug',title:'bug: 另一份',body:'另一份草稿',attachments:[]}},revision:1});
  panel.render();
  assert.equal(panel.buttons.has('打开分析会话'),false,'switching drafts must not keep the old session');
  assert.equal(panel.buttons.has('复制会话链接'),false);

  Object.assign(panel.state,{feedbackId:'draft',stage:'edit',dirty:false,analysis:{...completed},
    journal:{id:'draft',state:'draft',digest:'digest-current',reviewReady:true,target:{id:'test'},report:{...report}},report:{...report}});
  panel.render();
  assert.ok(panel.buttons.get('打开分析会话'));
  await panel.startNew();panel.render();
  assert.equal(panel.buttons.has('打开分析会话'),false,'a new draft must not keep the old session');
  assert.equal(panel.buttons.has('复制会话链接'),false);
});

test('a missing or malformed Host projection offers no session navigation and no false click',async()=>{
  const panel=await consentPanel();
  const report={kind:'bug',title:'bug: 测试',body:'draft body',attachments:[]};
  const projections=[
    {id:'run',state:'running',clientId:'a',hash:'hash-a'},
    {id:'run',state:'running',clientId:'a',hash:'hash-a',threadUrl:'https://host.example/thread/1?next=1'},
    {id:'run',state:'running',clientId:'a',hash:'hash-a',threadUrl:'http://user:pass@host.example/thread/1'},
  ];
  for(const analysis of projections){
    Object.assign(panel.state,{stage:'review',dirty:false,preview:true,reviewView:'report',analysis,
      journal:{id:'draft',state:'draft',digest:'digest-current',reviewReady:true,target:{id:'test'},report:{...report}},report:{...report}});
    panel.render();
    assert.equal(panel.buttons.has('打开分析会话'),false,'no valid session means no entry');
    assert.equal(panel.buttons.has('复制会话链接'),false);
    await assert.rejects(panel.openAnalysisSession(),/会话 ID/);
  }
  assert.equal(panel.events.filter(event=>event.kind==='bridge').length,0,'no missing or bad projection reaches the bridge');
});

test('a local HTTP analysis session opens by bare id and never by its URL',async()=>{
  const panel=await consentPanel();
  Object.assign(panel.state,{stage:'scope',analysis:{id:'run',state:'running',threadUrl:'http://127.0.0.1:4567/thread/thread_1-abc'}});
  panel.render();
  const clicking=panel.buttons.get('打开分析会话')!.onClick!();
  const opened=panel.bridgeCall('openThread')!;
  assert.ok(opened,'the click calls the bridge directly, before any await');
  assert.equal(opened.value,'thread_1-abc');
  await clicking;
  assert.equal(opened.value,'thread_1-abc');
  assert.equal(typeof opened.value,'string');
  assert.doesNotMatch(opened.value as string,/[:/]/);
  assert.equal(panel.bridgeCall('openUrl'),undefined);
  assert.equal(panel.state.feedbackNotice,'已请求宿主打开分析会话。');
});

test('only an exact Host thread URL yields an id; unsafe or malformed links never reach the bridge',async()=>{
  const panel=await consentPanel();
  const invalid=[
    'https://host.example/thread/1?next=1',
    'https://host.example/thread/1#fragment',
    'https://user:pass@host.example/thread/1',
    'http://@host.example/thread/1',
    'https://host.example/thread/../1',
    'https://host.example/thread/./1',
    'https://host.example/thread/1/extra',
    'https://host.example/thread/1/',
    'https://host.example/thread/1%2Fother',
    'https://host.example/thread/1\\other',
    'https://host.example/thread/bad.id',
    'https://host.example/thread/_leading',
    'https://host.example/thread/',
    'https://host.example/other/1',
    'http://host.example/thread/1?',
    'ftp://host.example/thread/1',
    'https://host.example/thread/1\n',
    `https://host.example/thread/${'a'.repeat(201)}`,
    '',
  ];
  const before=panel.events.filter(event=>event.kind==='bridge').length;
  for(const threadUrl of invalid){
    Object.assign(panel.state,{stage:'scope',analysis:{id:'run',state:'running',threadUrl}});
    await assert.rejects(panel.openAnalysisSession(),/会话 ID/,JSON.stringify(threadUrl));
  }
  assert.equal(panel.events.filter(event=>event.kind==='bridge').length,before,'no invalid URL reaches the Host bridge');
  assert.equal(panel.threadIdFromSessionUrl('https://host.example/thread/A-b_9'),'A-b_9');
  assert.equal(panel.threadIdFromSessionUrl(`http://host.example/thread/${'a'.repeat(200)}`),'a'.repeat(200));
  assert.equal(panel.threadIdFromSessionUrl(`http://host.example/thread/a${'b'.repeat(200)}`),undefined);
  assert.equal(panel.threadIdFromSessionUrl('http://host.example/thread/1'),'1');
  // The draft and model output are not navigation sources: only analysis.threadUrl is read.
  Object.assign(panel.state,{analysis:{id:'run',state:'running'},report:{kind:'bug',title:'bug: x',body:'http://127.0.0.1:4567/thread/forged',attachments:[]}});
  await assert.rejects(panel.openAnalysisSession(),/会话 ID/);
  assert.equal(panel.events.filter(event=>event.kind==='bridge').length,before);
  // An unsafe projected URL is not offered at all, so no click can reach the Host.
  Object.assign(panel.state,{analysis:{id:'run',state:'running',threadUrl:'http://host.example/thread/1?next=1'}});
  panel.render();
  assert.equal(panel.buttons.has('打开分析会话'),false);
  assert.equal(panel.events.filter(event=>event.kind==='bridge').length,before);
});

test('a rejected analysis lists the backend error, keeps the draft and offers only an explicitly un-investigated summary',async()=>{
  const panel=await consentPanel();
  Object.assign(panel.state,{stage:'scope',error:'后端分析失败原因',analysis:{id:'run',state:'failed',error:'后端分析失败原因',clientId:'a',hash:'hash-a',material:'MATERIAL-CANARY',threadUrl:'https://host.example/thread/1'}});
  panel.render();
  assert.ok(panel.texts.some(text=>text.includes('后端分析失败原因')));
  assert.ok(panel.texts.some(text=>text.includes('未排查')));
  assert.equal(panel.state.report.body,'draft body');
  await panel.buttons.get('复制摘要（未排查）')!.onClick!();
  const copied=panel.bridgeCall('clipboard.text')!.value as string;
  assert.match(copied,/^> \*\*摘要稿（未排查）\*\*/);
  assert.match(copied,/后端分析失败原因/);
  assert.match(copied,/draft body/);
  assert.doesNotMatch(copied,/MATERIAL-CANARY/);
  await panel.buttons.get('导出摘要（未排查）')!.onClick!();
  const download=panel.bridgeCall('download')!.value as {filename:string;text:string};
  assert.equal(download.filename,'feedback-summary-unchecked.md');
  assert.match(download.text,/未排查/);
  assert.match(download.text,/draft body/);
  assert.doesNotMatch(download.text,/MATERIAL-CANARY/);
});
