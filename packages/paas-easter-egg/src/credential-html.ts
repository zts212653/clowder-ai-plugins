import { createHash } from 'node:crypto';
import { CampaignError, breeds, passkey, type Role, type Voucher } from './types.js';
import { credentialCss, voucherAssets } from './ui-assets.js';

const roleLabels: Record<Role, string> = { architect: '架构签发', reviewer: '跨模型核验', designer: '视觉排版' };
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => entities[char]!);
export const vision = '把想法做成能运行的世界——我们养的不是单点工具，而是陪你一起上场的 AI 团队。';
export const unsignedRecipient = '待署名（请填写你的名字）';
export const missingRecipientMessage = '导出凭证前请先填写您的名字。';
const legacyDefaultRecipient = 'PaaS 活动' + '参与者';
// Format/control characters that render as nothing must never become a name.
const invisible = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb]/g;
export const stripInvisible = (text: string) => text.replace(invisible, '');

export function publicText(text: string, nicknames: readonly string[] = []) {
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  // Free text is public-facing. Drop entire fields containing recognizable credentials or internal locators.
  const normalized = cleaned.normalize('NFKC');
  const credentials = /\bBEGIN (?:[A-Z0-9]+ )*PRIVATE KEY\b|\b(?:sk-|ghp_|github_pat_|AIza|AKIA)[\w-]{8,}|\bBearer\s+\S+|\b(?:api[ _-]?key|access[ _-]?token|private[ _-]?key|client[ _-]?secret|password|token|secret)\s*[:=]\s*\S+|(?:密钥|令牌|密码)\s*[:=]\s*\S+/i;
  const locators = /\bfile:\/\/|(?<![\w])[a-z]:[\\/]|\b(?:ssh|smb):\/\/|\\\\|\/(?:Users|home)\/|[\w.-]+@[\w.-]+:[\w~\/]|\b[\w.-]+\.(?:internal|local|lan|corp)(?=[:/]|[\s)\]]|$)/i;
  if (credentials.test(normalized) || locators.test(normalized)) return '〔内容已隐藏〕';
  const excluded = [
    '/' + 'clowder' + '-party', '#' + '猫群' + '集结',
    'AI 工程实践' + '精华合集', '官方限定' + '纪念徽章',
    'PaaS 限定' + '猫猫周边加码池', '团队活跃' + '彩蛋',
    '圣' + '域',
    'Alpha 验收' + '通道', 'Soft' + ' Soul',
  ];
  if (excluded.some(word => normalized.toLowerCase().includes(word.toLowerCase()))) return '〔内容已隐藏〕';
  return [...nicknames, '宪' + '宪', '砚' + '砚', '烁' + '烁'].filter(name => name.trim().length >= 2 && !['布偶猫', '缅因猫', '暹罗猫', 'CodeAgent'].includes(name))
    .reduce((value, name) => value.replaceAll(name, '成员'), cleaned);
}

/**
 * A formal export name is only a real, visible, human-saved text. Placeholder
 * copy, privacy-hidden text and invisible-only strings are never identities.
 */
export function validRecipient(value: unknown, nicknames: readonly string[] = []) {
  if (typeof value !== 'string') return '';
  // Strip pure invisibles first so they cannot split a legacy default or
  // credential into text that slips past the public filter.
  const cleaned = publicText(stripInvisible(value), nicknames).trim();
  const masked = ['成员', '已隐藏', '***'];
  if (!cleaned || /^[\p{M}\s]+$/u.test(cleaned) || cleaned === legacyDefaultRecipient ||
    masked.includes(cleaned) || cleaned.includes('待署名') || cleaned.includes('内容已隐藏') ||
    cleaned.includes('请输入你的名字') || cleaned.includes('请填写你的名字')) return '';
  return cleaned;
}

export function displayNumber({ id, createdAt }: Voucher) {
  const year = new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Asia/Shanghai' }).format(createdAt);
  return 'PW-' + year + '-' + id.slice(-8).toUpperCase();
}

export function publicVoucher(voucher: Voucher) {
  const { id, createdAt, issuedAt, recipientHandle, userGoal, theme, seats } = voucher;
  const edition = voucher.edition === 'gold' ? 'gold' : 'standard';
  const publicCopy = {
    id, createdAt, issuedAt, recipientHandle: validRecipient(recipientHandle), userGoal: publicText(userGoal), theme,
    ...(edition === 'gold' ? { edition } : {}),
    seats: seats.map(({ role, breed, blessing }) => ({ role, breed, label: roleLabels[role], blessing: blessing === undefined ? undefined : publicText(blessing) })),
  };
  const fingerprint = issuedAt === undefined ? undefined : createHash('sha256')
    .update(JSON.stringify(publicCopy)).digest('hex').slice(0, 12).toUpperCase();
  return { ...publicCopy, edition, number: displayNumber(voucher), fingerprint };
}

