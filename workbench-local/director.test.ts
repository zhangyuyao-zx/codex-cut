import {musicProfile} from './director-music';
import {referenceCatalog} from './studio-references';
import {it, expect} from 'vitest';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {fileDigest} from './segment-reviews';
import {directorRoutes} from './director-routes';
import {astraRead, compatibility, designSound, movieInfo, playbackSource} from './director-media';
import {takeMutation, validateReport, performanceHints} from './director-core';
import {runtimeCommand} from './runtime-paths';

async function example(run: (root: string, file: string) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'cut-director-'));
  try {
    const dir = path.join(root, 'production', 'renders', 't');
    await mkdir(dir, {recursive: true});
    const file = path.join(dir, 'review.mp4');
    execFileSync(runtimeCommand('ffmpeg'), [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      file,
    ]);
    await run(root, file);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
}
const source = '/production-media/renders/t/review.mp4';
const clean = {summary: '模拟测试记录', visualInspected: true, audioInspected: true};
it('maps current cut intervals back to source, including cuts across two clips', () => {
  const edit = takeMutation(
    {
      revision: 5,
      ranges: [
        {startMs: 500, endMs: 1500},
        {startMs: 2500, endMs: 4000},
      ],
    },
    [{startMs: 500, endMs: 1200}],
  );
  expect(edit.input.ranges).toEqual([
    {startMs: 1000, endMs: 1500},
    {startMs: 2500, endMs: 2700},
  ]);
  const asset = {
    id: 'source',
    name: 'test',
    durationFrames: 120,
    sourceFileName: 's.mp4',
    proxyFileName: 'p.mp4',
    words: [],
  };
  const cut = {
    revision: 2,
    timeline: {
      schemaVersion: 1,
      assets: [asset],
      clips: [{id: 'a', assetId: asset.id, inFrame: 30, outFrame: 90}],
    },
  };
  const kept = takeMutation(cut, [
    {startMs: 100, endMs: 500},
    {startMs: 800, endMs: 1100},
  ]).input.clips!;
  expect(kept.map((c) => [c.inFrame, c.outFrame])).toEqual([
    [33, 45],
    [54, 63],
  ]);
  expect(kept[0].id).not.toBe(kept[1].id);
  expect(() => takeMutation(cut, [{startMs: 0, endMs: 2200}])).toThrow();
  expect(
    performanceHints(
      [0, 2200].map((startMs, n) => ({sourceId: String(n), startMs, endMs: startMs + 800, text: '这是一句话。'})),
    ).map((h) => h.kind),
  ).toEqual(['重复表达', '长停顿']);
});
it('rejects incomplete reviews, invented events and invalid single-shot timings', () => {
  expect(() => validateReport({...clean, audioInspected: false}, 'shot', 1000, [], [])).toThrow('听原声');
  const silent = {
    ...clean,
    audioInspected: false,
    lessons: [
      {
        title: '示例',
        category: '参考片',
        when: '讲解',
        avoid: '重复',
        composition: '中心',
        motion: '移入',
        sound: '无声',
        transition: '连续',
        implementation: '曲线',
      },
    ],
  };
  expect(validateReport(silent, 'reference', 1000, [], [], false).audioInspected).toBe(false);
  expect(() => validateReport({...silent, audioInspected: true}, 'reference', 1000, [], [], false)).toThrow(
    '无声参考',
  );
  const advice = {
    startMs: 0,
    endMs: 120,
    topic: '声画',
    observation: '先出结果',
    suggestion: '推迟反馈',
    eventId: 'beat:a',
    offsetFrames: 10,
  };
  const test = (frame: number) =>
    validateReport(
      {...clean, findings: [advice]},
      'shot',
      1000,
      [{id: 'beat:a', frame, offsetFrames: 0, sceneFrom: 0, sceneEnd: 30}],
      [],
    );
  expect(() => test(20)).toThrow('越界');
  expect(test(5).findings[0].offsetFrames).toBe(10);
  expect(() => validateReport({...clean, findings: [advice]}, 'shot', 1000, [], [])).toThrow('实际动作');
});
it(
  'tracks actual media, handles stale proposals, separates global prose from project assets and never approves',
  () =>
    example(async (root, file) => {
      const ctx: any = {
        plan: {revision: 3, scenes: [{id: 's', title: '提交', intent: '先提交', beats: []}], feedback: []},
        cut: {revision: 2},
        resolved: {durationMs: 1000, scenes: [{id: 's', startMs: 0, endMs: 1000}], words: []},
        timelineEvents: [],
        segmentReviews: [
          {sceneId: 's', from: 0, end: 30, history: [{id: 'clip', status: 'done', url: source, current: true}]},
        ],
      };
      const app = express();
      app.use(express.json());
      app.use(directorRoutes({root, project: root, guard: async () => {}, context: async () => ctx} as any));
      app.use((e: any, _q: any, r: any, _next: any) => r.status(400).json({error: e.message}));
      const api = request(app);
      const push = (v: number, action: string, data: any) =>
        api.post('/').send({action, expectedRevision: 3, cutRevision: 2, version: v, ...data});
      const task = (await push(0, 'task', {mode: 'shot', sceneId: 's'}).expect(200)).body;
      expect(task.packet.source.sha256).toBe(await fileDigest(file));
      await push(0, 'task', {mode: 'shot', sceneId: 's'}).expect(400);
      await push(1, 'astra', {id: task.id, actor: 'codex', consent: 'send-selected-to-openai'}).expect(400);
      await push(1, 'report', {id: task.id, report: {...clean, audioInspected: false}}).expect(400);
      const l = {
        title: '演示',
        category: '动作',
        when: '流程',
        avoid: '静态',
        composition: '居中',
        motion: '提交',
        sound: '安静',
        transition: '连续',
        implementation: '镜头',
      };
      await push(1, 'report', {id: task.id, report: {...clean, lessons: [l]}}).expect(200);
      const id = (await api.get('/')).body.lessons[0].id;
      await push(2, 'adopt', {id, confirm: true, actor: 'codex'}).expect(400);
      await push(2, 'adopt', {id, confirm: true}).expect(200);
      await push(3, 'share', {id, confirm: true}).expect(200);
      expect((await api.get('/')).body.shared[0].source).toBeUndefined();
      expect(ctx.segmentReviews[0].approved).toBeUndefined();
      expect((await referenceCatalog(root, root, ctx))[0]).toMatchObject({
        id: 'learned-' + id,
        sha256: task.packet.source.sha256,
      });
      const redo = (await push(4, 'task', {mode: 'shot', sceneId: 's'})).body;
      await writeFile(file, 'different bytes');
      await push(5, 'report', {id: redo.id, report: clean}).expect(400);
      ctx.segmentReviews[0].history[0].current = false;
      expect((await api.get('/')).body.tasks[0].current).toBe(false);
    }),
  15000,
);
it(
  'creates independent original-sound effects, a ducked bed and a WebM playback copy',
  () =>
    example(async (root, file) => {
      const dir = path.join(root, 'production'),
        original = await fileDigest(file);
      const result = await designSound(
        dir,
        file,
        1,
        30,
        [
          {atMs: 50, type: '划过', gainDb: -8, durationMs: 250, reason: '划过'},
          {atMs: 300, type: '落点', gainDb: -10, durationMs: 200, reason: '落点'},
          {atMs: 400, type: '留白', gainDb: -40, durationMs: 200, reason: '等待'},
        ],
        file,
      );
      expect(result.stems.map((s) => s.role)).toEqual(['voice', 'sfx', 'music']);
      const click = path.join(dir, 'click.wav');
      execFileSync(runtimeCommand('ffmpeg'), [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=f=800:d=8:samples_per_frame=441',
        '-af',
        "volume='lt(mod(t,0.5),0.1)':eval=frame",
        click,
      ]);
      expect((await musicProfile(click)).bpm).toBeCloseTo(120, -1);
      const webm = await compatibility(root, source);
      const meta = await movieInfo(await playbackSource(root, webm.url));
      expect(meta.audio).toBe(true);
      expect(meta.codec).toBe('vp8');
      expect(await fileDigest(file)).toBe(original);
      await expect(playbackSource(root, '/production-media/../x.mp4')).rejects.toThrow();
    }),
  25000,
);
it('uses video_read and cleans up Files even when validation fails, without real traffic', () =>
  example(async (root, file) => {
    const saved = process.env.CODEX_CUT_OPENAI_KEY;
    try {
      process.env.CODEX_CUT_OPENAI_KEY = 'fixture';
      const calls: any[] = [];
      const fake = async (url: any, r: any) => {
        calls.push([url, r.method]);
        return Response.json(
          r.method === 'DELETE'
            ? {deleted: true}
            : url.endsWith('/files')
              ? {id: 'file-test'}
              : {output: [{type: 'message', content: [{type: 'output_text', text: JSON.stringify(clean)}]}]},
        );
      };
      await expect(
        astraRead({file, sha256: await fileDigest(file), brief: {}, mode: 'shot'}, fake as any),
      ).rejects.toThrow('读取记录');
      expect(calls.at(-1)[1]).toBe('DELETE');
    } finally {
      if (saved == null) delete process.env.CODEX_CUT_OPENAI_KEY;
      else process.env.CODEX_CUT_OPENAI_KEY = saved;
    }
  }));
