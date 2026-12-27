// Host names for the Arabic section, shared by the app and the server.
export const ARABIC_FEMALE_NAMES = ['ليلى', 'نور', 'ريما', 'سلمى', 'رنا'];
export const ARABIC_MALE_NAMES = ['عمر', 'كريم', 'طارق', 'زياد', 'حسن'];

// Latin spellings, for scripts people type or paste themselves.
const FEMALE_LATIN = ['layla', 'nour', 'rima', 'salma', 'rana'];
const MALE_LATIN = ['omar', 'karim', 'tariq', 'ziad', 'hassan'];

const gender = (label: string): 'female' | 'male' | null => {
  const name = label.replace(/\p{M}/gu, '').trim().toLowerCase();
  if (ARABIC_FEMALE_NAMES.includes(name) || FEMALE_LATIN.includes(name)) return 'female';
  if (ARABIC_MALE_NAMES.includes(name) || MALE_LATIN.includes(name)) return 'male';
  return null;
};

// Which of two speaker labels is the man, going by the names; null when the names do not tell.
export const arabicMaleLabel = (speakers: string[]): string | null => {
  if (speakers.length < 2) return null;
  const [first, second] = speakers.map(gender);
  if (first === second) return null;
  return first === 'male' || second === 'female' ? speakers[0] : speakers[1];
};
