import { isRtl, pairTurns, parseTurns, splitHeader, type Turn } from './transcriptParse';

// One color per speaker, in order of first appearance.
const COLORS = [
  { name: 'text-indigo-600', bar: 'border-indigo-300', bg: 'bg-indigo-50/50' },
  { name: 'text-rose-600', bar: 'border-rose-300', bg: 'bg-rose-50/50' },
  { name: 'text-emerald-600', bar: 'border-emerald-300', bg: 'bg-emerald-50/50' },
  { name: 'text-amber-700', bar: 'border-amber-300', bg: 'bg-amber-50/50' },
];

interface Compare {
  text: string;          // translation or transliteration
  label: string;
  originalLabel: string;
  first?: boolean;       // show it in the first column
}

const HEADING = 'text-xs font-bold text-gray-400 uppercase tracking-wide';

export default function Transcript({ text, titleEn, compare }: { text: string; titleEn?: string; compare?: Compare }) {
  const { header, body } = splitHeader(text);
  const turns = parseTurns(body);
  const speakers = [...new Set(turns.map(t => t.who))];
  const color = (who: string) => COLORS[Math.max(0, speakers.indexOf(who)) % COLORS.length];

  const block = (turn: Turn, key: number) => {
    const rtl = isRtl(turn.text || turn.speaker);
    const c = color(turn.who);
    return (
      <div key={key} dir={rtl ? 'rtl' : 'ltr'} className={`border-s-4 rounded-lg px-4 py-3 text-start ${c.bar} ${c.bg}`}>
        {turn.speaker && <p className={`text-sm font-bold mb-1 ${c.name}`}>{turn.speaker}</p>}
        <p className={`whitespace-pre-wrap text-gray-800 ${rtl ? 'text-lg leading-loose' : 'leading-relaxed'}`}>{turn.text}</p>
      </div>
    );
  };

  const list = (items: Turn[]) => <div className="space-y-4">{items.map(block)}</div>;

  const compared = () => {
    const { text: other, label, originalLabel, first } = compare!;
    const pairs = pairTurns(turns, other);
    const labels = first ? [label, originalLabel] : [originalLabel, label];
    if (pairs) {
      // Each turn sits beside its counterpart; on a phone the two are stacked.
      return (
        <div className="space-y-5">
          <div className="hidden sm:grid grid-cols-2 gap-3">
            {labels.map(l => <p key={l} className={HEADING}>{l}</p>)}
          </div>
          {pairs.map(([a, b], i) => (
            <div key={i} className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 sm:gap-3">
              {(first ? [b, a] : [a, b]).map(block)}
            </div>
          ))}
        </div>
      );
    }
    const columns = [turns, parseTurns(splitHeader(other).body)];
    if (first) columns.reverse();
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
        {columns.map((items, i) => (
          <div key={i}>
            <p className={`${HEADING} mb-3`}>{labels[i]}</p>
            {list(items)}
          </div>
        ))}
      </div>
    );
  };

  return (
    <div>
      {header.length > 0 && (
        <div className="mb-5 pb-3 border-b border-indigo-100">
          {header.map((line, i) => (
            <p key={i} dir="auto" className="font-bold text-indigo-700 leading-snug">{line}</p>
          ))}
          {titleEn && <p className="text-sm text-gray-400 mt-1">{titleEn}</p>}
        </div>
      )}
      {compare?.text ? compared() : list(turns)}
    </div>
  );
}
