import React from 'react';
import {AbsoluteFill,Freeze,Sequence,useCurrentFrame,useVideoConfig} from 'remotion';
import {SceneModuleSurface} from './SceneModuleSurface';
import type {EditionSettings} from './studio-editions';
type Timing={sceneId:string;sourceFrom:number;sourceDuration:number;from:number;duration:number};
export type EditionRuntime={settings:EditionSettings;timing:Timing[]};
function EditionScene({scene,renderer,config,timing,presentation,componentLayers}:{scene:any;renderer:React.ComponentType<any>;config:EditionSettings['scenes'][number];timing:Timing;presentation:EditionSettings['presentation'];componentLayers:any[]}){
  const frame=useCurrentFrame(),{width,height}=useVideoConfig();
  const sourceFrame=Math.max(0,timing.sourceFrom+Math.min(timing.sourceDuration-1,Math.floor(frame*timing.sourceDuration/timing.duration))-scene.from);
  const adaptive=scene.moduleId==='editable-explainer'||scene.moduleId?.startsWith('designed-')||scene.editionAdaptive===true;
  const innerWidth=adaptive?width:1920,innerHeight=adaptive?height:1080;
  const fit=config.crop.fit==='cover'?Math.max(width/innerWidth,height/innerHeight):Math.min(width/innerWidth,height/innerHeight),scale=fit*config.crop.scale;
  const hide=presentation==='faceless';
  const objectTransforms={...scene.objectTransforms};
  for(const [id,adjust] of Object.entries(config.objectAdjustments??{})){
    const previous=objectTransforms[id]??{};
    objectTransforms[id]={...previous,x:(previous.x??0)+adjust.x*innerWidth,y:(previous.y??0)+adjust.y*innerHeight,scale:(previous.scale??1)*adjust.scale};
  }
  const input={...scene,objectTransforms,componentLayers,ownsBackground:hide||scene.ownsBackground,parameters:{...scene.parameters,caption:'',...(hide?{presenter:false,showPresenter:false,presenterVisible:false}:{})},objectVisibility:{...scene.objectVisibility,caption:false,...Object.fromEntries(config.hiddenObjectIds.map(id=>[id,false])),...(hide?{presenter:false}:{})}};
  return <AbsoluteFill style={{overflow:'hidden',background:'#111a19'}}><div style={{position:'absolute',width:innerWidth,height:innerHeight,left:(width-innerWidth*scale)*config.crop.x,top:(height-innerHeight*scale)*config.crop.y,transform:`scale(${scale})`,transformOrigin:'top left'}}>
    <Sequence width={innerWidth} height={innerHeight}><Freeze frame={sourceFrame}><SceneModuleSurface scene={input} renderer={renderer}/></Freeze></Sequence>
  </div></AbsoluteFill>;
}
function EditionSubtitle({scene,timing,safe}:{scene:any;timing:Timing;safe:EditionSettings['subtitleSafe']}){
  const frame=useCurrentFrame(),{width,height}=useVideoConfig(),sourceFrame=Math.max(0,timing.sourceFrom+frame*timing.sourceDuration/timing.duration-scene.from);
  const groups:any[][]=[];let current:any[]=[];
  for(const word of scene.words??[]){current.push(word);if(/[。！？!?]$/.test(word.text)||current.map(w=>w.text).join('').length>=28){groups.push(current);current=[];}}
  if(current.length)groups.push(current);
  const group=groups.find(words=>sourceFrame>=words[0].start&&sourceFrame<words.at(-1)!.end);
  if(!group)return null;
  return <div data-edition-subtitles style={{position:'absolute',left:width*safe.left,right:width*safe.right,bottom:height*safe.bottom,top:height*safe.top,display:'flex',alignItems:'flex-end',justifyContent:'center',pointerEvents:'none'}}><span style={{maxWidth:'100%',padding:'12px 22px',borderRadius:12,background:'rgba(0,0,0,.75)',color:'#fff',fontSize:Math.max(30,Math.min(width*.045,height*.055)),lineHeight:1.35,textAlign:'center',fontFamily:'PingFang SC, system-ui, sans-serif',overflowWrap:'anywhere',whiteSpace:'pre-wrap'}}>{group.map(w=>w.text).join('')}</span></div>;
}
/** Edition owns its canvas and subtitles. Source scene inputs and identities stay untouched. */
export function EditionProgram(props:any&{edition:EditionRuntime;sceneRenderers:React.ComponentType<any>[];componentRenderers:React.ComponentType<any>[]}){
  const{edition}=props;
  return <AbsoluteFill style={{background:'#111a19'}}>{edition.timing.map((timing:Timing)=>{
    const index=props.scenePrograms.findIndex((s:any)=>s.id===timing.sceneId),scene=props.scenePrograms[index];if(!scene)return null;
    const config=edition.settings.scenes.find((s:EditionSettings['scenes'][number])=>s.sceneId===scene.id)!;
    const layers=(props.componentLayers??[]).map((layer:any,i:number)=>({...layer,renderer:props.componentRenderers[i]})).filter((layer:any)=>layer.sceneId?layer.sceneId===scene.id:layer.from>=scene.from&&layer.from<scene.from+scene.duration);
    return <Sequence key={scene.id} from={timing.from} durationInFrames={timing.duration}><EditionScene scene={scene} renderer={props.sceneRenderers[index]} config={config} timing={timing} presentation={edition.settings.presentation} componentLayers={layers}/><EditionSubtitle scene={scene} timing={timing} safe={edition.settings.subtitleSafe}/></Sequence>;
  })}{props.pendingMaterials&&<div style={{position:'absolute',right:24,top:24,padding:12,color:'#fff',background:'#242b29'}}>派生审阅草稿 · 素材待补</div>}</AbsoluteFill>;
}
