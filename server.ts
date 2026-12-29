import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Modality } from '@google/genai';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import dotenv from 'dotenv';
import pg from 'pg';
import { canSlowDown, slowDown } from './audioSpeed';
import { ARABIC_VOICES, HEBREW_VOICES, isArabicText, isHebrewText, NativeVoiceError, speakArabic, speakHebrew, type VoiceEngine } from './nativeTts';
import { ARABIC_FEMALE_NAMES, ARABIC_MALE_NAMES } from './src/arabicNames';
import { buildIndex, searchIndex, type SearchIndex } from './src/librarySearch';
import { dialogueOnly } from './src/transcriptParse';
import { MAX_PICTURES } from './src/pictures';
import { type Gender, type Guess, isDialogue, resolveGenders, speakerKey, speakerLabels, toVoiceTurns } from './src/speakerVoices';

dotenv.config({ path: '.env.local' });
dotenv.config();

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Detect Gemini rate-limit errors regardless of SDK error shape
const isRateLimit = (e: any) =>
  e?.status === 429 ||
  e?.code === 429 ||
  Number(e?.status) === 429 ||
  String(e?.message).includes('429') ||
  String(e?.message).includes('RESOURCE_EXHAUSTED') ||
  String(e?.status).includes('RESOURCE_EXHAUSTED');

// Call Gemini with automatic retry on rate limit.
// maxWaitMs caps total retry time to stay within Railway's request timeout.
async function geminiWithRetry<T>(fn: () => Promise<T>, maxRetries = 4, retryWaitMs = 35000): Promise<T> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      if (isRateLimit(e) && attempt < maxRetries) {
        console.log(`Rate limit hit, waiting ${retryWaitMs / 1000}s (attempt ${attempt + 1})...`);
        await sleep(retryWaitMs);
      } else {
        throw e;
      }
    }
  }
  throw new Error('Max retries exceeded');
}

// Microsoft Edge TTS rate-limits (429) when too many WebSockets open at once from one IP.
// Cap simultaneous connections across ALL requests; a releasing call hands its slot to the next waiter.
const TTS_MAX_CONCURRENT = 5;
let ttsActive = 0;
const ttsWaiters: (() => void)[] = [];
async function withTtsSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (ttsActive >= TTS_MAX_CONCURRENT) await new Promise<void>(resolve => ttsWaiters.push(resolve));
  else ttsActive++;
  try {
    return await fn();
  } finally {
    const next = ttsWaiters.shift();
    if (next) next(); else ttsActive--;
  }
}

async function ttsWithRetry<T>(fn: () => Promise<T>, maxRetries = 4, shouldStop?: () => boolean): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTtsSlot(fn);
    } catch (e: any) {
      if (attempt >= maxRetries || shouldStop?.()) throw e;
      await sleep(1500 * 2 ** attempt + Math.random() * 1000);
    }
  }
}

// Run fn over items with at most `limit` in flight, keeping result order; stops starting new items after a failure.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]); } catch (e) { failed = true; throw e; }
    }
  }));
  return out;
}


