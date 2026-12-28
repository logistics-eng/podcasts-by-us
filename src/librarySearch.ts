// Library search: any word said in a podcast, with the sentence it appears in.
// Vowel marks and accents are ignored, and a small typo is forgiven when the
// word as typed appears nowhere in the library.

export interface SearchDoc { id: number; about: string; text: string }        // about: title, description, category
export interface Segment { t: string; hit?: boolean }
export interface SearchHit { id: number; inAbout: boolean; snippet: Segment[] | null }
export interface SearchIndex {
  docs: { id: number; about: Set<string>; words: Set<string>; text: string }[];
  vocab: string[];
}

const WORD = /[\p{L}\p{M}\p{N}'’׳״]+/gu;
const HEBREW_FINALS: Record<string, string> = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };

export const normalize = (word: string): string =>
  word.toLowerCase()
    .normalize('NFD')
    .replace(/[\p{M}\u0640'’׳״]/gu, '')   // accents, harakat, niqqud, tatweel, apostrophes
    .replace(/ı/g, 'i')
    .replace(/ٱ/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[ךםןףץ]/g, c => HEBREW_FINALS[c]);

const wordsOf = (text: string): string[] => (text.match(WORD) ?? []).map(normalize).filter(Boolean);

export const buildIndex = (docs: SearchDoc[]): SearchIndex => {
  const vocab = new Set<string>();
  const indexed = docs.map(d => {
    const about = new Set(wordsOf(d.about));
    const words = new Set(wordsOf(d.text));
    about.forEach(w => vocab.add(w));
    words.forEach(w => vocab.add(w));
    return { id: d.id, about, words, text: d.text };
  });
  return { docs: indexed, vocab: [...vocab] };
};

// Edit distance (a swapped pair counts as one): to the whole word, and to its best beginning.
const distance = (typed: string, word: string): { whole: number; start: number } => {
  let before: number[] = [];
  let last = Array.from({ length: word.length + 1 }, (_, j) => j);
  for (let i = 1; i <= typed.length; i++) {
    const row = [i];
    for (let j = 1; j <= word.length; j++) {
      let best = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (typed[i - 1] === word[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && typed[i - 1] === word[j - 2] && typed[i - 2] === word[j - 1]) best = Math.min(best, before[j - 2] + 1);
      row.push(best);
    }
    before = last;
    last = row;
  }
  return { whole: last[word.length], start: Math.min(...last) };
};

// The word without the article or a one-letter prefix that Arabic and Hebrew attach to it.
const bare = (word: string): string[] => {
  const forms = [word];
  const arabic = word.replace(/^(وال|بال|عال|ال)(?=.{3})/, '');
  const hebrew = word.replace(/^[הובלמש](?=[\u05D0-\u05EA]{3})/, '');
  if (arabic !== word) forms.push(arabic);
  if (hebrew !== word) forms.push(hebrew);
  return forms;
};

// Every library word that counts as the typed one.
const matchWords = (typed: string, vocab: string[]): Set<string> => {
  const exact = vocab.filter(w => w.includes(typed));
  if (exact.length || typed.length < 4 || /\p{N}/u.test(typed)) return new Set(exact);
  const allowed = typed.length >= 8 ? 2 : 1;
  const whole: string[] = [];
  const start: string[] = [];
  for (const w of vocab) {
    if (w.length < typed.length - allowed) continue;
    for (const form of bare(w)) {
      const d = distance(typed, form);
      if (d.whole <= allowed) { whole.push(w); break; }
      if (d.start <= allowed) { start.push(w); break; }
    }
  }
  return new Set(whole.length ? whole : start);
};

const has = (words: Set<string>, matches: Set<string>): boolean => {
  for (const m of matches) if (words.has(m)) return true;
  return false;
};

const SNIPPET = 170;

// The sentence that holds the most of the typed words, cut to size around the first one.
const snippetFrom = (text: string, matches: Set<string>[]): Segment[] | null => {
  let best: { sentence: string; spans: [number, number][]; score: number } | null = null;
  for (const sentence of text.split(/(?<=[.!?؟۔])\s+|\n+/)) {
    const spans: [number, number][] = [];
    const found = new Set<number>();
    for (const m of sentence.matchAll(WORD)) {
      const word = normalize(m[0]);
      matches.forEach((set, i) => {
        if (!set.has(word)) return;
        found.add(i);
        if (spans[spans.length - 1]?.[0] !== m.index) spans.push([m.index!, m.index! + m[0].length]);
      });
    }
    if (found.size > (best?.score ?? 0)) best = { sentence, spans, score: found.size };
    if (found.size === matches.length) break;
  }
  if (!best) return null;

  const { sentence, spans } = best;
  let from = 0;
  let to = sentence.length;
  if (to > SNIPPET) {
    from = Math.max(0, spans[0][0] - 60);
    if (from > 0) from = sentence.indexOf(' ', from) + 1 || from;
    from = Math.min(from, spans[0][0]);
    to = Math.min(sentence.length, from + SNIPPET);
    if (to < sentence.length) to = Math.max(sentence.lastIndexOf(' ', to), spans[0][1]);
  }
  const segments: Segment[] = [];
  let at = from;
  for (const [start, end] of spans) {
    if (start < at || end > to) continue;
    if (start > at) segments.push({ t: sentence.slice(at, start) });
    segments.push({ t: sentence.slice(start, end), hit: true });
    at = end;
  }
  if (at < to) segments.push({ t: sentence.slice(at, to) });
  if (from > 0) segments.unshift({ t: '…' });
  if (to < sentence.length) segments.push({ t: '…' });
  return segments;
};

// Every typed word has to appear somewhere in the podcast. Order follows the index.
export const searchIndex = (index: SearchIndex, query: string): SearchHit[] => {
  const typed = wordsOf(query);
  if (!typed.length) return [];
  const matches = typed.map(w => matchWords(w, index.vocab));
  if (matches.some(m => m.size === 0)) return [];
  return index.docs
    .filter(d => matches.every(m => has(d.about, m) || has(d.words, m)))
    .map(d => ({
      id: d.id,
      inAbout: matches.every(m => has(d.about, m)),
      snippet: snippetFrom(d.text, matches),
    }));
};
