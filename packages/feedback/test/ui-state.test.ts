import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';

test('opening a record with no analysis clears fields omitted by JSON transport', async () => {
  const node=()=>({dataset:{},append(){},replaceChildren(){},addEventListener(){},querySelector(){return undefined;},scrollTop:0});
  const context=createContext({Blob,atob,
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
  const context=createContext({Blob,atob,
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
  const context=createContext({Blob,atob,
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
  const context=createContext({Blob,atob,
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
  const context=createContext({Blob,atob,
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
  const context=createContext({Blob,atob,document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},el:node,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,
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
  const context=createContext({Blob,atob,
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
  const context=createContext({Blob,atob,document:{getElementById:node,addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},el:node,feedbackForm:()=>[],feedbackHistory:node,reportPreview:node,reportReader:node,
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
  const context=createContext({atob,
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
  const context=createContext({Blob,atob,document,reportPreview:node,reportReader:node,feedbackForm:()=>[],feedbackHistory:node,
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