const port = process.env.PORT ? parseInt(process.env.PORT) : 3000;

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false });

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS podcasts (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      transcript TEXT,
      vocabulary TEXT,
      audio_data TEXT,
      level TEXT,
      host_count TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS description TEXT`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS speech_speed INTEGER`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS duration INTEGER`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS grammar_tips JSONB`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS language TEXT DEFAULT 'english'`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS content_mode TEXT DEFAULT 'podcast'`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS topic TEXT`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS worksheet TEXT`);
  await pool.query(`ALTER TABLE podcasts ADD COLUMN IF NOT EXISTS source_urls JSONB`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS usage_log (
      id SERIAL PRIMARY KEY,
      ts TIMESTAMP DEFAULT NOW(),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      input_units INTEGER DEFAULT 0,
      output_units INTEGER DEFAULT 0,
      cost_usd NUMERIC(10,6) DEFAULT 0,
      note TEXT
    )
  `);
}

// Cost rates (USD per unit)
const COST = {
  'claude-haiku-4-5-in':  0.80  / 1_000_000,
  'claude-haiku-4-5-out': 4.00  / 1_000_000,
  'claude-sonnet-4-6-in': 3.00  / 1_000_000,
  'claude-sonnet-4-6-out':15.00 / 1_000_000,
  'claude-opus-5-6-in':   4.00  / 1_000_000,
  'claude-opus-5-6-out':  20.00 / 1_000_000,
  'openai-tts-1':         15.00 / 1_000_000, // per character
};
async function logUsage(provider: string, model: string, inputUnits: number, outputUnits: number, note?: string) {
  try {
    const inKey  = `${model}-in`  as keyof typeof COST;
    const outKey = `${model}-out` as keyof typeof COST;
    const ttsKey = model          as keyof typeof COST;
    const cost = (COST[inKey] ?? COST[ttsKey] ?? 0) * inputUnits + (COST[outKey] ?? 0) * outputUnits;
    await pool.query(
      `INSERT INTO usage_log (provider, model, input_units, output_units, cost_usd, note) VALUES ($1,$2,$3,$4,$5,$6)`,
      [provider, model, inputUnits, outputUnits, cost, note ?? null]
    );
  } catch { /* non-critical */ }
}

// Shared Gemini client defined on the server side
// We set 'User-Agent' header to 'aistudio-build' in httpOptions for telemetry.
const _anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const anthropic = {
  messages: {
    create: async (params: any) => {
      const msg = await _anthropic.messages.create(params);
      const model = params.model as string;
      logUsage('anthropic', model, msg.usage.input_tokens, msg.usage.output_tokens);
      return msg;
    }
  }
};
let _openai: OpenAI | null = null;
const openai = { audio: { speech: { create: (...args: any[]) => {
  if (!_openai) _openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return _openai.audio.speech.create(...args);
}}}};


const splitForOpenAi = (text: string, max = 4000): string[] => {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = '';
  for (const s of text.split(/(?<=[.!?؟])\s+/)) {
    if (cur && (cur + ' ' + s).length > max) { out.push(cur); cur = s; } else cur = cur ? cur + ' ' + s : s;
  }
  if (cur) out.push(cur);
  return out.flatMap(c => c.length > max ? c.match(new RegExp(`.{1,${max}}`, 'gs')) || [] : [c]);
};

// Everything the app writes in Arabic is the spoken language, never the formal one
const SPOKEN_ARABIC = 'Use only everyday spoken Lebanese Arabic, the way people in Beirut say it (for example هلق، بدي، شو، ليش، هيك، منيح، كتير، إنتو، تنين، تلاتة). Never use Modern Standard (formal) Arabic (not نعم، ماذا، لماذا، الذي، التي، سوف، جداً، أنتن; for "yes" say إيه) and never Egyptian, Iraqi or Gulf words (not دلوقتي، عايز، إزاي، شنو، أكو، هسّة، وايد, and say شي for "thing", not حاجة). Use only real words that Lebanese people say: never invent a word, and when unsure use a simpler one. Talk the way friends talk at home, never the way news readers, journalists, officials or textbooks do: ولا not أو, لأنو not لأن, كمان not أيضاً, صار not حدث. This covers every Arabic word you write: titles, dialogue, vocabulary, explanations and examples. Write numbers and years as spoken Lebanese words, not digits.';

// The small model used elsewhere mixed formal, Egyptian and Iraqi words into Arabic and made words up,
// so anything written in Arabic goes to a stronger one.
const ARABIC_WRITER = 'claude-opus-5-6';
const ARABIC_BACKUP = 'claude-sonnet-4-6';
// Reads the text in photos. The small model got Hebrew words wrong even in clear print.
const PICTURE_READER = 'claude-sonnet-4-6';
const messageText = (msg: any): string =>
  msg.content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');

const writeArabic = async (content: any): Promise<string> => {
  const messages = [{ role: 'user', content }];
  const started = Date.now();
  const done = (model: string, text: string) => {
    console.log(`Arabic text written by ${model} in ${Math.round((Date.now() - started) / 1000)}s`);
    return text;
  };
  try {
    const msg: any = await anthropic.messages.create({ model: ARABIC_WRITER, max_tokens: 16000, output_config: { effort: 'medium' }, messages });
    const text = messageText(msg);
    if (msg.stop_reason === 'end_turn' && text.trim()) return done(ARABIC_WRITER, text);
    console.warn(`Arabic writer stopped early (${msg.stop_reason}), using ${ARABIC_BACKUP}`);
  } catch (error: any) {
    console.warn(`Arabic writer failed (${error?.message || error}), using ${ARABIC_BACKUP}`);
  }
  const msg = await anthropic.messages.create({ model: ARABIC_BACKUP, max_tokens: 8192, messages });
  return done(ARABIC_BACKUP, messageText(msg));
};

// How an Arabic script should sound, on top of the spoken words themselves.
const ARABIC_CHAT = 'The speakers are close friends from Beirut chatting on the sofa, not presenters. Never sound like the news, a journalist, an official or a lesson: no welcoming listeners, no announcing the topic, no summing up, no formal sign-off. Start and end the way friends do. When the subject is news or an article, do not report it: tell it the way you would tell a friend what you heard, in everyday words, with your reaction. Use short sentences and the small words of real talk (يعني، طيب، عن جد، والله) without overdoing it. Higher levels get richer everyday expressions and slang, never more formal language.';

// Lines of a script before the vocabulary chart, to check that a rewrite kept every one.
const scriptLines = (script: string): number =>
  script.split(/VOCABULARY CHART/i)[0].split('\n').filter(line => line.trim()).length;

// The words a rewrite replaced, for the log.
const changedWords = (before: string, after: string): string[] => {
  const a = before.split(/\s+/), b = after.split(/\s+/);
  const same = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) same[i][j] = a[i] === b[j] ? same[i + 1][j + 1] + 1 : Math.max(same[i + 1][j], same[i][j + 1]);
  }
  const changes: string[] = [];
  let out: string[] = [], added: string[] = [], i = 0, j = 0;
  const flush = () => {
    if (out.length || added.length) changes.push(`${out.join(' ')} → ${added.join(' ')}`);
    out = []; added = [];
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { flush(); i++; j++; }
    else if (j >= b.length || (i < a.length && same[i + 1][j] >= same[i][j + 1])) out.push(a[i++]);
    else added.push(b[j++]);
  }
  flush();
  return changes;
};

// A second read of an Arabic script for anything that still sounds like the news or a book.
const toEverydayArabic = async (script: string): Promise<string> => {
  const started = Date.now();
  try {
    const msg: any = await anthropic.messages.create({
      model: ARABIC_WRITER,
      max_tokens: 16000,
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: `You are from Beirut. The script below should sound exactly like friends chatting, but parts of it may still sound like a news reader, a journalist, an official or a book. Read it word by word and change every such word, verb form, connector or sentence into what you would really say out loud to a friend. ${SPOKEN_ARABIC} Keep the meaning and the level of difficulty. Keep the same lines in the same order, the speaker names, the TITLE and DESCRIPTION labels, the English lines, and the layout of the VOCABULARY CHART with its Hebrew. Return only the whole script.\n\n${script}` }],
    });
    const edited = messageText(msg).trim();
    if (msg.stop_reason !== 'end_turn' || scriptLines(edited) !== scriptLines(script) || /VOCABULARY CHART/i.test(edited) !== /VOCABULARY CHART/i.test(script)) {
      console.warn(`Arabic second read changed the layout (${msg.stop_reason}), keeping the first draft`);
      return script;
    }
    const changes = changedWords(script, edited);
    console.log(`Arabic second read: ${changes.length} changes in ${Math.round((Date.now() - started) / 1000)}s: ${changes.slice(0, 40).join(' | ')}`);
    return edited;
  } catch (error: any) {
    console.warn(`Arabic second read failed (${error?.message || error}), keeping the first draft`);
    return script;
  }
};

// Arabic speech (podcasts and read-aloud) with native voices
const arabicAudio = async (text: string, male: boolean, rate: number, engines: Set<VoiceEngine>): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for (const chunk of splitForOpenAi(text, 1500)) {
    const { audio, engine } = await speakArabic(chunk, male, rate, fn => ttsWithRetry(fn, 3));
    engines.add(engine);
    parts.push(audio);
  }
  return Buffer.concat(parts);
};

// Made at normal speed and slowed with ffmpeg, like the OpenAI voices, so slow speech has no echo. The pass
// also gives the lines the same format as OpenAI's, for scripts that mix Hebrew and English lines.
const hebrewAudio = async (text: string, male: boolean, rate: number, engines: Set<VoiceEngine>): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for (const chunk of splitForOpenAi(text, 1500)) {
    const { audio, engine } = await speakHebrew(chunk, male, 1, fn => ttsWithRetry(fn, 3));
    engines.add(engine);
    if (audio.length) parts.push(await slowDown(audio, rate).catch(error => {
      console.error('Could not process the Hebrew speech, kept it as made:', error?.message || error);
      return audio;
    }));
  }
  return Buffer.concat(parts);
};

const logNative = (language: 'Arabic' | 'Hebrew', engines: Set<VoiceEngine>, chars: number, note: string) => {
  const azure = engines.has('azure');
  const voices = language === 'Arabic' ? ARABIC_VOICES : HEBREW_VOICES;
  console.log(`${language} audio: ${[...engines].join('+')} (${voices.female}, ${voices.male}), ${chars} chars, ${note}`);
  logUsage(azure ? 'azure' : 'microsoft', azure ? 'azure-tts' : 'edge-tts', chars, 0, note);
};

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    }
  }
});

async function startServer() {
  await initDb();

  const app = express();
  app.use(express.json({ limit: '100mb' }));

  // Generate a short description from a title
  app.post('/api/generate-description', async (req, res) => {
    try {
      const { title } = req.body;
      const msg = await anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 100,
        messages: [{ role: 'user', content: `Write a 1-2 sentence description for a podcast episode titled "${title}". Be concise and engaging. Return only the description, no quotes, no extra text.` }],
      });
      const description = (msg.content[0] as { type: string; text: string }).text.trim();
      res.json({ description });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Save a podcast
  app.post('/api/podcasts', async (req, res) => {
    try {
      const { title, transcript, vocabulary, audioData, level, hostCount, speechSpeed, duration, grammarTips, language, contentMode, sourceUrls } = req.body;
      const result = await pool.query(
        'INSERT INTO podcasts (title, transcript, vocabulary, audio_data, level, host_count, speech_speed, duration, grammar_tips, language, content_mode, source_urls) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, title, level, host_count, speech_speed, duration, created_at',
        [title, transcript, vocabulary, audioData, level, hostCount, speechSpeed ?? 100, duration ?? null, grammarTips ? JSON.stringify(grammarTips) : null, language ?? 'english', contentMode ?? 'podcast', sourceUrls ? JSON.stringify(sourceUrls) : null]
      );
      let topic = 'Education & Culture';
      if (contentMode === 'roleplay' || contentMode === 'phonecall') {
        topic = 'Role Play';
      } else if (transcript) {
        try {
          const topicMsg = await anthropic.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 20,
            messages: [{ role: 'user', content: `Read this transcript and pick exactly ONE category that best fits it. Return ONLY the category name, nothing else.\n\nCategories: World Events & Politics, Business & Economy, Science & Technology, Health & Psychology, Education & Culture, Travel & Places, Role Play\n\nTranscript:\n${(transcript as string).slice(0, 2000)}` }],
          });
          const raw = ((topicMsg.content[0] as any).text || '').trim();
          const valid = ['World Events & Politics','Business & Economy','Science & Technology','Health & Psychology','Education & Culture','Travel & Places','Role Play'];
          topic = valid.find(t => raw.includes(t)) || 'Education & Culture';
        } catch { topic = 'Education & Culture'; }
      }
      await pool.query('UPDATE podcasts SET topic = $1 WHERE id = $2', [topic, result.rows[0].id]);
      indexed = null;
      res.json({ ...result.rows[0], topic });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Podcasts saved before the language was recorded all read as English
  const languageFromText = (saved: string | null, sample: string | null) => {
    if (saved && saved !== 'english') return saved;
    const count = (re: RegExp) => sample?.match(re)?.length ?? 0;
    const latin = count(/[A-Za-z]/g);
    if (count(/[\u0620-\u064A]/g) > latin) return 'arabic';
    if (count(/[\u05D0-\u05EA]/g) > latin) return 'hebrew';
    return 'english';
  };

  // Search index over every transcript, rebuilt after a change and every few minutes
  let indexed: { at: number; index: Promise<SearchIndex> } | null = null;
  const searchableLibrary = () => {
    if (!indexed || Date.now() - indexed.at > 5 * 60_000) {
      const index = pool.query('SELECT id, title, description, topic, transcript FROM podcasts ORDER BY created_at DESC')
        .then(result => buildIndex(result.rows.map(r => ({
          id: r.id,
          about: `${r.title} ${r.description ?? ''} ${r.topic ?? ''}`,
          text: dialogueOnly(r.transcript ?? ''),
        }))));
      index.catch(() => { indexed = null; });
      indexed = { at: Date.now(), index };
    }
    return indexed.index;
  };

  // Search titles, descriptions, categories and everything said
  app.get('/api/search', async (req, res) => {
    try {
      const query = String(req.query.q ?? '').slice(0, 200);
      res.json(searchIndex(await searchableLibrary(), query));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // List all podcasts
  app.get('/api/podcasts', async (req, res) => {
    try {
      const result = await pool.query('SELECT id, title, description, level, host_count, speech_speed, duration, created_at, content_mode, topic, worksheet, source_urls, language, LEFT(transcript, 3000) AS sample FROM podcasts ORDER BY created_at DESC');
      res.json(result.rows.map(({ sample, ...row }) => ({ ...row, language: languageFromText(row.language, sample) })));
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Update podcast title and description
  app.put('/api/podcasts/:id', async (req, res) => {
    try {
      const { title, description } = req.body;
      const result = await pool.query(
        'UPDATE podcasts SET title = $1, description = $2 WHERE id = $3 RETURNING id, title, description, level, host_count, created_at',
        [title, description, req.params.id]
      );
      if (!result.rows[0]) return res.status(404).json({ error: 'Not found' });
      indexed = null;
      res.json(result.rows[0]);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Get a single podcast (with audio)
  app.get('/api/podcasts/:id', async (req, res) => {
    try {
      const result = await pool.query('SELECT * FROM podcasts WHERE id = $1', [req.params.id]);
      if (!result.rows[0]) return res.status(404).json({ error: 'Not found' });
      const row = result.rows[0];
      res.json({ ...row, language: languageFromText(row.language, row.transcript?.slice(0, 3000) ?? null) });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Delete a podcast
  app.delete('/api/podcasts/:id', async (req, res) => {
    try {
      await pool.query('DELETE FROM podcasts WHERE id = $1', [req.params.id]);
      indexed = null;
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Backfill topics for all podcasts that don't have one yet
  app.post('/api/admin/backfill-topics', async (req, res) => {
    try {
      const { rows: podcasts } = await pool.query('SELECT id, transcript, content_mode FROM podcasts WHERE topic IS NULL');
      let updated = 0;
      for (const podcast of podcasts) {
        try {
          let topic: string;
          if (podcast.content_mode === 'roleplay' || podcast.content_mode === 'phonecall') {
            topic = 'Role Play';
          } else {
            const topicMsg = await anthropic.messages.create({
              model: 'claude-haiku-4-5',
              max_tokens: 20,
              messages: [{ role: 'user', content: `Read this transcript and pick exactly ONE category that best fits it. Return ONLY the category name, nothing else.\n\nCategories: World Events & Politics, Business & Economy, Science & Technology, Health & Psychology, Education & Culture, Travel & Places, Role Play\n\nTranscript:\n${(podcast.transcript as string).slice(0, 2000)}` }],
            });
            const raw = ((topicMsg.content[0] as any).text || '').trim();
            const valid = ['World Events & Politics','Business & Economy','Science & Technology','Health & Psychology','Education & Culture','Travel & Places','Role Play'];
            topic = valid.find(t => raw.includes(t)) || 'Education & Culture';
          }
          await pool.query('UPDATE podcasts SET topic = $1 WHERE id = $2', [topic, podcast.id]);
          updated++;
        } catch (err: any) {
          console.error(`Failed to classify podcast ${podcast.id}:`, err?.message || err);
        }
        await sleep(300);
      }
      res.json({ updated, total: podcasts.length });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // API Route for generating the script
  app.post('/api/generate-script', async (req, res) => {
    try {
      const {
        subject,
        sourceType,
        contentMode,
        articleSourceType,
        articleText,
        articleText2,
        articleUrl,
        articleUrl2,
        specificWords,
        length,
        level,
        hostCount,
        speakerNames,
        language,
        spanishDialect,
      } = req.body;

      const defaultHost1 = language === 'turkish' ? 'Elif' : language === 'spanish' && spanishDialect === 'argentina' ? 'Valentina' : language === 'spanish' ? 'Isabel' : language === 'french' ? 'Camille' : language === 'arabic' ? ARABIC_FEMALE_NAMES[0] : language === 'italian' ? 'Giulia' : language === 'dutch' ? 'Fleur' : language === 'hebrew' ? 'נועה' : 'Alex';
      const defaultHost2 = language === 'turkish' ? 'Mehmet' : language === 'spanish' && spanishDialect === 'argentina' ? 'Matías' : language === 'spanish' ? 'Alejandro' : language === 'french' ? 'Lucas' : language === 'arabic' ? ARABIC_MALE_NAMES[0] : language === 'italian' ? 'Marco' : language === 'dutch' ? 'Joost' : language === 'hebrew' ? 'עומר' : 'Sam';
      const host1 = speakerNames?.host1 || defaultHost1;
      const host2 = speakerNames?.host2 || defaultHost2;

      const isSubjectMode = sourceType === 'subject';
      let prompt = '';
      let tools: any[] = [];

      if (contentMode === 'phonecall') {
        prompt = `Create a phone call script between two speakers: ${host1} (Female, the one receiving the call) and ${host2} (Male, the one calling).\n\nWhat the call is about: ${subject}`;
        tools = [];
      } else if (contentMode === 'roleplay') {
        prompt = `Create a role play script between two speakers: ${host1} (Female) and ${host2} (Male).\n\nScenario: ${subject}`;
        tools = [];
      } else if (isSubjectMode) {
        prompt = `Generate a podcast script about "${subject}".`;
        tools = [];
      } else if (articleSourceType === 'url') {
        // Fetch URL content server-side and pass as text to Claude
        const fetchArticle = async (url: string): Promise<string> => {
          // Use Jina Reader to extract clean article text — handles BBC, paywalls, cookie walls
          const jinaUrl = `https://r.jina.ai/${url}`;
          const r = await fetch(jinaUrl, {
            headers: {
              'Accept': 'text/plain',
              'X-Return-Format': 'text',
              ...(process.env.JINA_API_KEY ? { 'Authorization': `Bearer ${process.env.JINA_API_KEY}` } : {}),
            },
          });
          if (!r.ok) throw new Error(`Could not fetch article (${r.status}): ${url}`);
          const text = await r.text();
          if (text.length < 100) throw new Error(`Article content too short — the page may be blocked: ${url}`);
          return text.slice(0, 12000);
        };

        let fetchedText1 = '';
        let fetchedText2 = '';
        try { fetchedText1 = await fetchArticle(articleUrl); } catch (e: any) {
          return res.status(400).json({ error: `ERROR: COULD NOT ACCESS LINK — ${e.message}` });
        }
        if (articleUrl2) {
          try { fetchedText2 = await fetchArticle(articleUrl2); } catch { /* ignore second URL failure */ }
        }

        prompt = `Generate a podcast script based on the following article content:

--- ARTICLE 1 START ---
${fetchedText1}
--- ARTICLE 1 END ---
${fetchedText2 ? `\n--- ARTICLE 2 START ---\n${fetchedText2}\n--- ARTICLE 2 END ---` : ''}

The podcast should summarize and discuss the key points of the article(s) in an engaging way.`;
        tools = [];
      } else {
        prompt = `Generate a podcast script based on the following article(s):
        
        --- ARTICLE 1 START ---
        ${articleText}
        --- ARTICLE 1 END ---
        
        ${articleText2 ? `
        --- ARTICLE 2 START ---
        ${articleText2}
        --- ARTICLE 2 END ---
        ` : ''}
        
        The podcast should summarize and discuss the key points of these articles in an engaging way.`;
      }

      if (specificWords) {
        prompt += `\n\nPlease make sure to include these specific words or phrases: ${specificWords}.`;
      }

      // The Arabic voices get through about half as many words a minute as the English ones.
      const wordsPerMinute = language === 'arabic' ? 80 : 150;

      const userPrompt = `${prompt}

Target Length: EXACTLY ${length} minutes of spoken audio. Write between ${length * wordsPerMinute} and ${length * wordsPerMinute * 1.1} words of actual dialogue (not counting speaker labels). Do not write fewer OR more words than this range.
${language === 'arabic' ? 'Arabic' : 'English'} Level: ${level} (CEFR).
${contentMode === 'roleplay' || contentMode === 'phonecall'
  ? `The script MUST be a ${contentMode === 'phonecall' ? 'phone call dialogue' : 'role play dialogue'} between ${host1} (Female) and ${host2} (Male). ${contentMode === 'phonecall' ? 'It should sound like a real phone call: natural greetings, slight informality, realistic back-and-forth. One speaker initiates the call, the other picks up.' : 'They should act out the scenario naturally and conversationally.'}`
  : hostCount === 'two'
    ? `The script MUST be a dialogue between two hosts: ${host1} (Female) and ${host2} (Male).`
    : `The script MUST be a monologue by a single host: ${host1} (Female).`
}
${contentMode !== 'roleplay' && contentMode !== 'phonecall' ? `Today's date: ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}. Use this to correctly describe whether events are past, happening now, or upcoming — but do NOT mention or state the date in the script itself.` : ''}

