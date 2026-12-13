import {Router} from 'express';
import {sceneDirection} from './director-routes';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {constants} from 'node:fs';
import {mkdir, copyFile, readdir, realpath} from 'node:fs/promises';
import path from 'node:path';
import {atomicJson, readOptional, regular, identity, hash, projectMediaUrl} from './studio-files';
import {fileDigest} from './segment-reviews';
import type {studioRoutes} from './studio-routes';
import type {Scene} from './production-store';
import {renderArtifact, capabilities, type Artifact} from './render-lab-engine';

const engine = z.enum(['blender', 'cpp', 'metal', 'hyperframes', 'external']);
const settings = z.object({
  count: z.number().int().min(2).max(8).default(5),
  turns: z.number().min(0.05).max(5).default(0.5),
});
const provenance = z.string().trim().min(1).max(2000);
const id = z.uuid();
const quality = z.enum(['preview', 'full']);
const local = ['cpp', 'blender', 'metal'];
export function renderLabRoutes({
  root,
  project,
  lane,
  store,
  guard,
  validate,
  context,
  getCut,
}: Parameters<typeof studioRoutes>[0]) {
  const router = Router(),
    dir = path.join(project, 'production'),
    base = path.join(dir, 'render-lab');
  let active: string | undefined;
  const folder = (v: string) => path.join(base, id.parse(v));
  const read = async (v: string) => {
    const row = await readOptional<Artifact>(path.join(folder(v), 'version.json'));
    if (!row || row.id !== v) return null;
    if (row.status === 'running' && active !== v)
      return {...row, status: 'failed' as const, error: '渲染已中断，可重试'};
    return row;
  };
  const save = (row: Artifact) => atomicJson(path.join(folder(row.id), 'version.json'), row);
  const uploaded = async (value: unknown, allowed: RegExp) => {
    const name = z.string().max(4096).parse(value),
      file = path.join(dir, 'imports', path.basename(name));
    if (name !== file || !allowed.test(path.extname(file)) || !id.safeParse(path.parse(file).name).success)
      throw Error('仅接受通过素材上传接口导入的当前工程文件');
    await regular(file);
    if ((await realpath(file)) !== path.join(await realpath(dir), 'imports', path.basename(file)))
      throw Error('导入文件路径无效');
    return file;
  };
  router.get('/', async (req, res, next) => {
    try {
      const names = await readdir(base, {withFileTypes: true}).catch((e) => {
        if (e.code === 'ENOENT') return [];
        throw e;
      });
      const versions: Artifact[] = [];
      for (const name of names)
        if (name.isDirectory() && id.safeParse(name.name).success) {
          const row = await read(name.name);
          if (row && (!req.query.sceneId || row.sceneId === req.query.sceneId)) versions.push(row);
        }
      res.json({
        revision: (await store.get()).revision,
        engines: capabilities(),
        active,
        versions: versions.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      });
    } catch (e) {
      next(e);
    }
  });
  router.post('/', async (req, res, next) => {
    try {
      const input = req.body;
      await guard();
      const plan = await store.get();
      if (input.expectedRevision !== plan.revision) throw Error('工程已更新，请重新读取');
      const sceneId = identity.parse(input.sceneId),
        scene = plan.scenes.find((s) => s.id === sceneId);
      if (!scene) throw Error('请先选择镜头');
      const action = z.enum(['render', 'retry', 'full', 'cancel', 'brief', 'import', 'bind']).parse(input.action);
      const prior = input.id === undefined ? null : await read(id.parse(input.id));
      if ((input.id !== undefined && !prior) || (prior && prior.sceneId !== scene.id))
        throw Error('所选版本不属于当前镜头');
      if (action === 'cancel') {
        if (!prior || active !== prior.id) throw Error('该任务已结束');
        lane.cancel(prior.id);
        res.json({id: prior.id});
        return;
      }
      const c = await context(scene.id);
      const timed = c.resolved.scenes.find((s: Scene) => s.id === scene.id);
      if (
        c.plan.revision !== plan.revision ||
        c.resolved.stale ||
        !Number.isFinite(timed?.startMs) ||
        !Number.isFinite(timed?.endMs)
      )
        throw Error('请先检查镜头并同步粗剪时间');
      const from = Math.round(timed.startMs * 0.03),
        frames = Math.round(timed.endMs * 0.03) - from;
      if (frames < 1 || frames > 1800) throw Error('单镜头需在 1 帧到 60 秒之间');
      if (
        prior &&
        (prior.cutRevision !== c.cut.revision ||
          prior.frames !== frames ||
          prior.from !== from ||
          prior.startWordId !== scene.startWordId ||
          prior.endWordId !== scene.endWordId)
      )
        throw Error('镜头时间已变化，请按当前时长重新制作');
      if (action === 'bind') {
        if (!prior || prior.status !== 'ready' || !prior.sha256 || hash.parse(input.sha256) !== prior.sha256)
          throw Error('请选择已生成的准确版本');
        const file = path.join(folder(prior.id), 'picture.mp4'),
          name = 'lab-' + prior.id + '.mp4',
          target = path.join(dir, 'assets', name);
        await regular(file);
        if ((await fileDigest(file)) !== prior.sha256) throw Error('渲染文件已经变化');
        const requestId = 'lab-' + prior.id,
          editor = scene.editor;
        if (scene.program && scene.program.moduleId !== 'editable-explainer')
          throw Error('当前镜头有专用动画，请在原动画中接入视频并保留其参数');
        const p = scene.program?.parameters ?? {};
        if (
          p.evidenceId ||
          (p.highlightRects && p.highlightRects !== '[]') ||
          editor?.objectLocks?.some((k) => ['evidence', 'subject', 'outcome', 'highlight'].includes(k)) ||
          editor?.objectVisibility?.evidence === false ||
          ['mediaId', 'imageWidth', 'imageHeight'].some(
            (k) => editor?.locks.includes(k) || Object.hasOwn(editor?.overrides ?? {}, k),
          )
        )
          throw Error('该镜头已有证据图、用户覆盖或锁定，请先在画布上处理');
        const updated: Scene = {
          ...scene,
          program: {
            ...scene.program,
            moduleId: 'editable-explainer',
            parameters: {...p, mediaId: requestId, imageWidth: prior.width, imageHeight: prior.height},
          },
        };
        await validate(plan.scenes.map((s) => (s.id === scene.id ? updated : s)));
        await mkdir(path.dirname(target), {recursive: true});
        try {
          await copyFile(file, target, constants.COPYFILE_EXCL);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        await regular(target);
        if ((await fileDigest(target)) !== prior.sha256) throw Error('素材副本已变化');
        await guard();
        if ((await getCut()).revision !== c.cut.revision) throw Error('粗剪已更新');
        const requests = plan.requests.filter((r) => r.sceneId === scene.id && r.id !== requestId);
        res.json(
          await store.setSceneWithRequests(plan.revision, updated, [
            ...requests,
            {
              id: requestId,
              sceneId: scene.id,
              status: 'provided',
              fileName: name,
              description: prior.label,
              reason: prior.provenance,
            },
          ]),
        );
        return;
      }
      const rerun = action === 'full' || action === 'retry';
      if (rerun && (!prior || prior.status === 'brief' || prior.status === 'running'))
        throw Error('请选择已结束的渲染任务');
      const kind = engine.parse(rerun ? prior?.engine : input.engine);
      const q = quality.parse(action === 'full' ? 'full' : rerun ? prior?.quality : (input.quality ?? 'preview'));
      const config = settings.parse(rerun ? prior?.settings : (input.settings ?? {}));
      const label = identity.parse(input.label ?? prior?.label ?? scene.title.slice(0, 200));
      const info = provenance.parse(
        rerun
          ? prior?.provenance
          : action === 'import'
            ? input.provenance
            : (input.provenance ?? scene.intent.slice(0, 2000)),
      );
      const common = {
        sceneId: scene.id,
        startWordId: scene.startWordId,
        endWordId: scene.endWordId,
        from,
        frames,
        cutRevision: c.cut.revision,
        revision: plan.revision,
        createdAt: new Date().toISOString(),
        label,
        engine: kind,
        settings: config,
        quality: q,
        width: q === 'preview' ? 640 : 1920,
        height: q === 'preview' ? 360 : 1080,
        provenance: info,
        parentId: prior?.id,
      };
      if (action === 'brief') {
        const v = randomUUID(),
          file = path.join(folder(v), 'brief.json');
        const words = (c.resolved.words ?? [])
          .filter((word: any) => word.startMs >= timed.startMs && word.startMs < timed.endMs)
          .map((word: any) => ({
            id: word.sourceId,
            text: word.text,
            start: Math.max(0, Math.round(0.03 * word.startMs) - from),
            end: Math.min(frames, Math.round(0.03 * word.endMs) - from),
          }));
        await atomicJson(file, {
          ...common,
          id: v,
          fps: 30,
          title: scene.title,
          intent: scene.intent,
          beats: timed.beats,
          localWords: words,
          direction: await sceneDirection(dir, {cut: c.cut, plan}, sceneId),
          target: {preview: [640, 360], full: [1920, 1080], durationSeconds: frames / 30, frames, muted: true},
          task:
            kind === 'hyperframes'
              ? 'HyperFrames · 用原项目锁定的 CLI 在本机编排和检查，交回成片与可编辑工程 ZIP。'
              : '外部制作 · 交回视频、来源、可编辑工程或参数记录',
          ...(kind === 'hyperframes'
            ? {
                skill: 'hyperframes',
                steps: [
                  '按本镜口播和局部帧号创建可定位时间线，资源保存在本机工程。',
                  'hyperframes check',
                  'hyperframes render --quality draft --output preview.mp4',
                  '检查预览及用户确认点后，执行 hyperframes render --quality high --output full.mp4。',
                ],
              }
            : {}),
          delivery: '通过工作台上传成片和源工程，用本单 id 关联导入。未经授权不要上传素材或使用付费服务。',
        });
        const row: Artifact = {...common, id: v, status: 'brief', sourceUrl: projectMediaUrl(dir, file)};
        await save(row);
        res.json(row);
        return;
      }
      const original = action === 'import' ? await uploaded(input.path, /^\.(mp4|m4v|webm|mov)$/) : undefined;
      const source =
        action === 'import' && input.sourcePath ? await uploaded(input.sourcePath, /^\.(zip|blend)$/) : undefined;
      if (!original && !rerun && !local.includes(kind)) throw Error('该引擎请生成制作单，再导入成片');
      if (prior && !rerun && (action !== 'import' || prior.engine !== kind || prior.status !== 'brief'))
        throw Error('导入时请选择同一引擎的制作单');
      const ticket = lane.reserve();
      const row: Artifact = {
        ...common,
        id: ticket.id,
        status: 'running',
        imported: Boolean(original || (rerun && prior?.imported)),
      };
      active = row.id;
      try {
        await save(row);
      } catch (e) {
        active = undefined;
        ticket.release();
        throw e;
      }
      const run = async () => {
        try {
          await renderArtifact({
            root,
            dir,
            row,
            original,
            source,
            prior: rerun ? prior : null,
            signal: ticket.signal,
          });
          ticket.check();
          row.status = 'ready';
        } catch (e) {
          row.status = ticket.signal.aborted ? 'cancelled' : 'failed';
          row.error = String((e as Error).message).slice(-1000);
        } finally {
          try {
            await save(row);
          } finally {
            active = undefined;
            ticket.release();
          }
        }
      };
      void run().catch((e) => console.error('保存渲染记录失败', e));
      res.status(202).json(row);
    } catch (e) {
      next(e);
    }
  });
  return router;
}
