import {ephemeralBundle, withRenderWorkspace} from './render-storage';
import {remotionRuntime, runtimeCommand} from "./runtime-paths";
import {AUTHORING_GATE_VERSION} from './production-authoring';
import express from "express";
import { createServer } from "vite";
import { resolve } from "node:path";
import { mkdir, copyFile, readFile, writeFile, access, rename } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createComponentLibrary } from "./component-library";
import { productionRoutes } from "./production-routes";
import { roughcutRoutes } from "./roughcut-routes";
import { ProjectStore } from "./project-store";
import {checkpointRoutes} from './checkpoint-routes';
import {createVisualLibraryService} from './visual-library-service';
import {creativeRuntimeAliases} from './creative-runtime-dependencies';
import {createPreviewInvalidator} from './vite-preview-invalidation';
import {canonicalPath, projectDirectory, assertProjectStorage} from './project-location.mjs';
const root = canonicalPath(process.cwd()),
  version = (await readFile(resolve(root,"workbench-local/VERSION"),"utf8")).trim(),
  dir = projectDirectory(root),
  media = resolve(dir, "media");
const contentIdentity = assertProjectStorage(dir);
await mkdir(media, { recursive: true });
// A new project must start without reaching into another user's demo directory.
// Legacy animation-lab assets are optional; imported project media remains explicit.
let base: any = {words: [], wave: []};
try { base = JSON.parse(await readFile(resolve(media, "props.json"), "utf8")); }
catch (error: any) { if (error.code !== "ENOENT") throw error; }
const store = await ProjectStore.open(dir, contentIdentity ? {id:contentIdentity.contentId, name:contentIdentity.name} : undefined),
  token = randomBytes(24).toString("hex");
const app = express(),
  port = Number(process.env.WORKBENCH_PORT || 4340);
// Acquire exclusive ownership before recovering a previous process's task state.
let ready = false, stopping = false;
app.get("/api/health", (_req, res) => res.status(ready ? 200 : 503).json({
  appId: "codex-local-video-workbench", root, projectDir:dir, contentId:contentIdentity?.contentId??null, projectName:contentIdentity?.name??null, pid: process.pid, ready, version,studioWorkflowVersion:1, directorWorkflowVersion:1, productionAuthoringGateVersion: AUTHORING_GATE_VERSION,
}));
app.use((_req, res, next) =>
  ready ? next() : res.status(503).json({ error: "工作台正在启动或停止，请稍后重新打开" }),
);
let listener!: ReturnType<typeof app.listen>;
await new Promise<void>((done, reject) => {
  listener = app.listen(port, "127.0.0.1", (error) =>
    error ? reject(error) : done(),
  );
  listener.once("error", reject);
});

