// Decides whether each speaker in a script is heard as a woman or a man. Shared by the app and the server.
import { ARABIC_FEMALE_NAMES, ARABIC_MALE_NAMES } from './arabicNames';
import { LABEL } from './transcriptParse';

export type Gender = 'female' | 'male';
export type Guess = Gender | 'unknown' | 'not_a_speaker';
export interface VoiceTurn { speaker: string; gender: Gender; text: string }

export const speakerKey = (label: string): string => label.normalize('NFC').replace(/\p{M}/gu, '').trim().toLowerCase();

// Only names that are clearly one or the other; Alex, Sam, Noa and the like are left to context.
const FEMALE = [
  'emma', 'sophie', 'maya', 'claire', 'rachel', 'nina', 'grace', 'lily', 'zoe', 'hannah', 'sarah', 'anna', 'maria', 'lisa',
  'elif', 'zeynep', 'ayşe', 'fatma', 'merve', 'chloé', 'léa', 'marie', 'julie', 'giulia', 'francesca', 'sofia', 'chiara', 'valentina',
  'sofía', 'lucía', 'martina', 'florencia', 'isabel', 'carmen', 'ana', 'elena', 'fleur',
  'layla', 'rima', 'salma', 'rana', 'נועה', 'מיה', 'שירה', 'תמר', 'שרה', 'דנה', 'יעל',
  'woman', 'girl', 'mother', 'mom', 'mum', 'אישה', 'אמא',
  ...ARABIC_FEMALE_NAMES,
];
const MALE = [
  'james', 'david', 'marcus', 'ryan', 'lucas', 'noah', 'ethan', 'oliver', 'jack', 'leo', 'john', 'tom', 'mike', 'ben',
  'mehmet', 'ahmet', 'mustafa', 'emre', 'burak', 'hugo', 'théo', 'antoine', 'maxime', 'marco', 'luca', 'matteo', 'alessandro', 'francesco',
  'matías', 'santiago', 'nicolás', 'tomás', 'facundo', 'alejandro', 'carlos', 'miguel', 'javier', 'pablo', 'joost',
  'omar', 'karim', 'tariq', 'ziad', 'hassan', 'עומר', 'יואב', 'איתן', 'דוד', 'משה', 'יוסי',
  'man', 'boy', 'father', 'dad', 'גבר', 'אבא',
  ...ARABIC_MALE_NAMES,
];
const KNOWN = new Map<string, Gender>([
  ...FEMALE.map(n => [speakerKey(n), 'female'] as [string, Gender]),
  ...MALE.map(n => [speakerKey(n), 'male'] as [string, Gender]),
]);

const spokenLines = (script: string): string[] => {
  const lines: string[] = [];
  for (const raw of script.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (/^\**\s*VOCABULARY/i.test(line)) break;
    if (line) lines.push(line);
  }
  return lines;
};

// Arabic sentence openers before a colon ("أنا بقول:") are speech, not a speaker's name.
const NOT_A_NAME = /^(أنا|يعني|بس|هلق|وهلق|مثلا|السؤال|والسؤال)(\s|$)/;

const labelOf = (line: string): { label: string; text: string } | null => {
  const m = line.match(LABEL);
  return m && m[1].split(/\s+/).length <= 4 && !NOT_A_NAME.test(speakerKey(m[1]))
    ? { label: m[1], text: m[2].replace(/^\*\*\s*/, '') }
    : null;
};

// The names before the colons, each once.
export const speakerLabels = (script: string): string[] => {
  const seen = new Map<string, string>();
  for (const line of spokenLines(script)) {
    const found = labelOf(line);
    if (found && !seen.has(speakerKey(found.label))) seen.set(speakerKey(found.label), found.label);
  }
  return [...seen.values()];
};

// True when the text is laid out as a conversation, not prose that happens to hold a colon.
export const isDialogue = (script: string): boolean => {
  const lines = spokenLines(script);
  return lines.length > 0 && lines.filter(labelOf).length * 2 >= lines.length;
};

export interface VoiceChoices {
  chosen?: Record<string, string>; // set by the person, wins over everything
  female?: string;                 // the host the script was written for as a woman
  male?: string;                   // and as a man
}

// Gender per speaker key; labels that are not people ("Remember:") are left out.
export const resolveGenders = async (
  labels: string[],
  { chosen = {}, female = '', male = '' }: VoiceChoices,
  guess: (names: string[]) => Promise<Record<string, Guess>>,
): Promise<Map<string, Gender>> => {
  const picked = new Map(Object.entries(chosen).map(([name, g]) => [speakerKey(name), g]));
  const result = new Map<string, Gender>();
  const open: string[] = [];
  for (const label of labels) {
    const key = speakerKey(label);
    const choice = picked.get(key);
    const known = choice === 'female' || choice === 'male' ? choice
      : female && key === speakerKey(female) ? 'female'
      : male && key === speakerKey(male) ? 'male'
      : KNOWN.get(key);
    if (known) result.set(key, known);
    else open.push(label);
  }
  if (!open.length) return result;

  let guesses: Record<string, Guess> = {};
  try { guesses = await guess(open); } catch (error: any) { console.warn('Speaker gender guess failed:', error?.message || error); }
  const unsure: string[] = [];
  for (const label of open) {
    const g = guesses[label];
    if (g === 'female' || g === 'male') result.set(speakerKey(label), g);
    else if (g !== 'not_a_speaker') unsure.push(speakerKey(label));
  }
  // Nothing tells: keep the two voices apart, a woman first.
  for (const key of unsure) {
    const women = [...result.values()].filter(g => g === 'female').length;
    result.set(key, women > result.size - women ? 'male' : 'female');
  }
  return result;
};

export const toVoiceTurns = (script: string, genders: Map<string, Gender>, narrator: Gender): VoiceTurn[] => {
  const turns: VoiceTurn[] = [];
  for (const line of spokenLines(script)) {
    const found = labelOf(line);
    const gender = found && genders.get(speakerKey(found.label));
    if (found && gender) turns.push({ speaker: found.label, gender, text: found.text });
    else if (turns.length) turns[turns.length - 1].text = `${turns[turns.length - 1].text} ${line}`.trim();
    else turns.push({ speaker: '', gender: narrator, text: line });
  }
  return turns.filter(t => /[\p{L}\p{N}]/u.test(t.text));
};
