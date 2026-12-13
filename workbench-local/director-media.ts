import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdir, realpath, rename, stat, unlink} from 'node:fs/promises';
import {openAsBlob} from 'node:fs';
import {z} from 'zod';
import {sequential, regular, projectMediaUrl} from './studio-files';
import {runtimeCommand} from './runtime-paths';
import {fileDigest} from './segment-reviews';
import {renderMix} from './studio-mixer';
import {promptFor, type Mode, type SoundCue} from './director-core';

const run = promisify(execFile);
export async function movieInfo(file: string) {
  await regular(file);
  const {stdout} = await run(
    runtimeCommand('ffprobe'),
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,width,height,codec_name:format=duration',
      '-of',
      'json',
      file,
    ],
    {timeout: 20000},
  );
  const p = JSON.parse(stdout),
    durationMs = Math.round(Number(p.format?.duration) * 1000);
  const video = p.streams.find((s: any) => s.codec_type === 'video');
  if (!video || !Number.isFinite(durationMs) || durationMs <= 0) throw Error('素材没有可读取的视频画面');
  return {
    durationMs,
    audio: p.streams.some((s: any) => s.codec_type === 'audio'),
    width: video.width,
    height: video.height,
    codec: video.codec_name,
  };
}
export async function checkedPath(base: string, relative: string) {
  const folder = await realpath(base),
    file = path.resolve(folder, relative);
  if (!file.startsWith(folder + path.sep) || (await realpath(file)) !== file) throw Error('素材路径无效');
  await regular(file);
  return file;
}
export async function playbackSource(project: string, url: string) {
  const m = /^\/(cut|production)-media\/([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*)\.(mp4|webm|mov)$/i.exec(url);
  if (!m || m[2].split('/').some((p) => p.startsWith('.'))) throw Error('不支持的媒体来源');
  return checkedPath(path.join(project, m[1]), m[2] + '.' + m[3]);
}
export async function imported(dir: string, raw: string) {
  const file = path.resolve(raw),
    name = path.basename(file);
  if (
    !/^[0-9a-f-]{36}\.(mp4|mov|webm|m4a|wav|mp3|flac|ogg|aac|aiff?|jpe?g|png|webp)$/i.test(name) ||
    file !== path.join(dir, 'imports', name)
  )
    throw Error('请先从当前工作台导入素材');
  return checkedPath(dir, 'imports/' + name);
}
// Compatibility is playback-only. Originals and production identities stay unchanged.
export async function compatibility(project: string, url: string) {
  const file = await playbackSource(project, url);
  const dir = path.join(project, 'production'),
    id = await fileDigest(file);
  const out = path.join(dir, 'playback', id + '.webm');
  return sequential(out, async () => {
    await mkdir(path.dirname(out), {recursive: true});
    const info = await movieInfo(file);
    const exists = await stat(out)
      .then((s) => s.size > 0)
      .catch(() => false);
    if (!exists) {
      const tmp = out + '.' + randomUUID() + '.webm';
      try {
        await run(
          runtimeCommand('ffmpeg'),
          [
            '-nostdin',
            '-v',
            'error',
            '-i',
            file,
            '-map',
            '0:v:0',
            '-map',
            '0:a:0?',
            '-vf',
            "scale='min(1280,iw)':-2:force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuv420p",
            '-c:v',
            'libvpx',
            '-deadline',
            'realtime',
            '-cpu-used',
            '6',
            '-threads',
            '4',
            '-b:v',
            '2400k',
            '-c:a',
            'libopus',
            '-ar',
            '48000',
            '-ac',
            '2',
            tmp,
          ],
          {timeout: 240000},
        );
        const copy = await movieInfo(tmp);
        if (
          Math.abs(info.durationMs - copy.durationMs) > 150 ||
          info.audio !== copy.audio ||
          id !== (await fileDigest(file))
        )
          throw Error('预览时长或原素材已变化');
        await rename(tmp, out);
      } finally {
        await unlink(tmp).catch(() => {});
      }
    }
    return {url: projectMediaUrl(dir, out), sourceHash: id, info};
  });
}

type RequestPacket = {mode: Mode; file?: string; sha256?: string; brief: unknown};
export async function astraRead(packet: RequestPacket, request: typeof fetch = fetch) {
  const secret = process.env.CODEX_CUT_OPENAI_KEY;
  if (!secret) throw Error('未开通独立 API。可直接通过 Codex 插件执行本次任务。');
  const auth = {Authorization: 'Bearer ' + secret};
  const api = async (route: string, init: RequestInit) => {
    const res = await request('https://api.openai.com/v1/' + route, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(145000),
      headers: {...auth, ...init.headers},
    });
    if (!res.ok) throw Error('Astra 请求失败（HTTP ' + res.status + '），请检查授权、余额及媒体规格');
    return res.json() as Promise<any>;
  };
  let id: string | undefined;
  const content: any[] = [];
  try {
    if (packet.file) {
      if ((await stat(packet.file)).size > 128 * 1024 * 1024)
        throw Error('文件超过 128 MB，请通过 Codex 分段审阅');
      if ((await fileDigest(packet.file)) !== packet.sha256) throw Error('素材已变化，停止上传');
      const form = new FormData();
      form.append('purpose', 'user_data');
      form.append('file', await openAsBlob(packet.file), 'review' + path.extname(packet.file));
      const uploaded = await api('files', {method: 'POST', body: form});
      id = z
        .string()
        .regex(/^file-[\w-]+$/)
        .parse(uploaded.id);
      content.push({type: 'input_video_reference', execution: 'server', file_id: id});
    }
    content.push({type: 'input_text', text: promptFor(packet.mode) + '\n' + JSON.stringify(packet.brief)});
    const result = await api('responses', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        store: false,
        ...(id ? {tools: [{type: 'video_read', execution: 'server'}]} : {}),
        input: [{role: 'user', content}],
        max_output_tokens: 12000,
      }),
    });
    const items = result.output ?? [];
    if (id && !items.some((v: any) => v.type === 'video_read_call' && v.status !== 'failed'))
      throw Error('未收到实际视频读取记录，请改用 Codex 核对');
    const text = items
      .flatMap((v: any) => v.content ?? [])
      .filter((v: any) => v.type === 'output_text')
      .map((v: any) => v.text)
      .join('')
      .trim();
    try {
      return JSON.parse(text.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, ''));
    } catch {
      throw Error('模型未返回完整的结构化结果，未应用任何修改');
    }
  } finally {
    if (id)
      await api('files/' + id, {method: 'DELETE'})
        .then((r) => {
          if (r.deleted !== true) throw Error('未删除');
        })
        .catch(() => {
          throw Error('云端临时文件删除未确认，请核对 OpenAI Files 中的 ' + id);
        });
  }
}

