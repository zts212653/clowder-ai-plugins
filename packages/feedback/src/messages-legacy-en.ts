/**
 * Stored status fields the panel shows: the journal's `safeError`, the analysis `error` and `progress`, and the
 * history item's `linkedThreadLabel`. Records keep the Chinese an earlier release wrote, so its English stays here
 * after the text leaves the source. Current source text belongs in src/messages-en.ts.
 */
export const storedFields = ['safeError', 'error', 'progress', 'linkedThreadLabel'] as const;

export interface LegacyMessage {
  english: string;
  field: typeof storedFields[number];
  /** First released version that stored the text, and the source commit of that release. */
  firstRelease: string;
  commit: string;
  path: string;
}

export const legacyEnglish: ReadonlyMap<string, LegacyMessage> = new Map<string, LegacyMessage>([
  // `submit` stored it when an attachment upload failed, through 0.1.0-alpha.3; 0.1.0 stopped uploading before creation.
  ['附件上传未完成，Issue 尚未开始创建。已取得的回执已保留；不会自动重传。', {
    english: 'The attachment upload didn’t finish, so the Issue wasn’t created. The receipts received so far are kept, and nothing is uploaded again automatically.',
    field: 'safeError', firstRelease: '0.1.0-alpha.2', commit: '381f734b4593ca39f0e5b2c78b1ea8ec5fc595ac', path: 'packages/feedback/src/service.ts',
  }],
  ['暂时无法读取分析对话；草稿已保留，可直接反馈或重新检查。', {
    english: 'The analysis conversation can’t be read right now. Your draft is kept; submit directly or check again.',
    field: 'error', firstRelease: '0.1.0-alpha.1', commit: '56b3ef35b2a871b1f66d1ff6b0d61622b9bc1a65', path: 'packages/feedback/src/analysis.ts',
  }],
  ['分析完成，报告已整理', {
    english: 'Analysis complete. The report is ready.',
    field: 'progress', firstRelease: '0.1.0-alpha.1', commit: '56b3ef35b2a871b1f66d1ff6b0d61622b9bc1a65', path: 'packages/feedback/src/analysis.ts',
  }],
  ['无法恢复分析订阅；草稿已保留，可直接反馈或打开原对话查看。', {
    english: 'The analysis subscription couldn’t be restored. Your draft is kept; submit directly or open the original conversation.',
    field: 'error', firstRelease: '0.1.0-alpha.1', commit: '56b3ef35b2a871b1f66d1ff6b0d61622b9bc1a65', path: 'packages/feedback/src/analysis.ts',
  }],
]);
