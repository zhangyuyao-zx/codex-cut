import {spawn} from 'node:child_process';
import {accessSync, constants, statSync} from 'node:fs';
import {copyFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {runtimeCommand} from './runtime-paths';
import {projectMediaUrl, regular} from './studio-files';
import {fileDigest} from './segment-reviews';

export type Artifact = {
  id: string;
  parentId?: string;
  sceneId: string;
  startWordId: string;
  endWordId: string;
  revision: number;
  cutRevision: number;
  from: number;
  frames: number;
  createdAt: string;
  engine: 'cpp' | 'blender' | 'metal' | 'hyperframes' | 'external';
  settings: {count: number; turns: number};
  quality: 'full' | 'preview';
  width: number;
  height: number;
  label: string;
  provenance: string;
  status: 'brief' | 'running' | 'ready' | 'failed' | 'cancelled';
  error?: string;
  imported?: boolean;
  url?: string;
  sha256?: string;
  sourceUrl?: string;
  sourceSha256?: string;
  codeUrl?: string;
  codeSha256?: string;
  originalUrl?: string;
  originalSha256?: string;
};
function executable(name: 'blender' | 'clang++' | 'c++') {
  const preferred = name === 'blender' ? process.env.WORKBENCH_BLENDER : process.env.WORKBENCH_CXX;
  const files = preferred
    ? [preferred]
    : [
        ...(name === 'blender' ? ['/Applications/Blender.app/Contents/MacOS/Blender'] : []),
        ...[...(process.env.PATH ?? '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
          .filter((p) => path.isAbsolute(p))
          .map((p) => path.join(p, name)),
      ];
  return files.find((f) => {
    try {
      accessSync(f, constants.X_OK);
      return path.isAbsolute(f) && statSync(f).isFile();
    } catch {
      return false;
    }
  });
}
export function capabilities() {
  const compiler = executable('clang++');
  return {
    blender: Boolean(executable('blender')),
    cpp: Boolean(compiler || executable('c++')),
    metal: process.platform === 'darwin' && Boolean(compiler),
  };
}

// Only fixed, shipped programs run in a newly allocated private folder. Never run a project copy.
function processAt(cwd: string, signal: AbortSignal, bin: string, args: string[], stream = false) {
  signal.throwIfAborted();
  const child = spawn(bin, args, {cwd, stdio: 'pipe', shell: false});
  let err = '',
    out = '';
  const stop = () => {
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, {once: true});
  child.stderr.on('data', (chunk) => {
    err = (err + chunk).slice(-1200);
  });
  if (!stream)
    child.stdout.on('data', (chunk) => {
      out = (out + chunk).slice(-4096);
    });
  const done = new Promise<string>((resolve, reject) => {
    let failure: Error | undefined;
    child.once('error', (e) => {
      failure = e;
    });
    child.once('close', (code, why) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0) reject(Error(path.basename(bin) + ' 渲染失败 ' + (why ?? code) + ' ' + err.trim()));
      else resolve(out);
    });
  });
  return {child, done, stop};
}
type Input = {
  root: string;
  dir: string;
  row: Artifact;
  original?: string;
  source?: string;
  prior: Artifact | null;
  signal: AbortSignal;
};
export async function renderArtifact({root, dir, row, original, source, prior, signal}: Input) {
  const folder = path.join(dir, 'render-lab', row.id),
    work = await mkdtemp(path.join(tmpdir(), 'cut-lab-'));
  const stop = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)]);
  const run = (bin: string, args: string[]) => processAt(work, stop, bin, args).done;
  const copy = async (file: string, name: string, expected?: string) => {
    await regular(file);
    const dest = path.join(folder, name);
    await copyFile(file, dest, constants.COPYFILE_EXCL);
    const sha = await fileDigest(dest);
    if (expected && sha !== expected) throw Error('源文件校验失败，请重新导入');
    return {file: dest, sha, url: projectMediaUrl(dir, dest)};
  };
  try {
    const {width: w, height: h, frames, engine, quality, settings} = row;
    const output = path.join(work, 'picture.mp4');
    const start = ['-nostdin', '-v', 'error', '-n'];
    const finish = [
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
      '-frames:v',
      String(frames),
      '-r',
      '30',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-crf',
      quality === 'preview' ? '23' : '16',
      '-preset',
      quality === 'preview' ? 'veryfast' : 'medium',
      '-movflags',
      '+faststart',
      output,
    ];
    const args = [w, h, frames, settings.count, settings.turns].map(String);
    const ffmpeg = runtimeCommand('ffmpeg');
    if (row.imported) {
      if (prior) {
        const previous = path.join(dir, 'render-lab', prior.id);
        if (!prior.originalUrl || !prior.originalSha256) throw Error('导入未完成，请重新选择原件');
        original = path.join(previous, 'original' + path.extname(prior.originalUrl));
        if (prior.sourceUrl) source = path.join(previous, 'source' + path.extname(prior.sourceUrl));
      }
      if (!original || !/^\.(mp4|mov|m4v|webm)$/.test(path.extname(original))) throw Error('需要有效的原始视频');
      const media = await copy(original, 'original' + path.extname(original), prior?.originalSha256);
      row.originalSha256 = media.sha;
      row.originalUrl = media.url;
      if (source) {
        if (!/^\.(blend|zip)$/.test(path.extname(source))) throw Error('请选择工程 ZIP 或 Blender 文件');
        const saved = await copy(source, 'source' + path.extname(source), prior?.sourceSha256);
        row.sourceUrl = saved.url;
        row.sourceSha256 = saved.sha;
      }
      // Restrict demuxers and protocols. Never follow playlists, nested resources, or URLs.
      const fmt = media.file.endsWith('.webm') ? 'matroska' : 'mov';
      const input = ['-protocol_whitelist', 'file', '-f', fmt, '-max_pixels', '33554432', '-i', media.file];
      const vf =
        'fps=30,scale=' +
        w +
        ':' +
        h +
        ':force_original_aspect_ratio=decrease,pad=' +
        w +
        ':' +
        h +
        ':(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop=' +
        frames;
      await run(ffmpeg, [...start, ...input, '-vf', vf, ...finish]);
    } else {
      const blender = engine === 'blender';
      if (!blender && engine !== 'cpp' && engine !== 'metal') throw Error('请先通过制作单完成外部制作');
      const script = path.join(root, 'tools', 'render-lab', blender ? 'layers.py' : 'rotor.mm');
      const code = await copy(script, path.basename(script) + '.txt', prior?.codeSha256);
      row.codeUrl = code.url;
      row.codeSha256 = code.sha;
      if (blender) {
        const bin = executable('blender');
        if (!bin) throw Error('未找到 Blender，可设置 WORKBENCH_BLENDER');
        await run(bin, [
          '-b',
          '--factory-startup',
          '--disable-autoexec',
          '--python-exit-code',
          '1',
          '--python',
          script,
          '--',
          ...args,
          quality === 'full' ? '1' : '0',
        ]);
        const saved = await copy(path.join(work, 'layers.blend'), 'source.blend');
        row.sourceUrl = saved.url;
        row.sourceSha256 = saved.sha;
        await run(ffmpeg, [
          ...start,
          '-framerate',
          '30',
          '-start_number',
          '1',
          '-i',
          path.join(work, 'frame-%04d.png'),
          ...finish,
        ]);
      } else {
        const metal = engine === 'metal',
          compiler = executable('clang++') ?? executable('c++');
        if (!compiler || (metal && process.platform !== 'darwin')) throw Error('请检查本机编译器及 Metal 支持');
        const program = path.join(work, 'rotor');
        const flags = metal
          ? ['-x', 'objective-c++', '-fobjc-arc', '-framework', 'Foundation', '-framework', 'Metal']
          : ['-x', 'c++'];
        await run(compiler, ['-O2', '-std=c++17', ...flags, script, '-o', program]);
        const producer = processAt(work, stop, program, args, true);
        const encoder = processAt(work, stop, ffmpeg, [
          ...start,
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgba',
          '-s',
          w + 'x' + h,
          '-r',
          '30',
          '-i',
          'pipe:0',
          ...finish,
        ]);
        const tasks = [producer.done, encoder.done, pipeline(producer.child.stdout, encoder.child.stdin)];
        try {
          await Promise.all(tasks);
        } catch (e) {
          producer.stop();
          encoder.stop();
          await Promise.allSettled(tasks);
          throw e;
        }
      }
    }
    const info = JSON.parse(
      await run(runtimeCommand('ffprobe'), [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height,nb_frames,r_frame_rate',
        '-of',
        'json',
        output,
      ]),
    );
    const stream = info.streams?.[0];
    if (
      stream?.width !== w ||
      stream.height !== h ||
      stream.r_frame_rate !== '30/1' ||
      Number(stream.nb_frames) !== frames
    )
      throw Error('画面尺寸、帧率或时长与镜头不匹配');
    const video = await copy(output, 'picture.mp4');
    row.sha256 = video.sha;
    row.url = video.url;
  } finally {
    // Only this task's disposable intermediate images and compiled executable.
    await rm(work, {recursive: true, force: true});
  }
}
