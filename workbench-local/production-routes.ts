import {withRenderWorkspace, ephemeralBundle, publishRender} from './render-storage';
import {createProductionAuthoringGate} from './production-authoring';
import {z} from 'zod';
import {importSoundtrack,verifySoundtrack,copySoundtrack,productionAudioArgs} from './production-soundtrack';
import {activeMaterialRequests} from './active-material-requests';
import {sceneEvents,eventTimingSchema} from './scene-event-timing';
import {rendererSourceIdentity} from "./renderer-source-identity";
import {remotionRuntime, runtimeCommand} from "./runtime-paths";
import type { createComponentLibrary } from "./component-library";
import { Router, type Response } from "express";
import {
  mkdir,
  readFile,
  writeFile,
  copyFile,
  cp,
  rename,
  access,
  unlink,
  mkdtemp,
  rm,
} from "node:fs/promises";
import {tmpdir} from "node:os";
import { createWriteStream,constants } from "node:fs";
import { resolve, basename, extname } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createProductionStore, type Scene, type ProductionState } from "./production-store";
import {assertObjectEditsCompatible,assertEditorTargetsCompatible,editorValueEqual,objectTransformFor,objectVisibleFor,objectOrderFor,objectLockedFor,type EditorDescriptor} from './editor-commands';
import { createRoughcutService, findCutWord } from "./roughcut-service";
import {
  resolveProduction,
  buildSpokenTimelineProps,
} from "./production-binding";
import { createComponentAssets } from "./component-assets";
import {
  resolveComponentMedia,
  validateComponentInterval,
} from "./component-media";
import { createSceneModules } from "./scene-modules";
import { createAnimationTemplates } from "./animation-templates";
import { reviewActions } from "./action-review";
import { bindScenePrograms } from "./scene-program-binding";
import { summarizeCreativeDesign } from "./creative-design";
import {
  legacyControls,
  legacyObjects,
  validateLegacyOverrides,
  preserveSceneEdits,
} from "./editable-objects";
import { createEditorSelection, editorSelectionInputSchema } from "./editor-selection";
import { RenderLane } from "./render-lane";
import {
  SegmentReviewStore,
  segmentRanges,
  segmentReviewState,
  assemblySegments,
  fileDigest,
} from "./segment-reviews";
import { productionCompositionSource } from "./production-composition";
import { assembleSegmentPictures } from "./segment-assembly";
import {createContentDigester} from './cut-media-identity';
import {buildSceneCutIdentity} from './scene-media-dependencies';
import {renderRuntimeIdentity} from './render-runtime-identity';
import {previousTransitionScene,transitionRenderPlan,withoutEntryTransition,assertTransitionPredecessors} from './transition-dependencies';
import type {VisualLibraryService} from './visual-library-service';
import {assertNoNewLegacyComponents,parseVisualComponentId,visualComponentId} from './component-library';
import {visualMemberSchema,memberKey,resolveVisualValues,styleValuesFor} from './visual-library-contract';
import {planStyleApplication,resolveVisualCues,followSceneStyle} from './visual-application';
import {creativeRuntimeAliases,creativeRenderOptions} from './creative-runtime-dependencies';
import {createFilmReviewStore,filmReviewInputSchema,type FilmReviewScene} from './film-review';
import {compositionComparisons} from './film-direction';
import {createEditorEvents} from './editor-events';
import {studioRoutes} from './studio-routes';
import {readOptional} from './studio-files';
import {describeStoryboardStills} from '../tools/dots-production/studio.mjs';
import {editableProgram} from './studio-direction';
import {createObjectProvider} from './authored-objects';
const exec = promisify(execFile);
export async function productionRoutes(
  root: string,
  projectDir: string,
  library: Awaited<ReturnType<typeof createComponentLibrary>>,
  visualLibrary?: VisualLibraryService,
) {
  const dir = resolve(projectDir, "production"),
    assets = resolve(dir, "assets"),
    store = await createProductionStore(dir),
    cutStore = await createRoughcutService(resolve(projectDir, "cut"));
  await mkdir(assets, { recursive: true });
  let sourceInvalidator:((file:string)=>void)|undefined;
  const events = createEditorEvents(file=>sourceInvalidator?.(file));
  events.observe(resolve(dir, 'production.json'), 'production');
  events.observe(resolve(projectDir, 'cut/roughcut.json'), 'cut');
  for (const file of ['segment-reviews.json', 'approval.json', 'film-review.json']) events.observe(resolve(dir, file), 'production');
  for (const file of [assets, resolve(dir, 'component-assets'), resolve(projectDir, 'visual-library/library.json')]) events.observe(file, 'assets');
  events.observe(resolve(root, 'workbench-local/scenes'));
  const componentAssets = await createComponentAssets(
    resolve(dir, "component-assets"),
  );
  const objects=createObjectProvider(root,dir), other=visualLibrary?.sceneProvider;
  const sceneModules = createSceneModules(root, {detail:async id=>await objects.detail(id)??await other?.detail(id),
    list:async()=>[...await (other?.list()??[]),...await objects.list()]}, {onDependency: file => events.observe(file)});
  const animationTemplates = createAnimationTemplates(
    root,
    resolve(projectDir, "animation-templates"),
    {resolveComponentAsset: id=>componentAssets.resolve(id),componentAssetDirectory:resolve(dir,'component-assets'),materialDirectory:assets,sceneModules},
  );
  const selectionStore = await createEditorSelection(dir);
  const lane = new RenderLane();
  const filmReview=createFilmReviewStore({directory:dir,ffmpeg:runtimeCommand('ffmpeg')});
  const digestFile=createContentDigester();
  const authoringGate=createProductionAuthoringGate(root,projectDir,file=>events.observe(file,'production'));
  const contentDigest=async(file:string)=>{events.observe(file, 'assets');return digestFile(file);};
  const segmentStore = new SegmentReviewStore(
    resolve(dir, "segment-reviews.json"),
  );
  await segmentStore.recover();
  let recoveredJob=false,recoveredSample=false;
  let job: any = null,
    approval: any = null,
    sampleJob: any = null,
    lastGood: any = null;
  try {
    job = JSON.parse(await readFile(resolve(dir, "last-render.json"), "utf8"));
    if (["rendering", "cancelling"].includes(job.status)) {
      recoveredJob=true;job = { ...job, status: "failed", error: "上次渲染已中断，可以重试。" };
    }
  } catch {}
  try {
    approval = JSON.parse(
      await readFile(resolve(dir, "approval.json"), "utf8"),
    );
  } catch {}
  try {
    sampleJob = JSON.parse(
      await readFile(resolve(dir, "last-sample.json"), "utf8"),
    );
    if (["rendering", "cancelling"].includes(sampleJob.status)) {
      recoveredSample=true;sampleJob = {
        ...sampleJob,
        status: "failed",
        error: "上次样片渲染已中断，可以重试。",
      };
    }
  } catch {}
  try {
    lastGood = JSON.parse(
      await readFile(resolve(dir, "last-good-render.json"), "utf8"),
    );
  } catch {}
  if (!lastGood && job?.status === "done") {
    lastGood = { ...job };
    await writeFile(
      resolve(dir, "last-good-render.json"),
      JSON.stringify(lastGood),
    );
  }
  async function persistState(name: string, value: any) {
    const path = resolve(dir, name),
      temp = path + "." + randomUUID() + ".tmp";
    await writeFile(temp, JSON.stringify(value));
    await rename(temp, path);
  }
  const persistSample = async () => {
    await persistState("last-sample.json", sampleJob);
    if (sampleJob?.sceneId && sampleJob.segmentReview)
      await segmentStore.save(sampleJob);
    events.task(job, sampleJob);
  };
  const persistJob = async () => {await persistState("last-render.json", job); events.task(job, sampleJob);};
  // Recovery is durable, not merely an in-memory label.
  if (recoveredJob) await persistJob();
  if (recoveredSample) await persistSample();
  else if(sampleJob?.segmentReview && sampleJob.sceneId) await segmentStore.save(sampleJob);
  async function contextOnce(sceneId?: string) {
    const [editorState, cut] = await Promise.all([
      store.getEditorSnapshot(),
      cutStore.get(),
    ]);
    const originalPlan=editorState.state;
    if (sceneId && !originalPlan.scenes.some((s) => s.id === sceneId))
      throw Error("段落不存在");
    let moduleCatalog: any[] = [],
      moduleCatalogError = "";
    try {
      moduleCatalog = await (await sceneModules).list();
    } catch (e) {
      moduleCatalogError = (e as Error).message;
    }
    // Resolve the pinned style at read/bind time as well as when it is selected.
    // New scenes inherit immediately; user overrides stay above shared defaults.
    let stylePackInfo:any=null;
    let styledScenes=originalPlan.scenes;
    if(originalPlan.stylePack&&visualLibrary){try{
      const pack=await visualLibrary.store.getPack(originalPlan.stylePack);
      const state=await visualLibrary.store.get();
      const application=planStyleApplication(originalPlan,pack,state.assets,moduleCatalog);
      styledScenes=application.scenes;
      stylePackInfo={id:pack.id,version:pack.version,name:pack.name,status:pack.status,
        tokens:pack.tokens,coverage:application.coverage,brief:application.brief};
    }catch{stylePackInfo={...originalPlan.stylePack,name:'已固定的风格版本',unavailable:true};}}
    const effectivePlan = {...originalPlan,scenes:styledScenes,requests:activeMaterialRequests(originalPlan)};
    const selectPlan = (id?: string) => id ? {...effectivePlan,
      scenes:effectivePlan.scenes.filter(s=>s.id===id),
      requests:effectivePlan.requests.filter(r=>r.sceneId===id),
      feedback:effectivePlan.feedback.filter(r=>r.sceneId===id)} : effectivePlan;
    const plan=transitionRenderPlan(effectivePlan,sceneId);
    const resolved=resolveProduction(plan,cut);
    let soundtrackError='';
    const durationFrames=Math.round(resolved.durationMs*30/1000);
    if(originalPlan.soundtrack){events.observe(resolve(dir,'soundtracks',originalPlan.soundtrack.fileName),'assets');try{await verifySoundtrack(dir,originalPlan.soundtrack,cut.revision,durationFrames,contentDigest);}
      catch(error){soundtrackError=(error as Error).message;}}
    const soundtrackIdentity=originalPlan.soundtrack!==undefined||originalPlan.soundtrackRevision!==undefined?
      {soundtrack:{binding:originalPlan.soundtrack??null,revision:originalPlan.soundtrackRevision??0,...(soundtrackError?{error:soundtrackError}:{})}}:{};
    const soundtrackStatus={mode:originalPlan.soundtrack?'master':'source',ready:!soundtrackError,
      ...(originalPlan.soundtrack?{...originalPlan.soundtrack,url:'/api/production/soundtrack/file/'+originalPlan.soundtrack.fileName}:{}),
      ...(soundtrackError?{error:soundtrackError}:{})};

    const codeFiles = [
        "Scene.tsx",
        "ProductionProgram.tsx",
        "production-binding.ts",
        "production-composition.ts",
        "production-render-entry.tsx",
        "ComponentSurface.tsx",
        "SceneModuleSurface.tsx",
        "SceneTransitionSurface.tsx",
        "scene-transition.ts",
        "scene-program-binding.ts",
        "scene-event-timing.ts",
        "production-soundtrack.ts",
        "component-media.ts",
        "AppLibraryComponent.jsx",
        "../modules/legacy/components/component-runtime-identity.generated.ts",
      ];
    const componentOnlyCode=new Set(['component-media.ts','AppLibraryComponent.jsx','../modules/legacy/components/component-runtime-identity.generated.ts']);
    const code = await Promise.all(codeFiles.map((f) => {const file=resolve(root, "workbench-local", f);events.observe(file);return readFile(file, "utf8");}));
    const componentGraphs=new Map<string,Promise<{sourceIdentity?:string;error?:string}>>();
    const componentSources = await Promise.all(
      originalPlan.scenes.flatMap((s) =>
        (s.components || []).map(async (selected) => {
          const d = await library.detail(selected.componentId);
          let graph=componentGraphs.get(d.modulePath);
          if(!graph){
            graph=rendererSourceIdentity(root,d.modulePath,contentDigest)
              .then(sourceIdentity=>({sourceIdentity})).catch(error=>({error:(error as Error).message}));
            componentGraphs.set(d.modulePath,graph);
          }
          const identity=await graph;
          return {
            sceneId: s.id,
            ...(d.visualAdapter?{runtimeIdentity:(d as any).sourceHash}:{}),
            source: identity.error ? "" : await readFile(d.modulePath, "utf8"),
            ...identity,
          };
        }),
      ),
    );
    let ranges: ReturnType<typeof segmentRanges> = [];
    try {
      ranges = segmentRanges(
        resolveProduction(originalPlan, cut).scenes,
        resolved.durationMs,
      );
    } catch {}
    const externalInputs:Array<{sceneId:string;role:string;fileName:string;sha256?:string;kind?:string;durationFrames?:number;error?:string}>=[];
    let externalInputError='';
    for(const scene of originalPlan.scenes){
      for(const request of effectivePlan.requests.filter(r=>r.sceneId===scene.id&&r.status==='provided')){
        try{
          if(!request.fileName||basename(request.fileName)!==request.fileName||/[\\\u0000]/.test(request.fileName))throw Error('素材绑定无效');
          externalInputs.push({sceneId:scene.id,role:'material:'+request.id,fileName:request.fileName,
            sha256:await contentDigest(resolve(assets,request.fileName))});
        }catch{const error=`素材「${request.description}」无法读取，请重新提供`;externalInputError=error;
          externalInputs.push({sceneId:scene.id,role:'material:'+request.id,fileName:request.fileName||'',error});}
      }
      for(const selected of scene.components||[])for(const binding of selected.mediaBindings||[]){
        if(binding.source!=='asset')continue;
        try{const asset=await componentAssets.resolve(binding.assetId);
          externalInputs.push({sceneId:scene.id,role:'component:'+selected.id+':'+asset.id,
            fileName:asset.fileName,sha256:await contentDigest(asset.path),kind:asset.kind,durationFrames:asset.durationFrames});
        }catch{const error='组件素材无法读取，请替换该组件绑定的图片或视频';externalInputError=error;
          externalInputs.push({sceneId:scene.id,role:'component:'+selected.id+':'+binding.assetId,fileName:'',error});}
      }
    }
    const keyFor = (designPlan: typeof plan) =>
      createHash("sha256")
        .update(
          JSON.stringify({
            design: {
              source: designPlan.source,
              scenes: designPlan.scenes,
              requests: designPlan.requests,
            },
            segmentFrameRanges: ranges.filter((r) =>
              designPlan.scenes.some((s) => s.id === r.sceneId),
            ),
            ...soundtrackIdentity,
            cutRevision: cut.revision,
            media: cut.preview,
            code,
            componentSources: componentSources.filter((x) =>
              designPlan.scenes.some((s) => s.id === x.sceneId),
            ),
            sceneSources: moduleCatalog
              .filter((m: any) =>
                designPlan.scenes.some((s) => s.program?.moduleId === m.id),
              )
              .map((m: any) => m.sourceHash),
            ...(externalInputs.some(x=>designPlan.scenes.some(s=>s.id===x.sceneId))?{
              externalInputs:externalInputs.filter(x=>designPlan.scenes.some(s=>s.id===x.sceneId))}:{}),
          }),
        )
        .digest("hex");
    let runtimeHash:string|null=null;
    let runtimeIdentityError='';
    let audited:Record<string,string>={};
    if(cut.timeline&&cut.preview?.provenance){
      try{
        runtimeHash=await renderRuntimeIdentity(root,contentDigest);
        const audit=JSON.parse(await readFile(resolve(root,'workbench-local/scene-media-contracts.json'),'utf8'));
        if(audit.version===1)audited=audit.modules;
      }catch(error){
        runtimeHash=null;
        runtimeIdentityError=(error as Error).message;
      }
    }
    const preciseScenes=new Set<string>();
    const plainSceneKeys=Object.fromEntries(await Promise.all(effectivePlan.scenes.map(async scene=>{
      const own=selectPlan(scene.id);
      const single={...own,scenes:own.scenes.map(withoutEntryTransition)},range=ranges.find(r=>r.sceneId===scene.id);
      const fallback=()=>[scene.id,keyFor(single)] as const;
      if(!cut.timeline||!cut.preview?.provenance?.renderSource||!runtimeHash||!scene.program||!range||resolved.stale||resolved.issues.length||externalInputs.some(x=>x.sceneId===scene.id&&x.error))
        return fallback();
      try{
        const binding=resolveProduction(single,cut);
        const [program]=await bindScenePrograms(single,binding,await sceneModules);
        const layers=await componentLayers(single,binding,Math.round(resolved.durationMs*30/1000));
        const media=await buildSceneCutIdentity(cut,range,resolve(projectDir,'cut'),contentDigest,
          audited[program.moduleId]===program.sourceHash?'window':'full-cut');
        const {modulePath:unusedPath,...programInput}=program;
        const layerInputs=layers.map(({modulePath:unusedLayerPath,...layer}:any)=>layer);
        const hash=createHash('sha256').update(JSON.stringify({version:2,...soundtrackIdentity,
          design:{scenes:single.scenes,requests:single.requests},range,program:programInput,layers:layerInputs,
          ...(layers.length?{componentCompositionDuration:Math.round(resolved.durationMs*30/1000)}:{}),
          ...(media.scope==='full-cut'?{globalRenderInputs:{duration:Math.round(resolved.durationMs*30/1000),
            words:resolved.words,scenes:originalPlan.scenes,requests:effectivePlan.requests,
            externalInputs,moduleSources:moduleCatalog.filter(m=>(m.id!=='editable-explainer'&&!m.id.startsWith('designed-'))||originalPlan.scenes.some(s=>s.program?.moduleId===m.id)).map(m=>({id:m.id,sourceHash:m.sourceHash}))}}:{}),
          media,encodingHash:cut.preview.provenance.encodingHash,runtimeHash,
          code:code.filter((_,i)=>layers.length||!componentOnlyCode.has(codeFiles[i])),
          componentSources:componentSources.filter(x=>x.sceneId===scene.id),
          externalInputs:externalInputs.filter(x=>x.sceneId===scene.id),
        })).digest('hex');
        preciseScenes.add(scene.id);
        return [scene.id,hash] as const;
      }catch{return fallback();}
    })));
    const sceneKeys=Object.fromEntries(effectivePlan.scenes.map(scene=>{
      const previous=previousTransitionScene(effectivePlan,scene.id);
      if(!previous)return [scene.id,plainSceneKeys[scene.id]];
      const range=ranges.find(r=>r.sceneId===scene.id),exit=ranges.find(r=>r.sceneId===previous.id);
      return [scene.id,createHash('sha256').update(JSON.stringify({version:1,plain:plainSceneKeys[scene.id],
        entryTransition:scene.entryTransition,outgoingPlain:plainSceneKeys[previous.id],range,exit})).digest('hex')];
    }));
    const key=sceneId?sceneKeys[sceneId]:effectivePlan.scenes.length&&effectivePlan.scenes.every(s=>preciseScenes.has(s.id))?
      createHash('sha256').update(JSON.stringify({version:2,duration:Math.round(resolved.durationMs*30/1000),
        scenes:effectivePlan.scenes.map(s=>({id:s.id,key:sceneKeys[s.id]}))})).digest('hex'):keyFor(plan);
    const ledger = await segmentStore.get();
    const segmentReviews = ranges.map((r) => {
      const review = segmentReviewState(
        r,
        sceneKeys[r.sceneId],
        ledger.renders,
        ledger.approvals,
        originalPlan.feedback.filter(
          (f) => f.sceneId === r.sceneId && f.status === "open",
        ).length,
      );
      if (review.latest && review.latest.id === sampleJob?.id)
        Object.assign(review.latest, {
          progress: sampleJob.progress,
          stage: sampleJob.stage,
          status: sampleJob.status,
        });
      return review;
    });
    const approvedSamples = segmentReviews
      .filter((r) => r.status === "approved")
      .map((r) => r.approved);
    let assemblyReady = false;
    try {
      if(soundtrackError)throw Error(soundtrackError);
      if(componentSources.some(x=>x.error))throw Error('组件实现不可用');
      if(externalInputError)throw Error('补充素材不可用：'+externalInputError);
      assemblySegments(
        segmentReviews,
        Math.round((resolved.durationMs * 30) / 1000),
      );
      assemblyReady = !resolved.stale && !resolved.issues.length;
    } catch {}
    const designStatus = Object.fromEntries(
      originalPlan.scenes.map((s) => [s.id, summarizeCreativeDesign(s)]),
    );
    let props: any = null,
      programError = "";
    try {
      if(soundtrackError)throw Error(soundtrackError);
      assertTransitionPredecessors({scenes:plan.scenes});
      const componentError=componentSources.find(x=>x.error&&plan.scenes.some(s=>s.id===x.sceneId))?.error;
      if(componentError)throw Error('组件实现不可用：'+componentError);
      const selectedInputError=externalInputs.find(x=>x.error&&plan.scenes.some(s=>s.id===x.sceneId))?.error;
      if(selectedInputError)throw Error('补充素材不可用：'+selectedInputError);
      if(cut.timeline&&cut.preview?.provenance&&!runtimeHash)
        throw Error('无法确认渲染运行环境，请配置本地 Chromium 和 compositor 后重新检查'+(runtimeIdentityError?'：'+runtimeIdentityError:''));
      await cutStore.verifyPreview(cut.revision);
      if (plan.scenes.some((s) => s.program)) {
        if (moduleCatalogError) throw Error(moduleCatalogError);
        if (!cut.preview || cut.preview.revision !== cut.revision)
          throw Error("请先生成当前粗剪预览");
        props = {
          duration: Math.round((resolved.durationMs * 30) / 1000),
          words: resolved.words.map((w) => ({
            text: w.text,
            start: Math.round((w.startMs * 30) / 1000),
            end: Math.round((w.endMs * 30) / 1000),
          })),
          scenePrograms: await bindScenePrograms(
            { ...plan, scenes: plan.scenes.filter((s) => s.program) },
            resolveProduction(
              { ...plan, scenes: plan.scenes.filter((s) => s.program) },
              cut,
            ),
            await sceneModules,
          ),
        };
      } else props = buildSpokenTimelineProps(originalPlan, cut);
      if (!props.scenePrograms && lastGood?.url) {
        try {
          const snapshot = JSON.parse(
            await readFile(
              resolve(
                dir,
                "renders",
                basename(lastGood.url.replace(/\/review\.mp4$/, "")),
                "snapshot.json",
              ),
              "utf8",
            ),
          );
          if (snapshot.cut.preview?.url === cut.preview?.url) {
            props.wave = snapshot.props.wave || [];
            props.excerptWave = snapshot.props.excerptWave || [];
          }
        } catch {}
      }
      if(originalPlan.soundtrack)props.audioSrc=soundtrackStatus.url;
      props.sceneEdits = resolved.scenes.map((s) => ({
        id: s.id,
        from: Math.round((s.startMs! * 30) / 1000),
        end: Math.round((s.endMs! * 30) / 1000),
        overrides: s.editor?.overrides || {},
      }));
      for (const s of plan.scenes){
        if (!s.program) validateLegacyOverrides(s.editor?.overrides);
        const module=s.program?moduleCatalog.find(module=>module.id===s.program!.moduleId):null;
        const descriptor={objects:s.program?module?.objects??[]:legacyObjects,controls:s.program?module?.controls??[]:legacyControls,resolvedParameters:{}};
        assertObjectEditsCompatible(s.editor,descriptor);
        assertEditorTargetsCompatible(editorState.targets,s.id,descriptor);
      }
      props.componentLayers = await componentLayers(
        plan,
        resolved,
        Math.round((resolved.durationMs * 30) / 1000),
      );
      if(props.scenePrograms) {
        props.scenePrograms=props.scenePrograms.map((input:any)=>{
          const current=plan.scenes.find(s=>s.id===input.id)!;
          const ownRange=ranges.find(r=>r.sceneId===input.id);
          const previous=previousTransitionScene(plan,input.id);
          const outgoing=previous && props.scenePrograms.find((s:any)=>s.id===previous.id);
          const exit=previous && ranges.find(r=>r.sceneId===previous.id);
          return {...input,...(originalPlan.soundtrack?{audioSrc:soundtrackStatus.url}:{}),...(current.entryTransition?{entryTransition:current.entryTransition}:{}),
            ...(ownRange?{transitionSpanFrames:ownRange.end-input.from}:{}),
            ...(outgoing&&exit?{transitionFromSceneId:outgoing.id,transitionOutgoingFrame:exit.end-1-outgoing.from}:{})};
        });
      }

    } catch (e) {
      props = null;
      programError = (e as Error).message;
      assemblyReady = false;
    }
    // A retained render from a different imported video is not this video's previous version.
    let previousReview = lastGood;
    if (previousReview) {
      let sourceAssetUrl = previousReview.sourceAssetUrl;
      if (!sourceAssetUrl && previousReview.url) {
        try {
          const snapshot = JSON.parse(
            await readFile(
              resolve(
                dir,
                "renders",
                basename(previousReview.url.replace(/\/review\.mp4$/, "")),
                "snapshot.json",
              ),
              "utf8",
            ),
          );
          sourceAssetUrl = snapshot.cut?.asset?.url;
        } catch {}
      }
      if (!sourceAssetUrl || sourceAssetUrl !== cut.asset?.url)
        previousReview = null;
    }
    const result={
      capabilities:{sceneTransitions:true,filmDirection:true,objectCommands:true,studioEditing:true},
      editorHistory:editorState.history,
      editorSnapshot:{hasCommands:editorState.hasCommands,revision:originalPlan.revision,cutRevision:cut.revision,modules:moduleCatalog.filter(m=>originalPlan.scenes.some(s=>s.program?.moduleId===m.id)).map(m=>({moduleId:m.id,sourceHash:m.sourceHash}))},
      editorEventsSequence:events.sequence,
      plan,
      soundtrackStatus,
      stylePackInfo,
      cut,
      selection: await selectionStore.get(),
      previousReview,
      sceneEditors: Object.fromEntries(
        effectivePlan.scenes.map((s) => {
          const m = s.program
            ? moduleCatalog.find((m) => m.id === s.program!.moduleId)
            : null;
          const controls = s.program
            ? m?.controls || []
            : legacyControls.map((c) =>
                c.key === "headline" ? { ...c, default: s.title } : c,
              );
          return [
            s.id,
            {
              objects: s.program ? m?.objects || [] : legacyObjects,
              controls,
              parameters: {
                ...Object.fromEntries(
                  controls
                    .filter((c: any) => c.default !== undefined)
                    .map((c: any) => [c.key, c.default]),
                ),
                ...s.program?.styleDefaults,
                ...s.program?.parameters,
                ...s.editor?.overrides,
              },
              locks: s.editor?.locks || [],
              objectLocks:s.editor?.objectLocks||[],
              objectTransforms:s.editor?.objectTransforms||{},
              objectVisibility:s.editor?.objectVisibility||{},
              objectOrder:s.editor?.objectOrder||{},
            },
          ];
        }),
      ),
      resolved,
      timelineEvents:plan.scenes.flatMap(s=>{
        const range=resolved.scenes.find(r=>r.id===s.id)!;
        const semantic=moduleCatalog.find(m=>m.id===s.program?.moduleId)?.visualAsset;
        return sceneEvents(s,resolved.words,range.startMs,range.endMs,semantic?.cues).events.map(event=>({...event,sceneId:s.id,
          sceneFrom:Math.round((range.startMs??0)*.03),sceneEnd:Math.round((range.endMs??0)*.03)}));
      }),
      key,
      props,
      programError,
      sceneModules: moduleCatalog,
      designStatus,
      approvedSamples,
      segmentReviews,
      assemblyReady,
      sample: sampleJob
        ? {
            ...sampleJob,
            current: sceneKeys[sampleJob.sceneId] === sampleJob.key,
          }
        : null,
      job: job ? { ...job, current: job.key === key } : null,
      approval: approval?.key === key ? approval : null,
    };
    const authoring=await authoringGate.inspect({plan:originalPlan,cut,modules:moduleCatalog,reviews:segmentReviews,stage:'design',sceneId});
    const authoringReviews:Record<string,any>={};
    if(authoring.required)for(const review of segmentReviews){
      const designCurrent=(r:any)=>r.current&&!!authoring.sceneHashes[review.sceneId]&&r.authoringDesign?.[review.sceneId]===authoring.sceneHashes[review.sceneId];
      for(const r of review.history)r.current=designCurrent(r);
      if(review.latest)review.latest.current=designCurrent(review.latest);
      if(review.status==='pending'&&!review.latest?.current)review.status='changes';
      if(review.latest?.current&&review.latest.status==='done')authoringReviews[review.sceneId]=await authoringGate.inspect({plan:originalPlan,cut,modules:moduleCatalog,reviews:segmentReviews,stage:'review',sceneId:review.sceneId,renderId:review.latest.id});
      else authoringReviews[review.sceneId]={ok:false,errors:authoring.errors.length?authoring.errors:['需要按当前制作依据生成样片']};
      if(review.approved){
        review.approved.current=designCurrent(review.approved);
        if(review.approved.current){
          const checked=review.approved.id===review.latest?.id?authoringReviews[review.sceneId]:await authoringGate.inspect({plan:originalPlan,cut,modules:moduleCatalog,reviews:segmentReviews,stage:'review',sceneId:review.sceneId,renderId:review.approved.id});
          review.approved.current=checked.ok;
        }
        if(!review.approved.current&&review.status==='approved')review.status='changes';
      }
    }
    if(result.assemblyReady&&authoring.required){
      const assembled=await authoringGate.inspect({plan:originalPlan,cut,modules:moduleCatalog,reviews:segmentReviews,stage:'assembly'});
      result.assemblyReady=assembled.ok;
      (authoring as any).assemblyErrors=assembled.errors;
    }
    if(authoring.required){
      result.approvedSamples=segmentReviews.filter(r=>r.status==='approved').map(r=>r.approved);
      if(!result.assemblyReady)result.approval=null;
      if(result.sample)result.sample.current=result.sample.current&&!!authoring.sceneHashes[sampleJob.sceneId]&&sampleJob?.authoringDesign?.[sampleJob.sceneId]===authoring.sceneHashes[sampleJob.sceneId];
      if(result.job)result.job.current=result.job.current&&authoring.ok&&JSON.stringify(job?.authoringDesign)===JSON.stringify(authoring.sceneHashes)&&(job?.kind!=='assembly'||result.assemblyReady);
    }
    const authoringDelivery=authoring.required?await authoringGate.inspect({plan:originalPlan,cut,modules:moduleCatalog,reviews:segmentReviews,stage:'delivery',job:result.job}):null;
    if(authoringDelivery&&!authoringDelivery.ok)result.approval=null;
    const gated=Object.assign(result,{authoring,authoringReviews,authoringDelivery});
    return Object.defineProperties(gated,{renderInputs:{value:externalInputs},runtimeIdentity:{value:runtimeHash}}) as typeof gated&{renderInputs:typeof externalInputs;runtimeIdentity:string|null};
  }
  async function checkSubmittedStills(c:any,sceneId?:string){
    if(c.authoring?.required)return;
    try{await access(resolve(dir,'storyboard-stills.json'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    const frames=await describeStoryboardStills(projectDir,await store.get());
    const blocked=frames.find(f=>(!sceneId||f.sceneId===sceneId)&&f.frame&&!f.approved);
    if(blocked)throw Error('请先处理本段已送审的静态图：'+(blocked.reason??blocked.sceneId));
  }
  async function enforceAuthoring(c:any,stage:'design'|'render'|'review'|'assembly'|'delivery',sceneId?:string,renderId?:string){
    if(c.cut.input && c.cut.input.timing!=='verified' && (['review','assembly','delivery'].includes(stage)||(stage==='render'&&!sceneId)))
      throw Error('当前为文稿估时或旁白待对齐。请先核对正式旁白的词时间，再确认或导出成片。');
    if(stage!=='design')await checkSubmittedStills(c,sceneId);
    return authoringGate.assert({plan:await store.get(),cut:c.cut,modules:c.sceneModules,reviews:c.segmentReviews,stage,sceneId,renderId,job:c.job});
  }
  async function context(sceneId?:string){
    for(let attempt=0;attempt<3;attempt++){
      const snapshot=await contextOnce(sceneId);
      const [latestPlan,latestCut]=await Promise.all([store.get(),cutStore.get()]);
      if(latestPlan.revision===snapshot.editorSnapshot.revision&&latestCut.revision===snapshot.editorSnapshot.cutRevision)return snapshot;
    }
    throw Error('工程在读取期间持续更新，请重新读取编辑快照');
  }
  async function assertTaskCurrent(task:any){
    const latest=await context(task.sceneId);
    await checkSubmittedStills(latest,task.sceneId);
    const authoringCurrent=task.sceneId?latest.authoring.sceneHashes[task.sceneId]===task.authoringDesign?.[task.sceneId]:JSON.stringify(latest.authoring.sceneHashes)===JSON.stringify(task.authoringDesign);
    if(latest.key!==task.key||!latest.props||latest.resolved.stale||latest.resolved.issues.length||
      (latest.authoring.required&&(!latest.authoring.ok||!authoringCurrent))||
      (task.kind==='assembly'&&!latest.assemblyReady))
      throw Error('制作内容已更新，本次结果未发布，请生成当前版本');
  }
  async function componentLayers(
    plan: any,
    resolved: ReturnType<typeof resolveProduction>,
    cutDuration: number,
  ) {
    const layers: any[] = [];
    for (const s of plan.scenes)
      for (const selected of s.components || []) {
        const d = await library.validate(selected);
        const segment = resolved.scenes.find((sc) => sc.id === s.id)!;
        const start = findCutWord(resolved.words, selected.startWordId);
        const end = findCutWord(resolved.words, selected.endWordId);
        if (
          !start ||
          !end ||
          start.startMs >= end.endMs ||
          start.startMs < segment.startMs! ||
          end.endMs > segment.endMs!
        )
          throw Error("组件的出现区间必须在当前段落内，且引用词仍存在");
        const from = Math.round((start.startMs * 30) / 1000);
        const duration = Math.max(
          1,
          Math.round((end.endMs * 30) / 1000) - from,
        );
        if(!d.visualAdapter)validateComponentInterval(d.mount, d.resolvedParameters, duration);
        const visualBeats=d.visualAdapter?resolveVisualCues(d.asset.cues,selected.cueBindings,resolved.words,start.startMs,end.endMs):[];
        if(d.visualAdapter&&(duration<d.asset.constraints.minFrames||duration>d.asset.constraints.maxFrames))throw Error('资产出现区间超出支持时长：'+d.name);
        const mediaSources = await resolveComponentMedia({
          bindings: selected.mediaBindings,
          count: d.requiredMedia,
          from,
          duration,
          cutDuration,
          resolveAsset: (id) => componentAssets.resolve(id),
        });
        layers.push({
          ...selected,
          appAdapter: d.appAdapter,
          visualAdapter: d.visualAdapter,
          moduleUrl:d.moduleUrl,
          sourceHash:d.visualAdapter?(d as any).sourceHash:undefined,
          ...(d.visualAdapter&&d.asset.dependencies?{dependencies:d.asset.dependencies}:{}),
          mediaSources,
          props: d.resolvedParameters,
          mediaSrc: d.requiredMedia||d.visualAdapter ? "source.mp4" : undefined,
          mediaStartFrame: Math.round((start.startMs * 30) / 1000),
          visualInput:d.visualAdapter?{id:selected.id,title:d.name,from,duration,parameters:d.resolvedParameters,words:resolved.words.filter(w=>w.startMs>=start.startMs&&w.endMs<=end.endMs).map(w=>({id:w.sourceId,text:w.text,start:Math.round(w.startMs*30/1000)-from,end:Math.round(w.endMs*30/1000)-from})),beats:visualBeats.map(b=>({wordId:b.wordId,label:b.label,frame:Math.round(b.timeMs*30/1000)-from})),mediaSrc:'source.mp4',materials:mediaSources.map((m,i)=>({id:d.asset.mediaSlots[i].id,src:m.src,kind:m.kind,startFrame:m.startFrame}))}:undefined,
          width: d.width,
          height: d.height,
          modulePath: d.modulePath,
          exportName: d.exportName,
          from: Math.round((start.startMs * 30) / 1000),
          duration: Math.max(
            1,
            Math.round((end.endMs * 30) / 1000) -
              Math.round((start.startMs * 30) / 1000),
          ),
        });
      }
    return layers;
  }
  async function inheritStyle<T extends Awaited<ReturnType<typeof store.get>>>(plan:T):Promise<T>{
    if(!plan.stylePack||!visualLibrary)return plan;
    const pack=await visualLibrary.store.getPack(plan.stylePack);
    const assets=(await visualLibrary.store.get()).assets;
    const application=planStyleApplication(plan,pack,assets,await sceneModules.list());
    return {...plan,scenes:application.scenes};
  }
  async function editorDescriptor(scene:Scene,latest:ProductionState):Promise<EditorDescriptor>{
    const inherited=await inheritStyle(latest),effective=inherited.scenes.find(s=>s.id===scene.id)??scene;
    if(effective.program){
      const descriptor=await sceneModules.validate({...effective.program,parameters:{...effective.program.styleDefaults,...effective.program.parameters,...effective.editor?.overrides}});
      const result={objects:descriptor.objects??[],controls:descriptor.controls,resolvedParameters:descriptor.resolvedParameters};
      assertObjectEditsCompatible(effective.editor,result);
      return result;
    }
    const controls=legacyControls.map(control=>control.key==='headline'?{...control,default:scene.title}:control);
    validateLegacyOverrides(scene.editor?.overrides);
    const result={objects:legacyObjects,controls,resolvedParameters:{...Object.fromEntries(controls.map(control=>[control.key,control.default])),...scene.editor?.overrides}};
    assertObjectEditsCompatible(scene.editor,result);return result;
  }
  async function validateEdits(scenes: any[],actor:"user"|"codex"="codex") {
    const snapshot=await store.getEditorSnapshot(),currentPlan=snapshot.state;
    if(currentPlan.stylePack&&visualLibrary){
      const pack=await visualLibrary.store.getPack(currentPlan.stylePack);
      const assets=(await visualLibrary.store.get()).assets;
      const inherited=planStyleApplication({...currentPlan,scenes},pack,assets,await sceneModules.list());
      scenes=scenes.map(scene=>{
        const defaults=inherited.scenes.find(s=>s.id===scene.id)?.program?.styleDefaults;
        return scene.program?{...scene,program:{...scene.program,styleDefaults:{...defaults,...scene.program.styleDefaults}}}:scene;
      });
    }
    assertTransitionPredecessors({scenes});
    for (const s of scenes) {
      if(s.entryTransition&&!s.program)throw Error("完整场景转场需要明确的动画实现");
      if(actor==='codex'){
        const previous=currentPlan.scenes.find(scene=>scene.id===s.id);
        if(previous?.editor&&(previous.editor.locks.length||previous.editor.objectLocks?.length)){
          const before=await editorDescriptor(previous,currentPlan),after=await editorDescriptor(s,{...currentPlan,scenes:currentPlan.scenes.map(scene=>scene.id===s.id?s:scene)});
          const lockedParameters=new Set(previous.editor.locks);
          for(const objectId of before.objects.filter(object=>objectLockedFor(previous.editor,before,object.id)).map(object=>object.id)){
            if(!objectLockedFor(s.editor,after,objectId)||!editorValueEqual(objectTransformFor(previous.editor,objectId),objectTransformFor(s.editor,objectId))||objectVisibleFor(previous.editor,objectId)!==objectVisibleFor(s.editor,objectId)||!editorValueEqual(objectOrderFor(previous.editor,before,objectId),objectOrderFor(s.editor,after,objectId)))throw Error('对象已锁定，请由用户解锁后修改：'+objectId);
            for(const key of before.objects.find(object=>object.id===objectId)?.parameters??[])lockedParameters.add(key);
          }
          for(const key of previous.editor.locks)if(!s.editor?.locks?.includes(key))throw Error('参数已锁定，请由用户解锁后修改：'+key);
          for(const key of lockedParameters)if(!editorValueEqual(before.resolvedParameters[key],after.resolvedParameters[key]))throw Error('参数已锁定，请由用户解锁后修改：'+key);
        }
      }

      if (s.program) {
        const d = await sceneModules.validate({
          ...s.program,
          parameters: { ...s.program.styleDefaults, ...s.program.parameters, ...s.editor?.overrides },
        });
        const descriptor={objects:d.objects??[],controls:d.controls,resolvedParameters:d.resolvedParameters};
        assertObjectEditsCompatible(s.editor,descriptor);
        assertEditorTargetsCompatible(snapshot.targets,s.id,descriptor);
        if (
          s.editor?.locks.some(
            (k: string) => !d.controls.some((c) => c.key === k),
          )
        )
          throw Error("锁定参数已被删除，请先迁移");
      } else {
        validateLegacyOverrides(s.editor?.overrides);
        const descriptor={objects:legacyObjects,controls:legacyControls,resolvedParameters:{}};
        assertObjectEditsCompatible(s.editor,descriptor);
        assertEditorTargetsCompatible(snapshot.targets,s.id,descriptor);
        if (
          s.editor?.locks.some(
            (k: string) => !legacyControls.some((c) => c.key === k),
          )
        )
          throw Error("锁定参数无效");
      }
    }
  }
  function filmScenes(c:Awaited<ReturnType<typeof context>>):FilmReviewScene[]{
    return c.segmentReviews.map(review=>{
      const scene=c.plan.scenes.find(s=>s.id===review.sceneId)!;
      const resolved=c.resolved.scenes.find(s=>s.id===scene.id);
      const candidates=[review.latest,review.approved,...review.history].filter((r:any)=>r?.status==='done'&&r.url);
      const render=candidates.find((r:any)=>r.current)??candidates[0];
      const actions=resolved?reviewActions(scene.design,resolved.beats,resolved.startMs,resolved.endMs,c.resolved.words):[];
      const candidateFrames=actions.filter(a=>!a.issue).flatMap(a=>a.startMs===null?[]:
        [Math.round((a.endMs??a.startMs+600)*30/1000)-1]);
      return {sceneId:scene.id,title:scene.title,key:review.key,from:review.from,end:review.end,candidateFrames,render:render??undefined};
    });
  }
  async function filmOverview(c:Awaited<ReturnType<typeof context>>){
    return {...await filmReview.describe(filmScenes(c)),revision:c.plan.revision,
      comparisons:compositionComparisons(c.plan.scenes)};
  }
  const router = Router();
  // Edition routes
  await (await import('./studio-editions')).installEditionRoutes({router,root,projectDir,context,render,lane,
    verifyPreview:revision=>cutStore.verifyPreview(revision),
    assertEditable:async()=>{if((await selectionStore.get())?.hasUnsavedChanges)throw Error('请先保存或放弃当前画面修改');},
    notify:()=>events.changed('production'),enforce:c=>enforceAuthoring(c,'render')});

  const stopStoreEvents=store.subscribe(()=>events.changed('production'));
  router.use('/studio',studioRoutes({root,project:projectDir,store,lane,context,getCut:()=>cutStore.get(),
    guard:()=>protectEditorDraft({actor:'codex'}),validate:scenes=>validateEdits(scenes,'codex'),
    still:async(c,frame,sceneId)=>{
      const ticket=lane.reserve();
      try{
        const checkCurrent=async()=>{const latest=await context(sceneId);if(latest.key!==c.key||latest.cut.revision!==c.cut.revision)throw Error('分镜设计已更新，请重新取帧');};
        const task:any={id:ticket.id,kind:'storyboard-still',key:c.key,sceneId,from:frame,end:frame+1,frame,checkCurrent};
        await render(c,task,async()=>{},ticket);return task.stillFile;
      }finally{ticket.release();}
    }}));
  const editorEventResponses=new Map<Response,()=>void>();
  let editorEventsClosing=false;
  router.get('/storyboard',async(_req,res,next)=>{try{res.json(await filmOverview(await context()));}catch(error){next(error);}});
  router.get('/storyboard/frame/:id',async(req,res,next)=>{try{
    const file=await filmReview.resolveFrame(String(req.params.id));
    if(!file){res.status(404).json({error:'关键帧不存在，请更新全片画面'});return;}
    res.set('Cache-Control','private, max-age=31536000, immutable').type('jpg').sendFile(file);
  }catch(error){next(error);}});
  router.post('/storyboard',async(req,res,next)=>{try{
    if((await selectionStore.get())?.hasUnsavedChanges)throw Error('请先保存或放弃当前画面修改');
    const c=await context();
    if(c.plan.revision!==req.body.expectedRevision)throw Error('项目已更新，请刷新后重试');
    if(lane.isBusy())throw Error('请等待当前制作任务完成');
    await filmReview.capture(filmScenes(c));
    res.json(await filmOverview(await context()));
  }catch(error){next(error);}});
  router.post('/visual-review',async(req,res,next)=>{try{
    if((await selectionStore.get())?.hasUnsavedChanges)throw Error('请先保存或放弃当前画面修改');
    const {expectedRevision,actor:unusedActor,...input}=req.body;
    const parsed=filmReviewInputSchema.parse(input),c=await context();
    if(c.plan.revision!==expectedRevision)throw Error('项目已更新，请重新读取实际画面');
    await filmReview.record(parsed,filmScenes(c));
    res.json(await filmOverview(await context()));
  }catch(error){next(error);}});
  router.post('/follow-style',async(req,res,next)=>{try{
    const plan=await store.get();
    if(plan.revision!==req.body.expectedRevision)throw Error('项目已更新，请刷新后重试');
    if((await selectionStore.get())?.hasUnsavedChanges)throw Error('请先保存或放弃当前画面修改');
    if(lane.isBusy())throw Error('请等待当前制作任务完成');
    if(!plan.stylePack||!visualLibrary)throw Error('请先选择全片风格');
    const original=plan.scenes.find(scene=>scene.id===req.body.sceneId);
    if(!original)throw Error('段落不存在');
    const actor=req.body.actor==='user'?'user':'codex';
    const pack=await visualLibrary.store.getPack(plan.stylePack);
    const assets=(await visualLibrary.store.get()).assets;
    const scene=followSceneStyle(original,pack,assets,await sceneModules.list(),actor);
    const scenes=plan.scenes.map(s=>s.id===scene.id?scene:s);
    await validateEdits(scenes,actor);
    await store.setScenes(plan.revision,plan.source,scenes,actor);
    res.json(await context());
  }catch(error){next(error);}});
  router.post('/visual-asset',async(req,res,next)=>{try{
    if(!visualLibrary)throw Error('视觉资产库未接入');
    const [plan,cut]=await Promise.all([store.get(),cutStore.get()]);
    if(plan.revision!==req.body.expectedRevision)throw Error('项目已更新，请刷新后重试');
    const member=visualMemberSchema.parse(req.body.member),asset=await visualLibrary.store.getAsset(member);
    if(asset.status==='archived')throw Error('这个资产版本已归档');
    if(asset.status!=='ready'&&req.body.trial!==true)throw Error('候选资产尚未选定，请明确试用');
    await visualLibrary.store.verifyAsset(asset);
    const previous=plan.scenes.find(s=>s.id===req.body.sceneId);if(!previous)throw Error('请先选择目标段落');
    if(asset.mount==='TRANSITION')throw Error('此资产需要 Codex 为相邻画面编排转场，不能作为普通叠加对象添加');
    const resolved=resolveProduction(plan,cut);if(resolved.stale||resolved.issues.length)throw Error(resolved.issues.join('\n')||'请先同步粗剪');
    const range=resolved.scenes.find(s=>s.id===previous.id)!;
    const cues=resolveVisualCues(asset.cues,req.body.cueBindings??{},resolved.words,range.startMs!,range.endMs!);
    const frames=Math.round(range.endMs!*30/1000)-Math.round(range.startMs!*30/1000);
    if(frames<asset.constraints.minFrames||frames>asset.constraints.maxFrames)throw Error('段落时长不适合此资产：'+asset.constraints.notes);
    const pack=plan.stylePack?await visualLibrary.store.getPack(plan.stylePack):undefined;
    const defaults=pack?styleValuesFor(asset,pack):{};
    const values=req.body.values??Object.fromEntries(Object.entries(asset.sampleValues).filter(([key])=>!Object.hasOwn(asset.styleBindings,key)));resolveVisualValues(asset.controls,{...defaults,...values});
    let scene:any;let requests=plan.requests.filter(r=>r.sceneId===previous.id);
    if(asset.mount==='SCENE'){
      scene={...previous,program:{moduleId:asset.moduleId,parameters:values,styleDefaults:defaults,cueBindings:Object.fromEntries(cues.map(b=>[b.label,b.wordId]))}};
      scene=preserveSceneEdits([previous],[scene],'codex')[0];
      // Material slots are pinned to this implementation. Older requests remain recoverable but inactive.
      requests=[...requests,...asset.mediaSlots.filter(slot=>!requests.some(r=>r.visualSlot?.moduleId===asset.moduleId&&r.visualSlot.slotId===slot.id)).map(slot=>({id:randomUUID(),sceneId:previous.id,description:slot.label,reason:asset.name+'：'+slot.label,status:'missing' as const,visualSlot:{moduleId:asset.moduleId,slotId:slot.id}}))];
    }else{
      if(asset.mediaSlots.length)throw Error('带素材的叠加对象需要 Codex 提供明确的 mediaBindings 后提交段落');
      scene={...previous,components:[...previous.components??[],{id:randomUUID(),componentId:visualComponentId(member),props:values,styleDefaults:defaults,cueBindings:Object.fromEntries(cues.map(b=>[b.label,b.wordId])),startWordId:previous.startWordId,endWordId:previous.endWordId,x:0,y:0,scale:1,opacity:1}]};
    }
    await validateEdits([scene],req.body.actor==='user'?'user':'codex');
    await store.setSceneWithRequests(req.body.expectedRevision,scene,requests);
    res.json(await context());
  }catch(error){next(error);}});
  router.post('/style-pack',async(req,res,next)=>{try{
    if(!visualLibrary)throw Error('风格包未接入');
    const plan=await store.get();if(plan.revision!==req.body.expectedRevision)throw Error('项目已更新，请刷新后重试');
    const pack=await visualLibrary.store.getPack(visualMemberSchema.parse(req.body.member));if(pack.status==='archived')throw Error('该风格包已归档');
    const state=await visualLibrary.store.get();for(const member of pack.members)await visualLibrary.store.verifyAsset(await visualLibrary.store.getAsset(member));
    const change=planStyleApplication(plan,pack,state.assets,await sceneModules.list());
    if(req.body.mode==='preview'){res.json(change);return;}
    if(req.body.mode!=='apply')throw Error('请选择预览影响或应用风格');
    if(change.conflicts.length)throw Error(change.conflicts.join('\n'));
    await validateEdits(change.scenes,req.body.actor==='user'?'user':'codex');
    await store.setStylePack(req.body.expectedRevision,{id:pack.id,version:pack.version},change.scenes);
    res.json(await context());
  }catch(error){next(error);}});
  router.get("/animation-templates", async (_req, res, next) => {
    try {
      res.json({ items: await animationTemplates.list(), packageSupport: true });
    } catch (e) {
      next(e);
    }
  });
  router.get("/animation-templates/export/:id", async (req, res, next) => {
    let temporary = "";
    try {
      temporary = await mkdtemp(resolve(tmpdir(), "codex-animation-export-"));
      const output = resolve(temporary, "animation.cutanimation");
      await animationTemplates.exportPackage(String(req.params.id), output);
      const cleanup = temporary;
      res.download(output, "animation.cutanimation", (error) => {
        void rm(cleanup, {recursive:true, force:true}).catch(() => undefined);
        if(error && !res.headersSent) next(error);
      });
      temporary = "";
    } catch(error) { next(error); }
    finally { if(temporary) await rm(temporary,{recursive:true,force:true}); }
  });
  router.post("/animation-templates/import", async (req, res, next) => {
    let temporary = "";
    try {
      if(!req.is("application/octet-stream")) throw Error("请上传 .cutanimation 动画包");
      temporary = await mkdtemp(resolve(tmpdir(), "codex-animation-upload-"));
      const input = resolve(temporary, "animation.cutanimation");
      let bytes = 0;
      await pipeline(req, new Transform({transform(chunk,_encoding,callback) {
        bytes += chunk.length;
        callback(bytes > 1024 ** 3 ? Error("动画包上限1GB") : null,chunk);
      }}),createWriteStream(input,{flags:"wx",mode:0o600}));
      const imported = await animationTemplates.importPackage(input);
      res.json({...imported,items:await animationTemplates.list()});
    } catch(error) { next(error); }
    finally { if(temporary) await rm(temporary,{recursive:true,force:true}); }
  });
  router.post("/animation-templates/save", async (req, res, next) => {
    try {
      const plan = await store.get();
      if (req.body.expectedRevision !== plan.revision)
        throw Error("工程已变化，请刷新后再保存动画");
      const scene = plan.scenes.find((s) => s.id === req.body.sceneId);
      if (!scene) throw Error("段落不存在");
      if(scene.components?.some(c=>parseVisualComponentId(c.componentId)))throw Error('含新视觉叠加资产的组合请使用工程配对备份；当前独立动画包尚不能封装这些对象的源码与事件依赖');
      const selection = await selectionStore.get();
      if (selection.hasUnsavedChanges)
        throw Error("请先保存当前画面调整，再收藏动画");
      const cut = await cutStore.get();
      const spoken = resolveProduction({...plan, scenes:[scene]}, cut);
      if(spoken.stale || spoken.issues.length) throw Error("请先修复当前段落的口播绑定再保存动画");
      const range = spoken.scenes[0];
      await componentLayers({...plan,scenes:[scene]},spoken,Math.round(spoken.durationMs*30/1000));
      const labels = reviewActions(undefined, range.beats, range.startMs, range.endMs, spoken.words);
      const canonicalWord = (id: string) => findCutWord(spoken.words, id)?.sourceId ?? id;
      const savedScene = {...scene,
        ...(scene.editor?.eventTimings?{editor:{...scene.editor,eventTimings:Object.fromEntries(Object.entries(scene.editor.eventTimings).map(([key,value])=>[key.startsWith('beat:')?'beat:'+canonicalWord(key.slice(5)):key,value]))}}:{}),
        program:scene.program?{...scene.program,cueBindings:scene.program.cueBindings?Object.fromEntries(Object.entries(scene.program.cueBindings).map(([id,word])=>[id,canonicalWord(word)])):undefined}:undefined,
        startWordId:canonicalWord(scene.startWordId), endWordId:canonicalWord(scene.endWordId),
        design:scene.design ? {...scene.design,actions:scene.design.actions.map(a=>({...a,wordId:canonicalWord(a.wordId)}))} : undefined,
        components:scene.components?.map(c=>({...c,startWordId:canonicalWord(c.startWordId),endWordId:canonicalWord(c.endWordId),cueBindings:c.cueBindings?Object.fromEntries(Object.entries(c.cueBindings).map(([id,word])=>[id,canonicalWord(word)])):undefined})),
        beats:scene.beats.map((b,i)=>({...b,wordId:canonicalWord(b.wordId),label:labels[i].label}))};
      res.json(
        await animationTemplates.save({
          name: req.body.name,
          scene: savedScene,
          wordOrder:spoken.words.filter(w=>w.startMs>=range.startMs! && w.endMs<=range.endMs!).map(w=>w.sourceId),
          requests:activeMaterialRequests(plan).filter(r=>r.sceneId===scene.id),
          expectedSourceHash: req.body.expectedSourceHash,
        }),
      );
    } catch (e) {
      next(e);
    }
  });
  async function prepareAnimation(input: any, installDefaults = false) {
    const plan = await store.get(),
      cut = await cutStore.get();
    if (input.expectedRevision !== plan.revision)
      throw Error("工程已变化，请刷新后重新预览");
    if (!cut.preview || cut.preview.revision !== cut.revision)
      throw Error("请先生成当前粗剪预览");
    const target = plan.scenes.find((s) => s.id === input.sceneId);
    if (!target) throw Error("目标段落不存在");
    const candidate = await animationTemplates.instantiate({
      id: input.id,
      target,
      bindings: input.bindings,
    });
    const currentRequests = plan.requests.filter((r) => r.sceneId === target.id);
    const requests = await animationTemplates.instantiateMaterials(
      input.id, target, currentRequests, installDefaults,
    );
    const archivedPreview = new Map<string,string>();
    if (!installDefaults) {
      const saved = (await animationTemplates.list()).find(t => t.id === input.id || t.moduleId === input.id);
      for (const request of requests) {
        if (!request.animationSlot || currentRequests.some(r => r.id === request.id)) continue;
        const material = saved?.contents?.materials.find(m => m.id === request.animationSlot!.materialId);
        if (!material) throw Error("保存动画的素材槽位不存在，请重新保存动画");
        archivedPreview.set(request.animationSlot.materialId,
          "/saved-animations/" + candidate.program!.moduleId + "/" + material.archiveName);
      }
    }
    const draft = {
      ...plan,
      scenes: [candidate],
      requests,
      feedback: [],
    };
    const resolved = resolveProduction(draft, cut);
    if (resolved.stale || resolved.issues.length)
      throw Error(resolved.issues.join("\n") || "请先同步剪辑时间");
    const range = resolved.scenes[0];
    const words = resolved.words.filter(
      (w) => w.startMs >= range.startMs! && w.endMs <= range.endMs!,
    );
    let previous = -1;
    for (const beat of candidate.beats) {
      const selectedWord = findCutWord(words, beat.wordId);
      const index = selectedWord ? words.indexOf(selectedWord) : -1;
      if (index < 0 || index <= previous)
        throw Error("出现点必须按口播顺序选择，且全部位于目标段落内");
      previous = index;
    }
    await validateEdits([candidate],input.actor==='user'?'user':'codex');
    const [bound] = await bindScenePrograms(draft, resolved, sceneModules);
    const layers = await componentLayers(
      draft,
      resolved,
      Math.round((resolved.durationMs * 30) / 1000),
    );
    const module = await sceneModules.detail(candidate.program!.moduleId);
    return {
      plan,
      candidate,
      requests,
      module,
      input: {
        ...bound,
        mediaSrc: cut.preview.url,
        materials: bound.materials.map((m) => ({
          ...m,
          src: archivedPreview.get(m.id) || "/production-media/assets/" + m.src,
        })),
        componentLayers: layers.map((l: any) => ({
          ...l,
          mediaSources: l.mediaSources.map((m: any) => ({
            ...m,
            src: m.assetId
              ? "/api/production/component-assets/file/" + m.assetId
              : cut.preview!.url,
          })),
        })),
      },
    };
  }
  router.post("/animation-templates/preview", async (req, res, next) => {
    try {
      const draft = await prepareAnimation(req.body);
      res.json({ module: draft.module, input: draft.input });
    } catch (e) {
      next(e);
    }
  });
  router.post("/animation-templates/apply", async (req, res, next) => {
    try {
      const selection = await selectionStore.get();
      if (selection.hasUnsavedChanges)
        throw Error("当前画面还有未保存修改，请先保存或放弃");
      const draft = await prepareAnimation(req.body, true);
      await store.setSceneWithRequests(
        req.body.expectedRevision, draft.candidate, draft.requests,{restoreCapturedEditor:true},
      );
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.use("/component-assets", componentAssets.router);
  router.get("/", async (_req, res) => res.json(await context()));
  router.get("/context", async (req, res, next) => {
    try {
      const sceneId=req.query.sceneId;
      if(sceneId!==undefined&&(typeof sceneId!=="string"||!sceneId))throw Error("段落标识无效");
      res.json(await context(sceneId));
    } catch(error) { next(error); }
  });
  router.get('/editor/events',async(req,res,next)=>{
    if(editorEventsClosing){res.status(503).end();return;}
    let unsubscribe:(()=>void)|undefined,heartbeat:ReturnType<typeof setInterval>|undefined,closed=false;
    const cleanup=()=>{
      if(closed)return;
      closed=true;unsubscribe?.();unsubscribe=undefined;
      if(heartbeat)clearInterval(heartbeat);heartbeat=undefined;
      req.off('aborted',cleanup);res.off('close',cleanup);
      editorEventResponses.delete(res);
    };
    const close=()=>{cleanup();if(!res.writableEnded&&!res.destroyed)res.end();};
    editorEventResponses.set(res,close);
    req.on('aborted',cleanup);res.on('close',cleanup);
    try{
      res.setHeader('Content-Type','text/event-stream');res.setHeader('Cache-Control','no-cache, no-transform');res.setHeader('Connection','keep-alive');res.flushHeaders();
      const send=(type:string,value:unknown)=>{if(!closed&&!res.writableEnded&&!res.destroyed)res.write('event: '+type+'\ndata: '+JSON.stringify(value)+'\n\n');};
      // The event subscription exists before the client requests its snapshot.
      // Progress is separate from content: it never rebuilds Player input.
      unsubscribe=events.subscribe(event=>send(event.type,event));
      send('snapshot',{version:1,sequence:events.sequence});
      if(closed)return;
      heartbeat=setInterval(()=>{if(!closed&&!res.writableEnded&&!res.destroyed)res.write(': keepalive\n\n');},15000);heartbeat.unref();
    }catch(error){if(res.headersSent)close();else{cleanup();next(error);}}
  });
  async function protectEditorDraft(input:{actor?:string}) {
    if(input.actor==='codex'&&(await selectionStore.get()).hasUnsavedChanges)throw Error('当前画面还有未保存修改，请先保存或放弃草稿');
  }
  router.post('/editor/command',async(req,res,next)=>{try{await protectEditorDraft(req.body);await store.editorCommand(req.body,editorDescriptor);res.json(await context());}catch(error){next(error);}});
  router.post('/editor/undo',async(req,res,next)=>{try{await protectEditorDraft(req.body);await store.editorUndo(req.body,editorDescriptor);res.json(await context());}catch(error){next(error);}});
  router.post('/editor/redo',async(req,res,next)=>{try{await protectEditorDraft(req.body);await store.editorRedo(req.body,editorDescriptor);res.json(await context());}catch(error){next(error);}});
  router.get('/soundtrack/file/:fileName',async(req,res,next)=>{try{
    const [plan,cut]=await Promise.all([store.get(),cutStore.get()]);
    if(!plan.soundtrack||req.params.fileName!==plan.soundtrack.fileName)throw Error('当前完整混音不存在');
    const file=await verifySoundtrack(dir,plan.soundtrack,cut.revision,Math.round(resolveProduction(plan,cut).durationMs*30/1000),contentDigest);
    res.sendFile(file);
  }catch(error){next(error);}});
  router.post('/soundtrack',async(req,res,next)=>{
    let ticket:ReturnType<RenderLane['reserve']>|undefined;
    try{
      const input=z.object({path:z.string().min(1).nullable(),expectedCutRevision:z.number().int().nonnegative().safe(),
        expectedRevision:z.number().int().nonnegative().safe(),actor:z.enum(['user','codex']).optional()}).strict().parse(req.body);
      await protectEditorDraft({actor:'codex'});
      ticket=lane.reserve();
      const [plan,cut]=await Promise.all([store.get(),cutStore.get()]);
      if(plan.revision!==input.expectedRevision)throw Error('方案已更新，请刷新后重试');
      if(cut.revision!==input.expectedCutRevision||cut.busy)throw Error('粗剪已更新或正在处理，请重新读取后绑定完整混音');
      const durationFrames=Math.round(resolveProduction(plan,cut).durationMs*30/1000);
      if(input.path!==null&&(!cut.asset||durationFrames<1))throw Error('请先准备有效粗剪，再绑定完整混音');
      const soundtrack=input.path===null?null:await importSoundtrack(dir,input.path,cut.revision,durationFrames);
      const latest=await cutStore.get();
      if(latest.revision!==cut.revision||latest.busy)throw Error('粗剪在导入混音期间已变化，请重新绑定');
      await protectEditorDraft({actor:'codex'});
      await store.setSoundtrack(input.expectedRevision,soundtrack);
      res.json(await context());
    }catch(error){next(error);}finally{ticket?.release();}
  });
  router.post("/selection", async (req, res, next) => {
    try {
      const input = editorSelectionInputSchema.parse(req.body);
      for (let attempt = 0; attempt < 3; attempt++) {
        const [plan, cut] = await Promise.all([store.get(), cutStore.get()]);
        const scene = plan.scenes.find(s => s.id === input.sceneId);
        if (input.sceneId !== null && !scene) throw Error("所选段落不存在");
        if (input.objectId !== null) {
          const objects = scene?.program
            ? (await sceneModules.detail(scene.program.moduleId)).objects ?? []
            : legacyObjects;
          if (!objects.some(object => object.id === input.objectId))
            throw Error("所选对象尚未声明可编辑");
        }
        if (input.timeSeconds > resolveProduction(plan, cut).durationMs / 1000 + 0.05)
          throw Error("播放位置超出视频范围");
        // Match context()'s revision consistency safeguard without constructing
        // renderer inputs, media identities, or the entire module catalog.
        const [latestPlan, latestCut] = await Promise.all([store.get(), cutStore.get()]);
        if (latestPlan.revision !== plan.revision || latestCut.revision !== cut.revision) continue;
        res.json(await selectionStore.set(input));
        return;
      }
      throw Error('工程在读取期间持续更新，请重新读取编辑快照');
    } catch (e) {
      next(e);
    }
  });
  router.post("/parameters", async (req, res, next) => {
    try {
      const plan = await store.get();
      const s = plan.scenes.find((s) => s.id === req.body.sceneId);
      if (!s) throw Error("段落不存在");
      const patch = req.body.patch;
      if (!patch || typeof patch !== "object" || Array.isArray(patch))
        throw Error("参数修改必须为对象");
      if (req.body.actor !== "user") {
        const descriptor=await editorDescriptor(s,plan);
        if(Object.keys(patch).some(key=>s.editor?.locks.includes(key)) || descriptor.objects.some(object=>
          objectLockedFor(s.editor,descriptor,object.id)&&object.parameters.some(key=>Object.prototype.hasOwnProperty.call(patch,key))))
          throw Error("参数已锁定，请由用户解锁后修改");
      }
      const next = {
        ...s,
        editor: {
          ...s.editor,
          overrides: { ...s.editor?.overrides, ...patch },
          locks: s.editor?.locks || [],
        },
      };
      const scenes = plan.scenes.map((x) => (x.id === s.id ? next : x));
      await validateEdits([next],req.body.actor==='user'?'user':'codex');
      await store.setScenes(
        req.body.expectedRevision,
        plan.source,
        scenes,
        "user",
      );
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post('/event-edit',async(req,res,next)=>{
    try{
      if(!req.body||typeof req.body.eventId!=='string'||Object.keys(req.body).some(k=>!['actor','expectedRevision','sceneId','eventId','offsetFrames','durationFrames','wordId','reset'].includes(k)))throw Error('无效的动作调整');
      await protectEditorDraft(req.body);
      const [plan,cut]=await Promise.all([store.get(),cutStore.get()]);
      const scene=plan.scenes.find(s=>s.id===req.body.sceneId);if(!scene)throw Error('段落不存在');
      const check=resolveProduction({...plan,scenes:[scene],requests:plan.requests.filter(r=>r.sceneId===scene.id)},cut);
      const range=check.scenes[0];
      const descriptor=scene.program?await sceneModules.detail(scene.program.moduleId):null;
      const current=sceneEvents(scene,check.words,range.startMs,range.endMs,descriptor?.visualAsset?.cues).events.find(e=>e.id===req.body.eventId);
      if(!current)throw Error('动作不存在，请重新读取当前段落');
      if(req.body.actor==='codex'&&(scene.editor?.eventTimings?.[current.id]||scene.editor?.locks?.length||scene.editor?.objectLocks?.length))
        throw Error('请保留已有动作时序和锁定对象，由用户在制作页调整');
      const edited=structuredClone(scene);edited.editor={overrides:{},locks:[],...edited.editor};
      const timings={...edited.editor.eventTimings};let key=current.id;
      if(req.body.wordId!==undefined){
        const word=findCutWord(check.words,req.body.wordId);
        if(!word||range.startMs===null||range.endMs===null||word.startMs<range.startMs||word.startMs>=range.endMs)throw Error('请选择本段内仍然保留的口播词');
        if(key.startsWith('cue:'))edited.program!.cueBindings={...edited.program!.cueBindings,[key.slice(4)]:word.sourceId};
        else {const beat=edited.beats.find(b=>'beat:'+b.wordId===key)!;
          const previous=timings[key];delete timings[key];beat.wordId=word.sourceId;key='beat:'+word.sourceId;if(previous)timings[key]=previous;}
      }
      if(req.body.reset===true)delete timings[key];
      else if(req.body.offsetFrames!==undefined||req.body.durationFrames!==undefined)timings[key]=eventTimingSchema.parse({
        offsetFrames:req.body.offsetFrames??current.offsetFrames,...(req.body.durationFrames===undefined?(current.durationFrames===undefined?{}:{durationFrames:current.durationFrames}):{durationFrames:req.body.durationFrames})});
      edited.editor.eventTimings=timings;
      const candidate=await inheritStyle({...plan,scenes:[edited],requests:plan.requests.filter(r=>r.sceneId===scene.id)});
      const resolved=resolveProduction(candidate,cut);
      if(resolved.issues.length||resolved.stale)throw Error(resolved.issues.join('\n')||'请先同步剪辑时间');
      await validateEdits([edited],req.body.actor==='user'?'user':'codex');
      if(edited.program)await bindScenePrograms(candidate,resolved,sceneModules);
      await store.setScenes(req.body.expectedRevision,plan.source,plan.scenes.map(s=>s.id===scene.id?edited:s),'user');
      res.json(await context());
    }catch(error){next(error);}
  });
  router.post("/scene-edit", async (req, res, next) => {
    try {
      const [plan,cut]=await Promise.all([store.get(),cutStore.get()]);
      const scene=plan.scenes.find(s=>s.id===req.body.sceneId);
      if(!scene)throw Error("段落不存在");
      const patch=req.body.patch;
      if(!patch||typeof patch!=="object"||Array.isArray(patch)||
        Object.keys(patch).some(key=>!["title","intent","design","editor","entryTransition"].includes(key)))
        throw Error("单段编辑只能修改标题、说明、设计、衔接和用户参数");
      const edited={...scene,...patch,
        ...(patch.editor?{editor:{...scene.editor,...patch.editor}}:{})};
      if(Object.prototype.hasOwnProperty.call(patch,'entryTransition')) {
        edited.editor={overrides:{},locks:[],...edited.editor,entryTransition:patch.entryTransition};
        if(patch.entryTransition===null)delete edited.entryTransition;
      }
      assertTransitionPredecessors({scenes:plan.scenes.map(s=>s.id===scene.id?edited:s)});
      const scoped=await inheritStyle({...plan,scenes:[edited],requests:plan.requests.filter(r=>r.sceneId===scene.id)});
      await validateEdits([edited],req.body.actor==='user'?'user':'codex');
      const check=resolveProduction(scoped,cut);
      if(check.issues.length||check.stale)throw Error(check.issues.join("\n")||"请先同步剪辑时间");
      await componentLayers(scoped,check,Math.round(check.durationMs*30/1000));
      if(edited.program)await bindScenePrograms(scoped,check,await sceneModules);
      await store.setScenes(req.body.expectedRevision,plan.source,
        plan.scenes.map(s=>s.id===scene.id?edited:s),"user");
      res.json(await context());
    } catch(error) { next(error); }
  });
  router.post("/scenes", async (req, res, next) => {
    try {
      const cut = await cutStore.get();
      const current = await store.get();
      const actor = req.body.actor === "user" ? "user" : "codex";
      assertNoNewLegacyComponents(current.scenes,req.body.scenes??[]);
      const submitted=req.body.scenes?.map((s:Scene)=>!s.program && !current.scenes.some(old=>old.id===s.id) && (req.body.editable===true||cut.input?.mode==='script'||cut.input?.mode==='narration')?{...s,program:editableProgram(s.title,s.intent)}:s);
      const candidate = await inheritStyle({
        ...current,
        source: req.body.source,
        scenes: preserveSceneEdits(current.scenes, submitted, actor),
      });
      await validateEdits(candidate.scenes,actor);
      const check = resolveProduction(candidate, cut);
      if (check.issues.length || check.stale)
        throw Error(check.issues.join("\n") || "请重新读取当前剪辑再提交方案");
      await componentLayers(
        candidate,
        check,
        Math.round((check.durationMs * 30) / 1000),
      );
      if (candidate.scenes.some((s: any) => s.program))
        await bindScenePrograms(
          {
            ...candidate,
            scenes: candidate.scenes.filter((s: any) => s.program),
          },
          resolveProduction(
            {
              ...candidate,
              scenes: candidate.scenes.filter((s: any) => s.program),
            },
            cut,
          ),
          await sceneModules,
        );
      await store.setScenes(
        req.body.expectedRevision,
        req.body.source,
        candidate.scenes,
        actor,
      );
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/rebase", async (req, res, next) => {
    try {
      const [plan, cut] = await Promise.all([store.get(), cutStore.get()]);
      if (plan.source?.assetUrl !== cut.asset?.url && !(plan.source&&cut.input?.linkedSourceUrls.includes(plan.source.assetUrl)))
        throw Error("素材已替换，需要重新设计");
      const c = resolveProduction({...plan,source:cut.asset?{assetUrl:cut.asset.url,cutRevision:cut.revision}:null}, cut);
      if (c.issues.length) throw Error(c.issues.join("\n"));
      await store.setScenes(
        req.body.expectedRevision,
        { assetUrl: cut.asset!.url, cutRevision: cut.revision },
        plan.scenes,
      );
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/request", async (req, res, next) => {
    try {
      const r = req.body.request;
      if (r.status === "provided") throw Error("请通过素材上传绑定真实文件");
      if (r.status === "waived" && !r.note?.trim())
        throw Error("请说明接受的替代方案");
      await store.setRequest(req.body.expectedRevision, r);
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/material", async (req, res, next) => {
    let file = "";
    try {
      const plan = await store.get();
      const request = plan.requests.find((r) => r.id === req.query.requestId);
      if (!request) throw Error("素材需求不存在");
      if (Number(req.query.revision) !== plan.revision)
        throw Error("方案已更新，请刷新后再补素材");
      const ext = extname(String(req.query.name)).toLowerCase();
      if (
        ![".png", ".jpg", ".jpeg", ".webp", ".mp4", ".mov", ".webm"].includes(
          ext,
        )
      )
        throw Error("请提供图片或视频素材");
      const name = randomUUID() + ext;
      file = resolve(assets, name);
      let bytes = 0;
      await pipeline(
        req,
        new Transform({
          transform(c, _e, cb) {
            bytes += c.length;
            cb(bytes > 1024 ** 3 ? Error("素材上限1GB") : null, c);
          },
        }),
        createWriteStream(file, { flags: "wx" }),
      );
      const { stdout } = await exec(runtimeCommand("ffprobe"), [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type",
        "-of",
        "json",
        file,
      ]);
      if (
        !JSON.parse(stdout).streams?.some((s: any) => s.codec_type === "video")
      )
        throw Error("无法读取素材画面");
      await store.setRequest(plan.revision, {
        ...request,
        status: "provided",
        fileName: name,
        note: String(req.query.name),
      });
      file = "";
      res.json(await context());
    } catch (e) {
      next(e);
    } finally {
      if (file) await unlink(file).catch(() => {});
    }
  });
  router.post("/feedback", async (req, res, next) => {
    try {
      const c = await context();
      const f = req.body.feedback;
      if (f.timeMs < 0 || f.timeMs > c.resolved.durationMs)
        throw Error("反馈时间不在视频范围内");
      const target = c.segmentReviews.find((s) => s.sceneId === f.sceneId);
      if (
        !target ||
        f.timeMs < (target.from * 1000) / 30 - 1 ||
        f.timeMs > (target.end * 1000) / 30 + 1
      )
        throw Error("反馈时间不属于所选段落，请重新定位");
      if (f.endMs!=null && (f.endMs<f.timeMs || f.endMs>target.end*1000/30+1)) throw Error('请选择当前镜头内的时间范围');
      if (f.renderId && !target.history.some(r=>r.current && r.status==='done' && r.id===f.renderId)) throw Error('反馈对应的样片已更新');
      if(f.referenceId){
        const journal=await readOptional<{assets:{id:string;kind:string}[]}>(resolve(dir,'director','journal.json'));
        if(!journal?.assets.some(a=>a.id===f.referenceId&&a.kind==='参考图'))throw Error('参照图片不属于当前工程');
      }
      if (f.objectId && !c.sceneEditors[f.sceneId]?.objects.some((o:any)=>o.id===f.objectId)) throw Error('所选画面对象已变化');
      if (f.wordId && !c.resolved.words.some(w=>w.sourceId===f.wordId && w.startMs>=target.from*1000/30-17 && w.startMs<target.end*1000/30+17)) throw Error('所选词已变化');
      await store.addFeedback(req.body.expectedRevision, {
        ...(f.endMs!=null?{endMs:f.endMs}:{}), ...(f.renderId?{renderId:f.renderId}:{}),
        ...(f.objectId?{objectId:f.objectId}:{}), ...(f.wordId?{wordId:f.wordId}:{}),
        ...(f.box?{box:f.box}:{}), ...(f.referenceId?{referenceId:f.referenceId}:{}),
        id: randomUUID(),
        sceneId: f.sceneId,
        timeMs: f.timeMs,
        text: f.text,
        status: "open",
        revision: c.plan.revision,
      });
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/resolve-feedback", async (req, res, next) => {
    try {
      await store.resolveFeedback(req.body.expectedRevision, req.body.id);
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/undo", async (req, res, next) => {
    try {
      await store.undo(req.body.expectedRevision);
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/approve", async (req, res, next) => {
    try {
      const c = await context();
      if (!c.props || c.resolved.stale || c.resolved.issues.length || !c.job?.current || c.job.status !== "done" || c.job.pendingMaterials)
        throw Error("请先补齐素材并观看当前版本的渲染");
      if (req.body.key !== c.key) throw Error("画面已变化，请重新审阅");
      await enforceAuthoring(c,'delivery');
      approval = {
        key: c.key,
        revision: c.plan.revision,
        at: new Date().toISOString(),
      };
      await writeFile(resolve(dir, "approval.json"), JSON.stringify(approval));
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/approve-sample", async (req, res, next) => {
    try {
      if(typeof req.body.sceneId!=="string"||!req.body.sceneId)throw Error("段落标识无效");
      const c = await context(req.body.sceneId);
      if(c.authoring.required&&!c.authoring.ok)await enforceAuthoring(c,'review',req.body.sceneId,req.body.renderId);
      const review = c.segmentReviews.find(
        (r) => r.sceneId === req.body.sceneId,
      );
      if (
        !c.props ||
        c.resolved.stale ||
        c.resolved.issues.length ||
        !review ||
        req.body.key !== review.key ||
        review.feedbackOpen
      )
        throw Error("段落已修改或还有反馈待处理，请重新审阅当前版本");
      const selected = review.history.find((r) => r.id === req.body.renderId);
      if (!selected?.current) throw Error("请选择当前段落的完整渲染版本");
      await enforceAuthoring(c,'review',review.sceneId,selected.id);
      await segmentStore.approve(review.sceneId, selected.id, review.key);
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/cancel-render", async (req, res, next) => {
    try {
      const task = [job, sampleJob].find((t) => t?.id === req.body.id);
      if (!task || !["rendering", "cancelling"].includes(task.status))
        throw Error("这个渲染任务已经结束，请刷新状态");
      lane.cancel(task.id);
      task.status = "cancelling";
      events.task(job,sampleJob);
      // Final state is persisted by the task owner, avoiding competing writes.
      res.json(await context());
    } catch (e) {
      next(e);
    }
  });
  router.post("/assemble", async (req, res, next) => {
    let ticket: ReturnType<RenderLane["reserve"]> | undefined;
    try {
      ticket = lane.reserve();
      const c = await context();
      if (req.body.expectedRevision !== c.plan.revision)
        throw Error("方案已更新，请刷新后再合成");
      await enforceAuthoring(c,'assembly');
      if (
        !c.assemblyReady ||
        !c.cut.preview ||
        c.cut.preview.revision !== c.cut.revision
      )
        throw Error("请先逐段确认当前版本，再合成整片");
      const clips = assemblySegments(
        c.segmentReviews,
        Math.round((c.resolved.durationMs * 30) / 1000),
      );
      const runId = randomUUID();
      const task: any = {
        id: ticket.id,
        sourceAssetUrl: c.cut.asset?.url,
        stage: "准备合成",
        status: "rendering",
        key: c.key,
        revision: c.plan.revision,
        progress: 0,
        from: 0,
        end: Math.round((c.resolved.durationMs * 30) / 1000),
        pendingMaterials: false,
        kind: "assembly",
        authoringDesign:c.authoring.required?c.authoring.sceneHashes:undefined,
        segments: clips.map((a) => ({
          sceneId: a.sceneId,
          renderId: a.id,
          key: a.key,
          from: a.from,
          end: a.end,
          at: a.at,
        })),
      };
      job = task;
      await persistJob();
      const owned = ticket;
      ticket = undefined;
      void (async () => {
        try {
          const result = await withRenderWorkspace(projectDir, async scratch => {
            const runDir = resolve(scratch, runId);
            await mkdir(runDir);
            await writeFile(
              resolve(runDir, "snapshot.json"),
              JSON.stringify(
                {
                  plan: c.plan,
                  cut: c.cut,
                  props: c.props,
                  renderInputs:c.renderInputs,
                  runtimeIdentity:c.runtimeIdentity,
                  soundtrack:c.plan.soundtrack??null,
                  key: c.key,
                  segments: clips,
                },
                null,
                2,
              ),
            );
            const assembled = await assembleSegmentPictures({
              productionDir: dir,
              runDir, scratch,
              source: resolve(projectDir, "cut", basename(c.cut.preview!.provenance?.renderSource?.url||c.cut.preview!.url)),
              sourceHash: c.cut.preview!.provenance?.renderSource?.contentHash||c.cut.preview!.provenance?.contentHash,
              encodeSourceAudio:!!c.cut.preview!.provenance?.renderSource,
              ...(c.plan.soundtrack?{soundtrack:{productionDir:dir,metadata:c.plan.soundtrack,cutRevision:c.cut.revision}}:{}),
              clips,
              duration: task.end,
              signal: owned.signal,
              stage: (stage) => {
                task.stage = stage;
                events.task(job,sampleJob);
              },
            });
            owned.check();
            await assertTaskCurrent(task);
            owned.check();
            await publishRender(dir, runDir, undefined, owned.signal);
            return assembled;
          });
          Object.assign(task, {
            status: "done",
            progress: 1,
            pictureHash: result.pictureHash,
            url:
              "/production-media/renders/" + runId + "/review.mp4",
          });
          lastGood = { ...task };
          await persistState("last-good-render.json", lastGood);
          await persistJob();
        } catch (e) {
          Object.assign(task, {
            status: owned.signal.aborted ? "cancelled" : "failed",
            error: owned.signal.aborted
              ? "合成已取消，已确认段落仍保留。"
              : (e as Error).message,
          });
          await persistJob();
        } finally {
          owned.release();
        }
      })().catch((e) => console.error("保存合成状态失败", e));
      res.json(await context());
    } catch (e) {
      ticket?.release();
      next(e);
    }
  });
  router.post("/render", async (req, res, next) => {
    let ticket: ReturnType<RenderLane["reserve"]> | undefined;
    try {
      ticket = lane.reserve();
      const sceneId = req.body.sceneId;
      if (sceneId !== undefined && (typeof sceneId !== "string" || !sceneId))
        throw Error("段落标识无效");
      const c = await context(sceneId);
      if (
        req.body.expectedRevision !== undefined &&
        req.body.expectedRevision !== c.plan.revision
      )
        throw Error("方案已更新，请刷新后重试");
      if (c.resolved.stale || c.resolved.issues.length)
        throw Error(c.resolved.issues.join("\n") || "请先同步剪辑时间");
      if (!c.plan.scenes.length) throw Error("请先设计段落");
      await enforceAuthoring(c,'render',sceneId);
      if (!c.props) throw Error(c.programError);
      if (
        !sceneId &&
        c.plan.scenes.some((s) => s.program) &&
        c.plan.scenes.some((s) => !s.program)
      )
        throw Error("还有段落未实现动画，请让 Codex 完成后再生成全片");

      const range = sceneId
        ? c.segmentReviews.find((r) => r.sceneId === sceneId)
        : null;
      if (sceneId && !range) throw Error("段落不存在或范围无效");
      if (
        sceneId &&
        c.props.scenePrograms &&
        !c.props.scenePrograms.some((s: any) => s.id === sceneId)
      )
        throw Error("这一段还没有动画实现，请先完成制作");
      ticket.check();
      const task: any = {
        id: ticket.id,
        sourceAssetUrl: c.cut.asset?.url,
        stage: "准备素材",
        status: "rendering",
        key: range?.key ?? c.key,
        revision: c.plan.revision,
        progress: 0,
        segmentReview: !!sceneId,
        authoringDesign:c.authoring.required?c.authoring.sceneHashes:undefined,
        sceneId,
        from: range?.from ?? 0,
        end: range?.end ?? c.props.duration,
        pendingMaterials: c.plan.requests.some(
          (r) => r.status === "missing",
        ),
      };
      const persist = sceneId ? persistSample : persistJob;
      if (sceneId) sampleJob = task;
      else job = task;
      await persist();
      const owned = ticket;
      ticket = undefined; // the background task now owns release
      void (async () => {
        try {
          await render(c, task, persist, owned);
        } catch (e) {
          Object.assign(task, {
            status: owned.signal.aborted ? "cancelled" : "failed",
            error: owned.signal.aborted
              ? "渲染已取消，可重新生成。"
              : (e as Error).message,
          });
          await persist();
        } finally {
          owned.release();
        }
      })().catch((e) => console.error("保存渲染状态失败", e));
      res.json(await context());
    } catch (e) {
      ticket?.release();
      next(e);
    }
  });
  async function render(
    c: Awaited<ReturnType<typeof context>>,
    task: any,
    persist: () => Promise<any>,
    ticket: ReturnType<RenderLane["reserve"]>,
  ) {
    return withRenderWorkspace(projectDir, scratch => renderInWorkspace(c, task, persist, ticket, scratch));
  }
  async function renderInWorkspace(
    c: Awaited<ReturnType<typeof context>>,
    task: any,
    persist: () => Promise<any>,
    ticket: ReturnType<RenderLane["reserve"]>,
    scratch: string,
  ) {
    ticket.check();
    const runExec = (async (
      file: string,
      args: string[] = [],
      options: any = {},
    ) => {
      ticket.check();
      const process = exec(file, args, { ...options, signal: ticket.signal });
      const closed = new Promise<void>((done) =>
        process.child.once("close", () => done()),
      );
      try {
        return await process;
      } catch (e) {
        await closed;
        throw e;
      }
    }) as typeof exec;
    const runDir = resolve(scratch, randomUUID()), publicDir = resolve(scratch, "media");
    await mkdir(runDir);
    await mkdir(publicDir);
    const renderSource=c.cut.preview!.provenance?.renderSource;
    const sourceName=renderSource?'source.mkv':'source.mp4';
    await copyFile(
      resolve(projectDir, "cut", basename(renderSource?.url||c.cut.preview!.url)),
      resolve(publicDir, sourceName),
      constants.COPYFILE_FICLONE,
    );
    const sourceHash = renderSource?.contentHash||c.cut.preview!.provenance?.contentHash;
    if (sourceHash && await fileDigest(resolve(publicDir,sourceName)) !== sourceHash)
      throw Error("粗剪预览在准备渲染期间发生变化，请重新生成预览");
    let audioName=c.plan.soundtrack?'soundtrack.'+c.plan.soundtrack.fileName.split('.').at(-1):sourceName;
    if(c.plan.soundtrack)await copySoundtrack(dir,c.plan.soundtrack,resolve(publicDir,audioName),c.cut.revision,c.props.duration);
    if(task.kind==='edition'&&task.editionNarration){
      audioName='edition-narration.wav';
      await (await import('./studio-editions')).prepareEditionNarration(dir,task.editionNarration,task.edition.timing,resolve(publicDir,audioName),runExec);
    }
    const { stdout } = await runExec(
      runtimeCommand("ffmpeg"),
      [
        "-v",
        "error",
        "-i",
        resolve(publicDir, sourceName),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "8000",
        "-f",
        "s16le",
        "-",
      ],
      { encoding: "buffer", maxBuffer: 100 * 1024 * 1024 },
    );
    const samples = stdout as unknown as Buffer;
    const envelope = (start: number, end: number) => {
      const count = samples.length / 2;
      const lo = Math.max(0, Math.floor(start * 8000));
      const hi = Math.min(count, Math.ceil(end * 8000));
      const values = Array.from({ length: 128 }, (_, i) => {
        let peak = 0;
        const from = lo + Math.floor(((hi - lo) * i) / 128);
        const to = lo + Math.floor(((hi - lo) * (i + 1)) / 128);
        for (let j = from; j < to; j++)
          peak = Math.max(peak, Math.abs(samples.readInt16LE(j * 2)) / 32768);
        return peak;
      });
      const max = Math.max(...values, 0.001);
      return values.map((v) => v / max);
    };
    const wave = envelope(0, c.props.duration / 30);
    const excerptWave = envelope(
      c.props.words[0].start / 30,
      c.props.words.at(-1)!.end / 30,
    );
    if (
      !c.props.scenePrograms &&
      c.plan.requests.filter((r) => r.status === "provided").length > 1
    )
      throw Error(
        "当前动画只有一个补充素材槽位，请让 Codex 为多个素材设计位置与顺序",
      );
    const supports: any[] = [];
    for (const r of c.plan.requests.filter((r) => r.status === "provided")) {
      if (!c.props.scenePrograms && r.sceneId !== "transcript")
        throw Error("这个素材槽位尚未配置画面实现，请让 Codex 接入后再渲染");
      if (!r.fileName || basename(r.fileName) !== r.fileName)
        throw Error("素材绑定无效");
      await access(resolve(assets, r.fileName));
      await copyFile(
        resolve(assets, r.fileName),
        resolve(publicDir, r.fileName),
        constants.COPYFILE_FICLONE,
      );
      const expected=c.renderInputs.find(x=>x.sceneId===r.sceneId&&x.role==='material:'+r.id)?.sha256;
      if(!expected||await fileDigest(resolve(publicDir,r.fileName))!==expected)
        throw Error('补充素材在准备渲染期间发生变化，请刷新后重新生成');
      if (c.props.scenePrograms) continue;
      const { stdout: probe } = await runExec(runtimeCommand("ffprobe"), [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "json",
        resolve(publicDir, r.fileName),
      ]);
      const from = c.props.timing.auto + 15,
        end = c.props.timing.text - 8;
      supports.push({
        src: r.fileName,
        kind: /\.(png|jpe?g|webp)$/i.test(r.fileName) ? "image" : "video",
        from,
        duration: Math.max(1, end - from),
        mediaFrames: Math.max(
          1,
          Math.round((Number(JSON.parse(probe).format?.duration) || 10) * 30),
        ),
      });
    }
    for (const layer of c.props.componentLayers || []) {
      for (const media of layer.mediaSources || []) {
        if (media.assetId) {
          const asset = await componentAssets.resolve(media.assetId);
          await copyFile(asset.path, resolve(publicDir, media.src), constants.COPYFILE_FICLONE);
          const expected=c.renderInputs.find(x=>x.role==='component:'+layer.id+':'+media.assetId)?.sha256;
          if(!expected||await fileDigest(resolve(publicDir,media.src))!==expected)
            throw Error('组件素材在准备渲染期间发生变化，请刷新后重新生成');
        }
      }
    }
    const props = {
      ...c.props,
      ...(task.kind==='edition'?{edition:task.edition,duration:task.end}:{}),
      mediaSrc: sourceName,
      ...(c.plan.soundtrack?{audioSrc:audioName}:{}),
      ...(c.props.scenePrograms?{scenePrograms:c.props.scenePrograms.map((s:any)=>({...s,mediaSrc:sourceName,...(c.plan.soundtrack?{audioSrc:audioName}:{})}))}:{}),
      componentLayers:c.props.componentLayers.map((l:any)=>({...l,
        mediaSrc:l.mediaSrc==='source.mp4'?sourceName:l.mediaSrc,
        mediaSources:l.mediaSources?.map((m:any)=>({...m,src:m.src==='source.mp4'?sourceName:m.src}))})),
      wave,
      excerptWave,
      supports,
      pendingMaterials: task.pendingMaterials,
    };
    await writeFile(
      resolve(runDir, "snapshot.json"),
      JSON.stringify(
        {
          plan: c.plan,
          cut: c.cut,
          props,
          renderInputs:c.renderInputs,
          runtimeIdentity:c.runtimeIdentity,
          soundtrack:c.plan.soundtrack??null,
          key: task.key,
          from: task.from,
          end: task.end,
        },
        null,
        2,
      ),
    );
    const { bundle } = await import("@remotion/bundler");
    const { selectComposition, renderMedia, renderStill } =
      await import("@remotion/renderer");
    let entryPoint = resolve(
      root,
      "workbench-local/production-render-entry.tsx",
    );
    if (props.componentLayers?.length || props.scenePrograms?.length) {
      await cp(resolve(root, "public"), publicDir, {
        mode: constants.COPYFILE_FICLONE,
        recursive: true,
        force: false,
      });
      const moduleImports = (props.scenePrograms || [])
        .map(
          (s: any, i: number) =>
            `import * as scene${i} from ${JSON.stringify(s.modulePath)};`,
        )
        .join("\n");
      const moduleRenderers = (props.scenePrograms || [])
        .map(
          (s: any, i: number) => `scene${i}[${JSON.stringify(s.exportName)}]`,
        )
        .join(",");
      for (const s of props.scenePrograms || []) {
        await writeFile(
          resolve(runDir, `scene-${s.id.replace(/[^a-zA-Z0-9_-]/g, "_")}.tsx`),
          await readFile(s.modulePath, "utf8"),
        );
      }
      const imports = props.componentLayers
        .map(
          (l: any, i: number) =>
            `import * as m${i} from ${JSON.stringify(l.modulePath)};`,
        )
        .join("\n");
      const renderers = props.componentLayers
        .map((l: any, i: number) => `m${i}[${JSON.stringify(l.exportName)}]`)
        .join(",");
      entryPoint = resolve(runDir, "component-render.tsx");
      await writeFile(
        entryPoint,
        (task.kind==='edition'?(await import('./studio-editions')).editionCompositionSource:productionCompositionSource)(
          root,
          props,
          imports,
          renderers,
          moduleImports,
          moduleRenderers,
        ),
      );
    }
    ticket.check();
    task.stage = "编译画面";
    events.task(job,sampleJob);
    const creativeAliases=await creativeRuntimeAliases(root);
    const serveUrl = await bundle({
      ...ephemeralBundle(scratch),
      webpackOverride: (config) => ({
        ...config,
        resolve: {
          ...config.resolve,
          alias:{...config.resolve?.alias,...Object.fromEntries(Object.entries(creativeAliases).map(([name,entry])=>[name+'$',entry]))},
          extensionAlias: {
            ...config.resolve?.extensionAlias,
            ".js": [".js", ".ts", ".tsx"],
          },
        },
      }),
      entryPoint,
      publicDir,
    });
    ticket.check();
    if(task.kind==='storyboard-still'||task.kind==='edition')await task.checkCurrent();
    else await assertTaskCurrent(task);
    ticket.check();
    const runtime = {...remotionRuntime(root),...creativeRenderOptions([...(props.scenePrograms??[]),...(props.componentLayers??[])].map((item:any)=>item.dependencies))};
    const composition = await selectComposition({
      serveUrl,
      id: "Production",
      inputProps: props,
      ...runtime,
    });
    ticket.check();
    if(task.kind==='storyboard-still'){
      await renderStill({serveUrl,composition,inputProps:props,frame:task.frame,output:resolve(runDir,'storyboard.png'),...runtime});
      await task.checkCurrent();ticket.check();task.stillFile=resolve(await publishRender(dir,runDir,undefined,ticket.signal),'storyboard.png');return;
    }
    task.stage = "渲染画面";
    events.task(job,sampleJob);
    let lastProgressEvent=0;
    const { makeCancelSignal } = await import("@remotion/renderer");
    const cancellation = makeCancelSignal();
    const abortRender = () => cancellation.cancel();
    ticket.signal.addEventListener("abort", abortRender, { once: true });
    try {
      ticket.check();
      await renderMedia({
        cancelSignal: cancellation.cancelSignal,
        serveUrl,
        composition,
        inputProps: props,
        codec: "h264",
        muted: true,
        outputLocation: resolve(runDir, "picture.mp4"),
        concurrency: 2,
        ...runtime,
        frameRange: [task.from, task.end - 1],
        onProgress: (p) => {
          task.progress = p.progress;
          const now=Date.now();
          if(now-lastProgressEvent>=150){lastProgressEvent=now;events.task(job,sampleJob);}
        },
      });
    } finally {
      ticket.signal.removeEventListener("abort", abortRender);
    }
    ticket.check();
    task.stage = c.plan.soundtrack?"合成完整混音":"合成原声";
    events.task(job,sampleJob);
    const audioArgs=productionAudioArgs(task.from,task.end,!!task.sceneId,!!renderSource||!!c.plan.soundtrack);
    await runExec(runtimeCommand("ffmpeg"), [
      "-v",
      "error",
      "-i",
      resolve(runDir, "picture.mp4"),
      "-i",
      resolve(publicDir, audioName),
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      ...audioArgs,
      "-t",
      String((task.end - task.from) / 30),
      "-movflags",
      "+faststart",
      resolve(runDir, "review.mp4"),
    ]);
    ticket.check();
    const pictureHash=await fileDigest(resolve(runDir, "picture.mp4"));
    if(task.kind==='storyboard-still'||task.kind==='edition')await task.checkCurrent();
    else await assertTaskCurrent(task);
    ticket.check();
    if (task.kind==='edition') task.sha256=await fileDigest(resolve(runDir,'review.mp4'));
    ticket.check();
    await publishRender(dir, runDir, task.sceneId && task.kind!=='edition' ? task.id : undefined, ticket.signal);
    Object.assign(task, {
      pictureHash,
      status: "done",
      progress: 1,
      url: "/production-media/renders/" + basename(runDir) + "/review.mp4",
    });
    if (!task.sceneId&&task.kind!=='edition') {
      lastGood = { ...task };
      await persistState("last-good-render.json", lastGood);
    }
    await persist();
  }
  return Object.assign(router, {
    setSourceInvalidator: (invalidate:(file:string)=>void) => {sourceInvalidator=invalidate;},
    observeBrowserSource: (file:string) => events.observe(file),
    shutdown: () => {
      editorEventsClosing=true;
      stopStoreEvents(); events.close();
      for(const close of [...editorEventResponses.values()])close();
      return lane.stop();
    },
    assertCheckpointReady: async () => {
      if (lane.isBusy()) throw Error('包装正在生成，请完成后再试');
      if ((await selectionStore.get()).hasUnsavedChanges) throw Error('当前画面还有未保存修改，请先保存');
    },
  });
}
