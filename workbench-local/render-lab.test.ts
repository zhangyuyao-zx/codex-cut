import {it, expect} from 'vitest';
import request from 'supertest';
import express from 'express';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {copyFile, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {createProductionStore, type Scene} from './production-store';
import {RenderLane} from './render-lane';
import {renderLabRoutes} from './render-lab';
import {capabilities, type Artifact} from './render-lab-engine';
import {fileDigest} from './segment-reviews';

it('hands off a timed scene, rejects unsafe imports and stale edits, and binds only the selected video version', async () => {
  const project = await mkdtemp(path.join(tmpdir(), 'cut-render-test-')),
    dir = path.join(project, 'production');
  const lane = new RenderLane();
  try {
    const store = await createProductionStore(dir);
    const scene: Scene = {
      id: 'shot',
      startWordId: 'w',
      endWordId: 'w',
      title: '独立样例',
      intent: '拆解层次',
      beats: [],
      editor: {overrides: {headline: '用户标题'}, locks: ['headline']},
      program: {moduleId: 'editable-explainer', parameters: {}},
    };
    const state = await store.setScenes(0, {cutRevision: 1, assetUrl: 'fixture'}, [scene]);
    const getCut = async () => ({revision: 1});
    const context = async () => ({
      plan: await store.get(),
      cut: await getCut(),
      resolved: {
        scenes: [{...scene, startMs: 200, endMs: 300}],
        words: [{sourceId: 'w', text: '层', startMs: 200, endMs: 300}],
      },
    });
    const app = express();
    app.use(express.json());
    app.use(
      renderLabRoutes({
        project,
        root: process.cwd(),
        store,
        context,
        getCut,
        lane,
        guard: async () => {},
        validate: async () => {},
        still: async () => '',
      }),
    );
    app.use((e: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(400).json({error: e.message});
    });
    const post = (action: string, data: Record<string, unknown> = {}) =>
      request(app)
        .post('/')
        .send({sceneId: 'shot', expectedRevision: state.revision, action, ...data});
    await post('render', {expectedRevision: 0, engine: 'cpp'}).expect(400);
    await post('import', {
      engine: 'external',
      provenance: 'fixture',
      path: 'https://example.invalid/movie.mp4',
    }).expect(400);
    const brief = (await post('brief', {engine: 'hyperframes'}).expect(200)).body;
    expect(brief).toMatchObject({status: 'brief', from: 6, frames: 3});
    if (!capabilities().cpp) return;
    const wait = async (id: string) => {
      for (let i = 0; i < 200; i++) {
        const versions: Artifact[] = (await request(app).get('/').expect(200)).body.versions;
        const row = versions.find((v) => v.id === id)!;
        if (row.status !== 'running') {
          expect(row.status, row.error).toBe('ready');
          return row;
        }
        await pause(75);
      }
      throw Error('渲染超时');
    };
    const produced = await wait((await post('render', {engine: 'cpp'}).expect(202)).body.id);
    expect(produced).toMatchObject({frames: 3, width: 640, height: 360, quality: 'preview'});
    expect((await store.get()).revision).toBe(state.revision);
    const file = path.join(dir, 'render-lab', produced.id, 'picture.mp4');
    const imports = path.join(dir, 'imports'),
      movie = path.join(imports, randomUUID() + '.mp4'),
      source = path.join(imports, randomUUID() + '.zip');
    await mkdir(imports, {recursive: true});
    await copyFile(file, movie);
    await writeFile(source, Buffer.concat([Buffer.from([80, 75, 5, 6]), Buffer.alloc(18)]));
    const result = await wait(
      (
        await post('import', {
          engine: 'hyperframes',
          id: brief.id,
          provenance: '独立夹具',
          path: movie,
          sourcePath: source,
        }).expect(202)
      ).body.id,
    );
    expect(result).toMatchObject({
      originalSha256: produced.sha256,
      sourceSha256: await fileDigest(source),
      parentId: brief.id,
    });
    await post('bind', {id: result.id, sha256: '0'.repeat(64)}).expect(400);
    await post('bind', {id: result.id, sha256: result.sha256}).expect(200);
    const actual = await store.get();
    expect(actual.scenes[0].editor).toEqual(scene.editor);
    expect(actual.scenes[0].program?.parameters.mediaId).toBe(actual.requests[0].id);
    expect(await fileDigest(path.join(dir, 'assets', actual.requests[0].fileName!))).toBe(result.sha256);
    await post('bind', {id: produced.id, sha256: produced.sha256}).expect(400);
  } finally {
    await lane.stop();
    await rm(project, {recursive: true, force: true});
  }
}, 25000);
