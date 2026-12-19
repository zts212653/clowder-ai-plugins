import { bridge, call, copyImage, el, normalizePicture, beforeClose, claimIntent } from './bridge.js';
import { reportPreview, reportReader, bindReportReader } from './report.js';
import { feedbackForm, analysisSettings } from './form.js';
import { feedbackHistory } from './history.js';
import { t } from './i18n.js';

const app = document.getElementById('app');
const state = { stage: 'edit', feedbackId:crypto.randomUUID(), items:[], report: { kind:'bug', title: '', body: '', attachments: [] }, targets: [], targetId: '', clients: [], clientId: '',
  consent: false, busy: false, error: '', saveError:'', saveErrorCode:'', selectionSaved:true, dirty: false, automatic: false, projectRef: '', analysis: undefined, contextChanged:false, preview: true,
  reviewView:'report', reviewImage:0, reviewScroll:0, routeDirty:false, routeProblem:undefined, feedbackNotice:'' };
let analysisTimer;
let analysisEpoch = 0;
let historyTimer, draftTimer;
let pendingDraft=Promise.resolve();
let pendingAction=Promise.resolve();
let editVersion=0;
let unbindReader;
let closing=false;
async function copyLink(url) {
  await bridge('clipboard.text',url);
  state.feedbackNotice=t.linkCopied;
}
const THREAD_ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const diagnosticDraftMarker='> **'+String.fromCharCode(0x8bca,0x65ad,0x5206,0x6790,0x7a3f)+'**';
const fallbackDraftMarker='> **'+String.fromCharCode(0x6458,0x8981,0x7a3f,0xff08,0x672a,0x6392,0x67e5,0xff09)+'**';
/** The Host projects the session URL for a real analysis run. Navigation never
 * uses that URL and never accepts one from model output or the draft: the UI
 * takes only the bare thread id from an exact http(s)://<Host origin>/thread/<id>
 * URL and asks the Host to open its own origin. Query, hash, credentials,
 * percent escapes, backslashes, dot segments and extra path are all refused. */
