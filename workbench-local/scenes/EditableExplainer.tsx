import React from 'react';
import {AbsoluteFill,Img,OffthreadVideo,interpolate,staticFile,useCurrentFrame,useVideoConfig} from 'remotion';
import {EditableCanvasObject as ObjectLayer} from '../EditableCanvasObject';
import type {SceneModuleInput} from '../SceneModuleSurface';
type Rect={x:number;y:number;w:number;h:number};
const src=(s:string)=>s.startsWith('/')?s:staticFile(s);
const clamp={extrapolateLeft:'clamp',extrapolateRight:'clamp'} as const;
export function EditableExplainer({parameters:p,materials,beats,from,title,mediaSrc}:SceneModuleInput){
  const frame=useCurrentFrame(),{width,height}=useVideoConfig(),portrait=height>width;
  const mark=beats.find(b=>/高亮|证据|highlight/i.test(b.label))?.frame??beats[0]?.frame??0;
  const zoom=interpolate(frame,[Math.max(0,mark-12),Math.max(1,mark+8)],[0,1],clamp);
  const change=interpolate(frame,[beats[1]?.frame??mark,(beats[1]?.frame??mark)+9],[0,1],clamp);
  const inset=width*.065,bodyTop=height*(portrait?.24:.255),bodyW=width-2*inset,bodyH=height*(portrait?.53:.52);
  const media=materials.find(m=>m.id===p.mediaId)??materials[0],ink='#1e2826',accent=String(p.accent||'#ffba74');
  const headline=String(p.headline||title),subject=String(p.subject||''),detail=String(p.detail||'');
  let boxes:Rect[]=[];
  try{const parsed=JSON.parse(String(p.highlightRects||'[]'));if(Array.isArray(parsed))boxes=parsed.filter(b=>b.w>0&&b.h>0&&Number.isFinite(b.x)&&Number.isFinite(b.y));}catch{}
  const aspect=Number(p.imageWidth||16)/Number(p.imageHeight||9);
  const pictureW=Math.min(bodyW,bodyH*aspect),pictureH=pictureW/aspect;
  const left=boxes.length?Math.min(...boxes.map(b=>b.x)):0,top=boxes.length?Math.min(...boxes.map(b=>b.y)):0;
  const right=boxes.length?Math.max(...boxes.map(b=>b.x+b.w)):1,bottom=boxes.length?Math.max(...boxes.map(b=>b.y+b.h)):1;
  const scale=boxes.length?1+(Math.max(1,Math.min(8,bodyW*.82/(pictureW*(right-left)),bodyH*.63/(pictureH*(bottom-top))))-1)*zoom:1;
  const pos=(x:number,y:number,w:number,h?:number):React.CSSProperties=>({position:'absolute',left:x,top:y,width:w,height:h});
  const camera=(at:number,span:number,view:number,focus:number)=>{const base=(view-span)/2,desired=view/2-focus*span*scale;return base+(Math.min(Math.max(0,view-span*scale),Math.max(Math.min(0,view-span*scale),desired))-base)*at;};
  const textSize=portrait?width*.068:height*.095;
  return <AbsoluteFill style={{background:'#f4f1e8',color:ink,fontFamily:'PingFang SC, system-ui, sans-serif',overflow:'hidden'}}>
    <ObjectLayer id="headline" style={pos(inset,height*.076,bodyW)}><div style={{fontSize:textSize,fontWeight:750,lineHeight:1.15,whiteSpace:'pre-line'}}>{headline}</div></ObjectLayer>
    {p.presenter===true&&<ObjectLayer id="presenter" style={pos(width*.68,bodyTop,width*.25,bodyH)}><OffthreadVideo muted trimBefore={from} src={src(mediaSrc)} style={{width:'100%',height:'100%',objectFit:'cover'}}/></ObjectLayer>}
    {media&&<ObjectLayer id="evidence" style={{...pos(inset,bodyTop,bodyW,bodyH),background:'#d8d7ce',overflow:'hidden',borderRadius:12}}>
      <div style={{position:'absolute',width:pictureW,height:pictureH,left:camera(zoom,pictureW,bodyW,(left+right)/2),top:camera(zoom,pictureH,bodyH,(top+bottom)/2),transformOrigin:'top left',transform:'scale('+scale+')'}}>
        {media.kind==='image'?<Img src={src(media.src)} style={{width:'100%',height:'100%'}}/>:<OffthreadVideo muted src={src(media.src)} style={{width:'100%',height:'100%',objectFit:'contain'}}/>}
        {boxes.length>0&&<ObjectLayer id="highlight" parentId="evidence" style={{position:'absolute',inset:0}}>{boxes.map((r,i)=><div key={i} style={{position:'absolute',left:r.x*100+'%',top:r.y*100+'%',width:r.w*100+'%',height:r.h*100+'%',background:accent,mixBlendMode:'multiply',opacity:frame<mark?0:.64,transformOrigin:'left',transform:'scaleX('+interpolate(frame,[mark,mark+7],[0,1],clamp)+')'}}/>)}</ObjectLayer>}
      </div>
    </ObjectLayer>}
    {!media&&<ObjectLayer id="subject" style={pos(inset,bodyTop,p.presenter===true?bodyW*.64:bodyW,bodyH)}>
      <div style={{height:'100%',display:'flex',flexDirection:portrait?'column':'row',alignItems:'center',gap:inset*.55}}>
        <div style={{borderLeft:'9px solid '+accent,paddingLeft:inset*.38,flex:1,fontSize:textSize*.8,fontWeight:650,whiteSpace:'pre-line'}}>{subject}</div>
        {detail&&<ObjectLayer id="outcome" parentId="subject" style={{flex:1,borderTop:'2px solid #87918c',paddingTop:16,fontSize:textSize*.67,opacity:p.mode==='compare'?1:change,transform:'translateY('+(p.mode==='compare'?0:18*(1-change))+'px)',whiteSpace:'pre-line'}}>{detail}</ObjectLayer>}
      </div>
    </ObjectLayer>}
    {p.sourceLabel&&<ObjectLayer id="source" style={pos(inset,height*.8,bodyW)}><div style={{fontSize:Math.max(19,width*.016),color:'#55625c'}}>{String(p.sourceLabel)}</div></ObjectLayer>}
    {p.caption&&<ObjectLayer id="caption" style={{...pos(inset,height*.885,bodyW),textAlign:'center'}}><span style={{fontSize:Math.max(30,width*.022),lineHeight:1.4}}>{String(p.caption)}</span></ObjectLayer>}
  </AbsoluteFill>;
}
