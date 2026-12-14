import {expect,it} from 'vitest';
import {ephemeralBundle,withRenderWorkspace,workRoot} from './render-storage';
import {mkdtemp,mkdir,writeFile,readFile,rm,copyFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {bundle} from '@remotion/bundler';
import {selectComposition,renderMedia} from '@remotion/renderer';
import {editionCompositionSource,editionDimensions,editionSettingsSchema,editionTiming,prepareEditionNarration,type EditionNarration} from './studio-editions';
import {runtimeCommand,remotionRuntime} from './runtime-paths';
import {createHash} from 'node:crypto';
const exec=promisify(execFile);
it.skipIf(!remotionRuntime(process.cwd()).browserExecutable)('renders actual horizontal, portrait and square pixels and muxes the explicit per-scene narration',async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),'edition-real-render-')),root=process.cwd();
 try{
  const publicDir=path.join(dir,'public');await mkdir(publicDir);const source=path.join(publicDir,'source.mp4');
  await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','color=c=blue:s=320x180:r=30:d=0.2','-f','lavfi','-i','sine=duration=0.2','-shortest','-c:v','libx264','-pix_fmt','yuv420p',source]);
  const modulePath=path.join(root,'workbench-local/scenes/EditableExplainer.tsx');
  const scene={id:'scene',moduleId:'editable-explainer',modulePath,exportName:'EditableExplainer',from:0,duration:6,title:'同一工程的三种画幅',parameters:{headline:'让画面随画幅重排',subject:'保留词序',detail:'资料与主体分别取景',mode:'compare',presenter:true},words:[{id:'word',text:'同一个场景，三种画幅。',start:0,end:6}],beats:[],materials:[],mediaSrc:'source.mp4',ownsBackground:true};
  for(const format of ['portrait','landscape','square'] as const){
    const settings=editionSettingsSchema.parse({format,presentation:format==='landscape'?'presenter':'faceless',scenes:[{sceneId:'scene'}]});
    const props={duration:6,mediaSrc:'source.mp4',componentLayers:[],scenePrograms:[scene],edition:{settings,timing:[{sceneId:'scene',from:0,duration:6,sourceFrom:0,sourceDuration:6}]}};
    const entry=path.join(dir,format+'.tsx');await writeFile(entry,editionCompositionSource(root,props,'','',`import {EditableExplainer} from ${JSON.stringify(modulePath)};`,'EditableExplainer'));
    const file=path.join(dir,format+'.mp4');
    await withRenderWorkspace(dir,async scratch=>{
      const serveUrl=await bundle({...ephemeralBundle(scratch),entryPoint:entry,publicDir,webpackOverride:config=>({...config,resolve:{...config.resolve,extensionAlias:{...config.resolve?.extensionAlias,'.js':['.js','.ts','.tsx']},modules:[path.join(root,'node_modules'),...(config.resolve?.modules??[])]}})});
      const runtime=remotionRuntime(root),composition=await selectComposition({serveUrl,id:'Production',inputProps:props,...runtime});expect({width:composition.width,height:composition.height}).toEqual(editionDimensions(format));
      await renderMedia({serveUrl,composition,inputProps:props,codec:'h264',muted:true,outputLocation:file,concurrency:1,...runtime});
    });
    expect(await readdir(path.join(dir,workRoot))).toEqual([]);
    const{stdout}=await exec(runtimeCommand('ffprobe'),['-v','error','-show_entries','stream=width,height,nb_frames','-of','json',file]);expect(JSON.parse(stdout).streams[0]).toMatchObject({...editionDimensions(format),nb_frames:'6'});
    if(process.env.EDITION_EVIDENCE_DIR){await mkdir(process.env.EDITION_EVIDENCE_DIR,{recursive:true});await copyFile(file,path.join(process.env.EDITION_EVIDENCE_DIR,format+'.mp4'));await exec(runtimeCommand('ffmpeg'),['-y','-v','error','-i',file,'-frames:v','1',path.join(process.env.EDITION_EVIDENCE_DIR,format+'.png')]);}
  }
  const production=path.join(dir,'production'),voiceFile='audio-11111111-1111-1111-1111-111111111111.wav';await mkdir(path.join(production,'editions'),{recursive:true});const voicePath=path.join(production,'editions',voiceFile);
  await exec(runtimeCommand('ffmpeg'),['-v','error','-f','lavfi','-i','sine=frequency=660:duration=1',voicePath]);
  const voice:EditionNarration={fileName:voiceFile,sha256:createHash('sha256').update(await readFile(voicePath)).digest('hex'),durationMs:1000,segments:[{sceneId:'scene',startMs:100,endMs:300}]};
  const timing=editionTiming({props:{duration:6},segmentReviews:[{sceneId:'scene',from:0,end:6}]},voice),audio=path.join(dir,'aligned.wav');await prepareEditionNarration(production,voice,timing,audio,exec);
  const output=path.join(dir,'complete.mp4');await exec(runtimeCommand('ffmpeg'),['-v','error','-i',path.join(dir,'portrait.mp4'),'-i',audio,'-map','0:v:0','-map','1:a:0','-c:v','copy','-c:a','aac','-t','0.2',output]);
  const{stdout}=await exec(runtimeCommand('ffprobe'),['-v','error','-show_entries','stream=codec_type:format=duration','-of','json',output]);const info=JSON.parse(stdout);expect(info.streams.map((s:any)=>s.codec_type)).toEqual(['video','audio']);expect(Number(info.format.duration)).toBeCloseTo(.2,1);
 }finally{await rm(dir,{recursive:true,force:true});}
},120000);