function threadIdFromSessionUrl(url) {
  if (typeof url !== 'string' || !url.length || url.length > 2048) return undefined;
  if (/[\s\u0000-\u001f\u007f-\u009f\\%?#]/u.test(url)) return undefined;
  const authorityStart=url.indexOf('://')+3;
  const pathStart=url.indexOf('/',authorityStart);
  if (pathStart<0||url.slice(authorityStart,pathStart).includes('@')||url.slice(pathStart).split('/').some(part=>part==='.'||part==='..')) return undefined;
  try {
    const target = new URL(url);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return undefined;
    if (target.username || target.password || target.search || target.hash) return undefined;
    const match=/^\/thread\/([^/]+)$/.exec(target.pathname);
    if (!match || !THREAD_ID.test(match[1])) return undefined;
    return match[1];
  } catch { return undefined; }
}
/** Runs only from the primary "open analysis session" click. It intentionally
 * reads the real analysis.threadUrl itself, so no URL can be passed to the
 * Host as a navigation target. */
async function openAnalysisSession() {
  const threadId = threadIdFromSessionUrl(state.analysis?.threadUrl);
  if (!threadId) throw new Error(t.analysisSessionMissingThread);
  const opened = await bridge('openThread', threadId);
  if (opened !== true) throw new Error(t.analysisSessionUnconfirmed);
  state.feedbackNotice=t.analysisSessionRequested;
}
/** Only the Host projection attached to this exact draft record can supply an
 * analysis session. A stale context, a missing projection or a malformed URL
 * hides the entry entirely, so no draft text can ever become a navigation
 * target. */
function analysisSession() {
  const {analysis,journal,feedbackId,clientId,linkedThread,projectRef,projectRoot}=state;
  if(!analysis||!journal||journal.id!==feedbackId)return undefined;
  if(analysis.clientId!==undefined&&analysis.clientId!==clientId)return undefined;
  if(analysis.linkedThreadId!==(linkedThread?.id))return undefined;
  if((analysis.projectRef||projectRoot||'')!==(projectRef||projectRoot||''))return undefined;
  const threadId=threadIdFromSessionUrl(analysis.threadUrl);
  return threadId?{threadId,threadUrl:analysis.threadUrl}:undefined;
}
/** One compact content-line entry, reusing the existing direct bridge click. */
function analysisSessionActions() {
  const session=analysisSession();
  if(!session)return undefined;
  return el('div',{className:'analysis-actions analysis-session'},[
    el('button',{type:'button',text:t.openAnalysisSession,className:'primary',disabled:state.busy,onClick:openSessionFromClick}),
    button(t.copyThreadLink,()=>copyLink(session.threadUrl),'text'),
  ]);
}
/** Cancels local waiting only; it never claims to terminate the Client run. */
async function stopAnalysis() {
  analysisEpoch++;clearTimeout(analysisTimer);
  const result=await recordCall({op:'cancel-analysis'});
  state.analysis=result.analysis;
  state.stage='scope';
  state.error=t.stoppedNotice;
}
/** The click calls the bridge before the busy render or any other await, so a
 * real button gesture remains the direct trigger. */
function openSessionFromClick() {
  if (state.busy) return;
  state.busy = true; state.error = ''; state.feedbackNotice = '';
  const pending = openAnalysisSession()
    .catch(error => { state.error = error.message || t.actionFailed; })
    .finally(() => { state.busy = false; render(); });
  render();
  return pending;
}
/** Degraded fallback: the owner's own draft and the backend error only. The
 * sanitized analysis material and collected logs are deliberately excluded. */
function fallbackSummary() {
  const title = String(state.report.title ?? '').trim() || t.untitledFeedback;
  const body = String(state.report.body ?? '').trim();
  const error = state.analysis?.error ?? state.error ?? '';
  return [
    fallbackDraftMarker,
    '',
    t.fallbackSummaryNote,
    '',
    `# ${title}`,
    '',
    body || t.fallbackSummaryNoBody,
    '',
    t.fallbackSummaryStatus,
    '',
    error ? t.fallbackSummaryError(error) : t.fallbackSummaryStopped,
    '',
  ].join('\n');
}
async function copyFallbackSummary() {
  await bridge('clipboard.text', fallbackSummary());
  state.feedbackNotice=t.fallbackSummaryCopied;
}
async function exportFallbackSummary() {
  const receipt = await bridge('download', { filename: 'feedback-summary-unchecked.md', text: fallbackSummary(), mediaType: 'text/markdown; charset=utf-8' });
  if (receipt !== true) throw new Error(t.fallbackSummaryExportUnconfirmed);
  state.feedbackNotice=t.fallbackSummaryExported;
}
const checkRequestBudget = request=>{
  if(new Blob([JSON.stringify({input:request})]).size>15*1024*1024)throw new Error(t.requestTooLarge);
};
const recordCall = (input,feedbackId=state.feedbackId)=>{
  const sourceId=state.feedbackId;
  return Promise.resolve().then(()=>{
  const request={...input,feedbackId};if(input.op==='save')checkRequestBudget(request);return call(request);
}).catch(error=>{
  if(input.op==='save'&&sourceId===state.feedbackId){
    state.saveError=error.message;
    // A failed copy still leaves the original record in conflict; retain its recovery action.
    if(feedbackId===sourceId)state.saveErrorCode=error.code;
  }
  throw error;
});
};
const button = (label, action, style = 'secondary', disabled = false) => el('button', { type: 'button', text: label, className: style, disabled: disabled || state.busy, onClick: () => run(action) });
const note = (text, className = 'hint') => el('p', { text, className });
function input(label, field, multiline = false, copy = false) {
  const shortTitle=field==='title'&&!copy;
  const control = el(multiline ? 'textarea' : 'input', { id: `feedback-${field}`, ...(multiline ? {} : { type: 'text' }), value: shortTitle?state.report.title.replace(/^(?:bug|feat):\s*/i,''):state.report[field], maxLength: field === 'title' ? 194 : 100000,
    placeholder:shortTitle?t.titlePlaceholder:multiline&&!copy?(state.report.kind==='feat'?t.featPlaceholder:t.bugPlaceholder):undefined,
    disabled: state.busy || locked(), onInput: event => { state.report[field] = shortTitle?`${state.report.kind??'bug'}: ${event.target.value}`:event.target.value; invalidate(); } });
  return el('div', { className: 'field' }, [el('div', { className: 'label' }, [el('label', { htmlFor: `feedback-${field}`, text: label }),
    ...(copy && multiline ? [button(state.preview ? t.editBody : t.previewBody, async () => { state.preview = !state.preview; }, 'text')] : []),
    ...(copy ? [button(field === 'title' ? t.copyTitle : t.copyBody, async () => { if (state.dirty) await saveReview(); await bridge('clipboard.text', state.report[field]); state.feedbackNotice = t.copied; }, 'text')] : [])]),
    copy && multiline && state.preview ? reportReader(state.report[field], el) : shortTitle?el('div',{className:'prefixed-title'},[el('span',{text:`${state.report.kind??'bug'}:`}),control]):control]);
}
function emptyDraft(){
  return ['edit','configure'].includes(state.stage)&&!state.report.body.trim()&&!state.report.attachments.length&&!state.linkedThread;
}
function hasDraftContent(){
  return !!String(state.report.body||'').trim() || !!(state.report.attachments||[]).length || !!state.linkedThread ||
    !!String(state.report.title||'').replace(/^(?:bug|feat):\s*/i,'').trim();
}
/** Turn the Host's neutral issueReport prefill into an editable draft. Only data,
 * bounded and already sanitized by the Host; the plugin never submits it itself. */
function diagnosticReport(payload){
  const title=String(payload?.title||'').trim();
  const summary=String(payload?.summary||payload?.hint||'').trim();
  const details=String(payload?.detailsMarkdown||'').trim();
  const origin=[t.diagnosticOrigin,payload?.issueId?`issue ${payload.issueId}`:'',payload?.threadId?t.diagnosticOriginThread(payload.threadId):''].filter(Boolean).join(' · ');
  const body=[t.diagnosticHeading,title?`### ${title}`:'',summary,details?t.diagnosticDetails(details):'',t.diagnosticSource(origin)].filter(Boolean).join('\n\n').slice(0,100000);
  return { title:`bug: ${(title||t.diagnosticDefaultTitle).slice(0,184)}`, body };
}
function applyDiagnosticPrefill(payload){
  if(!payload||typeof payload!=='object')return;
  if(state.stage!=='edit'||hasDraftContent()){
    state.pendingDiagnostic=payload;
    state.feedbackNotice=t.prefillKept;
    render();
    return;
  }
  const report=diagnosticReport(payload);
  state.report={...state.report,title:report.title,body:report.body};
  state.pendingDiagnostic=undefined;
  state.feedbackNotice=t.prefillApplied;
  invalidate();
  render();
}
function draftNotice(){
  if(state.saveError)return state.saveError;
  if(state.dirty)return emptyDraft()?t.emptyNotSaved:t.draftPending;
  if(state.selectionSaved===false)return t.draftSavedResume;
  return state.journal?t.draftSaved:'';
}
function invalidate() {
  state.dirty = true; state.consent = false; state.automatic = false;
  state.routeDirty = true;
  app.dataset.reviewDirty = 'true';
  editVersion++;
  const status=document.querySelector('[data-save-status]');if(status)status.textContent=draftNotice();
  const save=document.querySelector('[data-save-draft]');if(save)save.disabled=state.busy||emptyDraft();  const contextNotice=document.querySelector('[data-context-notice]');
  if(contextNotice)contextNotice.hidden=!state.contextChanged;
  if(['edit','configure','review','handoff'].includes(state.stage)) {clearTimeout(draftTimer);draftTimer=setTimeout(()=>{pendingDraft=pendingDraft.then(()=>saveDraft()).catch(error=>{state.error=t.draftNotSaved(error.message);render();});},500);}
  document.querySelectorAll('[data-consent]').forEach(node => { node.checked = false; });
  document.querySelectorAll('[data-publish]').forEach(node => { node.disabled = true; node.setAttribute('aria-disabled', 'true'); });
}
async function saveDraft(asNew=false) {
  if(!['edit','configure','review','handoff'].includes(state.stage)||(!state.dirty&&!(asNew&&state.journal))||locked()||emptyDraft())return;
  const id=state.feedbackId, version=editVersion;
  const status=document.querySelector('[data-save-status]');if(status)status.textContent=t.savingDraft;
  const saved=await recordCall({op:'save',draftOnly:asNew||['edit','configure'].includes(state.stage),targetId:state.targetId,clientId:state.clientId,projectRef:state.projectRef,linkedThreadId:state.linkedThread?.id??null,revision:asNew?undefined:state.revision,report:state.report},asNew?crypto.randomUUID():id);
  if(state.feedbackId!==id)return;
  state.journal=saved.journal;state.revision=saved.revision;state.saveError='';state.saveErrorCode='';state.selectionSaved=saved.selectionSaved;
  if(asNew){state.feedbackId=saved.journal.id;state.analysis=undefined;state.stage='edit';state.error='';}
  if(version===editVersion){
    state.dirty=false;
    if(!['edit','configure'].includes(state.stage)){
      state.report=saved.journal.report;
      ['title','body'].forEach(field=>{
        const control=document.getElementById(`feedback-${field}`);
        if(control)control.value=state.report[field];
      });
      document.querySelector(`[aria-label="${t.reportPreview}"]`)?.replaceWith(reportPreview(state.report.body,el));
      app.querySelector('[data-report-reader]')?.dispatchEvent(new Event('report-updated'));
    }
  }
  if(status)status.textContent=draftNotice();}
async function flushDraft(){clearTimeout(draftTimer);await pendingDraft;await saveDraft();}
async function startNew(){
  analysisEpoch++;clearTimeout(analysisTimer);clearTimeout(historyTimer);await flushDraft();
  await call({op:'new'});
  const pending=state.pendingDiagnostic;
  Object.assign(state,{feedbackId:crypto.randomUUID(),report:{kind:'bug',title:'',body:'',attachments:[]},journal:undefined,revision:undefined,analysis:undefined,
    linkedThread:undefined,
    stage:'edit',dirty:false,consent:false,automatic:false,error:'',saveError:'',saveErrorCode:'',selectionSaved:true,projectRef:'',contextChanged:false,preview:true,
    reviewView:'report',reviewImage:0,reviewScroll:0,routeDirty:false,routeProblem:undefined,tokenIssue:undefined,githubCli:undefined,screenshotSelection:[],screenshotPreview:undefined,feedbackNotice:''});
  if(pending){ state.pendingDiagnostic=undefined; applyDiagnosticPrefill(pending); }
}
async function showHistory(){
  analysisEpoch++;clearTimeout(analysisTimer);clearTimeout(historyTimer);await flushDraft();state.stage='history';state.draftToDelete=undefined;
  state.items=(await call({op:'history'})).items;historyTimer=setTimeout(refreshHistory,2000);
}
async function refreshHistory(){
  const epoch=analysisEpoch;if(state.stage!=='history')return;
  const value=await call({op:'history'}).catch(()=>undefined);
  if(state.stage!=='history'||epoch!==analysisEpoch)return;
  if(value&&JSON.stringify(value.items)!==JSON.stringify(state.items)){state.items=value.items;render();}
  historyTimer=setTimeout(refreshHistory,2000);
}
async function openRecord(id,value,showResult=false){
  analysisEpoch++;clearTimeout(analysisTimer);clearTimeout(historyTimer);await flushDraft();
  value??=await call({op:'bootstrap',feedbackId:id});
  Object.assign(state,value,{feedbackId:id,linkedThread:value.journal.linkedThread,report:{...value.journal.report,kind:value.journal.report.kind??(/^feat:/i.test(value.journal.report.title)?'feat':'bug')},
    targetId:value.journal.target.id,analysis:value.analysis,material:value.analysis?.material,hash:value.analysis?.hash,contextChanged:false,preflight:undefined,dirty:false,consent:false,automatic:false,error:'',saveError:'',saveErrorCode:'',selectionSaved:true,preview:true,
    reviewView:'report',reviewImage:0,reviewScroll:0,routeDirty:false,routeProblem:undefined,tokenIssue:undefined,githubCli:undefined,screenshotSelection:[],screenshotPreview:undefined,feedbackNotice:''});
  const summaryMatches=value.analysis?.summary&&value.analysis.journalDigest===value.journal.digest;
  state.clientId=(summaryMatches?value.analysis.clientId:value.journal.clientId)??value.analysis?.clientId??state.clientId;
  state.projectRef=value.journal.projectRef??value.analysis?.projectRef??'';
  const sameContext=matchesAnalysisContext(value.analysis);
  state.stage=value.journal.state==='published'?'published-report':value.journal.reviewReady||locked()?'review':'edit';
  if(value.journal.state!=='published'&&sameContext&&value.analysis?.journalDigest===value.journal.digest&&['prepared','preparing','starting','running','blocked'].includes(value.analysis?.state)){
    state.material=value.analysis.material;state.hash=value.analysis.hash;state.stage=value.analysis.state==='prepared'?'scope':'analyzing';
    if(state.stage==='analyzing')analysisTimer=setTimeout(refreshAnalysis,1500);
  }else if(value.analysis?.state==='ready'&&!locked()){
    const matches=value.analysis.journalDigest===value.journal.digest&&sameContext;
    if(matches){state.report.title=value.analysis.title;state.report.body=value.analysis.body;await saveReview(false);}
    else if(showResult)state.stage='analysis-result';
  }
  if(state.stage==='review'&&!locked())await checkRoute();
  if(value.journal.state!=='published'&&['failed','cancelled','interrupted'].includes(value.analysis?.state))state.error=value.analysis.error;
}
function matchesAnalysisContext(analysis) {
  return analysis && analysis.clientId===state.clientId && analysis.linkedThreadId===state.linkedThread?.id &&
    (analysis.projectRef||state.projectRoot||'')===(state.projectRef||state.projectRoot||'');
}
async function browseThreads(before) {
  await flushDraft();
  const page = await call({op:'list-threads',before});
  state.threadPage = page;
  state.stage = 'choose-thread';
}
async function showThread(thread, before) {
  await flushDraft();
  const page = await call({op:'thread-context',threadId:thread.id,before,feedbackId:state.feedbackId});
  state.threadContext = {thread, before, ...page};
  state.stage = 'thread-context';
}
async function selectThread(thread, sourceMessageId) {
  const previousId=state.linkedThread?.id;
  const saved=await recordCall({op:'save', draftOnly:!sourceMessageId, targetId:state.targetId, clientId:state.clientId, projectRef:'',
    revision:state.revision, linkedThreadId:thread?.id??null, report:state.report, sourceMessageId, sourceBefore:state.threadContext?.before});
  Object.assign(state,saved,{linkedThread:saved.journal.linkedThread,projectRef:saved.journal.projectRef??'',dirty:false,consent:false,
    stage:sourceMessageId?'review':'edit',saveError:'',saveErrorCode:''});
  if (previousId!==thread?.id || sourceMessageId) {
    analysisEpoch++;
    clearTimeout(analysisTimer);
    state.analysis=undefined; state.material=undefined; state.hash=undefined;
  }
  if (sourceMessageId) {
    state.report=saved.journal.report;
    state.preview=true; state.reviewView='report'; state.reviewScroll=0;
    await checkRoute();
  }
}
async function summarizeThread(thread, before) {
  await selectThread(thread);
  state.stage='thread-context';
  const result=await recordCall({op:'summarize-thread',before,confirmed:true,revision:state.revision});
  if(result.journal) {
    Object.assign(state,result,{report:result.journal.report,stage:'review',preview:true,reviewView:'report',reviewScroll:0,
      feedbackNotice:result.summarySource==='reused'?t.summaryReused:t.summaryCombined});
    await checkRoute();
    return;
  }
  const {analysis}=result;
  Object.assign(state,{analysis,clientId:analysis.clientId,material:analysis.material,hash:analysis.hash,stage:'analyzing',contextChanged:false});
  analysisEpoch++;
  clearTimeout(analysisTimer);
  analysisTimer=setTimeout(refreshAnalysis,1500);
}
function renderThreadSync(content) {
  const { linkedThread, linkedIssueMessageId, issue, digest }=state.journal;
  if (!linkedThread || !issue) return;
  content.append(el('div',{className:'history-actions thread-link'},[
    note(t.linkedThread(linkedThread.title || t.untitled)),
    linkedIssueMessageId ? el('span',{className:'hint',role:'status',text:t.issueLinkSent}) :
      button(t.sendIssueLink, async()=>{
        const result=await recordCall({op:'sync-thread-issue',digest,revision:state.revision});
        Object.assign(state,result);
      }),
    button(t.copyThreadLink,()=>copyLink(linkedThread.deepLinkUrl),'text'),
  ]));
}
function locked() { return ['writing', 'unknown', 'published', 'upload_failed'].includes(state.journal?.state); }
function issueMayExist() { return ['writing', 'unknown'].includes(state.journal?.state); }
function check(label, key) {
  return el('label', { className: 'check' }, [el('input', { type: 'checkbox', checked: state[key], disabled: state.busy, 'data-consent': key,
    onChange: event => { state[key] = event.target.checked; render(); app.querySelector(`[data-consent="${key}"]`)?.focus(); } }), el('span', { text: label })]);
}
function pictureCards() {
  return el('div', { className: 'pictures', 'aria-label':t.feedbackImages }, state.report.attachments.map((picture, index) => el('div', { className: 'picture' }, [
    el('img', { src: `data:${picture.mime};base64,${picture.base64}`, alt: t.screenshotN(index + 1) }),
    el('div', {}, [...(state.stage==='edit'?[]:[button(t.copyImage, async () => { await copyImage(picture); state.error = t.imageCopiedPaste; }, 'text'),
      el('a', { text: t.downloadSendCopy, href: `data:${picture.mime};base64,${picture.base64}`, download: picture.name, title: t.sendCopyHint }),
      ...(picture.original ? [el('a', { text: t.downloadOriginal, href: `data:${picture.original.mime};base64,${picture.original.base64}`, download: picture.original.name, title: t.originalHint })] : [])]),
      ...(!locked() ? [el('button',{type:'button',text:t.remove,className:'text','aria-label':t.removeImageN(index+1),disabled:state.busy,onClick:()=>run(async()=>{state.report.attachments.splice(index,1);invalidate();})})] : [])]),
  ])));
}
async function addFiles(files) {
  const attachments = [...state.report.attachments];
  for (const file of files) {
    if (attachments.length >= 4 || file.size > 4000000 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error(t.imageLimits);
    const picture = await normalizePicture(file, attachments.length);
    const report = { ...state.report, attachments: [...attachments, picture] };
    const request = { op:'save', draftOnly:true, targetId:state.targetId,clientId:state.clientId,projectRef:state.projectRef,revision:state.revision,report,feedbackId:state.feedbackId };
    checkRequestBudget(request);
    if(report.attachments.reduce((sum,item)=>sum+atob(item.base64).length,0)>8_000_000)throw new Error(t.sendImagesTooLarge);
    if(report.attachments.reduce((sum,item)=>sum+(item.original?atob(item.original.base64).length:0),0)>8_000_000)throw new Error(t.originalsTooLarge);
    attachments.push(picture);
  }
  state.report.attachments=attachments;
  invalidate();
}
async function saveReview(checkTarget = true) {
  if(emptyDraft())throw new Error(t.emptyFeedback);
  const reviewing=['review','handoff'].includes(state.stage);
  if(!reviewing || app.dataset.stage === 'analyzing'){
    Object.assign(state,{reviewView:'report',reviewImage:0,reviewScroll:0,preview:true});
  }
  await flushDraft();
  // In review, flushDraft already adopts the full report returned by the journal.
  if(!reviewing || !state.journal?.reviewReady || state.report!==state.journal.report){
    const saved = await recordCall({ op: 'save', targetId: state.targetId, clientId: state.clientId, projectRef: state.projectRef, linkedThreadId:state.linkedThread?.id??null, revision: state.revision, report: state.report });
    Object.assign(state, saved, { report: saved.journal.report, dirty: false, saveError:'',saveErrorCode:'' });
  }
  Object.assign(state,{consent:false,stage:'review',automatic:false});
  if (checkTarget) await checkRoute();
}
async function checkRoute() {
  state.automatic=false;
  state.tokenIssue=undefined;
  state.githubCli=undefined;
  state.routeProblem=undefined;
  state.routeDirty=false;
  try {
    const preflight = await recordCall({ op: 'preflight', digest: state.journal.digest });
    state.preflight = preflight;
    state.automatic = !preflight.manualReason;
    if (!state.automatic) state.routeProblem = { kind:'manual', text:t.manualTarget };
  } catch (error) {
    if (error.code === 'feedback_token_missing' || error.code === 'feedback_token_invalid') {
      state.tokenIssue = error.code;
      state.githubCli = error.githubCli;
    } else state.routeProblem = { kind:'retry', text:t.retryOrManual(error.message) };
  }
}
async function prepareAnalysis() {
  analysisEpoch++; clearTimeout(analysisTimer);
  // Persist the form first so a failed/cancelled client cannot lose the draft.
  await saveReview(false); state.error = '';
  const prepared = await recordCall({ op: 'prepare-analysis', report: state.report, logs: state.report.kind!=='feat', projectRef: state.projectRef, clientId:state.clientId, journalDigest:state.journal.digest });
  Object.assign(state, prepared, { stage: 'scope',contextChanged:false });
}
async function configureAnalysis() {
  if(emptyDraft())throw new Error(t.emptyFeedback);
  await flushDraft();
  state.linkedClients=state.linkedThread ? (await recordCall({op:'analysis-members'})).clients : undefined;
  const clients=state.linkedClients ?? state.clients;
  if (!clients.some(client=>client.id===state.clientId)) state.clientId=clients[0]?.id ?? '';
  state.stage='configure';
}
async function analyze() {
  analysisEpoch++;
  state.stage = 'analyzing'; render();
  try {
    const result = await recordCall({ op: 'analyze', clientId: state.clientId, hash: state.hash, confirmed: true });
    state.analysis = result.analysis;
    analysisTimer = setTimeout(refreshAnalysis, 1500);
  } catch (error) { state.stage = 'scope'; throw error; }
}
/** The preview's member choice is the final consent to send. If it differs from
 * the member the material was prepared for, re-prepare first so the confirmed
 * hash (and the backend's stored catId) always belong to the member clicked. */
async function chooseAnalysisMember(clientId) {
  if (!clientId) throw new Error(t.chooseAnalysisMember);
  const preparedFor = state.analysis?.clientId;
  const sameMember = preparedFor === undefined ? state.clientId === clientId : preparedFor === clientId;
  if (!state.hash || !sameMember) {
    state.clientId = clientId;
    const prepared = await recordCall({ op: 'prepare-analysis', report: state.report, logs: state.report.kind !== 'feat', projectRef: state.projectRef, clientId, journalDigest: state.journal?.digest });
    Object.assign(state, prepared, { stage: 'scope', contextChanged:false });
  } else {
    state.clientId = clientId;
  }
  await analyze();
}
async function submit() {
  if (!state.automatic || !state.consent || state.dirty) throw new Error(t.checkBeforeSubmit);
  state.stage = 'submitting'; render();
  try {
    const { digest } = state.journal;
    if (state.journal.state === 'draft') {
      Object.assign(state, await recordCall({ op: 'approve', digest, revision:state.revision, confirmed: true }));
    }
    Object.assign(state, await recordCall({ op: 'submit', digest }));
    state.screenshotSelection=[];
    state.stage = state.journal.state === 'published' ? 'submitted' : 'review';
  } catch (error) {
    state.stage = 'review';
    if (error.code !== 'feedback_token_missing' && error.code !== 'feedback_token_invalid') {
      if (!locked()) await checkRoute();
      throw error;
    }
    state.automatic = false;
    state.consent = false;
    state.tokenIssue = error.code;
    state.githubCli = error.githubCli;
  }
}
function run(action) {
  if (state.busy) return;
  state.busy = true; state.error = ''; state.feedbackNotice=''; render();
  pendingAction = Promise.resolve().then(action).catch(error => { state.error = error.message || t.actionFailed; })
    .finally(() => { state.busy = false; render(); });
  return pendingAction;
}
async function refreshAnalysis() {
  if (state.stage !== 'analyzing') return;
  const recordId=state.feedbackId; const epoch = analysisEpoch; const runId = state.analysis?.id; const sourceDigest = state.journal?.digest;
  const current = () => state.stage === 'analyzing' && state.feedbackId===recordId && analysisEpoch === epoch && state.analysis?.id === runId && state.journal?.digest === sourceDigest;
  try {
    const { analysis } = await recordCall({ op: 'analysis-status' });
    if (!current()) return;
    if (analysis?.id !== runId) { state.stage = 'scope'; state.error = t.analysisChangedElsewhere; render(); return; }
    state.analysis = analysis;
    if (analysis?.state === 'ready') {
      state.report = {...state.report,title:analysis.title,body:analysis.body};
      state.dirty = true; state.routeDirty = true;
      state.stage = 'review';
      await run(saveReview);
      return;
    }
    if (['failed', 'cancelled', 'interrupted'].includes(analysis?.state)) {
      state.error = analysis.error ?? t.stoppedWaiting; state.stage = 'scope'; render(); return;
    }
    const progress = document.querySelector('[data-analysis-progress]');
    if (progress) progress.textContent = analysis?.progress ?? t.requestSent;
    const elapsed = document.querySelector('[data-analysis-elapsed]');
    if (elapsed) elapsed.textContent = t.waited(Math.max(0, Math.floor((Date.now() - (analysis?.startedAt ?? Date.now())) / 1000)), analysis?.receivedChars);
  } catch (error) {
    if (!current()) return;
    const progress = document.querySelector('[data-analysis-progress]');
    if (progress) progress.textContent = t.progressRetry;
  }
  if (current()) analysisTimer = setTimeout(refreshAnalysis, 1500);
}
function renderReview(content, footer) {
  const sessionActions=analysisSessionActions();
  if(sessionActions)content.append(sessionActions);
  const attachments = state.report.attachments;
  const deliveryView = state.reviewView !== 'report';
  const showImages = state.reviewView === 'images' && attachments.length > 0;
  const selectView = (section,selector) => {
    state.reviewView=section;render();app.querySelector(selector)?.focus();
  };
  const reviewTabs = el('nav', { className:'review-tabs', 'aria-label':t.reviewSections }, [
    ['report', t.reportTab], ['delivery', attachments.length ? t.screenshotsAndSubmit : t.submitTab],
  ].map(([section,label]) => el('button', { type:'button', text:label, 'aria-pressed':section === (deliveryView?'delivery':'report'),
    'data-review-view':section,onClick:()=>selectView(section,`[data-review-view="${section}"]`) })));
  const documentArea = el('section', { className:'review-document', 'aria-label':showImages?t.reviewScreenshots:t.reviewReport });
  const index = Math.min(state.reviewImage,attachments.length-1);
  const source = image => `data:${image.mime};base64,${image.base64}`;
  const photos = attachments.length ? el('section',{className:'review-photo-picker','aria-label':t.screenshots},[
    el('h2',{text:t.screenshotsCount(attachments.length)}),
    el('div',{className:'review-thumbnails'},attachments.map((image,i)=>
      el('button',{type:'button',className:'picture review-thumbnail','aria-label':t.viewScreenshotN(i+1),
        'aria-pressed':showImages && index===i,'data-review-image':i,onClick:()=>{
          state.reviewImage=i;selectView('images','.review-image-heading h2');
        }},[el('img',{src:source(image),alt:''})]))),
  ]) : undefined;

  if (showImages) {
    const picture = attachments[index];
    documentArea.append(el('div',{className:'review-image-heading'},[
      el('h2',{tabIndex:-1,text:t.screenshotOf(index+1,attachments.length)}),
      el('button',{type:'button',className:'text review-return-report',text:t.backToReport,onClick:()=>selectView('report','#feedback-title')}),
      el('button',{type:'button',className:'text review-return-delivery',text:t.backToScreenshotsAndSubmit,
        onClick:()=>selectView('delivery',`[data-review-image="${index}"]`)}),
    ]),el('div',{className:'review-image-stage'},[
      el('img',{src:source(picture),alt:t.screenshotN(index+1)}),
    ]),el('div',{className:'review-image-actions'},[
      button(t.copyImage,async()=>{await copyImage(picture);state.feedbackNotice=t.imageCopied;},'text'),
      el('a',{text:t.downloadSendCopy,href:source(picture),download:picture.name}),
      ...(picture.original?[el('a',{text:t.downloadOriginal,href:source(picture.original),download:picture.original.name})]:[]),
      ...(!locked()?[button(t.removeScreenshot,async()=>{
        attachments.splice(index,1);if(!attachments.length)state.reviewView='delivery';invalidate();
      },'text')]:[]),
    ]));
    if (attachments.length>1) documentArea.append(el('div',{className:'review-photo-nav','aria-label':t.browseScreenshots},[
      el('button',{type:'button',className:'text',text:t.previousImage,disabled:index===0,onClick:()=>{
        state.reviewImage=index-1;selectView('images','.review-image-heading h2');
      }}),
      el('button',{type:'button',className:'text',text:t.nextImage,disabled:index===attachments.length-1,onClick:()=>{
        state.reviewImage=index+1;selectView('images','.review-image-heading h2');
      }}),
    ]));
  } else {
    documentArea.append(input(t.issueTitle,'title',false,true),input(t.reportBody,'body',true,true));
  }

  const target = state.journal?.target;
  const visibility = target?.visibility === 'public' ? t.visibilityPublic : target?.visibility === 'private' ? t.visibilityPrivate : t.visibilityUnknown;
  const route = el('aside',{className:'review-route','aria-label':t.submissionInfo},[
    el('h2',{text:t.destination}),
  ]);
  if (state.targets.length > 1 && !locked()) {
    const select = el('select',{'aria-label':t.feedbackDestination,disabled:state.busy,
      onChange:event=>run(async()=>{state.targetId=event.target.value;invalidate();await saveReview();})},
    state.targets.map(value=>el('option',{value:value.id,text:value.label})));
    select.value=state.targetId;
    route.append(select);
  } else route.append(el('p',{className:'review-target-name',text:target?.label??''}));
  route.append(note(visibility,'review-visibility'));
  if (!locked() && state.automatic && state.preflight?.githubAuth) {
    const {githubAuth, principal} = state.preflight;
    route.append(note(githubAuth==='cli' ? t.usingGithubCli(principal) : t.usingGithubToken,'review-visibility'));
  }
  if (!locked() && state.tokenIssue) {
    const name=target.provider==='gitlab'?'GitLab':'GitHub';
    const missing=state.tokenIssue==='feedback_token_missing';
    const cliHelp = {unavailable:t.cliUnavailable,
      login:t.cliLogin,
      rejected:t.cliRejected}[state.githubCli];
    route.append(el('div',{className:'review-route-condition'},[
      note(missing?(cliHelp?t.tokenMissingWithCli:t.tokenMissing)
        :t.tokenInvalid),
      note(missing?t.tokenSettingsAdd(name):t.tokenSettingsUpdate(name),'hint'),
      ...(cliHelp?[note(cliHelp,'hint review-cli-help')]:[]),
      button(t.recheck,saveReview),
    ]));
  } else if (!locked() && state.routeProblem) {
    route.append(el('div',{className:'review-route-condition'},[
      note(state.routeProblem.text),
      ...(state.routeProblem.kind==='retry'?[el('div',{className:'review-route-retry'},[
        button(t.recheck,checkRoute),
      ])]:[]),
    ]));
  }
  if (!locked() && state.automatic) {
    route.append(note(t.screenshotsNotSent,'review-route-condition hint'));
  }
  if (!locked()) route.append(el('div',{className:'review-recheck'},[
    note(t.reportChanged),
    button(t.saveAndCheck,saveReview),
  ]));
  if (state.stage === 'handoff') route.append(note(t.handoffHint,'review-route-condition hint'));
  if (state.journal?.state === 'upload_failed') route.append(note(state.journal.safeError,'review-route-condition hint'));
  else if (issueMayExist()) route.append(note(t.resultPending,'review-route-condition hint'));
  if (state.journal?.issue && issueMayExist()) route.append(button(t.copyPendingIssueLink,()=>copyLink(state.journal.issue.url),'text'));
  if (state.stage === 'submitting') route.append(note(t.submitting,'review-route-condition hint'));

  const summarySources=!deliveryView && !state.report.body.startsWith(diagnosticDraftMarker) &&
    (state.report.body.startsWith(fallbackDraftMarker) || /^## 我的原话$/m.test(state.report.body) && /^## 已有分析$/m.test(state.report.body));
  content.append(reviewTabs,...(summarySources?[note(t.summaryUncheckedSources,'hint summary-draft-sources')]:[]),el('div',{className:'review-layout','data-delivery':deliveryView,'data-has-images':showImages},[    documentArea,el('div',{className:'review-side'},[...(photos?[photos]:[]),route]),
  ]));

  const actions = el('div',{className:'review-actions'});
  if (!locked() && state.stage !== 'submitting') {
    const manual=button(t.copyManualLink,async()=>{
      Object.assign(state,await recordCall({op:'manual',digest:state.journal.digest}));
      state.stage='handoff';
      await copyLink(target.issueCreateUrl);
    },state.routeProblem?.kind==='manual'?'primary':'text',!target||!state.consent||state.dirty||issueMayExist());
    manual.dataset.publish='manual';
    actions.append(manual);
    if (state.automatic) {
      const submitButton=button(t.submitReport,submit,'primary',!state.consent||state.dirty);
      submitButton.dataset.publish='auto';
      actions.append(submitButton);
    }
  }
  if (state.journal?.state === 'upload_failed') {
    actions.append(button(t.keepReceiptEdit,async()=>{
      Object.assign(state,await recordCall({op:'reset-upload',digest:state.journal.digest,confirmed:true}));
      state.feedbackId=state.journal.id;state.analysis=undefined;state.stage='edit';state.consent=false;state.dirty=false;
    },'primary'));
  } else if (issueMayExist() && state.stage !== 'submitting') {
    actions.append(button(t.checkSubmission,async()=>{
      const value=await recordCall({op:'reconcile',digest:state.journal.digest});Object.assign(state,value);state.error=value.message??'';
      if(value.journal.state==='published')state.stage='submitted';
    },'primary'));
  }
  if (!locked() && state.stage !== 'submitting') {
    footer.append(check(t.consent(target?.label??''),'consent'));
  }
  footer.append(el('div',{className:'review-footer-row'},[
    !locked()&&state.stage!=='submitting' ? button(t.backToEdit,async()=>{state.stage='edit';state.consent=false;},'text') : el('span'),
    ...(state.feedbackNotice?[el('span',{className:'hint',role:'status',text:state.feedbackNotice})]:[]),
    el('button',{type:'button',className:'primary review-next',text:attachments.length?t.nextScreenshotsAndSubmit:t.nextSubmit,
      onClick:()=>selectView('delivery','[data-review-view="delivery"]')}),
    actions,
  ]));
}
function publishedScreenshotItems() {
  const journal = state.journal;
  return journal.screenshotItems ?? (journal.addScreenshotsLater && !journal.screenshotsConfirmed ? journal.report.attachments : []);
}
async function changePublishedScreenshots(op, data = {}) {
  const {digest} = state.journal;
  const value = await recordCall({op,digest,revision:state.revision,...data});
  Object.assign(state,value);
  state.feedbackNotice = value.message ?? '';
}
function renderPublishedScreenshots(content) {
  const {issue,target,screenshotSent = [],screenshotAttempt} = state.journal;
  const awaitingScreenshotCheck = screenshotAttempt && !screenshotAttempt.retryConfirmed;
  const items = publishedScreenshotItems();
  const selected = state.screenshotSelection ?? [];
  const preview = items.find(item=>item.sha256===state.screenshotPreview);
  const section = el('section',{className:'supplemental','aria-label':t.addScreenshotsOptional},[
    el('h2',{text:t.addScreenshotsOptional}),
    note(target.visibility==='public' ? t.screenshotsPublicNote
      : t.screenshotsPrivateNote),
  ]);
  if (preview) {
    section.append(button(t.backToPicker,async()=>{state.screenshotPreview=undefined;},'text'),
      el('img',{className:'supplemental-preview',src:`data:${preview.mime};base64,${preview.base64}`,alt:t.screenshotPreview}));
  } else {
    const cards = items.map((picture,index)=>{
      const hash = picture.sha256;
      const sent = screenshotSent.includes(hash);
      return el('div',{className:'supplemental-card'},[
        el('button',{type:'button',className:'supplemental-thumb', 'aria-label':t.previewScreenshotN(index + 1),onClick:()=>{
          state.screenshotPreview=hash;render();app.querySelector('.supplemental button')?.focus();
        }},[el('img',{src:`data:${picture.mime};base64,${picture.base64}`,alt:''})]),
        el('label',{className:'check'},[
          el('input',{type:'checkbox',checked:sent||selected.includes(hash),disabled:sent||!!awaitingScreenshotCheck||state.busy,
            'data-screenshot-choice':index,onChange:event=>{
              state.screenshotSelection=event.target.checked?[...selected,hash]:selected.filter(value=>value!==hash);
              render();app.querySelector(`[data-screenshot-choice="${index}"]`)?.focus();
            }}),el('span',{text:sent?t.screenshotUploadedN(index + 1):t.chooseScreenshotN(index + 1)}),
        ]),
        ...(!sent&&!awaitingScreenshotCheck?[button(t.removeCandidate,async()=>{
          await changePublishedScreenshots('remove-screenshot',{hash});
          state.screenshotSelection=selected.filter(value=>value!==hash);
        },'text')]:[]),
      ]);
    });
    if (cards.length) section.append(el('div',{className:'supplemental-cards'},cards));
    if (awaitingScreenshotCheck) {
      section.append(note(t.lastUploadPending),
        el('div',{className:'supplemental-actions'},[
          button(t.checkScreenshotUpload,()=>changePublishedScreenshots('check-screenshots'),'primary'),
          button(t.confirmNotUploaded,async()=>{
            await changePublishedScreenshots('retry-screenshots',{confirmed:true});
            state.screenshotSelection=[];
          },'text'),
        ]));
    } else {
      if (state.journal.screenshotCommentUnverified && !state.journal.screenshotsConfirmed) {
        section.append(note(t.legacyScreenshotsPending),
          button(t.legacyScreenshotsChecked,()=>changePublishedScreenshots('confirm-screenshots',{confirmed:true}),'text'));
      }
      const pick = el('label',{className:'secondary add-picture',text:t.chooseLocalImages});
      const picker = el('input',{type:'file',accept:'image/png,image/jpeg,image/webp',multiple:true,
        'aria-label':t.chooseLocalImages,disabled:state.busy||items.length>=4,onChange:event=>{
          const files=Array.from(event.target.files);
          if (!files.length) return;
          void run(async()=>{
            if (items.length + files.length > 4) throw new Error(t.keepFourScreenshots);
            const pictures=await Promise.all(files.map(async (file,index)=>{
              if (file.size>4_000_000 || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error(t.imageUnder4mb);
              const {original,...picture}=await normalizePicture(file,items.length+index);
              return picture;
            }));
            checkRequestBudget({op:'add-screenshots',pictures});
            const previous = new Set(items.map(item=>item.sha256));
            await changePublishedScreenshots('add-screenshots',{pictures});
            state.screenshotSelection=[...selected,...publishedScreenshotItems().filter(item=>!previous.has(item.sha256)).map(item=>item.sha256)];
          });
        }});
      pick.append(picker);
      const upload = button(selected.length?t.uploadSelectedN(selected.length):t.uploadSelected,async()=>{
        try {
          await changePublishedScreenshots('upload-screenshots',{hashes:selected,confirmed:true});
          state.screenshotSelection=[];
        } catch (error) {
          if (error.code === 'feedback_token_missing' || error.code === 'feedback_token_invalid') state.tokenIssue=error.code;
          throw error;
        }
      },'primary',!selected.length);
      section.append(el('div',{className:'supplemental-actions'},[...(items.length<4?[pick]:[]),upload]));
      if (state.tokenIssue && ['github','gitlab'].includes(target.provider)) {
        const name=target.provider==='gitlab'?'GitLab':'GitHub';
        section.append(note(t.updateTokenForScreenshots(name),'hint'));
      }
    }
  }
  if(state.feedbackNotice) section.append(el('p',{className:'hint',role:'status',text:state.feedbackNotice}));
  content.append(el('div',{className:'issue-confirmed'},[
    el('h2',{text:t.issueCreated}),
    button(t.copyIssueLink(issue.id),()=>copyLink(issue.url),'text'),
  ]),section);
}
function render() {
  unbindReader?.();
  const scroll = app.dataset.stage === state.stage ? app.querySelector('.content')?.scrollTop ?? 0 : 0;
  const stageIndex = state.stage === 'edit' ? 0 : ['configure','scope', 'analyzing'].includes(state.stage) ? 1 : ['review','handoff', 'submitting'].includes(state.stage) ? 2 : 3;
  const header = el('header', {}, [el('div',{className:'heading-row'},[
    el('div',{},[el('h1',{text:state.stage==='history'?t.historyTitle:state.stage==='choose-thread'?t.linkThread:state.stage==='thread-context'?t.threadFeedbackTitle:state.stage==='analysis-result'?t.analysisResultTitle:t.panelTitle}),
      ...(!['choose-thread','thread-context','analysis-result'].includes(state.stage)?[note(state.stage==='edit'?t.editSubtitle:state.stage==='history'?t.historySubtitle:state.stage==='published-report'?t.publishedReportSubtitle:state.stage==='published-screenshots'?t.addScreenshots:[t.stepWrite,t.stepAnalyze,t.stepReview,t.stepDone][stageIndex])]:[])]),
    el('div',{className:'feedback-nav'},[button(t.newFeedback,startNew,'text'),button(t.history,showHistory,'secondary')])])]);
  const content = el('section', { className: 'content' }); const footer = el('footer');
  if (state.error) content.append(el('p', { role: 'alert', className: 'error', text: state.error }));
  if(state.analysis?.viewError && displayingAnalysis()) content.append(el('div',{role:'alert',className:'error'},[
    el('span',{text:t.viewErrorSync(state.analysis.viewError)}),
    button(t.retryMarkRead,()=>{state.analysis.viewError='';},'text'),
  ]));
  if (state.feedbackNotice && ['edit','scope','analyzing','analysis-result','published-report','thread-context'].includes(state.stage)) {
    content.append(el('p',{role:'status',className:'hint',text:state.feedbackNotice}));
  }
  if(['edit','configure','review','handoff'].includes(state.stage)){
    footer.append(el('span',{'data-save-status':'',className:state.saveError?'error':'hint',text:draftNotice()}));
    if(state.saveErrorCode==='revision_conflict')footer.append(button(t.saveAsNewDraft,()=>saveDraft(true),'secondary',emptyDraft()));  }
  if (state.stage === 'history') {
    if(state.feedbackNotice)content.append(el('p',{role:'status',className:'hint',text:state.feedbackNotice}));
    content.append(feedbackHistory(state.items,{
      open:(id,unread)=>run(()=>openRecord(id,undefined,unread)),copyUrl:url=>run(()=>copyLink(url)),deleteId:state.draftToDelete?.id,busy:state.busy,
      requestDelete:({id,deleteRevision})=>{
        state.draftToDelete={id,revision:deleteRevision};
        render();app.querySelector('[data-cancel-draft-delete]')?.focus();
      },
      cancelDelete:()=>{
        const {id}=state.draftToDelete;
        state.draftToDelete=undefined;
        render();app.querySelector(`[data-feedback-id="${id}"] [data-delete-draft]`)?.focus();
      },
      confirmDelete:()=>run(async()=>{
        const {id,revision}=state.draftToDelete;
        // Invalidate any history refresh already in flight before adopting the deletion result.
        analysisEpoch++;clearTimeout(historyTimer);
        try{
          const value=await recordCall({op:'delete-draft',revision,confirmed:true},id);
          state.items=value.items;
          state.feedbackNotice=t.draftDeleted;
        }finally{
          state.draftToDelete=undefined;
          historyTimer=setTimeout(refreshHistory,2000);
        }
      }),
    }));
    footer.append(button(t.refreshHistory,showHistory),button(t.newFeedback,startNew,'primary'));
  } else if (state.stage === 'edit') {
    const linked = state.linkedThread;
    const threadControl = linked ? button(t.threadLabel(linked.title || t.untitled),()=>showThread(linked),'secondary thread-name') :
      button(t.linkThread,()=>browseThreads(),'secondary');
    const sessionActions=analysisSessionActions();
    if(sessionActions)content.append(sessionActions);
    content.append(...feedbackForm(state,{input,note,button,pictureCards,addFiles,invalidate,run,render,threadControl}));
    const save=button(t.saveDraft,flushDraft,'text',emptyDraft());
    save.dataset.saveDraft='';
    footer.append(save,button(t.submitDirectly,saveReview),button(linked?t.analyzeInThread:t.generateReport,configureAnalysis,'primary'));
    if(state.analysis?.state==='ready'&&matchesAnalysisContext(state.analysis))footer.append(button(t.viewThisAnalysis,async()=>{state.report.title=state.analysis.title;state.report.body=state.analysis.body;await saveReview();},'text'));  } else if (state.stage === 'choose-thread') {
    const { items, next }=state.threadPage;
    const entries=items.map(thread=>el('li',{},[
      button(thread.title || t.untitled,()=>showThread(thread)),
      note(t.dateTime(thread.lastActiveAt)),
    ]));
    const empty=el('p',{className:'hint',role:'status',text:t.noMatchingThreads,hidden:entries.length>0});
    if(entries.length) content.append(el('input',{type:'text',className:'thread-filter',placeholder:t.filterPlaceholder,'aria-label':t.filterLabel,onInput:event=>{
      const query=event.target.value.trim().toLocaleLowerCase();
      entries.forEach((entry,index)=>{entry.hidden=!(items[index].title||t.untitled).toLocaleLowerCase().includes(query);});
      empty.hidden=entries.some(entry=>!entry.hidden);
    }}));
    content.append(empty,el('ul',{className:'thread-picker'},entries));
    footer.append(button(t.backToFeedback,async()=>{state.stage='edit';},'text'));
    if(next)footer.append(button(t.earlierThreads,()=>browseThreads(next)));
  } else if (state.stage === 'thread-context') {
    const { thread, feedback, messages, before, next, summaryAvailable }=state.threadContext;
    const linked=state.linkedThread?.id===thread.id;
    const original=messages.filter(item=>item.kind==='owner').reverse();
    const findings=messages.filter(item=>item.kind==='analysis');
    const ownText=message=>el('li',{},[note(t.dateTime(message.timestamp)),
      message.fullText ? el('details',{className:'thread-original'},[
        el('summary',{text:message.excerpt+'…'}),el('p',{text:message.fullText}),
        ...(message.truncated?[note(t.originalTruncated)]:[]),
      ]) : el('p',{text:message.excerpt}),
    ]);
    content.append(el('h2',{className:'thread-title',text:thread.title || t.untitled}),
      feedback.length ? el('details',{className:'thread-history'},[
        el('summary',{text:t.pastFeedbackN(feedback.length)}),
        el('ul',{className:'thread-picker'},feedback.map(item=>el('li',{},[
          el('span',{text:item.title}),
          item.issueUrl ? button(t.copyIssueLink(item.issueId),()=>copyLink(item.issueUrl),'text') : note(t.notSubmitted),
        ]))),
      ]) : '',
      el('h3',{text:t.myMessages}),
      original.length ? el('ul',{className:'thread-picker thread-original'},original.slice(0,1).map(ownText)) : note(t.noOwnMessages));
    if(original.length>1)content.append(el('details',{className:'thread-original'},[el('summary',{text:t.moreMessagesN(original.length-1)}),
      el('ul',{className:'thread-picker'},original.slice(1).map(ownText)),
    ]));
    content.append(el('h3',{text:t.existingAnalysis}),
      findings.length ? el('ul',{className:'thread-picker'},findings.map(message=>el('li',{},[
        el('div',{className:'thread-reply'},[
          note(t.dateTime(message.timestamp)),
          button(t.useAsDraft,()=>selectThread(thread,message.id)),
        ]),
        el('p',{text:message.excerpt}),
      ]))) : note(summaryAvailable?t.canSummarize:t.noMemberReplies));
    if(next)content.append(button(t.earlierMessages,()=>showThread(thread,next)));
    if(summaryAvailable)footer.append(note(t.summaryDisclosure,'hint summary-disclosure'));
    footer.append(button(t.backToFeedback,async()=>{state.stage='edit';},'text'),button(t.chooseOtherThread,()=>browseThreads(),'text'),
      linked ? button(t.unlinkThread,()=>selectThread(undefined),'text') : button(t.linkThisThread,()=>selectThread(thread),summaryAvailable?'secondary':'primary'));
    if(summaryAvailable)footer.append(button(t.summarizeAndFill,()=>summarizeThread(thread,before),'primary'));
  } else if(state.stage==='configure') {
    const clients=state.linkedClients ?? state.clients;
    content.append(analysisSettings(state,{invalidate,note,clients}));
    if(!clients.length)content.append(note(state.linkedThread?t.noThreadMembers:t.noMembers,'notice'));
    content.append(el('p',{'data-context-notice':'',role:'status',className:'notice',text:t.contextChanged,hidden:!state.contextChanged}));
    footer.append(button(t.backToEdit,async()=>{await flushDraft();state.stage='edit';},'text'),button(t.skipAnalysis,saveReview),button(t.prepareMaterial,prepareAnalysis,'primary',!clients.some(client=>client.id===state.clientId)));
  } else if (['scope', 'analyzing'].includes(state.stage)) {
    const clients = state.linkedClients ?? state.clients;
    const client = clients.find(c=>c.id===(state.analysis?.clientId??state.clientId));
    const summary=state.analysis?.summary;
    const failed=['failed', 'cancelled', 'interrupted'].includes(state.analysis?.state);
    const preparedFor=state.analysis?.clientId ?? state.clientId;
    content.append(el('div', { className: 'notice', text: summary ? t.summarizingBy(client?.label ?? t.threadMember)
      : t.analysisDisclosure(client?.label ?? t.selectedMember, client?.model ?? '',
        state.report.kind === 'feat' ? t.draftKindFeat : t.draftKindBug, state.report.kind === 'feat' ? t.scopeFeat : t.scopeBug) }),
      note(t.reportOnly),
      el('details',{},[el('summary',{text:t.viewMaterial}),el('textarea', { className: 'material', value: state.material, readOnly: true, 'aria-label': t.materialLabel })]));
    const sessionActions=analysisSessionActions();
    if(sessionActions)content.append(sessionActions);
    // The member's explicit choice here is the consent to send. Nothing is
    // preselected, so opening, restoring or re-rendering can never send.
    if (state.stage === 'scope' && !summary && !failed && state.hash && clients.length) {
      content.append(el('fieldset',{className:'analysis-consent'},[
        el('legend',{text:t.analysisMemberChoiceTitle}),
        note(t.analysisMemberChoiceHint(client?.label ?? preparedFor),'hint'),
        ...clients.map(member=>el('label',{className:'check'},[
          el('input',{type:'radio',name:'analysis-member-confirm',value:member.id,disabled:state.busy,
            onChange:()=>run(()=>chooseAnalysisMember(member.id))}),
          el('span',{text:t.analysisMemberOption(member.label, member.model, member.id===preparedFor)}),
        ])),
      ]));
    }
    if (state.stage === 'analyzing') content.append(el('div',{className:'analysis-progress'},[
      el('div',{className:'analysis-progress-head'},[
        el('p',{role:'status','aria-live':'polite','data-analysis-progress':'',text:state.analysis?.progress ?? t.requestSent}),
        el('button',{type:'button',className:'analysis-stop','aria-label':t.stopWaiting,title:t.stopWaiting,disabled:state.busy,
          onClick:()=>run(stopAnalysis)},[el('span',{className:'analysis-stop-glyph','aria-hidden':'true'})]),
      ]),
      el('p',{'data-analysis-elapsed':'',className:'hint',text:t.autoShowReport})]));
    if (failed || state.error) content.append(el('div',{className:'analysis-fallback'},[
      ...(state.analysis?.error && state.analysis.error!==state.error ? [el('p',{role:'alert',className:'error',text:state.analysis.error})] : []),
      note(t.analysisFallbackNote,'notice'),
      el('div',{className:'analysis-fallback-actions'},[
        button(t.copyUncheckedSummary,copyFallbackSummary,'secondary'),
        button(t.exportUncheckedSummary,exportFallbackSummary,'text'),
      ]),
    ]));
    if (['blocked', 'preparing'].includes(state.analysis?.state)) content.append(note(state.analysis.error || t.clientNeedsAttention, 'notice'));
    if (state.stage === 'analyzing') {
      footer.append(button(t.analysisRunning, () => {}, 'primary', true));
    } else if(summary) footer.append(button(t.backToThread,()=>showThread(state.linkedThread),'text'),
      button(t.summarizeAgain,()=>summarizeThread(state.linkedThread),'primary'));
    else {
      footer.append(button(t.changeSettings,configureAnalysis,'text'),button(t.skipAnalysis, saveReview));
      if (failed || !state.hash) footer.append(button(t.prepareAgain, prepareAnalysis, 'primary'));
    }  } else if (['review', 'handoff', 'submitting'].includes(state.stage)) {
    content.className='content review-content';
    footer.className='review-footer';
    renderReview(content,footer);
  } else if (state.stage === 'analysis-result') {
    content.className='content review-content';
    content.append(el('h2',{text:state.analysis.title}),reportReader(state.analysis.body,el));
    const sessionActions=analysisSessionActions();
    if(sessionActions)content.append(sessionActions);
    footer.append(button(t.backToDraft,()=>openRecord(state.feedbackId),'primary'));  } else if (state.stage === 'published-report') {
    const { issue, report } = state.journal;
    content.className = 'content review-content published-report';
    content.append(el('div',{className:'issue-confirmed published-heading'},[
      el('h2',{text:report.title}),
      ...(issue?[button(t.copyIssueLink(issue.id),()=>copyLink(issue.url),'text')]:[]),
    ]));
    renderThreadSync(content);
    content.append(report.body.trim()?reportReader(report.body,el):note(t.noBody,'hint'));
    footer.append(button(t.backToHistory,showHistory,'text'));
    if (issue) footer.append(button(t.addScreenshots,async()=>{state.stage='published-screenshots';}));
  } else if (state.stage === 'submitted' || state.stage === 'published-screenshots') {
    if(state.stage==='submitted')renderThreadSync(content);
    renderPublishedScreenshots(content);
    if (state.stage === 'published-screenshots') footer.append(button(t.backToPublishedReport,async()=>{state.stage='published-report';}));
    else footer.append(button(t.continueFeedback, startNew,'text'), button(t.done, () => bridge('close')));
  }
  app.replaceChildren(header, content, footer);
  app.dataset.stage = state.stage; content.scrollTop = state.error?0:scroll;
  app.dataset.reviewDirty = String(state.routeDirty);
  app.dataset.reviewDelivery = String(state.reviewView!=='report');
  app.dataset.reviewImageView = String(state.reviewView==='images' && state.report.attachments.length>0);
  const reader=app.querySelector('[data-report-reader]');
  if(reader) unbindReader=bindReportReader(reader,state.reviewScroll,position=>{state.reviewScroll=position;});
  else unbindReader=undefined;
  markDisplayedAnalysis();
}
function displayingAnalysis() {
  const {analysis,journal}=state;
  return state.stage==='analysis-result' || state.stage==='review' && state.reviewView==='report' && state.preview &&
    !state.dirty && !state.saveError && journal?.id===state.feedbackId && journal.reviewReady &&
    state.report.title===analysis.title && state.report.body===analysis.body &&
    journal.report.title===analysis.title && journal.report.body===analysis.body;
}
function markDisplayedAnalysis() {
  const analysis=state.analysis;
  if(closing || document.hidden || state.busy || analysis?.state!=='ready' || analysis.viewed || analysis.viewRequest || analysis.viewError || !displayingAnalysis())return;
  analysis.viewRequest=recordCall({op:'view-analysis',runId:analysis.id})
    .then(()=>{analysis.viewed=true;},error=>{
      analysis.viewError=error.message||t.retry;
      if(state.analysis===analysis)render();
    })
    .finally(()=>{delete analysis.viewRequest;});
}
document.addEventListener('visibilitychange',markDisplayedAnalysis);
render();
app.addEventListener('paste', event => {
  if(state.stage!=='edit'||state.busy||locked())return;
  const items=Array.from(event.clipboardData?.items??[]).filter(item=>item.type.startsWith('image/')).map(item=>item.getAsFile()).filter(Boolean);
  const files=items.length ? items : Array.from(event.clipboardData?.files??[]).filter(file=>file.type.startsWith('image/'));
  if(!files.length)return;
  event.preventDefault();
  return run(()=>addFiles(files));
});
beforeClose(async()=>{
  await pendingAction;
  closing=true;
  await run(async()=>{
    try { await flushDraft(); await state.analysis?.viewRequest; void bridge('close'); }
    catch(error) { await bridge('close.cancel'); throw error; }
  });
  closing=false;
}).catch(error=>{state.error=t.closeGuardUnavailable(error.message);render();});run(async()=>{
  const initial=await call({op:'bootstrap',resume:true});state.targets=initial.targets;state.clients=initial.clients??[];state.items=initial.items??[];
  state.clientId=state.clients[0]?.id??'';state.targetId=state.targets[0]?.id??'';
  const selectedUnread=state.items.some(item=>item.unread && item.id===initial.journal?.id);
  if(!selectedUnread && state.items.some(item=>item.unread)) await showHistory();
  else if(initial.journal)await openRecord(initial.journal.id,initial,selectedUnread);
  const intent=await claimIntent('issueReport').catch(()=>null);
  if(intent) applyDiagnosticPrefill(intent);
});