app.use((req, res, next) => {
  if (req.headers["sec-fetch-site"] === "cross-site") {
    res.status(403).json({ error: "Cross-site access denied" });
    return;
  }
  if (req.headers.host !== `127.0.0.1:${port}`) {
    res.status(403).json({ error: "Invalid host" });
    return;
  }
  if (req.headers.origin && req.headers.origin !== `http://127.0.0.1:${port}`) {
    res.status(403).json({ error: "Invalid origin" });
    return;
  }
  next();
});
app.use(express.json({ limit: "5mb" }));
app.get("/api/bootstrap", async (_req, res) =>
  res.json({ token, project: await store.get(), base, job, capabilities:{checkpoints:true,storage:true} }),
);
let activeMutations=0;
app.use("/api", (req, res, next) => {
  const expectedProject = req.headers['x-workbench-project-dir'];
  if (req.method !== 'GET' && expectedProject !== undefined) {
    try {
      if (typeof expectedProject !== 'string' || decodeURIComponent(expectedProject) !== dir)
        return res.status(409).json({error:'当前工程与请求时读取的工程不同，请重新核对项目后操作'});
    } catch { return res.status(400).json({error:'工程身份标记无效'}); }
  }
  if (!["GET","HEAD"].includes(req.method) && req.headers["x-workbench-token"] !== token) {
    res.status(403).json({ error: "Invalid token" });
    return;
  }
  if (req.method !== 'GET' && checkpoints.isBusy()) {
    res.status(409).json({error:'正在维护存储或备份，请等待完成后再修改工程'});
    return;
  }
  if(req.method!=='GET' && !req.path.startsWith('/checkpoints/')) {
    activeMutations++;
    let released=false;
    const release=()=>{if(!released){released=true;activeMutations--;}};
    res.once('finish',release);res.once('close',release);
  }
  next();
});
const visualLibrary = await createVisualLibraryService(root, resolve(dir, 'visual-library'));
app.use('/api/visual-library', visualLibrary.router);
const library = await createComponentLibrary(root, resolve(dir, "library-presets"), visualLibrary);
app.use("/api/library", library.router);
const production = await productionRoutes(root, dir, library, visualLibrary);
app.use("/api/production", production);
app.use(express.static(resolve(root, "public"), {index:false}));
app.use("/production-media", express.static(resolve(dir, "production")));
const cut = await roughcutRoutes(resolve(dir, "cut"));
app.use("/api/cut", cut);
app.use("/cut-media", express.static(resolve(dir, "cut")));
const checkpoints=checkpointRoutes({repo:root,project:dir,assertIdle:async()=>{
  if(activeMutations) throw Error('工程操作尚未完成，请稍后再试');
  if(visualLibrary.isBusy()) throw Error('视觉资产仍在处理，请完成或取消后再试');
  if(job?.status==='rendering' || await cut.isBusy()) throw Error('剪辑或转写正在处理，请完成后再试');
  await production.assertCheckpointReady();
}});
app.use('/api/checkpoints',checkpoints);
app.get("/api/project", async (_req, res) => res.json(await store.get()));
app.post("/api/patch", async (req, res, next) => {
  try {
    res.json(
      await store.patch(
        req.body.expectedRevision,
        req.body.patch,
        req.body.actor === "codex" ? "codex" : "user",
      ),
    );
  } catch (e) {
    next(e);
  }
});
for (const method of ["undo", "redo"] as const)
  app.post("/api/" + method, async (req, res, next) => {
    try {
      res.json(await store[method](req.body.expectedRevision));
    } catch (e) {
      next(e);
    }
  });
let job: any = null;
try {
  job = JSON.parse(await readFile(resolve(dir, "last-export.json"), "utf8"));
  if (job.status === "rendering") {
    job = {...job, status: "failed", error: "上次动画实验导出已中断，可重新导出。"};
    await writeFile(resolve(dir, "last-export.json"), JSON.stringify(job));
  }
} catch {}

app.get("/api/export", (_req, res) => res.json(job));
app.post("/api/export", async (_req, res, next) => {
  try {
    if (job?.status === "rendering") {
      res.json(job);
      return;
    }
    const project = await store.get();
    job = { status: "rendering", revision: project.revision, progress: 0 };
    res.json(job);
    void render(project).catch((e) => {
      console.error(e);
      job = {
        ...job,
        status: "failed",
        error: "导出未完成，请重试；详细原因已记录在工作台终端。",
      };
    });
  } catch (e) {
    next(e);
  }
});
async function render(project: any) {
  return withRenderWorkspace(dir, scratch => renderExport(project, scratch));
}
async function renderExport(project: any, scratch: string) {
  const { bundle } = await import("@remotion/bundler");
  const { selectComposition, renderMedia } = await import("@remotion/renderer");
  const out = resolve(dir, "exports");
  await mkdir(out, { recursive: true });
  const serveUrl = await bundle({
    ...ephemeralBundle(scratch),
    entryPoint: resolve(root, "workbench-local/render-entry.tsx"),
    publicDir: media,
  });
  const runtime = remotionRuntime(root);
  const inputProps = {
    ...base,
    values: project.values,
    motion: project.motion,
  };
  const composition = await selectComposition({
    serveUrl,
    id: "Sample",
    inputProps,
    ...runtime,
  });
  const filename = `sample-r${project.revision}-${Date.now()}.mp4`;
  const picture = resolve(scratch, "picture.mp4");
  await renderMedia({
    serveUrl,
    composition,
    inputProps,
    codec: "h264",
    outputLocation: picture,
    muted: true,
    concurrency: 2,
    ...runtime,
    onProgress: (p) => {
      job.progress = p.progress;
    },
  });
  await promisify(execFile)(runtimeCommand("ffmpeg"), [
    "-v",
    "error",
    "-i",
    picture,
    "-i",
    resolve(media, "narration.m4a"),
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c",
    "copy",
    "-t",
    String(341 / 30),
    "-movflags",
    "+faststart",
    resolve(scratch, filename),
  ]);
  await rename(resolve(scratch, filename), resolve(out, filename));
  job = { ...job, status: "done", progress: 1, url: "/exports/" + filename };
  await writeFile(
    resolve(out, filename + ".json"),
    JSON.stringify({ project, inputProps }, null, 2),
  );
  await writeFile(resolve(dir, "last-export.json"), JSON.stringify(job));
}
app.post("/api/shutdown", async (_req, res, next) => {
  try {
    if (job?.status === "rendering" || await cut.isBusy())
      throw Error("粗剪、转写或动画实验仍在处理，请完成后再停止服务");
    res.json({stopping: true});
    void shutdown().then(() => process.exit(0)).catch(e => console.error(e));
  } catch (e) { next(e); }
});

