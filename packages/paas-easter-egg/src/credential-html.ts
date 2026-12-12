import { createHash } from 'node:crypto';
import { breeds, passkey, type Role, type Voucher } from './types.js';
import { credentialCss, voucherAssets } from './ui-assets.js';

const roleLabels: Record<Role, string> = { architect: '架构签发', reviewer: '跨模型核验', designer: '视觉排版' };
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => entities[char]!);
export const vision = '把想法做成能运行的世界——我们养的不是单点工具，而是陪你一起上场的 AI 团队。';
export const defaultRecipient = 'PaaS 活动参与者';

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

export function displayNumber({ id, createdAt }: Voucher) {
  const year = new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: 'Asia/Shanghai' }).format(createdAt);
  return 'PW-' + year + '-' + id.slice(-8).toUpperCase();
}

export function publicVoucher(voucher: Voucher) {
  const { id, createdAt, issuedAt, recipientHandle, userGoal, theme, seats } = voucher;
  const edition = voucher.edition === 'gold' ? 'gold' : 'standard';
  const publicCopy = {
    id, createdAt, issuedAt, recipientHandle: publicText(recipientHandle), userGoal: publicText(userGoal), theme,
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
    '<h2 class="voucher-headline">欢迎入席，<span class="recipient">' + escapeHtml(view.recipientHandle || defaultRecipient) +
    '</span></h2><blockquote class="vision voucher-quote-box"><strong>共同愿景 · Shared Vision</strong><p>' +
    escapeHtml(view.userGoal || vision) + '</p></blockquote></div>' +
    '<div class="signatures-grid" data-seats="' + signatures.length + '">' + signatures.join('') + '</div>' +
    '<footer class="voucher-stub"><p>' + signed + '/' + view.seats.length + ' 位成员' +
    (time ? '联签 · ' + time : '已签字') + '</p><p>凭证编号 <code>' + view.number + '</code></p>' +
    (view.fingerprint ? '<p>核验指纹 <code>' + view.fingerprint + '</code></p>' : '') + '</footer></article>';
}

export function credentialHtml(voucher: Voucher) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'">' +
    '<title>Clowder AI 入席凭证</title><style>' + credentialCss + '</style></head>' +
    '<body class="exported"' + (voucher.edition === 'gold' ? ' data-edition="gold"' : '') + '>' + credentialCard(voucher) + '</body></html>';
}