// Procedural foley, time-domain envelopes and side-chain ducking. Never bind a master implicitly.
export async function designSound(
  dir: string,
  voice: string,
  revision: number,
  frames: number,
  cues: SoundCue[],
  music?: string,
) {
  const folder = path.join(dir, 'director-audio', randomUUID());
  await mkdir(folder, {recursive: true});
  const duration = frames / 30,
    tracks: any[] = [{role: 'voice'}];
  const ff = async (args: string[]) =>
    run(runtimeCommand('ffmpeg'), ['-nostdin', '-v', 'error', ...args], {timeout: 90000});
  const fx = cues.filter((c) => ['提示', '落点', '划过'].includes(c.type));
  if (!music && cues.some((c) => ['留白', '压低配乐'].includes(c.type))) throw Error('请先选择需要调整的配乐');
  if (!music && !fx.length) throw Error('请添加音效或选择音乐');
  if (fx.length) {
    const target = path.join(folder, 'effects.wav');
    const parts = fx.map((c, i) => {
      const len = Math.min(3, c.durationMs / 1000);
      const src =
        c.type === '划过'
          ? 'anoisesrc=color=pink:r=48000:amplitude=0.14:seed=78'
          : 'sine=frequency=' + (c.type === '落点' ? 132 : 784) + ':sample_rate=48000';
      return (
        src +
        ':duration=' +
        len +
        ',afade=t=in:d=0.008,afade=t=out:st=' +
        len * 0.2 +
        ':d=' +
        len * 0.8 +
        ',volume=' +
        c.gainDb +
        'dB,adelay=' +
        Math.round(c.atMs) +
        '[c' +
        i +
        ']'
      );
    });
    const mix =
      fx.map((_, i) => '[c' + i + ']').join('') +
      'amix=inputs=' +
      fx.length +
      ':normalize=0,alimiter=limit=0.8:level=false:latency=1[fx]';
    await ff([
      '-filter_complex',
      [...parts, mix].join(';'),
      '-map',
      '[fx]',
      '-t',
      String(duration),
      '-ar',
      '48000',
      target,
    ]);
    tracks.push({role: 'sfx', path: target});
  }
  if (music) {
    const target = path.join(folder, 'duck.wav');
    const dips = cues
      .filter((c) => ['留白', '压低配乐'].includes(c.type))
      .map((c) => {
        const start = c.atMs / 1000,
          end = (c.atMs + c.durationMs) / 1000;
        const db = c.type === '留白' ? 0 : 10 ** (c.gainDb / 20);
        return ",volume='if(between(t," + start + ',' + end + '),' + db + ",1)':eval=frame";
      })
      .join('');
    await ff([
      '-stream_loop',
      '-1',
      '-i',
      music,
      '-i',
      voice,
      '-filter_complex',
      '[0:a]aresample=48000,atrim=duration=' +
        duration +
        dips +
        '[bed];[1:a]aresample=48000,apad,atrim=duration=' +
        duration +
        '[speech];[bed][speech]sidechaincompress=threshold=0.025:ratio=8:attack=18:release=350,afade=t=out:st=' +
        Math.max(0, duration - 0.7) +
        ':d=0.7[duck]',
      '-map',
      '[duck]',
      '-t',
      String(duration),
      target,
    ]);
    tracks.push({role: 'music', path: target, gainDb: -14});
  }
  return renderMix(
    dir,
    {name: '导演试听 · ' + new Date().toLocaleTimeString('zh-CN'), tracks},
    revision,
    frames,
    voice,
  );
}