IMPORTANT:
1. Start your response with a short, catchy title for this podcast episode on the first line, formatted as "TITLE: [Your Title]".${language !== 'english' ? ` Write the title in ${language === 'arabic' ? 'Arabic' : language === 'spanish' ? 'Spanish' : language === 'french' ? 'French' : language === 'italian' ? 'Italian' : language === 'dutch' ? 'Dutch' : language === 'hebrew' ? 'Hebrew' : 'Turkish'} first, then on the next line write "TITLE_EN: [English translation of the title]".` : ''}
2. On the very next line, write the DESCRIPTION formatted as "DESCRIPTION: [Your Description]". ${isSubjectMode ? 'Write the topic/subject in NO MORE THAN 6 WORDS.' : 'Write ONLY the original title of the article (as it appears in the source), nothing else.'}
3. After the ${hostCount === 'two' ? 'dialogue' : 'monologue'}, include a section titled exactly "VOCABULARY CHART" (always in English, never translated) containing exactly ${language === 'spanish' && (level === 'B1' || level === 'B2' || level === 'C1') ? '15' : '10'} interesting words, phrases, or idioms used in the script.
${language === 'italian'
  ? `3. For each vocabulary item, provide a simple explanation/definition in Italian in the format: "Word/Phrase = Explanation".`
  : (level === 'A1' || level === 'A2')
    ? (language === 'arabic'
      ? `3. For each vocabulary item, provide (1) a simple explanation in Levantine Arabic, (2) the Arabic word/phrase written phonetically using Hebrew letters so Hebrew speakers can pronounce it, and (3) a Hebrew translation of the word/phrase itself (not the explanation). Format: "Word/Phrase = Arabic explanation — פונטיקה בעברית — תרגום עברי של המילה עצמה".`
      : `3. For each vocabulary item, provide a simple explanation in ${language === 'spanish' ? 'Spanish' : language === 'french' ? 'French' : language === 'turkish' ? 'Turkish' : language === 'dutch' ? 'Dutch' : language === 'hebrew' ? 'Hebrew' : 'English'} and then a Hebrew translation of the word/phrase itself (not the explanation), in this format: "Word/Phrase = Explanation — תרגום עברי של המילה עצמה".`)
    : (language === 'arabic'
      ? `3. For each vocabulary item, provide (1) a simple explanation in Levantine Arabic and (2) a Hebrew translation of the word/phrase itself (not the explanation). Format: "Word/Phrase = Arabic explanation — תרגום עברי של המילה עצמה".`
      : `3. For each vocabulary item, provide a simple explanation in ${language === 'spanish' ? 'Spanish' : language === 'french' ? 'French' : language === 'turkish' ? 'Turkish' : language === 'dutch' ? 'Dutch' : language === 'hebrew' ? 'Hebrew' : 'English'} and then a Hebrew translation of the word/phrase itself (not the explanation), in this format: "Word/Phrase = Explanation — תרגום עברי של המילה עצמה".`)
}

