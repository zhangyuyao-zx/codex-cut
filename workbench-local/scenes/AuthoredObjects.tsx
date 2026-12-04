import React from 'react';
import {AbsoluteFill,Img,OffthreadVideo,interpolate,staticFile,useCurrentFrame,useVideoConfig} from 'remotion';
import {EditableCanvasObject} from '../EditableCanvasObject';
import type {SceneModuleInput} from '../SceneModuleSurface';
type Geometry={id:string;kind:string;x:number;y:number;w:number;h:number;fontSize:number};
export function AuthoredObjects({parameters:p,materials,words,beats}:SceneModuleInput){
  const frame=useCurrentFrame(),{width,height}=useVideoConfig();
  let rows:Geometry[]=[];try{const parsed=JSON.parse(String(p.geometry));if(Array.isArray(parsed))rows=parsed;}catch{}
  return <AbsoluteFill style={{color:String(p.ink),background:String(p.paper),fontFamily:'system-ui, sans-serif',overflow:'hidden'}}>{rows.map(o=>{
    const value=String(p['value_'+o.id]??''),cue=p['cue_'+o.id],start=beats.find(b=>b.wordId===cue)?.frame??words.find(w=>w.id===cue)?.start;
    const t=start===undefined?1:interpolate(frame,[start,start+9],[0,1],{extrapolateLeft:'clamp',extrapolateRight:'clamp'});
    const file=materials.find(m=>m.id===value),src=file?(file.src.startsWith('/')?file.src:staticFile(file.src)):'';
    return <EditableCanvasObject key={o.id} id={o.id} style={{position:'absolute',left:o.x*width,top:o.y*height,width:o.w*width,height:o.h*height}}>
      <div style={{width:'100%',height:'100%',opacity:t,transform:'translateY('+(1-t)*14+'px)',whiteSpace:'pre-wrap',fontSize:o.fontSize*Math.min(width/1920,height/1080),fontWeight:650,overflow:'hidden'}}>
        {o.kind==='image'&&src?<Img src={src} style={{width:'100%',height:'100%',objectFit:'contain'}}/>:o.kind==='video'&&src?<OffthreadVideo muted src={src} style={{width:'100%',height:'100%',objectFit:'contain'}}/>:o.kind==='shape'?<div style={{height:'100%',background:String(p.ink),borderRadius:6}}/>:o.kind==='text'?value:null}
      </div>
    </EditableCanvasObject>;
  })}</AbsoluteFill>;
}