const breedArtwork = { [breeds[0]]: 'ragdoll', [breeds[1]]: 'maine', [breeds[2]]: 'siamese' } as const;
const roleArtwork = { architect: 'ragdoll', reviewer: 'maine', designer: 'siamese' } as const;

export function credentialCard(voucher: Voucher) {
  const view = publicVoucher(voucher);
  const signatures = view.seats.map(seat => {
    const artwork = seat.breed ? breedArtwork[seat.breed] : roleArtwork[seat.role];
    const signed = seat.blessing !== undefined;
    return '<div class="signature sig-cell sig-' + artwork + '"><div class="sig-top">' +
      '<img src="' + voucherAssets[artwork] + '" alt="" width="40" height="40"><div>' +
      '<strong class="sig-breed">' + escapeHtml(seat.breed ?? seat.label) + '</strong>' +
      (seat.breed ? '<div class="sig-role">' + seat.label + '</div>' : '') + '</div></div>' +
      (signed ? '<p>' + escapeHtml(seat.blessing!) + '</p>' : '') +
      '<span class="sig-stamp">' + (signed ? '已签 · SIGNED' : '待签 · PENDING') + '</span></div>';
  });
  const signed = view.seats.filter(seat => seat.blessing !== undefined).length;
  const complete = signed === view.seats.length;
  const status = complete
    ? (view.seats.length === 1 ? ' 位成员签发' : ' 位成员联签')
    : ' 位成员已签';
  const time = view.issuedAt === undefined ? '' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(view.issuedAt);
  const goldAttr = view.edition === 'gold' ? ' data-edition="gold"' : '';
  const goldBadge = view.edition === 'gold' ? '<span class="edition-badge">✦ 鎏金限定</span>' : '';
  return '<article class="voucher voucher-card" data-theme="' + view.theme + '"' + goldAttr + '>' +
    '<header class="voucher-head"><div class="voucher-brand"><img src="' + voucherAssets.logo +
    '" alt="" width="24" height="24"><span>Clowder AI · PaaS 专场入席凭证</span>' + goldBadge + '</div>' +
    '<span class="voucher-serial">NO. ' + view.number.replace(/^PW-/, 'CLW-') + '</span></header>' +
    '<div class="voucher-main"><p class="voucher-kicker">PASSKEY · ' + passkey + '</p>' +
    '<h2 class="voucher-headline">欢迎入席，<span class="recipient">' + escapeHtml(view.recipientHandle || unsignedRecipient) +
    '</span></h2><blockquote class="vision voucher-quote-box"><strong>共同愿景 · Shared Vision</strong><p>' +
    escapeHtml(view.userGoal || vision) + '</p></blockquote></div>' +
    '<div class="signatures-grid" data-seats="' + signatures.length + '">' + signatures.join('') + '</div>' +
    '<footer class="voucher-stub"><p>' + signed + '/' + view.seats.length + status +
    (time ? ' · ' + time : '') + '</p><p>凭证编号 <code>' + view.number + '</code></p>' +
    (view.fingerprint ? '<p>核验指纹 <code>' + view.fingerprint + '</code></p>' : '') + '</footer></article>';
}

export const unnamedPreviewNotice =
  '当前为未署名预览版 · 如需下载带个人署名的正式 HTML 凭证，请前往右侧「PaaS 彩蛋」工作台填写名字。';

// Pure HTML/CSS: the preview page never carries a script, and the notice needs no
// interaction. Warm neutral paper keeps it readable on the white and gold editions.
const unnamedPreviewCss = '.unnamed-preview{box-sizing:border-box;max-inline-size:680px;margin:0 auto 12px;' +
  'padding:9px 12px;border:1px solid #e5d5bc;border-radius:10px;background:#fffaf2;color:#6b4e24;' +
  'font-size:12px;line-height:1.6;overflow-wrap:anywhere}';

/**
 * One self-contained credential page for both preview and export. Preview always
 * renders; only a formal download requires a real recipient name. The unsigned
 * preview keeps a calm notice on top instead of failing with bare JSON.
 */
export function credentialHtml(voucher: Voucher, options: { download?: boolean } = {}) {
  const recipient = validRecipient(voucher.recipientHandle);
  // Never export a credential with a fabricated, empty or placeholder name.
  if (!recipient && options.download) throw new CampaignError(400, missingRecipientMessage);
  const notice = recipient ? '' : '<div class="unnamed-preview" data-unnamed-preview="true">' +
    escapeHtml(unnamedPreviewNotice) + '</div>';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'">' +
    '<title>Clowder AI 入席凭证 · ' + escapeHtml(recipient || '未署名预览') + '</title><style>' +
    credentialCss + unnamedPreviewCss + '</style></head>' +
    '<body class="exported"' + (voucher.edition === 'gold' ? ' data-edition="gold"' : '') + '>' +
    notice + credentialCard(voucher) + '</body></html>';
}

