import { el } from './bridge.js';
import { t } from './i18n.js';

export function feedbackHistory(items,{open,copyUrl,deleteId,requestDelete,cancelDelete,confirmDelete,busy}) {
  if(!items.length) return el('div',{className:'history-empty'},[el('h2',{text:t.historyEmpty}),el('p',{text:t.historyEmptyHint})]);
  return el('div',{className:'history-list'},items.map(item=>el('article',{className:'history-item','data-feedback-id':item.id},[
    el('div',{className:'history-heading'},[el('h2',{text:item.title}),el('span',{className:`status status-${item.status}`,text:item.screenshotsPending==='verify'?t.verifyScreenshots:item.status==='ready'&&item.analyzed?t.analyzedReady:t.status[item.status]??t.statusOther})]),
    el('p',{className:'hint',text:`${item.kind==='feat'?t.kindFeat:t.kindBug} · ${item.updatedAt?t.dateTime(item.updatedAt):t.legacyRecord}`}),
    ...(item.linkedThreadLabel?[el('p',{className:'hint thread-title',text:t.threadLabel(item.linkedThreadLabel)})]:[]),
    deleteId===item.id && item.deleteRevision!==undefined
      ? el('div',{className:'history-actions history-delete-confirm',role:'group','aria-label':t.confirmDeleteLabel},[
        el('span',{text:t.deleteDraftQuestion}),
        el('button',{type:'button',className:'secondary',text:t.cancel,disabled:busy,'data-cancel-draft-delete':'',onClick:cancelDelete}),
        el('button',{type:'button',className:'secondary history-delete-confirm-button',text:t.confirmDelete,disabled:busy,onClick:confirmDelete}),
      ])
      : el('div',{className:'history-actions'},[
        el('button',{type:'button',className:'secondary',text:item.unread?t.viewAnalysisResult:item.status==='published'?t.viewFeedback:item.status==='draft'?t.continueEditing:item.status==='ready'||item.status==='manual'?t.continueSubmitting:item.status==='unknown'?t.checkResult:t.viewProgress,disabled:busy,onClick:()=>open(item.id,item.unread)}),
        ...(item.issueUrl?[el('button',{type:'button',className:'text',disabled:busy,text:item.issueId?t.copyIssueLink(item.issueId):t.copyIssueLinkPlain,onClick:()=>copyUrl(item.issueUrl)})]:[]),
        ...(item.linkedThreadLabel&&item.threadUrl?[el('button',{type:'button',className:'text',disabled:busy,text:t.copyThreadLink,onClick:()=>copyUrl(item.threadUrl)})]:[]),
        ...(item.deleteRevision!==undefined?[el('button',{type:'button',className:'text history-delete',text:t.deleteDraft,disabled:busy,'data-delete-draft':'',onClick:()=>requestDelete(item)})]:[]),
      ]),
  ])));
}
