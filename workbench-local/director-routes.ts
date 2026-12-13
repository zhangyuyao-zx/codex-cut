import {Router} from 'express';
import path from 'node:path';
import {randomUUID, createHash} from 'node:crypto';
import {z} from 'zod';
import type {StudioOptions} from './studio-routes';
import {atomicJson, readOptional, sequential, projectMediaUrl, identity} from './studio-files';
import {fileDigest} from './segment-reviews';
import {
  direction,
  lesson,
  soundCue,
  modes,
  promptFor,
  prepareShots,
  validateReport,
  performanceHints,
  takeMutation,
  type Direction,
  type Report,
  type Mode,
} from './director-core';
import {referenceCatalog, suggestReferences} from './studio-references';
import {musicProfile} from './director-music';
import {astraRead, compatibility, designSound, imported, movieInfo, playbackSource} from './director-media';

const note = z.string().trim().min(1).max(2500);
const keyOf = (v: any) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
type Source = {audio?: boolean; url: string; id: string; sha256: string; durationMs: number};
type Task = {
  id: string;
  mode: Mode;
  sceneId?: string;
  fingerprint: string;
  source?: Source;
  request: string;
  createdAt: string;
  report?: Report;
  via?: string;
  completedAt?: string;
  cancelled?: boolean;
};
type Experience = z.infer<typeof lesson> & {
  id: string;
  taskId?: string;
  from?: string;
  adopted?: string;
  createdAt: string;
  source?: Source;
  previous?: Source;
};
type Plan = {id: string; basis: string; at: string; shots: Direction[]};
type Good = {
  id: string;
  url: string;
  sha256: string;
  name: string;
  kind: '参考视频' | '参考图' | '配乐';
  durationMs?: number;
};
type Book = {version: number; plans: Plan[]; tasks: Task[]; assets: Good[]; lessons: Experience[]};
const empty = (): Book => ({version: 0, plans: [], tasks: [], assets: [], lessons: []});
export const directionBasis = (c: any) =>
  keyOf([c.cut.revision, c.plan.scenes.map((s: any) => [s.id, s.startWordId, s.endWordId, s.title, s.intent])]);
