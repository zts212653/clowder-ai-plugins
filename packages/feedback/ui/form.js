import { el } from './bridge.js';
import { t } from './i18n.js';

export function feedbackForm(state, {input,note,pictureCards,addFiles,invalidate,run,render,threadControl}) {
  const kind=state.report.kind ?? 'bug';
  const types=el('fieldset',{className:'feedback-types'},[el('legend',{text:t.feedbackType}),...[
    ['bug',t.kindBug],['feat',t.kindFeat]
  ].map(([value,label])=>el('label',{},[el('input',{type:'radio',name:'feedback-kind',value,checked:kind===value,disabled:state.busy,
    onChange:()=>{state.report.kind=value;state.report.title=`${value}: ${state.report.title.replace(/^(?:bug|feat):\s*/i,'')}`;invalidate();render();}}),el('span',{text:label})]))]);
  return [types,input(t.description,'body',true),el('div',{className:'attachments'},[
    el('div',{className:'attachment-tools'},[
      el('label',{className:'secondary add-picture',text:t.addImageButton},[el('input',{'aria-label':t.addImage,type:'file',accept:'image/png,image/jpeg,image/webp',multiple:true,disabled:state.busy,onChange:event=>run(()=>addFiles(event.target.files))})]),
      threadControl,
      note(t.pasteHint)]),pictureCards(),note(t.privacyHint)])];
}

export function analysisSettings(state, {invalidate,note,clients}) {
  const updateContext=(field,value)=>{
    if(state[field]===value)return;
    state[field]=value;
    if(state.analysis){state.analysis=undefined;state.material=undefined;state.hash=undefined;state.contextChanged=true;}
    invalidate();
  };
  const member=el('select',{id:'analysis-member','aria-label':t.analysisMember,disabled:state.busy,onChange:event=>updateContext('clientId',event.target.value)},
    clients.map(value=>el('option',{value:value.id,text:`${value.label} · ${value.model}`})));
  member.value=state.clientId;
  return el('div',{className:'analysis-settings'},[
    el('h2',{text:t.whoAnalyzes}),note(state.linkedThread
      ? t.continueInThread(state.linkedThread.title || t.untitled)
      : t.chooseMemberHint),
    el('label',{className:'field'},[el('span',{className:'label',text:t.analysisMember}),member,
      el('span',{className:'hint',text:t.analysisMemberHint})]),
    ...(!state.linkedThread?[el('label',{className:'field'},[el('span',{className:'label',text:t.projectDirOptional}),
      el('input',{'aria-label':t.projectDir,type:'text',value:state.projectRef,maxLength:4096,placeholder:t.projectDirPlaceholder,disabled:state.busy,onInput:event=>updateContext('projectRef',event.target.value)})])]:[])]);
}
