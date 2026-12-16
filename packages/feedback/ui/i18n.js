import { en } from './i18n-en.js';
import { zh } from './i18n-zh.js';

export { en, zh };

/** The plugin serves this page with lang="en" when the Host sends Accept-Language: en; any other page is Chinese. */
export function pickStrings(lang) {
  return /^en(?:-|$)/iu.test(lang ?? '') ? en : zh;
}

/** Panel text, chosen once from the page language when the script starts. */
export const t = pickStrings(globalThis.document?.documentElement?.lang);
