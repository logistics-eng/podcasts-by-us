import { useEffect, useMemo, useState } from 'react';
import { Check, Copy, FileText, Files, Headphones, Loader2, X } from 'lucide-react';
import { dialogueOnly, toShareText } from './transcriptParse';

export type TextVersion = 'original' | 'translation' | 'translit';

interface Props {
  podcast: { id: number; title: string; description?: string; level?: string; duration?: number; language?: string };
  onClose: () => void;
  initialVersion?: TextVersion;                            // what is on screen when Send is tapped
  loaded?: { translation?: string; translit?: string };    // already made on this page
}

interface Saved {
  audio: File | null;
  transcript: string;
  vocabulary: string;
  language: string;
}

// Translations made while sending, kept until the page is reloaded.
const made = new Map<string, string>();

const makeVersion = async (version: 'translation' | 'translit', transcript: string, language: string): Promise<string> => {
  const res = await fetch(version === 'translit' ? '/api/transliterate-arabic' : '/api/translate-hebrew', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ transcript: dialogueOnly(transcript), targetLanguage: language === 'italian' ? 'English' : 'Hebrew' }),
  });
  const data = await res.json();
  const text = version === 'translit' ? data.transliterated : data.translated;
  if (!res.ok || !text) throw new Error(data.error || `Server error ${res.status}`);
  return text;
};

