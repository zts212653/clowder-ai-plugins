import { beforeClose, bridge, call } from './bridge.js';
import { reportPreview } from './report.js';
import { createPanel } from './panel.js';

const panel = createPanel({
  document, window, call, bridge, reportPreview, crypto,
});

beforeClose(async () => {
  try {
    if (panel.state.dirty) await panel.save();
    await bridge('close');
  } catch {
    await bridge('close.cancel');
    throw new Error('草稿尚未保存，未关闭面板');
  }
});

void panel.boot();
