// Splits a stored transcript (plain text) into its header and spoken turns.

export interface Turn {
  speaker: string; // name to show; empty for a further paragraph of the same speaker
  who: string;     // speaker the turn belongs to, for its color
  text: string;
}

// "Name: text", also "**Name:** text" and "Name (laughs): text". The digit check keeps times like "3:30" whole.
export const LABEL = /^(?:\*\*)?\s*((?:(?:Dr|Mr|Mrs|Ms|Prof)\.\s*)?[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N} ]|-(?=\p{L})|['’](?=\p{Lu})){0,29}?)\s*(?:\([^)]*\)\s*)?(?:\*\*)?\s*[:：](?:\*\*)?(?!\d)\s*(.*)$/u;

export const splitHeader = (transcript: string): { header: string[]; body: string } => {
  const text = transcript.replace(/\r/g, '');
  const parts = text.split('\n\n\n');
  if (parts.length < 2 || !parts[0].startsWith('Podcasts By Us')) return { header: [], body: text };
  return { header: parts[0].split('\n').filter(l => l.trim()), body: parts.slice(1).join('\n\n\n') };
};

export const parseTurns = (body: string): Turn[] => {
  const turns: Turn[] = [];
  let who = '';
  let blank = false;
  for (const raw of body.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    // Separator lines such as "---" are not something anyone says.
    if (!/[\p{L}\p{N}]/u.test(line)) { blank = true; continue; }
    const m = line.match(LABEL);
    if (m && m[1].split(/\s+/).length <= 4) {
      who = m[1];
      turns.push({ speaker: who, who, text: m[2] });
    } else if (!turns.length || (blank && turns[turns.length - 1].text)) {
      turns.push({ speaker: '', who, text: line });
    } else {
      const last = turns[turns.length - 1];
      last.text = last.text ? `${last.text}\n${line}` : line;
    }
    blank = false;
  }
  return turns;
};

// Right-to-left when Hebrew or Arabic letters outnumber Latin ones.
export const isRtl = (text: string): boolean => {
  const rtl = text.match(/[\u05D0-\u05EA\u0620-\u064A\u0671-\u06D3]/g)?.length ?? 0;
  const ltr = text.match(/[A-Za-zÀ-ÖØ-öø-ÿĀ-ſ]/g)?.length ?? 0;
  return rtl > ltr;
};

// Matches each turn with its translation; null when the two texts do not line up.
export const pairTurns = (original: Turn[], other: string): [Turn, Turn][] | null => {
  const all = parseTurns(splitHeader(other).body);
  const names = new Set(original.map(t => t.who));
  // A translation sometimes repeats header lines such as "Length: 3:30"; drop labels the original does not have.
  const sameNames = all.filter(t => names.has(t.who));
  const match = [all, sameNames].find(list => list.length === original.length);
  return match ? original.map((t, i) => [t, match[i]]) : null;
};

// The spoken lines alone, without the header and the vocabulary chart.
export const dialogueOnly = (transcript: string): string =>
  splitHeader(transcript.replace(/\r/g, '').replace(/\**\s*VOCABULARY CHART[\s\S]*/i, '')).body.trim();

// Plain text for sending: a blank line between turns, so it reads well in any app.
export const toShareText = (title: string, transcript: string, vocabulary?: string): string => {
  const chartAt = transcript.search(/VOCABULARY CHART/i);
  const spoken = chartAt < 0 ? transcript : transcript.slice(0, chartAt);
  const chart = chartAt < 0 ? vocabulary : transcript.slice(chartAt);
  const { header, body } = splitHeader(spoken);
  const turns = parseTurns(body).map(t => {
    const line = t.speaker ? `${t.speaker}: ${t.text}` : t.text;
    return isRtl(t.text) ? `\u200F${line}` : line; // right-to-left mark
  });
  const talk = [header.length ? header.join('\n') : title, turns.join('\n\n')].join('\n\n');
  return [talk, chart?.trim()].filter(Boolean).join('\n\n---\n\n');
};
