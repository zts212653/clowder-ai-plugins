import { createHash } from 'node:crypto';
import { organizer, type Role, type Voucher } from './types.js';

const roleLabels: Record<Role, string> = { architect: '架构签发', reviewer: '跨模型核验', designer: '视觉排版' };
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => entities[char]!);
export const vision = '让工程判断、模型协作与真实交付在同一个工作空间发生。';
export const defaultRecipient = 'PaaS 活动参与者';

export function publicText(text: string, nicknames: readonly string[] = []) {
  const cleaned = text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  // Free text is public-facing. Drop entire fields containing recognizable credentials or internal locators.
  const normalized = cleaned.normalize('NFKC');
  if (/(?:\b(?:https?|ssh|file|git|smb):|(?:^|[\s([{])(?:[a-z]:[\\/]|\\\\|\/(?:[\w.-]+\/|Users\b|home\b|mnt\b|tmp\b|var\b|etc\b))|[a-z0-9._-]+@[a-z0-9._-]+:|\b(?:[\w-]+\.)+(?:internal|local|lan|corp|com|net|org|cn|io|dev|test)\b|(?:[\w-]+\/){1,2}[\w.-]+\.git\b|\b(?:api[ _-]?key|access[ _-]?token|private[ _-]?key|client[ _-]?secret|password|token|secret)\b\s*[:=：]|\bBearer\s+\S+|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA)[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[\w-]+\.[\w-]+\.[\w-]+|\b(?:[a-f0-9]{32,}|[a-z0-9+/_=-]{40,})\b|(?:密钥|令牌|密码)\s*[:=：])/i.test(normalized)) return '〔内容已隐藏〕';
  const excluded = [
    '/' + 'clowder' + '-party', '#' + '猫群' + '集结',
    'AI 工程实践' + '精华合集', '官方限定' + '纪念徽章',
    'PaaS 限定' + '猫猫周边加码池', '团队活跃' + '彩蛋',
    '宪' + '宪', '砚' + '砚', '烁' + '烁', '圣' + '域', '家' + '里',
    'Alpha 验收' + '通道', 'Soft' + ' Soul',
  ];
  if (excluded.some(word => normalized.toLowerCase().includes(word.toLowerCase()))) return '〔内容已隐藏〕';
  return nicknames.filter(name => name.trim().length >= 2 && !['布偶猫', '缅因猫', '暹罗猫', 'CodeAgent'].includes(name))
    .reduce((value, name) => value.replaceAll(name, '成员'), cleaned);
}

export function publicVoucher(voucher: Voucher) {
  const { id, createdAt, issuedAt, recipientHandle, userGoal, theme, seats } = voucher;
  const publicCopy = {
    id, createdAt, issuedAt, recipientHandle: publicText(recipientHandle), userGoal: publicText(userGoal), theme,
    seats: seats.map(({ role, breed, blessing }) => ({ role, breed, label: roleLabels[role], blessing: blessing === undefined ? undefined : publicText(blessing) })),
  };
  const fingerprint = issuedAt === undefined ? undefined : createHash('sha256')
    .update(JSON.stringify(publicCopy)).digest('hex').slice(0, 12).toUpperCase();
  return { ...publicCopy, fingerprint };
}

export function credentialCard(voucher: Voucher, logo: string) {
  const view = publicVoucher(voucher);
  const signatures = view.seats.flatMap(seat => seat.blessing === undefined ? [] :
    ['<div class="signature"><strong>' + escapeHtml(seat.breed ?? seat.label) + '</strong><p>' + escapeHtml(seat.blessing) + '</p></div>']);
  const time = view.issuedAt === undefined ? '' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(view.issuedAt);
  return '<article class="voucher" data-theme="' + view.theme + '">' +
    '<div class="voucher-brand"><img src="' + logo + '" alt="" width="40" height="40"><span>Clowder AI × ' + organizer + '</span></div>' +
    '<h2>Clowder AI 入席凭证</h2><p class="recipient">' + escapeHtml(view.recipientHandle || defaultRecipient) + '</p>' +
    '<section class="vision"><h3>共同愿景</h3><p>' + escapeHtml(view.userGoal || vision) + '</p></section>' +
    '<div class="signatures">' + signatures.join('') + '</div>' +
    '<footer><p>' + signatures.length + '/' + view.seats.length + ' 位成员' + (time ? '联签 · ' + time : '已签字') + '</p>' +
    '<p>凭证编号 <code>' + view.id + '</code></p>' +
    (view.fingerprint ? '<p>核验指纹 <code>' + view.fingerprint + '</code></p>' : '') + '</footer></article>';
}

export function credentialHtml(voucher: Voucher, logo: string, css: string) {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'">' +
    '<title>Clowder AI 入席凭证</title><style>' + css + '</style></head>' +
    '<body class="exported">' + credentialCard(voucher, logo) + '</body></html>';
}
