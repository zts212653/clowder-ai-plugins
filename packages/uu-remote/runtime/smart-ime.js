import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

const DICT_URL = new URL('./rime-ice.dict.br', import.meta.url);
const MAX_CANDIDATES = 40;
const MAX_INPUT_LETTERS = 80;
const USER_FILE = 'rime-ice-user.json';
const HAS_VOWEL_RE = /[aeiouvy]/;
// News-heavy corpus frequencies otherwise bury common chat/keyboard choices.
const CHAT_WORDS = new Set(['你好', '中国', '谢谢', '今天', '继续', '键盘', '手机', '世界']);

function parseInput(raw) {
  const normalized = String(raw ?? '')
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/[^a-z']/g, '')
    .replace(/'+/g, "'")
    .replace(/^'+/, '');
  const forcedBreaks = new Set();
  let letters = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "'") {
      if (letters.length > 0) forcedBreaks.add(letters.length);
    } else if (letters.length < MAX_INPUT_LETTERS) {
      letters += ch;
    }
  }
  forcedBreaks.delete(letters.length);
  return { clean: letters, forcedBreaks, hasTrailingSep: normalized.endsWith("'") };
}

function normalizePinyin(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/[1-5]/g, '')
    .replace(/\s+/g, "'")
    .replace(/'+/g, "'")
    .replace(/^'+|'+$/g, '');
}

function pushCapped(map, key, entry, cap = 60) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(entry);
  if (list.length > cap * 2) {
    list.sort((a, b) => b.score - a.score);
    list.length = cap;
  }
}

function finalizeCappedMap(map, cap = 60) {
  for (const list of map.values()) {
    list.sort((a, b) => b.score - a.score);
    if (list.length > cap) list.length = cap;
  }
}

function crossesForcedBreak(from, end, forcedBreaks) {
  if (forcedBreaks.size === 0) return false;
  for (const pos of forcedBreaks) {
    if (from < pos && pos < end) return true;
  }
  return false;
}

function alignsWithForcedBreaks(startPos, segs, forcedBreaks) {
  if (forcedBreaks.size === 0) return true;
  const internalBoundaries = new Set();
  let acc = startPos;
  for (let i = 0; i < segs.length - 1; i++) {
    acc += segs[i].length;
    internalBoundaries.add(acc);
  }
  const endPos = acc + segs[segs.length - 1].length;
  for (const pos of forcedBreaks) {
    if (startPos < pos && pos < endPos && !internalBoundaries.has(pos)) {
      return false;
    }
  }
  return true;
}

// Each syllable must contribute a nonempty prefix. Keep alternative boundaries
// (e.g. z + hao vs zh + ao) without expanding every spelling at load time.
function matchesPrefixes(clean, segs, forcedBreaks) {
  let positions = new Set([0]);
  for (const seg of segs) {
    const next = new Set();
    for (const start of positions) {
      for (let i = 0; i < seg.length && clean[start + i] === seg[i]; i++) {
        const end = start + i + 1;
        next.add(end);
        if (forcedBreaks.has(end)) break;
      }
    }
    if (!next.size) return false;
    positions = next;
  }
  return positions.has(clean.length);
}

/**
 * Local Rime Ice statistical sentence decoder (negative log-likelihood Viterbi).
 * Supports continuous full-sentence typing, partial prefix selection, apostrophe
 * syllable disambiguation, and shorthand initials with zero runtime network I/O.
 */
export class SmartPinyinIme {
  #ready = null;
  #dataPath;
  #loaded = false;
  #user = new Map();
  #saveTimer = null;
  #fullPy = new Map();
  #firstTwoInitials = new Map();
  #chars = new Map();
  #prefixChars = new Map();
  #syllables = new Set();
  #syllablePrefixes = new Set();
  #maxWordLetters = 1;
  #userReady = null;

  constructor(options = {}) {
    this.#dataPath = typeof options.dataPath === 'string' ? options.dataPath : '';
    this.#userReady = this.#loadUser();
  }

