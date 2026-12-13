import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runtimeCommand} from './runtime-paths';

// Measure periodic changes in energy, not genre or emotion. A flat sound has no reliable tempo.
export async function musicProfile(file: string) {
  const {stdout} = await promisify(execFile)(
    runtimeCommand('ffmpeg'),
    [
      '-nostdin',
      '-v',
      'error',
      '-i',
      file,
      '-t',
      '75',
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      '8000',
      '-f',
      's16le',
      'pipe:1',
    ],
    {encoding: 'buffer', maxBuffer: 1500000, timeout: 30000},
  );
  const size = 160,
    frames = Math.floor(stdout.length / size);
  if (!frames) throw Error('配乐没有可读取的音频');
  const onset: number[] = [];
  let last = 0,
    total = 0;
  for (let i = 0; i < frames; i++) {
    let energy = 0;
    for (let k = 0; k < size; k += 2) energy += (stdout.readInt16LE(i * size + k) / 32768) ** 2;
    energy /= size / 2;
    total += energy;
    const level = Math.sqrt(energy);
    onset.push(Math.max(0, level - last));
    last = level;
  }
  const average = onset.reduce((a, b) => a + b, 0) / frames;
  const delta = onset.map((x) => x - average),
    power = delta.reduce((a, b) => a + b * b, 0);
  let bpm = 0,
    confidence = 0;
  if (frames >= 400 && power > 0.0001)
    for (let lag = 33; lag <= 96; lag++) {
      let correlation = 0;
      for (let i = lag; i < frames; i++) correlation += delta[i] * delta[i - lag];
      const score = correlation / power;
      if (score > confidence) {
        confidence = score;
        bpm = Math.round(6000 / lag);
      }
    }
  return {
    bpm: confidence > 0.12 ? bpm : undefined,
    levelDb: Math.round(10 * Math.log10(Math.max(1e-10, total / frames))),
    sampleMs: frames * 10,
  };
}