Format:
TITLE: [Short Title]
${host1}: [Text]
${hostCount === 'two' ? `${host2}: [Text]` : ''}
...

VOCABULARY CHART
1. Word/Phrase = Explanation
2. Word/Phrase = Explanation
...

Keep the conversation natural and engaging. Do not include any stage directions or non-spoken text.`;

      const finalUserPrompt = language === 'spanish'
        ? userPrompt + (spanishDialect === 'argentina'
            ? '\n\nIMPORTANT: Write the ENTIRE podcast script in Argentine Spanish (Rioplatense dialect). All dialogue, vocabulary chart, and content must be in Spanish. Avoid English loanwords that contain "sh" sounds (e.g. use "compras" instead of "shopping", "programa" instead of "show"). If an English term is unavoidable, rephrase or use the closest Spanish equivalent.'
            : '\n\nIMPORTANT: Write the ENTIRE podcast script in Spanish. All dialogue, vocabulary chart, and content must be in Spanish.')
        : language === 'french'
        ? userPrompt + '\n\nIMPORTANT: Write the ENTIRE podcast script in French. All dialogue, vocabulary chart, and content must be in French.'
        : language === 'arabic'
        ? userPrompt + `\n\nIMPORTANT: Write the ENTIRE podcast script in spoken Lebanese Arabic. All dialogue, vocabulary chart, and content must be in Arabic. ${SPOKEN_ARABIC} ${ARABIC_CHAT} Write the speakers' names exactly as given above, in the line labels and whenever they are mentioned. Give any invented person an Arab name, but never rename real people.`
        : language === 'turkish'
        ? userPrompt + '\n\nIMPORTANT: Write the ENTIRE podcast script in Turkish (Istanbul dialect). All dialogue, vocabulary chart, and content must be in Turkish.'
        : language === 'italian'
        ? userPrompt + '\n\nIMPORTANT: Write the ENTIRE podcast script in Italian. All dialogue, vocabulary chart, and content must be in Italian.'
        : language === 'dutch'
        ? userPrompt + '\n\nIMPORTANT: Write the ENTIRE podcast script in Dutch. All dialogue, vocabulary chart, and content must be in Dutch.'
        : language === 'hebrew'
        ? userPrompt + '\n\nIMPORTANT: Write the ENTIRE podcast script in Hebrew. All dialogue, vocabulary chart, and content must be in Hebrew.'
        : userPrompt;

      let fullText: string;
      if (language === 'arabic') {
        fullText = await toEverydayArabic(await writeArabic(finalUserPrompt));
      } else {
        const scriptMsg = await anthropic.messages.create({
          model: 'claude-haiku-4-5',
          max_tokens: 4096,
          temperature: 0.7,
          messages: [{ role: 'user', content: finalUserPrompt }],
        });
        fullText = (scriptMsg.content[0] as { type: string; text: string }).text || '';
      }

      // Extract publication/source name from article content (only for article-based, non-roleplay podcasts)
      let sourceName = '';
      if (sourceType !== 'subject' && contentMode !== 'roleplay' && contentMode !== 'phonecall') {
        try {
          const articleContent = articleSourceType === 'url'
            ? (prompt.match(/--- ARTICLE 1 START ---\n([\s\S]*?)\n--- ARTICLE 1 END ---/)?.[1] || '').slice(0, 3000)
            : (articleText || '').slice(0, 3000);
          if (articleContent.trim()) {
            const sourceMsg = await anthropic.messages.create({
              model: 'claude-haiku-4-5',
              max_tokens: 60,
              messages: [{
                role: 'user',
                content: `Look at this article text and identify the name of the publication or website that published it (e.g. "The New York Times", "Ynet", "BBC"). Return ONLY the publication name as plain text, nothing else. If you cannot identify a publication name, return NONE.\n\nArticle: ${articleContent}`,
              }],
            });
            const answer = ((sourceMsg.content[0] as { type: string; text: string }).text || '').trim();
            // Anything but a short name is the model explaining that it found none.
            sourceName = /^none\b/i.test(answer) || answer.split(/\s+/).length > 6 ? '' : answer;
          }
        } catch {
          sourceName = '';
        }
      }

      res.json({ fullText, sourceName });
    } catch (error: any) {
      console.error("Script generation failed on server:", error);
      res.status(error?.status || 500).json({ error: error?.message || String(error) });
    }
  });

  // Generate grammar tips for a transcript
  app.post('/api/generate-grammar', async (req, res) => {
    try {
      const { transcript, level, language, contentMode } = req.body;

      const grammarByLevel: Record<string, string> = {
        A1: 'verb to be, present simple, basic nouns, basic adjectives',
        A2: 'verb to be, past simple, present simple',
        B1: 'verb to be, past simple, present simple, present progressive, prepositions, passive voice (simple tenses only), modal verbs',
        B2: 'present perfect, present perfect progressive, passive in all tenses (passive simple, passive progressive, passive perfect, etc.), modal verbs (advanced usage)',
        C1: 'present perfect, present perfect progressive, passive in all tenses, modal verbs (advanced usage), conditionals (all types), reported speech',
        C2: 'conditionals, reported speech, mixed tenses, inversion, subjunctive, cleft sentences, advanced modal verbs, complex passive structures',
      };
      const allowedPatterns = grammarByLevel[level] || grammarByLevel['B2'];
      const grammarPrompt = `You are an expert English grammar teacher. Read the podcast transcript below and identify 1 or 2 grammar patterns from this allowed list: ${allowedPatterns}. Return 2 if you can find 2 clear examples, otherwise return 1. Never return an empty array — always return at least 1.

PREPOSITIONS GUIDANCE (when "prepositions" is in the allowed list):
- Prepositions here means time and place prepositions: "in" (in the morning, in 2024, in summer), "on" (on Monday, on the weekend, on the street), "at" (at school, at home, at night, at the weekend).
- Occasionally choose prepositions as one of the 2 tips (not every time — vary it with verb tenses across podcasts).
- When you do choose prepositions, the examples should contrast in/on/at to help learners understand when to use each.

STRICT RULES:
- For Spanish A1: ONLY teach present simple tense or basic noun/adjective patterns. NEVER teach past simple, past continuous, or any other past tense. Keep everything at the most basic beginner level possible.
- NEVER teach perfect tenses for levels A1, A2, or B1.
- For B1 passive voice: ONLY use simple tenses (e.g. "is made", "was built"). NEVER use passive perfect ("has been made", "had been built") or passive progressive ("is being made") in the examples — those are too advanced for B1. The 3 examples (positive, negative, question) must all use simple passive only.
- The podcastExample sentence MUST genuinely come from the transcript and contain the grammar pattern you name. Double-check before choosing.
- For present simple: the sentence must use the BASE FORM of the verb (e.g. "they play", "she plays", "companies use"). DO NOT pick sentences with "have/has + past participle" — that is present perfect, not present simple.
- For present perfect: the sentence must contain "have" or "has" + past participle (e.g. "have reduced", "has grown"). Verify the verb form before choosing.
- Present progressive requires a form of "to be" + verb+ing (e.g. "is playing", "are running"). Do NOT label a sentence as present progressive if it does not contain is/am/are + verb+ing.
- Present simple uses the base form of the verb (e.g. "they play", "she plays"). Do not confuse it with progressive or perfect.
- Before finalising each podcastExample, explicitly verify: does this sentence contain the exact grammatical structure I named? If no, search the transcript again.
- Only pick sentences where the grammar pattern is clearly and unambiguously present.
- formulaHighlights must be substrings of formula (exactly as they appear).
- podcastHighlights must be substrings of podcastExample (exactly as they appear).
- examples[].highlights must be substrings of the corresponding sentence.
- examples must always contain exactly 3 items: one positive, one negative, one question — in that order.
- highlights must include the auxiliary/main verb words that show the grammar pattern (e.g. for negative present simple: "doesn't"/"don't" AND the main verb; for questions: the auxiliary "do/does/is/are/have" AND the main verb).
- Return ONLY a raw JSON array, no markdown, no code fences, no extra text.
${language === 'spanish' ? '- The podcast is in SPANISH. The podcastExample must be a Spanish sentence from the transcript. All 3 example sentences (positive, negative, question) must be in Spanish. Explanations (formula, whenToUse) stay in English.' : language === 'french' ? '- The podcast is in FRENCH. The podcastExample must be a French sentence from the transcript. All 3 example sentences (positive, negative, question) must be in French. Explanations (formula, whenToUse) stay in English.' : language === 'arabic' ? '- The podcast is in ARABIC. The podcastExample must be an Arabic sentence from the transcript. All 3 example sentences (positive, negative, question) must be in Arabic. Explanations (formula, whenToUse) stay in English. Teach the grammar of spoken Lebanese. ' + SPOKEN_ARABIC : language === 'turkish' ? '- The podcast is in TURKISH. The podcastExample must be a Turkish sentence from the transcript. All 3 example sentences (positive, negative, question) must be in Turkish. Explanations (formula, whenToUse) stay in English.' : language === 'italian' ? '- The podcast is in ITALIAN. The podcastExample must be an Italian sentence from the transcript. All 3 example sentences (positive, negative, question) must be in Italian. Explanations (formula, whenToUse) stay in English.' : language === 'dutch' ? '- The podcast is in DUTCH. The podcastExample must be a Dutch sentence from the transcript. All 3 example sentences (positive, negative, question) must be in Dutch. Explanations (formula, whenToUse) stay in English.' : language === 'hebrew' ? '- The podcast is in HEBREW. The podcastExample must be a Hebrew sentence from the transcript. All 3 example sentences (positive, negative, question) must be in Hebrew. Explanations (formula, whenToUse) stay in English.' : ''}

[
  {
    "pattern": "Pattern Name (e.g. Passive Progressive)",
    "formula": "structural formula (e.g. is/am/are + being + V3)",
    "formulaHighlights": ["is/am/are", "being", "V3"],
    "whenToUse": "One plain sentence explaining when to use this pattern.",
    "podcastExample": "Exact sentence from the transcript that contains this pattern.",
    "podcastHighlights": ["grammatical", "key words"],
    "examples": [
      { "type": "positive", "sentence": "The company sells products every day.", "highlights": ["sells"] },
      { "type": "negative", "sentence": "The manager doesn't arrive early.", "highlights": ["doesn't", "arrive"] },
      { "type": "question", "sentence": "Do the employees like their job?", "highlights": ["Do", "like"] }
    ]
  }
]

Transcript:
${transcript}`;

      let grammarTips: { pattern: string; formula: string; formulaHighlights: string[]; whenToUse: string; podcastExample: string; podcastHighlights: string[]; examples: { type: string; sentence: string; highlights: string[] }[] }[] = [];
      try {
        const grammarMsg = await anthropic.messages.create({
          model: 'claude-sonnet-4-6',
          max_tokens: 4096,
          temperature: 0.3,
          messages: [{ role: 'user', content: grammarPrompt }],
        });
        const reply = (grammarMsg.content[0] as { type: string; text: string }).text;
        // The model sometimes writes a sentence before or after the JSON, so take just the array.
        grammarTips = JSON.parse(reply.slice(reply.search(/\[\s*\{/), reply.lastIndexOf(']') + 1));
      } catch (grammarErr: any) {
        console.error('Grammar tips generation failed:', grammarErr?.message || grammarErr);
        grammarTips = [];
      }

      res.json({ grammarTips });
    } catch (error: any) {
      console.error('Grammar generation failed on server:', error);
      res.status(500).json({ error: error?.message || String(error) });
    }
  });

  // A woman's and a man's voice per language (Arabic has its own native pair).
  const openAiVoice = (gender: Gender, language: string): string =>
    gender === 'female' ? 'shimmer' : language === 'english' ? 'onyx' : 'echo';

  // Guesses the gender of names the app does not know, using what they say.
  const guessGenders = async (names: string[], script: string): Promise<Record<string, Guess>> => {
    const msg = await anthropic.messages.create({
      model: 'claude-haiku-4-5',
      max_tokens: 500,
      temperature: 0,
      messages: [{ role: 'user', content: `These labels come before colons in a script: ${JSON.stringify(names)}
For each one decide whether it is a woman ("female"), a man ("male"), a speaker whose gender nothing shows ("unknown"), or not a speaker at all, such as a heading or a phrase like "Remember" ("not_a_speaker"). A first name is enough: George is "male" and Emily is "female" even when the script says nothing more. What the script says about a speaker, including gendered grammar, counts above the name. Use "unknown" only for a name used by both women and men, or a label like "Speaker 1", when the script shows nothing.
Reply with only a JSON object mapping each label exactly as given to one of those four words.

Script:
${script.slice(0, 4000)}` }],
    });
    const reply = (msg.content[0] as any).text as string;
    const guesses = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
    console.log(`Speaker genders guessed: ${JSON.stringify(guesses)}`);
    return guesses;
  };

  // Which voices read each turn: all Arabic, or Hebrew turn by turn with OpenAI for the rest.
  type Reader = 'arabic' | 'hebrew' | 'openai';
  const readers = (turns: { text: string }[]): Reader[] => {
    const whole = turns.map(t => t.text).join(' ');
    if (isArabicText(whole)) return turns.map(() => 'arabic');
    const around = isHebrewText(whole);
    return turns.map(t => isHebrewText(t.text, around) ? 'hebrew' : 'openai');
  };

  const logVoices = (where: string, turns: { speaker: string; gender: Gender }[], language: string, read: Reader[]) => {
    const voice = (g: Gender, reader: Reader) => reader === 'arabic' ? ARABIC_VOICES[g] : reader === 'hebrew' ? HEBREW_VOICES[g] : openAiVoice(g, language);
    console.log(`Voices (${where}, ${language}): ${turns.map((t, i) => `${i + 1}.${t.speaker || 'narrator'}=${t.gender}/${voice(t.gender, read[i])}`).join(' ')}`);
  };

  // Audio generation via Microsoft Edge TTS (neural voices)
  app.post('/api/generate-audio', async (req, res) => {
    try {
      const { script, speechSpeed, speakerNames, language, chosenVoices, narratorVoice } = req.body;
      const baseRate = (speechSpeed ?? 100) / 100;
      const rate = Math.min(4, Math.max(0.25, baseRate));

      const PRONUNCIATION_FIXES: [RegExp, string][] = [
        [/\bSagittarius\b/gi, 'Sajittairius'],
        [/\bAries\b/gi, 'Aireez'],
        [/\bKnesset\b/gi, 'Kanesset'],
      ];
      const fixPronunciation = (t: string) =>
        PRONUNCIATION_FIXES.reduce((s, [re, rep]) => s.replace(re, rep), t);

      const openaiTtsLine = async (gender: Gender, text: string): Promise<Buffer> => {
        const parts: Buffer[] = [];
        for (const input of splitForOpenAi(fixPronunciation(text))) {
          const resp = await openai.audio.speech.create({
            model: 'tts-1',
            voice: openAiVoice(gender, language) as any,
            input,
            response_format: 'mp3',
          });
          const spoken = Buffer.from(await resp.arrayBuffer());
          // Slowed afterwards, not with OpenAI's speed setting: that one adds an echo
          parts.push(rate === 1 ? spoken : await slowDown(spoken, rate).catch(error => {
            console.error('Could not slow the speech, kept normal speed:', error?.message || error);
            return spoken;
          }));
        }
        return Buffer.concat(parts);
      };

      // Each speaker gets a woman's or a man's voice: the person's choice, the host it was written for, then the name.
      const genders = await resolveGenders(
        speakerLabels(script),
        { chosen: chosenVoices, female: speakerNames?.host1, male: speakerNames?.host2 },
        names => guessGenders(names, script),
      );
      const entries = toVoiceTurns(script, genders, narratorVoice === 'male' ? 'male' : 'female');

      const read = readers(entries);
      const engines = new Set<VoiceEngine>();
      const audioBuffers = await mapLimit(entries.map((t, i) => ({ ...t, reader: read[i] })), 4, t =>
        t.reader === 'arabic' ? arabicAudio(t.text, t.gender === 'male', rate, engines)
        : t.reader === 'hebrew' ? hebrewAudio(t.text, t.gender === 'male', rate, engines)
        : openaiTtsLine(t.gender, t.text)
      );
      const chars = (reader: Reader) => entries.reduce((s, e, i) => read[i] === reader ? s + e.text.length : s, 0);
      if (chars('arabic')) logNative('Arabic', engines, chars('arabic'), `lang:${language}`);
      if (chars('hebrew')) logNative('Hebrew', engines, chars('hebrew'), `lang:${language}`);
      if (chars('openai')) logUsage('openai', 'openai-tts-1', chars('openai'), 0, `lang:${language}`);

      const combined = Buffer.concat(audioBuffers);
      const engine = [...engines, ...(read.includes('openai') ? ['openai'] : [])].join('+');
      res.set('X-TTS-Engine', engine);
      logVoices('podcast', entries, language, read);
      const voices = [...new Map(entries.map(t => [speakerKey(t.speaker), { speaker: t.speaker, gender: t.gender }])).values()];
      res.json({ base64Pcm: combined.toString('base64'), mimeType: 'audio/mpeg', engine, voices });
    } catch (error: any) {
      console.error('Audio generation failed:', error?.message || error);
      const msg = error?.message || String(error);
      if (error instanceof NativeVoiceError) {
        res.status(503).json({ error: `The ${error.language} voice is unavailable right now. Please try again in a minute.` });
      } else if (/Edge TTS|WebSocket|throttl|rate.?limit/i.test(msg)) {
        res.status(503).json({ error: 'The audio service is busy right now. Please try again in a minute.' });
      } else {
        res.status(503).json({ error: 'Audio generation failed. Please try again.' });
      }
    }
  });


  app.post('/api/generate-worksheet', async (req, res) => {
    try {
      const { title, level, vocabulary, grammarTips, language } = req.body;
      const langName = language === 'spanish' ? 'Spanish' : language === 'french' ? 'French' : language === 'arabic' ? 'Arabic (Levantine)' : language === 'turkish' ? 'Turkish' : language === 'italian' ? 'Italian' : language === 'dutch' ? 'Dutch' : language === 'hebrew' ? 'Hebrew' : 'English';

      const levelDesc: Record<string, string> = {
        A1: 'complete beginners — very short sentences (max 6 words), present simple only, basic matching and fill-in-the-blank with word bank',
        A2: 'elementary — simple sentences, fill-in-blank with word bank, short sentence completion, basic grammar patterns',
        B1: 'intermediate — fuller sentences, gap-fill without word bank, sentence transformation, guided writing prompt (2–3 sentences)',
        B2: 'upper-intermediate — complex sentences, gap-fill, error correction, sentence transformation, short paragraph writing (4–5 sentences)',
        C1: 'advanced — sophisticated vocabulary, error correction, paraphrase/transformation, discussion questions, paragraph writing with argument',
        C2: 'mastery — nuanced vocabulary and idioms, stylistic analysis, complex transformation, extended writing task',
      };
      const levelExercises: Record<string, string> = {
        A1: '3 exercises: (1) match word to meaning — 5 words, (2) fill in the blank with word bank — 5 sentences, (3) grammar fill-in-the-blank — 3 sentences',
        A2: '4 exercises: (1) match word to meaning — 7 words, (2) fill in the blank with word bank — 5 sentences, (3) complete the sentence — 3 sentences, (4) grammar exercise — 4 sentences',
        B1: '4 exercises: (1) vocabulary in context — 8 words, match to definitions, (2) fill in the blank without word bank — 6 sentences, (3) sentence transformation — 4 sentences, (4) guided writing — write 2–3 sentences using given words',
        B2: '5 exercises: (1) vocabulary matching — 8 words, (2) fill in blank without word bank — 6 sentences, (3) error correction — find and fix 5 mistakes, (4) sentence transformation — 4 sentences, (5) short paragraph writing — 4–5 sentences on the podcast topic',
        C1: '5 exercises: (1) advanced vocabulary — 10 words, define or use in a sentence, (2) error correction — 6 sentences, (3) paraphrase/transformation — 5 sentences, (4) discussion questions — 3 open questions related to the topic, (5) writing task — one paragraph arguing a point from the podcast',
        C2: '5 exercises: (1) vocabulary and idioms — 10 items, define or contrast, (2) stylistic/register analysis — 3 sentences to improve or transform, (3) complex sentence transformation — 5 sentences, (4) extended discussion questions — 3 analytical questions, (5) extended writing — one well-structured paragraph with argument and evidence',
      };
      const arabicA1Note = language === 'arabic' && level === 'A1'
        ? `\n- IMPORTANT: This is an Arabic A1 worksheet for beginners who CANNOT yet read Arabic script. For every Arabic word or sentence that appears in the exercises, you MUST show it in TWO ways: (1) the Arabic script, and (2) directly below it a Hebrew-letter transliteration (phonetic reading in Hebrew letters) so the student can pronounce it. Format: Arabic word on one line, then the Hebrew transliteration in parentheses on the next line, e.g. مرحبا and then (מַרְחַבַּא). Apply this to ALL Arabic text in ALL exercises.`
        : '';

      const spokenNote = language === 'arabic' ? `\n- ${SPOKEN_ARABIC}` : '';

      const prompt = `You are creating a ${langName} language learning worksheet for level ${level} students.

Podcast title: ${title}
Vocabulary list: ${vocabulary}
Grammar tip: ${JSON.stringify(grammarTips?.[0] || {})}

Create a complete HTML worksheet. Requirements:
- All exercise instructions must be written in Hebrew
- All ${langName} content (words, sentences, examples) must be in ${langName}${spokenNote}${arabicA1Note}
- The worksheet must be appropriate for ${level} level: ${levelDesc[level] || 'intermediate'}
- Include a title line (the podcast title), a level indicator, and a name/date line in Hebrew at the top
- ${levelExercises[level] || levelExercises['B1']}
- Make it visually clean and printable: white background, clear black text, good spacing, suitable for printing on A4
- Include a @media print stylesheet that sets page margins to 1cm
- Include a visible "🖨️ הדפס / Save as PDF" button at the top styled in blue that calls window.print()
- Return ONLY the complete HTML document, nothing else. Start with <!DOCTYPE html>`;

      let html: string = language === 'arabic'
        ? await writeArabic(prompt)
        : ((await anthropic.messages.create({
            model: 'claude-haiku-4-5',
            max_tokens: 8192,
            messages: [{ role: 'user', content: prompt }],
          })).content[0] as any).text;
      const doctypeIdx = html.indexOf('<!DOCTYPE');
      if (doctypeIdx > 0) html = html.substring(doctypeIdx);
      res.json({ html });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });


  // Save worksheet HTML to a podcast record
  app.post('/api/save-worksheet/:id', async (req, res) => {
    try {
      const { html } = req.body;
      await pool.query('UPDATE podcasts SET worksheet = $1 WHERE id = $2', [html, req.params.id]);
      res.json({ ok: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });


  // TTS for a single word (Vocabulary Builder)
  app.post('/api/tts-word', async (req, res) => {
    try {
      const { word, voice } = req.body;
      // The Arabic lessons send no voice: they use the same Lebanese voice as the podcasts, a bit slower.
      if (!voice || String(voice).startsWith('ar-')) {
        const { audio, engine } = await speakArabic(word, false, 0.85, fn => ttsWithRetry(fn, 2));
        console.log(`Arabic lesson audio: ${engine} (${ARABIC_VOICES.female})`);
        return res.json({ base64: audio.toString('base64') });
      }
      const tts = new MsEdgeTTS();
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = await tts.toStream(word, { rate: 0.85 });
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        audioStream.on('data', (c: Buffer) => chunks.push(c));
        audioStream.on('end', resolve);
        audioStream.on('error', reject);
      });
      const buf = Buffer.concat(chunks);
      res.json({ base64: buf.toString('base64') });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Translate a transcript to Hebrew
  app.post('/api/translate-hebrew', async (req, res) => {
    try {
      const { transcript, targetLanguage = 'Hebrew' } = req.body;
      const msg = await anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 8192,
        messages: [{ role: 'user', content: `Translate the following podcast transcript into ${targetLanguage}. Rules:\n- Translate ALL spoken content into ${targetLanguage}, regardless of what language it is in\n- Keep speaker names as they are (do not translate names), but when translating into Hebrew write an Arabic-script name in Hebrew letters\n- Keep the same format: one line per speaker with the speaker label\n- Do NOT include vocabulary charts, headers, or metadata — only the dialogue lines\n- Return only the translated dialogue, nothing else\n\nTranscript:\n${transcript}` }],
      });
      const translated = (msg.content[0] as any).text.trim();
      if (!translated) {
        console.error('translate-hebrew: Claude returned empty. Input length:', (transcript as string)?.length);
        return res.status(500).json({ error: 'Translation returned empty. The transcript may be too long or in an unsupported format.' });
      }
      res.json({ translated });
    } catch (error: any) {
      console.error('translate-hebrew error:', error.message);
      res.status(500).json({ error: error.message });
    }
  });

  // Transliterate Arabic transcript into Hebrew letters phonetically
  app.post('/api/transliterate-arabic', async (req, res) => {
    try {
      const { transcript } = req.body;
      const msg = await anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 8192,
        messages: [{ role: 'user', content: `Transliterate the following Arabic podcast transcript into Hebrew letters phonetically, so that Hebrew speakers can read and pronounce the Arabic words using Hebrew characters. Write the speaker names in Hebrew letters too. Keep the same format with speaker labels on each line. Return only the transliterated transcript in Hebrew letters, nothing else.\n\n${transcript}` }],
      });
      const transliterated = (msg.content[0] as any).text.trim();
      res.json({ transliterated });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  // Picture(s) → the text in them, in order
  app.post('/api/extract-image-text', async (req, res) => {
    try {
      const { images: imagesRaw, imageBase64, mediaType } = req.body as {
        images?: { imageBase64: string; mediaType: string }[];
        imageBase64?: string; mediaType?: string; // one picture, as sent by an app not yet reloaded
      };
      const images = imagesRaw?.length ? imagesRaw : (imageBase64 ? [{ imageBase64, mediaType: mediaType || 'image/jpeg' }] : []);
      if (!images.length) return res.status(400).json({ error: 'No images provided.' });
      if (images.length > MAX_PICTURES) return res.status(400).json({ error: `Please send up to ${MAX_PICTURES} photos.` });

      const content: any[] = images.map(img => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.imageBase64 } }));
      content.push({ type: 'text', text: `Extract all the text from ${images.length > 1 ? `these ${images.length} images, one image after the other in the order given, leaving none out` : 'this image'} exactly as written. Return only the extracted text with no commentary, headings, or formatting changes. Preserve paragraph breaks.` });

      const msg = await anthropic.messages.create({
        model: PICTURE_READER,
        max_tokens: 16000,
        messages: [{ role: 'user', content }],
      });
      if (msg.stop_reason === 'max_tokens') return res.status(422).json({ error: 'There is too much text in these photos. Please use fewer at a time.' });
      const text = (msg.content[0] as any).text.trim();
      console.log(`Text from pictures: ${images.length} picture(s), ${text.length} chars`);
      res.json({ text });
    } catch (error: any) {
      console.error('extract-image-text error:', error.message);
      res.status(500).json({ error: 'Could not read the photos. Please try again.' });
    }
  });

  // Shared TTS helper for read-aloud endpoints
  const readAloudTts = async (text: string, lang: string): Promise<Buffer> => {
    const genders = isDialogue(text)
      ? await resolveGenders(speakerLabels(text), {}, names => guessGenders(names, text))
      : new Map<string, Gender>();
    const turns = genders.size
      ? toVoiceTurns(text, genders, 'female')
      : [{ speaker: '', gender: 'female' as Gender, text }];
    const read = readers(turns);
    logVoices('read-aloud', turns, lang, read);
    const engines = new Set<VoiceEngine>();
    const audio = await mapLimit(turns.map((t, i) => ({ ...t, reader: read[i] })), 4, async turn => {
      if (turn.reader === 'arabic') return arabicAudio(turn.text, turn.gender === 'male', 1, engines);
      if (turn.reader === 'hebrew') return hebrewAudio(turn.text, turn.gender === 'male', 1, engines);
      const chunks: Buffer[] = [];
      for (const input of splitForOpenAi(turn.text)) {
        const resp = await openai.audio.speech.create({ model: 'tts-1', voice: openAiVoice(turn.gender, lang) as any, input, response_format: 'mp3' });
        chunks.push(Buffer.from(await resp.arrayBuffer()));
      }
      return Buffer.concat(chunks);
    });
    const native = read.includes('arabic') ? 'Arabic' : read.includes('hebrew') ? 'Hebrew' : null;
    if (native) logNative(native, engines, text.length, `read-aloud:${lang}`);
    else logUsage('openai', 'openai-tts-1', text.length, 0, `read-aloud:${lang}`);
    return Buffer.concat(audio);
  };

  // Image(s) → read-aloud: extract text from one or more images, then convert to audio
  app.post('/api/image-read-aloud', async (req, res) => {
    try {
      const { images: imagesRaw, imageBase64, mediaType, language: lang = 'hebrew' } = req.body as {
        images?: { imageBase64: string; mediaType: string }[];
        imageBase64?: string; mediaType?: string; // legacy single-image format
        language?: string;
      };
      // Accept both legacy single-image and new multi-image format
      const images = imagesRaw?.length ? imagesRaw : (imageBase64 ? [{ imageBase64, mediaType: mediaType || 'image/jpeg' }] : []);
      if (!images.length) return res.status(400).json({ error: 'No images provided.' });

      // Extract text from all images in one Claude call
      const content: any[] = images.flatMap(img => [
        { type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.imageBase64 } },
      ]);
      content.push({ type: 'text', text: `Extract all the text from ${images.length > 1 ? 'these images in order' : 'this image'} and prepare it for natural text-to-speech reading. Rules:
- If the image contains a question followed by multiple choice options (labeled A/B/C/D, 1/2/3/4, א/ב/ג/ד, or similar), format it as: first the question, then a natural spoken transition like "האפשרויות הן:" (if Hebrew) or "The options are:" (if English), then read each option on its own line with its label.
- For any list or numbered items, add a brief pause cue by putting each item on its own line.
- Otherwise, extract the text exactly as written.
- Return only the prepared text, no commentary.` });

      const msg = await anthropic.messages.create({
        model: PICTURE_READER,
        max_tokens: 4096,
        messages: [{ role: 'user', content }],
      });
      const text = (msg.content[0] as any).text.trim();
      if (!text || text.length < 3) return res.status(422).json({ error: 'No readable text found in the image(s).' });

      const audioBuffer = await readAloudTts(text, lang);
      res.json({ text, audioBase64: audioBuffer.toString('base64'), mimeType: 'audio/mpeg' });
    } catch (error: any) {
      console.error('image-read-aloud error:', error.message);
      res.status(500).json({ error: 'Could not process image. Please try again.' });
    }
  });

  // Article URL → read-aloud: fetch article via Jina then convert to audio
  app.post('/api/article-read-aloud', async (req, res) => {
    try {
      const { url, language: lang = 'english' } = req.body as { url: string; language?: string };
      const jinaUrl = `https://r.jina.ai/${url}`;
      const r = await fetch(jinaUrl, {
        headers: {
          'Accept': 'text/plain',
          'X-Return-Format': 'text',
          ...(process.env.JINA_API_KEY ? { 'Authorization': `Bearer ${process.env.JINA_API_KEY}` } : {}),
        },
      });
      if (!r.ok) throw new Error(`Could not fetch article (${r.status})`);
      const raw = await r.text();
      if (raw.length < 100) throw new Error('Article content too short — the page may be blocked.');
      // Trim to ~8000 chars to keep TTS cost reasonable
      const text = raw.slice(0, 8000);
      const audioBuffer = await readAloudTts(text, lang);
      res.json({ text, audioBase64: audioBuffer.toString('base64'), mimeType: 'audio/mpeg' });
    } catch (error: any) {
      console.error('article-read-aloud error:', error.message);
      res.status(500).json({ error: error.message || 'Could not read article. Please try again.' });
    }
  });

  // Image(s) → summarize: extract text, summarize via Claude, convert summary to audio
  app.post('/api/image-summarize', async (req, res) => {
    try {
      const { images, language: lang = 'english' } = req.body as {
        images: { imageBase64: string; mediaType: string }[];
        language?: string;
      };
      if (!images?.length) return res.status(400).json({ error: 'No images provided.' });

      const langName = lang === 'hebrew' ? 'Hebrew' : lang === 'arabic' ? 'Arabic' : lang === 'french' ? 'French' : lang === 'spanish' ? 'Spanish' : lang === 'italian' ? 'Italian' : lang === 'turkish' ? 'Turkish' : lang === 'dutch' ? 'Dutch' : 'English';

      // Extract + summarize in one Claude call
      const content: any[] = images.map(img => ({
        type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.imageBase64 },
      }));
      content.push({ type: 'text', text: `Read all the text in ${images.length > 1 ? 'these images' : 'this image'} and write a clear, concise summary in ${langName} suitable for a student. Structure it as 3–5 key points using simple language. Start directly with the key points — no preamble. Write in ${langName} only.${lang === 'arabic' ? ` ${SPOKEN_ARABIC}` : ''}` });

      const summary: string = (lang === 'arabic'
        ? await writeArabic(content)
        : ((await anthropic.messages.create({
            model: PICTURE_READER,
            max_tokens: 1024,
            messages: [{ role: 'user', content }],
          })).content[0] as any).text).trim();
      if (!summary) return res.status(422).json({ error: 'Could not summarize the image content.' });

      const audioBuffer = await readAloudTts(summary, lang);
      res.json({ summary, audioBase64: audioBuffer.toString('base64'), mimeType: 'audio/mpeg' });
    } catch (error: any) {
      console.error('image-summarize error:', error.message);
      res.status(500).json({ error: 'Could not summarize image. Please try again.' });
    }
  });

  // Cost dashboard — protected by ADMIN_KEY query param
  app.get('/usage', async (req, res) => {
    if (req.query.key !== (process.env.ADMIN_KEY || 'pbu-admin')) {
      return res.status(401).send('Unauthorized');
    }
    try {
      const { rows } = await pool.query(`
        SELECT
          TO_CHAR(DATE_TRUNC('month', ts), 'YYYY-MM') AS month,
          provider, model,
          SUM(input_units)::int  AS input_units,
          SUM(output_units)::int AS output_units,
          ROUND(SUM(cost_usd)::numeric, 4) AS cost_usd,
          COUNT(*)::int AS calls
        FROM usage_log
        GROUP BY 1, 2, 3
        ORDER BY 1 DESC, cost_usd DESC
      `);
      const months: Record<string, { total: number; rows: typeof rows }> = {};
      for (const r of rows) {
        if (!months[r.month]) months[r.month] = { total: 0, rows: [] };
        months[r.month].total += parseFloat(r.cost_usd);
        months[r.month].rows.push(r);
      }
      const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PBU Cost Dashboard</title>
<style>body{font-family:system-ui,sans-serif;max-width:700px;margin:2rem auto;padding:0 1rem;color:#1a1a2e}
h1{font-size:1.4rem;color:#6366f1}h2{font-size:1rem;margin-top:2rem;color:#4f46e5}
table{width:100%;border-collapse:collapse;font-size:.85rem}
th{text-align:left;padding:.4rem .6rem;background:#f1f5f9;border-bottom:2px solid #e2e8f0}
td{padding:.35rem .6rem;border-bottom:1px solid #f1f5f9}
.total{font-weight:700;color:#6366f1}.provider{font-size:.75rem;color:#94a3b8}</style></head>
<body><h1>PBU Cost Dashboard</h1>
${Object.entries(months).map(([month, data]) => `
<h2>${month} — <span class="total">$${data.total.toFixed(4)}</span></h2>
<table><tr><th>Provider</th><th>Model</th><th>Calls</th><th>Input</th><th>Output</th><th>Cost</th></tr>
${data.rows.map(r => `<tr>
  <td><span class="provider">${r.provider}</span></td>
  <td>${r.model}</td><td>${r.calls}</td>
  <td>${Number(r.input_units).toLocaleString()}</td>
  <td>${Number(r.output_units).toLocaleString()}</td>
  <td>$${parseFloat(r.cost_usd).toFixed(4)}</td>
</tr>`).join('')}
</table>`).join('')}
${Object.keys(months).length === 0 ? '<p>No usage data yet — data accumulates as podcasts are generated.</p>' : ''}
</body></html>`;
      res.send(html);
    } catch (e: any) {
      res.status(500).send(e.message);
    }
  });

  // Vite development vs production middleware setup
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath, { index: false }));
    app.get('*', (req, res) => {
      res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  canSlowDown().then(ok => console.log(`Slower speech (ffmpeg): ${ok ? 'ready' : 'MISSING'}`));

  app.listen(port, '0.0.0.0', () => {
    console.log(`Server running on port ${port}`);
  });
}

startServer();