app.use("/exports", express.static(resolve(dir, "exports")));
app.use(express.static(media));
app.use((err: any, _req: any, res: any, _next: any) =>
  res.status(409).json({ error: err.message }),
);
const vite = await createServer({
  resolve:{alias:Object.entries(await creativeRuntimeAliases(root)).map(([name,replacement])=>({find:new RegExp('^'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'$'),replacement})),dedupe:['react','react-dom','remotion','@react-three/fiber','three']},
  optimizeDeps: {include: ["react/jsx-runtime", "react/jsx-dev-runtime"]},
  configFile: false,
  root: resolve(root, "workbench-local"),
  // Scene updates are versioned through the editor event stream. Vite's
  // watcher stays disabled to protect drafts. Its browser client shares our local listener.
  server: { middlewareMode: true, hmr:{server:listener,clientPort:port,overlay:false}, watch: null, fs: {allow:[root]} },
  appType: "spa",
});
production.setSourceInvalidator(createPreviewInvalidator(vite,root));
const browserSources=new Set<string>();
app.use((req,res,next)=>{
  if(req.method==='GET'&&/\.(?:[cm]?[jt]sx?|css)(?:\?|$)/.test(req.url))res.once('finish',()=>{
    for(const file of vite.moduleGraph.fileToModulesMap.keys())if(file.startsWith(root+'/')&&!file.includes('/node_modules/')&&/\.(?:[cm]?[jt]sx?|css)$/.test(file)&&!browserSources.has(file)){
      browserSources.add(file);production.observeBrowserSource(file);
    }
  });
  next();
});
app.use(vite.middlewares);
// No background daemon. Retry a deferred pass while the local workbench is open.
let nextMaintenance=0;
async function maintainWhenIdle() {
  if (stopping || checkpoints.isBusy() || Date.now()<nextMaintenance) return;
  try {
    const result=await checkpoints.autoClean();
    nextMaintenance=Date.now()+86_400_000;
    if (result.count) console.log('存储维护完成',result);
  } catch (error) {
    nextMaintenance=Date.now()+3_600_000;
    console.warn('本次存储维护已跳过',error instanceof Error?error.message:String(error));
  }
}
await maintainWhenIdle();
const maintenanceTimer=setInterval(maintainWhenIdle,3_600_000).unref();
ready = true;
console.log(`Workbench http://127.0.0.1:${port}`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(maintenanceTimer);
  ready = false;
  await checkpoints.waitForIdle();
  await production.shutdown();
  await visualLibrary.shutdown();
  await vite.close();
  listener.closeIdleConnections();
  await new Promise<void>(done => listener.close(() => done()));
}