/**
 * A credential read that cannot complete still answers with an intentional page:
 * an owner, a browser and a screen reader all get a readable state, never bare JSON.
 */
export function credentialErrorHtml(status: number, message: string) {
  const title = status === 404 ? '凭证未找到' : '凭证暂不可用';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'">' +
    '<title>Clowder AI 入席凭证 · ' + escapeHtml(title) + '</title><style>' + credentialCss + unissuedCss + '</style></head>' +
    '<body class="exported unissued"><main class="unissued-card" data-credential-error="' + status + '">' +
    '<p class="unissued-stamp">' + status + ' · ' + escapeHtml(title) + '</p>' +
    '<h1>' + escapeHtml(message) + '</h1>' +
    '<p class="unissued-retry">请回到右侧「PaaS 彩蛋」工作台重新打开凭证。</p>' +
    '</main></body></html>';
}

const unissuedCss = '.unissued-card{box-sizing:border-box;max-inline-size:680px;margin:0 auto;padding:clamp(16px,4vw,32px);' +
  'border:1px solid #e5dfdc;border-radius:16px;background:#fff;color:#242221;box-shadow:0 8px 28px #56352013;' +
  'overflow-wrap:anywhere}.unissued-stamp{display:inline-block;margin:0 0 12px;padding:4px 10px;border-radius:999px;' +
  'background:#994d3514;color:#994d35;font-size:.72rem;font-weight:600;letter-spacing:.04em}.unissued-card h1{margin:0 0 12px;' +
  'font:500 clamp(1.3rem,4.5vw,2rem)/1.25 Georgia,"Noto Serif CJK SC","Songti SC",serif}.unissued-card>p{margin:0 0 10px;line-height:1.6}' +
  '.unissued-retry{color:#625e5d}.unissued-facts{display:grid;gap:8px;margin:16px 0;padding:12px;border:1px solid #e5dfdc;' +
  'border-radius:9px;background:#f9f7f6}.unissued-facts div{display:flex;gap:10px;justify-content:space-between;flex-wrap:wrap}' +
  '.unissued-facts dt{color:#625e5d;font-size:.78rem}.unissued-facts dd{margin:0;font-size:.82rem}' +
  '.unissued-notice{padding:10px 12px;border-inline-start:3px solid #994d35;background:#f9f7f6;font-size:.82rem}' +
  '.unissued-history{margin-block-start:20px;padding-block-start:14px;border-block-start:1px dashed #e5dfdc}' +
  '.unissued-history h2{margin:0 0 6px;font-size:.95rem}.unissued-history p,.unissued-history li{font-size:.8rem;line-height:1.6}' +
  '.unissued-history code{font-family:Consolas,"SFMono-Regular",Menlo,monospace}';

export function unissuedHtml(
  voucher: Voucher, unsigned: { reason: string; retry: string }, issued: readonly Voucher[] = [],
) {
  const format = (time: number) => new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(time);
  const pending = voucher.seats.filter(seat => seat.blessing === undefined).length;
  const history = issued.map(item => '<li><code>' + displayNumber(item) + '</code> · 签发于 ' +
    format(item.issuedAt!) + ' · 归属：本用户本会话</li>').join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'">' +
    '<title>Clowder AI 入席凭证 · 未签发</title><style>' + credentialCss + unissuedCss + '</style></head>' +
    '<body class="exported unissued"><main class="unissued-card" data-unissued="true">' +
    '<p class="unissued-stamp">未签发 · NOT ISSUED</p><h1>这张凭证还没有完成签发</h1>' +
    '<p class="unissued-reason">' + escapeHtml(unsigned.reason) + '</p>' +
    '<p class="unissued-retry">' + escapeHtml(unsigned.retry) + '</p>' +
    '<dl class="unissued-facts"><div><dt>凭证编号</dt><dd><code>' + displayNumber(voucher) + '</code></dd></div>' +
    '<div><dt>签发开始</dt><dd>' + format(voucher.createdAt) + '</dd></div>' +
    '<div><dt>待联签</dt><dd>' + pending + ' 位成员</dd></div></dl>' +
    '<p class="unissued-notice">当前不是有效凭证：无法核验，也不能下载已签发 HTML。本页仅说明未签发状态。</p>' +
    (history ? '<section class="unissued-history"><h2>本会话此前已签发的凭证</h2>' +
      '<p>以下记录属于本用户本会话的历史签发，不是本次新签发：</p><ul>' + history + '</ul></section>' : '') +
    '</main></body></html>';
}
