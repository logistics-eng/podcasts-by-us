import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

// Arabic is read by native Lebanese neural voices (Syrian: ar-SY-AmanyNeural / ar-SY-LaithNeural), Hebrew by
// native Israeli ones. OpenAI voices read both with an American accent, so neither ever falls back to them.
export const ARABIC_VOICES = { female: 'ar-LB-LaylaNeural', male: 'ar-LB-RamiNeural' };
export const HEBREW_VOICES = { female: 'he-IL-HilaNeural', male: 'he-IL-AvriNeural' };

export type VoiceEngine = 'edge' | 'azure';

export class NativeVoiceError extends Error {
  constructor(readonly language: 'Arabic' | 'Hebrew', message: string) { super(message); }
}

// Lebanese say the ق in these everyday words as a hamza, and write them that way in chats. The voice gets
// that spelling so it cannot say them the news way; the text on screen is not changed.
const CHAT_SPELLING: Record<string, string> = {
  'هلق': 'هلأ', 'هلّق': 'هلّأ', 'قديش': 'أديش', 'قدّيش': 'أدّيش', 'قهوة': 'أهوة', 'قبل': 'أبل', 'وقت': 'وأت',
};
const CHAT_WORDS = new RegExp(`(?<![\\p{L}\\p{M}])([وف]?(?:عال|بال|هال|ال)?)(${Object.keys(CHAT_SPELLING).join('|')})(?![\\p{L}\\p{M}])`, 'gu');
export const spokenSpelling = (text: string): string =>
  text.replace(CHAT_WORDS, (_, prefix: string, word: string) => prefix + CHAT_SPELLING[word]);

// True when the text is mainly in Arabic script (the Arabic voices cannot read Hebrew, for example).
export const isArabicText = (text: string): boolean => {
  const arabic = text.match(/[\u0621-\u064A]/g)?.length ?? 0;
  const other = text.match(/[A-Za-zÀ-ÖØ-öø-ÿא-ת]/g)?.length ?? 0;
  return arabic > other;
};

// Goes by words, so a Hebrew sentence with a long English name in it stays Hebrew, and an English sentence
// in a bilingual script does not. A line of only numbers follows the script around it.
export const isHebrewText = (text: string, around = false): boolean => {
  const words = text.split(/\s+/);
  const hebrew = words.filter(w => /[א-ת]/.test(w)).length;
  const other = words.filter(w => !/[א-ת]/.test(w) && /[A-Za-zÀ-ÖØ-öø-ÿ\u0621-\u064A]/.test(w)).length;
  // Inside a Hebrew script a line may be heavy with English names and is still Hebrew.
  return hebrew || other ? hebrew > 0 && hebrew * (around ? 3 : 1) >= other : around;
};

const escapeXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Free Microsoft Edge voices, no key needed.
const edgeSpeak = async (voice: string, text: string, rate: number): Promise<Buffer> => {
  const tts = new MsEdgeTTS();
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = await tts.toStream(escapeXml(text), { rate });
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      audioStream.on('data', (c: Buffer) => chunks.push(c));
      audioStream.on('end', () => resolve());
      audioStream.on('error', reject);
    });
    if (!chunks.length) throw new Error('Edge TTS returned no audio');
    return Buffer.concat(chunks);
  } finally {
    tts.close();
  }
};

// Backup with the same voices through Azure Speech, used only when Edge fails and a key is set.
const azureSpeak = async (voice: string, text: string, rate: number): Promise<Buffer> => {
  const region = process.env.AZURE_SPEECH_REGION || 'eastus';
  const ssml = `<speak version='1.0' xml:lang='${voice.slice(0, 5)}'><voice name='${voice}'><prosody rate='${Math.round((rate - 1) * 100)}%'>${escapeXml(text)}</prosody></voice></speak>`;
  const resp = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': process.env.AZURE_SPEECH_KEY!,
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
    },
    body: ssml,
  });
  if (!resp.ok) throw new Error(`Azure TTS ${resp.status}`);
  return Buffer.from(await resp.arrayBuffer());
};

type Retry = (fn: () => Promise<Buffer>) => Promise<Buffer>;

async function speakNative(
  language: 'Arabic' | 'Hebrew', voice: string, text: string, rate: number, retry: Retry = fn => fn(),
): Promise<{ audio: Buffer; engine: VoiceEngine }> {
  // A line with nothing to pronounce (only punctuation or emoji) would come back empty.
  if (!/[\p{L}\p{N}]/u.test(text)) return { audio: Buffer.alloc(0), engine: 'edge' };

  try {
    return { audio: await retry(() => edgeSpeak(voice, text, rate)), engine: 'edge' };
  } catch (edgeError: any) {
    const why = edgeError?.message || String(edgeError);
    if (!process.env.AZURE_SPEECH_KEY) {
      throw new NativeVoiceError(language, `Edge TTS failed (${why}) and the Azure backup is off: AZURE_SPEECH_KEY is not set`);
    }
    console.warn(`Edge TTS failed (${why}), using the Azure backup`);
    try {
      return { audio: await azureSpeak(voice, text, rate), engine: 'azure' };
    } catch (azureError: any) {
      throw new NativeVoiceError(language, `Edge TTS failed (${why}) and the Azure backup failed (${azureError?.message}). Check AZURE_SPEECH_KEY and AZURE_SPEECH_REGION`);
    }
  }
}

export const speakArabic = (text: string, male: boolean, rate: number, retry?: Retry) =>
  speakNative('Arabic', male ? ARABIC_VOICES.male : ARABIC_VOICES.female, spokenSpelling(text), rate, retry);

export const speakHebrew = (text: string, male: boolean, rate: number, retry?: Retry) =>
  speakNative('Hebrew', male ? HEBREW_VOICES.male : HEBREW_VOICES.female, text, rate, retry);