  async ready() {
    await this.#userReady;
    if (!this.#ready) this.#ready = this.#loadDictionary();
    return this.#ready;
  }

  async #loadUser() {
    if (!this.#dataPath) return;
    try {
      const raw = JSON.parse(await readFile(join(this.#dataPath, USER_FILE), 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [word, count] of Object.entries(raw)) {
          if (typeof count === 'number' && count > 0) this.#user.set(word, count);
        }
      }
    } catch {
      /* first run or unreadable cache */
    }
  }

  async #loadDictionary() {
    const compressed = await readFile(DICT_URL);
    const text = brotliDecompressSync(compressed).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      const [word, pyRaw, scoreRaw] = line.split('\t');
      if (!word || !pyRaw) continue;
      const py = normalizePinyin(pyRaw);
      const segs = py.split("'").filter(Boolean);
      if (segs.length === 0 || !segs.every((seg) => HAS_VOWEL_RE.test(seg))) continue;

      const codepoints = [...word];
      const charLen = codepoints.length;
      if (charLen === 0) continue;
      const hasRareExt = codepoints.some((ch) => (ch.codePointAt(0) ?? 0) > 0xffff);
      const rawScore = Number(scoreRaw) || 0;
      const score = hasRareExt ? rawScore - 6000 : rawScore;

      if (charLen === 1 && segs.length === 1) {
        const syl = segs[0];
        const charEntry = { word, score, py: syl, rare: hasRareExt };
        pushCapped(this.#chars, syl, charEntry, 90);
        if (!hasRareExt) {
          for (let p = 1; p < Math.min(6, syl.length); p++) {
            pushCapped(this.#prefixChars, syl.slice(0, p), charEntry, 18);
          }
        }
      } else if (charLen >= 2 && charLen <= 12 && segs.length >= 2 && !hasRareExt) {
        const flat = segs.join('');
        const entry = { word, py: segs.join("'"), segs, letterLen: flat.length, score };
        pushCapped(this.#fullPy, flat, entry, 60);
        // Keep one reference per word; pruning by frequency here would drop
        // words that become unambiguous once more letters are typed.
        const key = segs[0][0] + segs[1][0];
        if (!this.#firstTwoInitials.has(key)) this.#firstTwoInitials.set(key, []);
        this.#firstTwoInitials.get(key).push(entry);
        this.#maxWordLetters = Math.max(this.#maxWordLetters, flat.length);
      }

      for (const seg of segs) {
        this.#syllables.add(seg);
        for (let i = 1; i <= seg.length; i++) {
          this.#syllablePrefixes.add(seg.slice(0, i));
        }
      }
    }

    finalizeCappedMap(this.#fullPy, 60);
    finalizeCappedMap(this.#chars, 90);
    finalizeCappedMap(this.#prefixChars, 18);
    this.#loaded = true;
  }

  #userScore(word) {
    return Math.min(1800, (this.#user.get(word) || 0) * 180);
  }

  #userLogBoost(word) {
    return Math.min(2.2, (this.#user.get(word) || 0) * 0.35);
  }

  #abbreviations(clean, forcedBreaks) {
    if (clean.length < 2 || clean.length >= this.#maxWordLetters) return [];
    const matches = [];
    const checked = new Set();
    for (let i = 1; i < clean.length && this.#syllablePrefixes.has(clean.slice(0, i)); i++) {
      const key = clean[0] + clean[i];
      if (!checked.has(key)) {
        checked.add(key);
        for (const entry of this.#firstTwoInitials.get(key) || []) {
          if (entry.segs.length > clean.length || entry.letterLen <= clean.length) continue;
          if (!matchesPrefixes(clean, entry.segs, forcedBreaks)) continue;
          const score = entry.score + (CHAT_WORDS.has(entry.word) ? 300 : 0);
          matches.push({ word: entry.word, score, rank: score + this.#userScore(entry.word) });
        }
      }
      if (forcedBreaks.has(i)) break;
    }
    return matches.sort((a, b) => b.rank - a.rank);
  }

  async query(rawInput) {
    await this.ready();
    const { clean, forcedBreaks } = parseInput(rawInput);
    if (!clean) return { displayPinyin: '', candidates: [] };

    const candidates = [];
    const seen = new Set();
    const add = (text, consume, score, priority) => {
      if (!text || seen.has(text)) return;
      seen.add(text);
      candidates.push({
        text,
        consume: Math.max(1, Math.min(clean.length, consume)),
        score: score + this.#userScore(text),
        priority,
      });
    };

    const isExactSingleSyllable = forcedBreaks.size === 0 && this.#syllables.has(clean);
    const best = this.#viterbi(clean, forcedBreaks);
    const exactPhrases = (this.#fullPy.get(clean) || []).filter((entry) =>
      alignsWithForcedBreaks(0, entry.segs, forcedBreaks),
    );
    const abbreviations = exactPhrases.length ? [] : this.#abbreviations(clean, forcedBreaks);

    // Case 1: Exact single Mandarin syllable (e.g. "le", "de", "shi", "wo")
    // Full-syllable characters ("了", "的", "是", "我") MUST rank ahead of 2-letter initials ("灵儿", "玩偶")!
    if (isExactSingleSyllable) {
      const singleChars = this.#chars.get(clean) || [];
      for (const entry of singleChars) {
        const tier = !entry.rare && entry.score >= 3000 ? 600 : 200;
        add(entry.word, clean.length, entry.score, tier);
      }
      for (const entry of abbreviations.slice(0, 12)) {
        add(entry.word, clean.length, entry.score, 350);
      }
      candidates.sort((a, b) => b.priority - a.priority || b.score - a.score);
      return {
        displayPinyin: clean,
        candidates: candidates.slice(0, MAX_CANDIDATES).map(({ text, consume }) => ({ text, consume })),
      };
    }

    // Case 2: Single-syllable incomplete prefix (e.g. "l", "w", "zh", "sh")
    if (
      forcedBreaks.size === 0 &&
      clean.length <= 5 &&
      this.#syllablePrefixes.has(clean) &&
      (!best || best.steps.length <= 1)
    ) {
      const prefChars = this.#prefixChars.get(clean) || [];
      for (const entry of prefChars) {
        add(entry.word, clean.length, entry.score, 500);
      }
    }

    // Case 3: Multi-syllable words, continuous whole sentences, and pure shorthand jianpin
    // 3a. Exact full-pinyin dictionary phrase covering the entire buffer (respecting apostrophe breaks)
    for (const entry of exactPhrases) {
      add(entry.word, clean.length, entry.score, 700);
    }

    // 3b. Prefer dictionary matches over guesses for unfinished input, but
    // reserve space for leading words/chars and keep complete decodes first.
    const unfinished = !best || best.hasRawFallback || best.steps.at(-1)?.partial;
    for (const [index, entry] of abbreviations.slice(0, 16).entries()) {
      const priority = index >= 3 ? 260 : unfinished ? 680 : 540;
      add(entry.word, clean.length, entry.score, priority);
    }

    // 3c. Whole-sentence Viterbi best path (e.g. "jintianwanshangchishenme" -> "今天晚上吃什么")
    if (best && !best.hasRawFallback) {
      add(best.text, clean.length, 9000 + Math.round(best.logP * 100), 650);
    }

    // 3d. Leading multi-syllable prefix phrases (longest-first!) for Sogou-style continuous segmented picking
    const maxPrefixLen = Math.min(clean.length - 1, this.#maxWordLetters);
    for (let len = maxPrefixLen; len >= 2; len--) {
      if (!this.#canStartRemainder(clean.slice(len))) continue;
      const entries = this.#fullPy.get(clean.slice(0, len));
      if (!entries) continue;
      let addedForLen = 0;
      for (const entry of entries) {
        if (!alignsWithForcedBreaks(0, entry.segs, forcedBreaks)) continue;
        add(entry.word, entry.letterLen, entry.score, 400 + entry.segs.length * 10 + Math.min(9, len));
        if (++addedForLen >= 4) break;
      }
    }

    // 3e. Offer Viterbi's multi-step and first-step prefixes for rapid multi-word segmented committing
    if (best && !best.hasRawFallback) {
      if (best.steps.length >= 3) {
        const twoStepsText = best.steps[0].text + best.steps[1].text;
        const twoStepsLen = best.steps[0].len + best.steps[1].len;
        add(twoStepsText, twoStepsLen, 7800, 435);
      }
      if (best.steps.length >= 2) {
        const firstStep = best.steps[0];
        add(firstStep.text, firstStep.len, 7500, 425);
      }
    }

    // 3f. Leading single-syllable characters (longest valid leading syllable first)
    const leadingSyllables = this.#leadingSyllables(clean, forcedBreaks);
    if (!leadingSyllables.length && best?.hasRawFallback) {
      // A run of initials need not be a single dictionary word. Allow the
      // first pair to be picked (nh + sj), then decode the remaining letters.
      if (clean.length > 2 && !abbreviations.length) {
        const pair = this.#abbreviations(clean.slice(0, 2), forcedBreaks);
        for (const entry of pair.slice(0, 3)) add(entry.word, 2, entry.score, 400);
      }
      for (const entry of this.#prefixChars.get(clean[0]) || []) {
        add(entry.word, 1, entry.score, 300);
      }
    }
    for (let sIdx = 0; sIdx < leadingSyllables.length; sIdx++) {
      const syl = leadingSyllables[sIdx];
      const chars = this.#chars.get(syl) || [];
      const limit = sIdx === 0 ? 22 : 8;
      const prio = sIdx === 0 ? 300 : 220;
      for (const entry of chars.slice(0, limit)) {
        if (entry.rare && sIdx > 0) continue;
        add(entry.word, syl.length, entry.score, prio);
      }
    }

    // Fallback if input contains unparseable consonant sequence without jianpin match
    if (candidates.length === 0 && best) {
      add(best.text, clean.length, 0, 100);
    }

    candidates.sort((a, b) => b.priority - a.priority || b.score - a.score);

    let displayPinyin = clean;
    if (best && !best.hasRawFallback && best.py) {
      displayPinyin = best.py;
    } else if (leadingSyllables.length > 0) {
      const first = leadingSyllables[0];
      const rest = clean.slice(first.length);
      displayPinyin = rest ? `${first}'${rest}` : first;
    }

    return {
      displayPinyin,
      candidates: candidates.slice(0, MAX_CANDIDATES).map(({ text, consume }) => ({ text, consume })),
    };
  }

  #canStartRemainder(rem) {
    if (!rem) return true;
    return this.#syllablePrefixes.has(rem[0]);
  }

  #leadingSyllables(clean, forcedBreaks) {
    const out = [];
    for (let len = Math.min(6, clean.length); len >= 1; len--) {
      if (crossesForcedBreak(0, len, forcedBreaks)) continue;
      const sub = clean.slice(0, len);
      if (!this.#syllables.has(sub)) continue;
      const rem = clean.slice(len);
      if (!rem || forcedBreaks.has(len) || this.#syllablePrefixes.has(rem[0])) {
        out.push(sub);
      }
    }
    return out;
  }

  #edgesAt(clean, pos, forcedBreaks) {
    const edges = [];
    const remaining = clean.length - pos;

    // 1. Multi-syllable full-pinyin words
    const maxWord = Math.min(this.#maxWordLetters, remaining);
    for (let len = 2; len <= maxWord; len++) {
      if (crossesForcedBreak(pos, pos + len, forcedBreaks)) continue;
      const key = clean.slice(pos, pos + len);
      const words = this.#fullPy.get(key);
      if (!words) continue;
      let checked = 0;
      for (const entry of words) {
        if (!alignsWithForcedBreaks(pos, entry.segs, forcedBreaks)) continue;
        const logP = (entry.score - 9800) / 1000 + this.#userLogBoost(entry.word);
        edges.push({ end: pos + len, len, text: entry.word, py: entry.py, logP, raw: false });
        if (++checked >= 4) break;
      }
    }

    // 2. Single-syllable characters
    const maxSyl = Math.min(6, remaining);
    for (let len = 1; len <= maxSyl; len++) {
      if (crossesForcedBreak(pos, pos + len, forcedBreaks)) continue;
      const syl = clean.slice(pos, pos + len);
      const chars = this.#chars.get(syl);
      if (!chars || chars.length === 0) continue;
      let bestChar = chars[0];
      let bestLogP = (bestChar.score - 10800) / 1000 + this.#userLogBoost(bestChar.word);
      for (let i = 1; i < Math.min(5, chars.length); i++) {
        const alt = chars[i];
        const altLogP = (alt.score - 10800) / 1000 + this.#userLogBoost(alt.word);
        if (altLogP > bestLogP) {
          bestChar = alt;
          bestLogP = altLogP;
        }
      }
      edges.push({ end: pos + len, len, text: bestChar.word, py: syl, logP: bestLogP, raw: false });
    }

    // 3. Trailing unfinished syllable prefix at the end of buffer (live typing prediction!)
    if (remaining >= 1 && remaining <= 5 && !crossesForcedBreak(pos, clean.length, forcedBreaks)) {
      const tail = clean.slice(pos);
      if (!this.#syllables.has(tail) && this.#syllablePrefixes.has(tail)) {
        const pref = this.#prefixChars.get(tail)?.[0];
        if (pref) {
          const logP = (pref.score - 12400) / 1000 + this.#userLogBoost(pref.word);
          edges.push({ end: clean.length, len: remaining, text: pref.word, py: tail, logP, raw: false, partial: true });
        }
      }
    }

    // 4. Unmatched letter fallback
    if (edges.length === 0) {
      edges.push({ end: pos + 1, len: 1, text: clean[pos], py: clean[pos], logP: -18, raw: true });
    }
    return edges;
  }

  #viterbi(clean, forcedBreaks) {
    const n = clean.length;
    const best = new Array(n + 1).fill(-Infinity);
    const prev = new Array(n + 1).fill(null);
    best[0] = 0;
    for (let i = 0; i < n; i++) {
      if (best[i] === -Infinity) continue;
      for (const edge of this.#edgesAt(clean, i, forcedBreaks)) {
        const next = best[i] + edge.logP;
        if (next > best[edge.end]) {
          best[edge.end] = next;
          prev[edge.end] = { from: i, edge };
        }
      }
    }
    if (!Number.isFinite(best[n])) return null;
    const steps = [];
    let at = n;
    let hasRawFallback = false;
    while (at > 0) {
      const step = prev[at];
      if (!step) return null;
      if (step.edge.raw) hasRawFallback = true;
      steps.push(step.edge);
      at = step.from;
    }
    steps.reverse();
    return {
      text: steps.map((s) => s.text).join(''),
      py: steps.map((s) => s.py).join("'"),
      logP: best[n],
      steps,
      hasRawFallback,
    };
  }

  recordPick(text) {
    const word = String(text ?? '').trim();
    if (!word) return;
    this.#user.set(word, (this.#user.get(word) || 0) + 1);
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      void this.#persist();
    }, 400);
    this.#saveTimer.unref?.();
  }

  async #persist() {
    if (!this.#dataPath) return;
    try {
      const data = Object.fromEntries(this.#user.entries());
      await writeFile(join(this.#dataPath, USER_FILE), JSON.stringify(data), 'utf8');
    } catch {
      /* best-effort learning cache */
    }
  }

  get loaded() {
    return this.#loaded;
  }
}