const safeName = (title: string) =>
  title.replace(/[^\p{L}\p{M}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'podcast';

const audioFile = (base64: string, title: string): File => {
  const binary = atob(base64.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const isMp3 = bytes[0] === 0xff || (bytes[0] === 0x49 && bytes[1] === 0x44);
  return new File([bytes], `${safeName(title)}.${isMp3 ? 'mp3' : 'wav'}`, { type: isMp3 ? 'audio/mpeg' : 'audio/wav' });
};

const download = (file: File) => {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

const BUTTON = 'w-full flex items-center gap-3 px-4 py-3 rounded-2xl border text-sm font-bold transition-all disabled:opacity-40';
const PLAIN = `${BUTTON} border-gray-200 text-gray-700 hover:border-green-400 hover:bg-green-50`;

export default function ShareSheet({ podcast, onClose, initialVersion = 'original', loaded }: Props) {
  // The files are built before the tap: phones only allow sharing right after a tap.
  const [saved, setSaved] = useState<Saved | null>(null);
  const [version, setVersion] = useState<TextVersion>(initialVersion);
  const [other, setOther] = useState<{ version: TextVersion; text: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [versionFailed, setVersionFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let open = true;
    setSaved(null);
    setFailed(false);
    (async () => {
      try {
        const res = await fetch(`/api/podcasts/${podcast.id}`);
        if (!res.ok) throw new Error(`Server error ${res.status}`);
        const data = await res.json();
        if (open) setSaved({
          audio: data.audio_data ? audioFile(data.audio_data, podcast.title) : null,
          transcript: data.transcript || '',
          vocabulary: data.vocabulary || '',
          language: data.language || podcast.language || 'english',
        });
      } catch {
        if (open) setFailed(true);
      }
    })();
    return () => { open = false; };
  }, [podcast.id, podcast.title, podcast.language]);

  useEffect(() => {
    let open = true;
    setVersionFailed(false);
    setNote('');
    if (version === 'original' || !saved?.transcript) return;
    const key = `${podcast.id}:${version}`;
    const ready = loaded?.[version] || made.get(key);
    if (ready) { setOther({ version, text: ready }); return; }
    setOther(null);
    makeVersion(version, saved.transcript, saved.language)
      .then(text => { made.set(key, text); if (open) setOther({ version, text }); })
      .catch(() => { if (open) setVersionFailed(true); });
    return () => { open = false; };
  }, [version, saved, attempt, podcast.id, loaded?.translation, loaded?.translit]);

  const language = saved?.language || podcast.language || 'english';
  const translationName = language === 'italian' ? 'English' : 'Hebrew';
  const versions: { id: TextVersion; label: string }[] = [
    { id: 'original', label: 'Original' },
    ...(language !== 'hebrew' ? [{ id: 'translation' as const, label: translationName }] : []),
    ...(language === 'arabic' ? [{ id: 'translit' as const, label: 'Transliteration' }] : []),
  ];
  const versionName = version === 'translation' ? translationName : version === 'translit' ? 'transliteration' : '';

  // Never fall back to the original: the chosen text or nothing.
  const text = useMemo(() => {
    if (!saved?.transcript) return '';
    if (version === 'original') return toShareText(podcast.title, saved.transcript, saved.vocabulary);
    return other?.version === version ? toShareText(podcast.title, dialogueOnly(other.text)) : '';
  }, [saved, version, other, podcast.title]);

  const transcriptFile = useMemo(() => text
    // The leading mark makes phones read Hebrew and Arabic as UTF-8.
    ? new File(['\uFEFF' + text], `${safeName(podcast.title)}${versionName ? `_${versionName}` : ''}.txt`, { type: 'text/plain' })
    : null, [text, podcast.title, versionName]);

  const seconds = podcast.duration || 0;
  const message = [
    [
      seconds ? `Length: ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '',
      podcast.level && podcast.level !== '—' ? `Level ${podcast.level}` : '',
    ].filter(Boolean).join(' • '),
    `${podcast.title}${podcast.description ? ` — ${podcast.description}` : ''}`,
  ].filter(Boolean).join('\n\n');

  const send = async (files: File[]) => {
    setNote('');
    if (navigator.canShare?.({ files })) {
      try {
        await navigator.share({ files, title: podcast.title, text: message });
        onClose();
        return;
      } catch (e: any) {
        if (e?.name === 'AbortError') return; // closed the share menu
      }
    }
    files.forEach(download);
    setNote(files.length > 1
      ? 'This browser cannot send directly, so both files were downloaded. Attach them in WhatsApp or email.'
      : 'This browser cannot send directly, so the file was downloaded. Attach it in WhatsApp or email.');
  };

  const copy = async () => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setNote('Could not copy. Use Transcript instead.');
    }
  };

  const both = saved?.audio && transcriptFile ? [saved.audio, transcriptFile] : null;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div role="dialog" aria-label="Send podcast" className="w-full max-w-sm max-h-full overflow-y-auto bg-white rounded-3xl shadow-xl p-5 space-y-2" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3 pb-1">
          <div>
            <p className="text-xs font-bold text-gray-400 uppercase tracking-wide">Send</p>
            <p dir="auto" className="font-semibold text-gray-900 leading-snug">{podcast.title}</p>
          </div>
          <button onClick={onClose} className="p-1.5 text-gray-400 hover:bg-gray-100 rounded-xl" title="Close">
            <X size={18} />
          </button>
        </div>
        {failed ? (
          <p className="text-sm text-red-600 py-4">Could not load this podcast. Close and try again.</p>
        ) : (
          <>
            {versions.length > 1 && (
              <div className="pb-1">
                <p className="text-xs font-bold text-gray-500 pb-1">Which text?</p>
                <div className="flex bg-gray-100 rounded-xl p-1">
                  {versions.map(v => (
                    <button key={v.id} onClick={() => setVersion(v.id)} aria-pressed={version === v.id} className={`flex-1 py-2 text-xs font-bold rounded-lg transition-all ${version === v.id ? 'bg-white text-indigo-600 shadow-sm' : 'text-gray-500'}`}>{v.label}</button>
                  ))}
                </div>
              </div>
            )}
            {!saved && (
              <p className="flex items-center gap-2 text-sm text-gray-500 py-1">
                <Loader2 size={16} className="animate-spin" /> Getting the files…
              </p>
            )}
            {saved && version !== 'original' && !text && !versionFailed && (
              <p className="flex items-center gap-2 text-sm text-gray-500 py-1">
                <Loader2 size={16} className="animate-spin" /> Preparing the {versionName}…
              </p>
            )}
            {versionFailed && (
              <p className="text-sm text-red-600">
                Could not prepare the {versionName}. <button className="underline font-bold" onClick={() => setAttempt(n => n + 1)}>Try again</button>
              </p>
            )}
            <button disabled={!both} onClick={() => both && send(both)} className={`${BUTTON} border-green-500 bg-green-500 text-white hover:bg-green-600`}>
              <Files size={18} /> Audio and transcript
            </button>
            <button disabled={!saved?.audio} onClick={() => saved?.audio && send([saved.audio])} className={PLAIN}>
              <Headphones size={18} /> Audio only
            </button>
            <button disabled={!transcriptFile} onClick={() => transcriptFile && send([transcriptFile])} className={PLAIN}>
              <FileText size={18} /> Transcript only
            </button>
            <button disabled={!text} onClick={copy} className={PLAIN}>
              {copied ? <Check size={18} /> : <Copy size={18} />} {copied ? 'Copied' : 'Copy transcript text'}
            </button>
          </>
        )}
        {note && <p className="text-xs text-gray-500 pt-1">{note}</p>}
      </div>
    </div>
  );
}
