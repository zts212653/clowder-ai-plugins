// Rebuild the packaged offline subset from the same export served by GET /api/ui/shell-copy.
// node scripts/sync-shell-copy.mjs <host-export.json> [--check]
import { readFileSync, writeFileSync } from 'node:fs';

const target = new URL('../ios/CatCafeKit/Sources/CatCafeKit/Resources/todo-shell-copy-fallback.json', import.meta.url);
const [source, mode] = process.argv.slice(2);
if (!source || (mode && mode !== '--check')) throw new Error('Expected <host-export.json> [--check]');
const { v, version, entries } = JSON.parse(readFileSync(source, 'utf8'));
if (v !== 1 || !version || !entries) throw new Error('Unsupported shell-copy export');

const namespaces = new Set([
  'approvalEffectCopy', 'approvalHistoryCopy', 'approvalMemberCopy', 'approvalResultLineCopy',
  'chatApprovalReceiptCopy', 'chatComposerCopy', 'clipboardCopy', 'composerContextCopy', 'composerRoutingCopy',
  'conversationViewCopy', 'decisionResultCopy', 'domainApprovalCopy', 'effortCopy', 'handledHistoryCopy',
  'headerCountsCopy', 'homeConstellationCopy', 'humanDispositionCopy', 'mailboxEntryCopy',
  'mailboxRuntimeCopy', 'mailboxV2Copy', 'mailboxV2RoundCopy', 'messageActionsCopy', 'messageReadingCopy',
  'newConversationCopy', 'originalApprovalCopy', 'processTalkCopy', 'proposalCardCopy', 'proposalResultCopy',
  'replyBodyCopy', 'replyLayersCopy', 'scheduleApprovalCopy', 'threadActionsCopy', 'threadProposalCopy',
  'workConversationCopy', 'worksPanelCopy', 'workspaceToolsCopy',
]);
const individualKeys = new Set([
  'memorySearchWords.close', 'trajectoryCopy.error', 'trajectoryCopy.hidden',
  'trajectoryCopy.running', 'trajectoryCopy.tool',
]);
const selected = Object.entries(entries).filter(([key]) => namespaces.has(key.split('.')[0]) || individualKeys.has(key));
const included = new Set(selected.map(([key]) => key.split('.')[0]));
for (const name of namespaces) if (!included.has(name)) throw new Error('Missing namespace ' + name);
for (const key of individualKeys) if (!entries[key]) throw new Error('Missing key ' + key);
const snapshot = JSON.stringify({ v, version, entries: Object.fromEntries(selected) }, null, 2) + '\n';
if (mode === '--check') {
  if (readFileSync(target, 'utf8') !== snapshot) throw new Error('Rebuild the mobile shell-copy subset');
} else {
  writeFileSync(target, snapshot);
}
console.log(version, selected.length, 'mobile keys');
