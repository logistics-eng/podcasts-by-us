// Slower speech without the echo. OpenAI's own "speed" setting sounds metallic and
// echoey below 100%, so speech is made at normal speed and slowed here with ffmpeg,
// which keeps the voice and its pitch.
import { spawn } from 'child_process';

export const slowDown = (mp3: Buffer, rate: number): Promise<Buffer> => new Promise((resolve, reject) => {
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-filter:a', `atempo=${Math.min(2, Math.max(0.5, rate))}`,
    '-ar', '24000', '-ac', '1', '-b:a', '128k',
    // no header of its own, so the lines of a podcast can be joined end to end
    '-write_xing', '0', '-id3v2_version', '0', '-f', 'mp3', 'pipe:1',
  ]);
  const out: Buffer[] = [];
  let errors = '';
  ffmpeg.stdout.on('data', c => out.push(c));
  ffmpeg.stderr.on('data', c => { errors += c; });
  ffmpeg.on('error', reject);
  ffmpeg.stdin.on('error', () => {}); // reported by the exit code
  ffmpeg.on('close', code => code === 0 && out.length ? resolve(Buffer.concat(out)) : reject(new Error(errors.trim() || `ffmpeg exited with ${code}`)));
  ffmpeg.stdin.end(mp3);
});

export const canSlowDown = (): Promise<boolean> => new Promise(resolve => {
  const ffmpeg = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
  ffmpeg.on('error', () => resolve(false));
  ffmpeg.on('close', code => resolve(code === 0));
});
