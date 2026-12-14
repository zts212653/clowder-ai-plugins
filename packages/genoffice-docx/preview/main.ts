import './styles.css';
import { startPreviewBridge } from './bridge';
import { checkPreviewSignature, previewRenderError, PreviewRenderError } from '../src/preview-errors';
import { previewFormatFor, type PreviewTheme } from '../src/preview-protocol';

const YAHEI_PATTERN = /^["']?(?:Microsoft YaHei|微软雅黑)["']?$/i;

function sanitizeFontList(value: string): string {
  return value
    .split(',')
    .map((font) => font.trim())
    .filter((font) => font.length > 0 && !YAHEI_PATTERN.test(font))
    .join(', ');
}

function applyPreviewTheme(theme: PreviewTheme): void {
  const root = document.documentElement;
  root.dataset.theme = theme.mode;
  root.style.colorScheme = theme.mode;
  const pick = (...names: string[]) => {
    for (const name of names) {
      const val = theme.tokens[name];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    return '';
  };
  const mapping: Record<string, string> = {
    '--preview-bg': pick('--bg-page'),
    '--preview-chrome': pick('--bg-nav', '--bg-group'),
    '--preview-surface': pick('--bg-group', '--bg-raised'),
    '--preview-field': pick('--bg-field'),
    '--preview-hover': pick('--bg-hover'),
    '--preview-border': pick('--line'),
    '--preview-border-strong': pick('--line-strong', '--line'),
    '--preview-text': pick('--fg-strong', '--fg'),
    '--preview-muted': pick('--fg-muted'),
    '--preview-accent': pick('--accent-fg', '--accent'),
    '--preview-accent-soft': pick('--accent-soft'),
    '--preview-error': pick('--danger'),
    '--preview-shadow': pick('--shadow-raised'),
    '--preview-font': sanitizeFontList(pick('--font-text')),
  };
  for (const [cssVar, value] of Object.entries(mapping)) {
    if (value) root.style.setProperty(cssVar, value);
  }
}

const root = document.getElementById('root');
if (!root) throw new Error('preview root missing');

/** A failed dynamic chunk means the preview component is unavailable, not that
 *  the user's document is damaged. Keep the distinction for the Host. */
async function loadSurface<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    throw new PreviewRenderError('preview_component_unavailable', { cause: error });
  }
}

const shell = document.createElement('div');
shell.className = 'preview-shell';
shell.innerHTML =
  '<div class="preview-status" role="status" aria-live="polite">正在接收文件…</div><div class="preview-stage"></div>';
root.append(shell);
const statusNode = shell.querySelector<HTMLElement>('.preview-status')!;
const stage = shell.querySelector<HTMLElement>('.preview-stage')!;

const setStatus = (text: string, tone: 'info' | 'error' = 'info', ready = true) => {
  statusNode.textContent = text;
  statusNode.dataset.tone = tone;
  document.documentElement.dataset.previewState = tone === 'error' ? 'error' : ready ? 'ready' : 'loading';
  if (tone !== 'error') delete document.documentElement.dataset.previewError;
};

const showError = (error: unknown) => {
  const failure = previewRenderError(error);
  setStatus(failure.message, 'error');
  document.documentElement.dataset.previewError = failure.code;
};

startPreviewBridge({
  onTheme: applyPreviewTheme,
  onSnapshot: (snapshot) => {
    const format = previewFormatFor(snapshot.mediaType);
    document.documentElement.dataset.previewFileName = snapshot.fileName;
    if (!format) {
      showError(new PreviewRenderError('preview_format_unsupported'));
      return;
    }
    setStatus(`正在渲染 ${snapshot.fileName}`, 'info', false);
    void (async () => {
      checkPreviewSignature(format, new Uint8Array(snapshot.bytes));
      if (format === 'pdf') {
        const workerUrl = new URL('./pdf.worker.js', window.location.href).href;
        const [{ mountPdfPreview }, worker] = await Promise.all([
          loadSurface(() => import('./pdf')),
          loadSurface(() => import(/* @vite-ignore */ workerUrl)),
        ]);
        await mountPdfPreview(stage, snapshot.bytes, (error) => {
          if (error) showError(error);
          else setStatus(snapshot.fileName);
        }, worker);
      } else if (format === 'pptx') {
        const { mountPptxPreview } = await loadSurface(() => import('./pptx'));
        await mountPptxPreview(stage, snapshot.bytes, (error) => {
          if (error) showError(error);
          else setStatus(snapshot.fileName);
        });
      } else if (format === 'xlsx') {
        const { mountXlsxPreview } = await loadSurface(() => import('./xlsx'));
        await mountXlsxPreview(stage, snapshot.bytes);
        setStatus(snapshot.fileName);
      } else {
        const { mountDocxPreview } = await loadSurface(() => import('./docx'));
        await mountDocxPreview(stage, snapshot.bytes);
        setStatus(snapshot.fileName);
      }
    })().catch(showError);
  },
  onError: () => showError(new PreviewRenderError('preview_failed')),
});