export async function sceneDirection(dir: string, c: any, sceneId: string) {
  const book = await readOptional<Book>(path.join(dir, 'director', 'journal.json'));
  const current = directionBasis(c);
  const plan = book?.plans.filter((p) => p.basis === current).at(-1);
  return plan ? {id: plan.id, shot: plan.shots.find((s) => s.sceneId === sceneId)} : undefined;
}
export function directorRoutes(opts: StudioOptions) {
  const router = Router(),
    dir = path.join(opts.project, 'production');
  const journal = path.join(dir, 'director', 'journal.json'),
    library = path.join(opts.root, 'projects', 'director-lessons.json');
  const state = async () => (await readOptional<Book>(journal)) ?? empty();
  const shared = async () => (await readOptional<Experience[]>(library)) ?? [];
  const current = (c: any, id?: string) =>
    c.segmentReviews
      .find((r: any) => r.sceneId === id)
      ?.history.filter((r: any) => r.current && r.status === 'done' && r.url)
      .at(-1);
  const basis = directionBasis;
  const sourceOf = (c: any, mode: Mode, sceneId?: string, asset?: Good) => {
    if (mode === 'reference') return asset?.kind === '参考视频' ? {url: asset.url, id: asset.id} : undefined;
    if (mode === 'shot') return current(c, sceneId);
    if (mode === 'plan') return undefined;
    if (mode !== 'take' && c.job?.status === 'done' && c.job.current) return c.job;
    if (mode !== 'film' && c.cut.preview?.revision === c.cut.revision)
      return {url: c.cut.preview.url, id: 'cut-' + c.cut.revision};
  };
  function fingerprint(c: any, b: Book, t: Pick<Task, 'mode' | 'sceneId' | 'source'>) {
    const a = b.assets.find((a) => a.id === t.source?.id);
    const media = sourceOf(c, t.mode, t.sceneId, a);
    if (t.mode === 'plan') return keyOf([basis(c), b.plans.at(-1)?.id]);
    if (t.mode === 'reference') return keyOf([a?.id, a?.sha256]);
    return keyOf([c.cut.revision, media?.id, media?.url, media?.key, t.mode === 'shot' ? t.sceneId : null]);
  }
  async function sourceRecord(media: any, allowSilent = false): Promise<Source> {
    const file = await playbackSource(opts.project, media.url);
    const info = await movieInfo(file);
    if (!info.audio && !allowSilent) throw Error('当前文件无声轨，无法提交带声审阅。请使用带声样片。');
    return {
      url: media.url,
      id: media.id,
      audio: info.audio,
      durationMs: info.durationMs,
      sha256: await fileDigest(file),
    };
  }
  async function packet(c: any, b: Book, t: Task) {
    if (t.fingerprint !== fingerprint(c, b, t) || t.cancelled) throw Error('任务已失效，请从当前版本重新创建');
    const file = t.source ? await playbackSource(opts.project, t.source.url) : undefined;
    if (file && (await fileDigest(file)) !== t.source?.sha256) throw Error('原文件已变化，请重新生成审片任务');
    const shot = t.mode === 'shot',
      ref = t.mode === 'reference';
    const events = shot ? c.timelineEvents.filter((e: any) => e.sceneId === t.sceneId) : [];
    const range = c.segmentReviews.find((s: any) => s.sceneId === t.sceneId);
    const offsetMs = shot && range ? (range.from * 1000) / 30 : 0;
    const durationMs = t.source?.durationMs ?? c.resolved.durationMs;
    const goal = b.plans.filter((p) => p.basis === basis(c)).at(-1)?.shots ?? prepareShots(c);
    const advice = [
      ...new Map(
        (await shared())
          .filter((l) => !b.lessons.some((local) => local.id === l.id))
          .concat(b.lessons.filter((l) => l.adopted))
          .map((l) => [l.id, l]),
      ).values(),
    ]
      .slice(-30)
      .map(({category, title, when, avoid, motion, composition, transition, sound, implementation}) => ({
        category,
        title,
        when,
        avoid,
        motion,
        composition,
        transition,
        sound,
        implementation,
      }));
    const feedback = c.plan.feedback.filter(
      (f: any) => f.status === 'open' && (shot ? f.sceneId === t.sceneId : t.mode === 'film' || t.mode === 'plan'),
    );
    const attachments = await Promise.all(
      b.assets
        .filter(
          (a) =>
            (t.mode === 'sound' && a.kind === '配乐') ||
            (a.kind === '参考图' && feedback.some((f: any) => f.referenceId === a.id)),
        )
        .map(async (a) => {
          const file = await imported(dir, path.join(dir, 'imports', path.basename(a.url)));
          if ((await fileDigest(file)) !== a.sha256) throw Error('反馈附件或配乐文件已经变化，请核对后重新提交');
          return {...a, file};
        }),
    );
    const relevant = goal.filter((s: any) => !shot || s.sceneId === t.sceneId);
    const catalog = t.mode === 'plan' || shot ? await referenceCatalog(opts.root, opts.project, c) : [];
    const choices = catalog.length
      ? relevant
          .slice(0, 100)
          .map((s: any) => ({
            sceneId: s.sceneId,
            candidates: suggestReferences([s.subject, s.intent, s.action].join(' '), catalog, s.sceneId).map(
              ({id, label, reason, avoid}) => ({id, label, reason, avoid}),
            ),
          }))
          .filter((a: any) => a.candidates.length)
      : [];
    const brief = {
      durationMs,
      audioAvailable: t.source?.audio,
      request: t.request,
      ...(!ref
        ? {
            referenceChoices: choices,
            shots: relevant,
            events: events.map((e: any) => ({
              ...e,
              timeMs: e.timeMs - offsetMs,
              anchorTimeMs: e.anchorTimeMs - offsetMs,
            })),
            words: c.resolved.words
              .filter((w: any) => w.startMs >= offsetMs - 17 && w.startMs < offsetMs + durationMs)
              .map((w: any) => [w.text, Math.round(w.startMs - offsetMs), Math.round(w.endMs - offsetMs)])
              .slice(0, 5000),
            feedback: feedback.map((f: any) => ({
              ...f,
              timeMs: f.timeMs - offsetMs,
              endMs: f.endMs != null ? f.endMs - offsetMs : undefined,
            })),
            adopted: advice,
          }
        : {}),
    };
    return {
      taskId: t.id,
      source: t.source,
      file,
      mode: t.mode,
      sceneId: t.sceneId,
      offsetMs,
      prompt: promptFor(t.mode),
      brief,
      references: attachments,
    };
  }
  function record(c: any, b: Book, task: Task, result: unknown, via: string) {
    const events = c.timelineEvents.filter((e: any) => e.sceneId === task.sceneId);
    const report = validateReport(
      result,
      task.mode,
      task.source?.durationMs ?? c.resolved.durationMs,
      events,
      c.plan.scenes.map((s: any) => s.id),
      task.source?.audio,
    );
    const now = new Date().toISOString();
    task.report = report;
    task.completedAt = now;
    task.via = via;
    if (task.mode === 'plan') {
      b.plans.push({
        id: randomUUID(),
        at: now,
        basis: basis(c),
        shots: c.plan.scenes.map((s: any) => report.shots.find((d) => d.sceneId === s.id)!),
      });
      task.fingerprint = fingerprint(c, b, task);
    }
    for (const row of report.lessons)
      b.lessons.push({...row, id: randomUUID(), taskId: task.id, createdAt: now, source: task.source});
  }
  router.get('/', async (req, res, next) => {
    try {
      const b = await state(),
        c = await opts.context();
      const task = req.query.taskId ? b.tasks.find((t) => t.id === req.query.taskId) : undefined;
      if (req.query.taskId && !task) throw Error('没有找到指定任务');
      if (task) {
        res
          .set('Cache-Control', 'no-store')
          .json({
            version: b.version,
            revision: c.plan.revision,
            cutRevision: c.cut.revision,
            completed: !!task.report,
            packet: await packet(c, b, task),
          });
        return;
      }
      const closed = b.tasks.map((t) => ({...t, current: t.fingerprint === fingerprint(c, b, t) && !t.cancelled}));
      const sceneId = String(req.query.sceneId ?? '');
      const selected = sceneId ? closed.filter((t) => !t.sceneId || t.sceneId === sceneId) : closed;
      const saved = b.plans.filter((p) => p.basis === basis(c)).at(-1);
      const waiting = selected.filter((t) => t.current && !t.report);
      res
        .set('Cache-Control', 'no-store')
        .json({
          version: b.version,
          revision: c.plan.revision,
          cutRevision: c.cut.revision,
          cloudAvailable: !!process.env.CODEX_CUT_OPENAI_KEY,
          assets: b.assets,
          lessons: b.lessons,
          shared: await shared(),
          plans: b.plans.slice(-8),
          shots: saved?.shots ?? prepareShots(c),
          saved: saved?.id,
          clock: c.resolved.scenes.map((r: any) => ({sceneId: r.id, startMs: r.startMs, endMs: r.endMs})),
          performance: performanceHints(c.resolved.words),
          tasks: selected.filter((t, n) => n >= selected.length - 35 || (t.current && !t.report)),
          pending: waiting.map((t) => t.id),
        });
    } catch (e) {
      next(e);
    }
  });
  router.post('/', async (req, res, next) => {
    try {
      const i = req.body;
      if (i.action === 'compatibility') {
        res.json(await compatibility(opts.project, z.string().max(4096).parse(i.url)));
        return;
      }
      const check = async () => {
        await opts.guard();
        const c = await opts.context();
        if (i.expectedRevision !== c.plan.revision || i.cutRevision !== c.cut.revision)
          throw Error('制作或剪辑版本已更新，请刷新');
        return c;
      };
      const c = await check();
      if (i.action === 'sound') {
        const preview = c.cut.preview;
        if (!preview || preview.revision !== c.cut.revision) throw Error('请先生成当前剪后预览');
        const voice = await playbackSource(opts.project, preview.url);
        const ticket = opts.lane.reserve();
        try {
          const b = await state(),
            bed = b.assets.find((a) => a.kind === '配乐' && a.id === i.musicId);
          const music = bed ? await imported(dir, path.join(dir, 'imports', path.basename(bed.url))) : undefined;
          if (i.musicId && (!music || (await fileDigest(music)) !== bed?.sha256)) throw Error('配乐文件已变化');
          const cues = z.array(soundCue).max(60).parse(i.cues);
          if (cues.some((cue) => cue.atMs + cue.durationMs > c.resolved.durationMs + 1))
            throw Error('音效超出全片');
          const result = await designSound(
            dir,
            voice,
            c.cut.revision,
            Math.round(c.resolved.durationMs * 0.03),
            cues,
            music,
          );
          await check();
          res.json(result);
          return;
        } finally {
          ticket.release();
        }
      }
      const cloud = i.action === 'astra';
      let model: unknown;
      if (cloud) {
        if (i.consent !== 'send-selected-to-openai' || i.actor === 'codex')
          throw Error('只能由用户在本机确认发送所选素材');
        const b = await state(),
          task = b.tasks.find((t) => t.id === i.id);
        if (!task || task.report || i.version !== b.version) throw Error('请刷新审片任务');
        const p = await packet(c, b, task);
        if (p.references.some((a) => a.kind === '参考图'))
          throw Error('有参考图的审片请交给 Codex 对照，独立 API 只发送所选视频。');
        model = await astraRead({...p, sha256: p.source?.sha256});
      }
      const result = await sequential(journal, async () => {
        const b = await state();
        if (i.version !== b.version) throw Error('导演工作已变化，请刷新再修改');
        const now = new Date().toISOString(),
          id = randomUUID();
        const fresh = await check();
        let output: any = {id};
        switch (i.action) {
          case 'plan': {
            const shots = z.array(direction).min(1).max(2000).parse(i.shots);
            if (shots.length !== c.plan.scenes.length || shots.some((s, n) => s.sceneId !== c.plan.scenes[n].id))
              throw Error('镜头已变更，请重新编排');
            b.plans.push({id, at: now, basis: basis(c), shots});
            break;
          }
          case 'asset': {
            const file = await imported(dir, z.string().max(4096).parse(i.path)),
              kind = z.enum(['参考视频', '参考图', '配乐']).parse(i.kind);
            if (
              !(
                kind === '参考视频'
                  ? /\.(mp4|mov|webm)$/i
                  : kind === '配乐'
                    ? /\.(wav|mp3|m4a|flac|ogg|aac|aiff?)$/i
                    : /\.(jpe?g|png|webp)$/i
              ).test(file)
            )
              throw Error('素材类型不匹配');
            const asset: Good = {
              id,
              kind,
              url: projectMediaUrl(dir, file),
              sha256: await fileDigest(file),
              name: identity.parse(i.name),
              ...(kind === '参考视频'
                ? {durationMs: (await movieInfo(file)).durationMs}
                : kind === '配乐'
                  ? {profile: await musicProfile(file)}
                  : {}),
            };
            b.assets.push(asset);
            output = asset;
            break;
          }
          case 'task': {
            const mode = z.enum(modes).parse(i.mode) as Mode;
            const sceneId = mode === 'shot' ? z.string().min(1).max(4096).parse(i.sceneId) : undefined;
            const media = sourceOf(
              c,
              mode,
              sceneId,
              b.assets.find((a) => a.id === i.assetId),
            );
            if (mode === 'plan' && !c.plan.scenes.length) throw Error('请先从口播建立分镜');
            if (mode !== 'plan' && !media)
              throw Error(
                mode === 'shot'
                  ? '需要当前镜头的带声样片'
                  : mode === 'reference'
                    ? '请选择导入的参考视频'
                    : mode === 'film'
                      ? '请先完成整片渲染'
                      : '请先生成剪后预览',
              );
            const source = media ? await sourceRecord(media, mode === 'reference') : undefined;
            if (mode === 'reference' && source?.sha256 !== b.assets.find((a) => a.id === i.assetId)?.sha256)
              throw Error('参考片已变化');
            const task: Task = {
              id,
              mode,
              sceneId,
              source,
              request: note.parse(i.request || '按当前版本和实际素材检查，优先指出影响理解与观看的具体问题。'),
              createdAt: now,
              fingerprint: fingerprint(c, b, {mode, sceneId, source}),
            };
            b.tasks.push(task);
            output = {id, packet: await packet(fresh, b, task)};
            break;
          }
          case 'cancel':
          case 'report':
          case 'astra':
          case 'take-preview': {
            const t = b.tasks.find((t) => t.id === i.id);
            if (!t) throw Error('任务不存在');
            if (i.action === 'cancel' && !t.report && !t.cancelled) {
              t.cancelled = true;
              break;
            }
            const p = await packet(fresh, b, t);
            if (i.action === 'take-preview') {
              const take = t.mode === 'take' && t.report?.takes[z.number().int().nonnegative().parse(i.index)];
              if (!take) throw Error('未找到表演方案');
              return takeMutation(fresh.cut, take.keep);
            }
            if (t.report || t.cancelled) throw Error('任务已结束');
            record(fresh, b, t, cloud ? model : i.report, cloud ? 'Astra API' : 'Codex');
            output = {id: t.id, report: t.report, source: p.source};
            break;
          }
          case 'lesson': {
            const row = lesson.parse(i.lesson),
              media = current(c, i.sceneId);
            const prev = c.segmentReviews
              .find((s: any) => s.sceneId === i.sceneId)
              ?.history.filter((r: any) => r.status === 'done' && r.url && r.id !== media?.id)
              .at(-1);
            b.lessons.push({
              ...row,
              id,
              createdAt: now,
              ...(media ? {source: await sourceRecord(media)} : {}),
              ...(prev ? {previous: await sourceRecord(prev)} : {}),
            });
            break;
          }
          case 'adopt':
          case 'share':
          case 'unshare':
          case 'withdraw': {
            if (i.actor === 'codex' || i.confirm !== true) throw Error('仅用户能确定经验的采用范围');
            const l = b.lessons.find((l) => l.id === i.id);
            if (i.action === 'adopt' || i.action === 'withdraw') {
              if (!l) throw Error('没有该条经验');
              if (i.action === 'adopt') l.adopted = now;
              else delete l.adopted;
            } else
              await sequential(library, async () => {
                const entries = (await shared()).filter((r) => r.id !== i.id);
                if (i.action === 'share') {
                  if (!l?.adopted) throw Error('请先在本片采用经验');
                  // Share prose only, never copy footage, file paths or project identifiers.
                  entries.push({...lesson.parse(l), id: l.id, createdAt: l.createdAt, adopted: now});
                }
                await atomicJson(library, entries);
              });
            break;
          }
          default:
            throw Error('不支持的导演操作');
        }
        await check();
        b.version++;
        await atomicJson(journal, b);
        return {...output, version: b.version};
      });
      res.json(result);
    } catch (e) {
      next(e);
    }
  });
  return router;
}
