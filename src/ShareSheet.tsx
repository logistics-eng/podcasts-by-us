import { useEffect, useState } from 'react';
import { Check, Copy, FileText, Files, Headphones, Loader2, X } from 'lucide-react';
import { toShareText } from './transcriptParse';

interface Props {
  podcast: { id: number; title: string; description?: string; level?: string; duration?: number };
  onClose: () => void;
}

interface Ready {
  audio: File | null;
  transcript: File | null;
  text: string;
}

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

export default function ShareSheet({ podcast, onClose }: Props) {
  // The files are built as soon as the sheet opens: phones only allow sharing right after a tap.
  const [ready, setReady] = useState<Ready | null>(null);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let open = true;
    setReady(null);
    setFailed(false);
    (async () => {
      try {
        const res = await fetch(`/api/podcasts/${podcast.id}`);
        if (!res.ok) throw new Error(`Server error ${res.status}`);
        const data = await res.json();
        const text = data.transcript ? toShareText(podcast.title, data.transcript, data.vocabulary) : '';
        if (open) setReady({
          text,
          audio: data.audio_data ? audioFile(data.audio_data, podcast.title) : null,
          // The leading mark makes phones read Hebrew and Arabic as UTF-8.
          transcript: text ? new File(['\uFEFF' + text], `${safeName(podcast.title)}.txt`, { type: 'text/plain' }) : null,
        });
      } catch {
        if (open) setFailed(true);
      }
    })();
    return () => { open = false; };
  }, [podcast.id, podcast.title]);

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
    if (!ready?.text) return;
    try {
      await navigator.clipboard.writeText(ready.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setNote('Could not copy. Use Transcript instead.');
    }
  };

  const both = ready?.audio && ready.transcript ? [ready.audio, ready.transcript] : null;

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
            {!ready && (
              <p className="flex items-center gap-2 text-sm text-gray-500 py-1">
                <Loader2 size={16} className="animate-spin" /> Getting the files…
              </p>
            )}
            <button disabled={!both} onClick={() => both && send(both)} className={`${BUTTON} border-green-500 bg-green-500 text-white hover:bg-green-600`}>
              <Files size={18} /> Audio and transcript
            </button>
            <button disabled={!ready?.audio} onClick={() => ready?.audio && send([ready.audio])} className={PLAIN}>
              <Headphones size={18} /> Audio only
            </button>
            <button disabled={!ready?.transcript} onClick={() => ready?.transcript && send([ready.transcript])} className={PLAIN}>
              <FileText size={18} /> Transcript only
            </button>
            <button disabled={!ready?.text} onClick={copy} className={PLAIN}>
              {copied ? <Check size={18} /> : <Copy size={18} />} {copied ? 'Copied' : 'Copy transcript text'}
            </button>
          </>
        )}
        {note && <p className="text-xs text-gray-500 pt-1">{note}</p>}
      </div>
    </div>
  );
}
