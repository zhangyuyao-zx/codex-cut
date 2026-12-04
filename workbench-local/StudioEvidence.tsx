import React,{useRef,useState} from 'react';
import type {Box,Evidence} from './evidence-capture';
export type StudioCall=(route:string,input:Record<string,unknown>)=>Promise<any>;
export type StudioUpload=(file:File)=>Promise<string>;
export function StudioEvidence({scene,words,evidence,call,upload,disabled}:{scene:any;words:any[];evidence:Evidence[];call:StudioCall;upload:StudioUpload;disabled:boolean}){
  const [url,setUrl]=useState(''),[quote,setQuote]=useState(''),[supports,setSupports]=useState(''),[image,setImage]=useState<File|null>(null);
  const [active,setActive]=useState(''),[hit,setHit]=useState<number|null>(null),[box,setBox]=useState<Box|null>(null),[anchor,setAnchor]=useState('');
  const start=useRef<{x:number;y:number}|null>(null);
  const doc=evidence.find(e=>e.id===(active||scene?.program?.parameters?.evidenceId));
  const reset=(id:string)=>{setActive(id);setHit(null);setBox(null);};
  const position=(event:React.PointerEvent<HTMLDivElement>)=>{const r=event.currentTarget.getBoundingClientRect();return {x:Math.min(1,Math.max(0,(event.clientX-r.left)/r.width)),y:Math.min(1,Math.max(0,(event.clientY-r.top)/r.height))};};
  const selections=box?[box]:hit!==null?doc?.matches[hit]?.rects??[]:[];
  return <section className="studio-group"><h3>原文与证据图</h3>
    <label>网页链接<input value={url} placeholder="https://…" onChange={e=>setUrl(e.target.value)}/></label>
    <label>或选原始截图<input type="file" accept="image/png,image/jpeg,image/webp" onChange={e=>setImage(e.target.files?.[0]??null)}/></label>
    <label>目标原句<input value={quote} onChange={e=>setQuote(e.target.value)}/></label>
    <label>这份资料能说明什么<input value={supports} onChange={e=>setSupports(e.target.value)}/></label>
    <button disabled={disabled||(!image&&!url)||!supports.trim()} onClick={async()=>{try{const source=await call('evidence-capture',{...(url?{url}:{}),...(image?{imagePath:await upload(image),title:image.name}:{}),quote,supports});reset(source.id);if(source.matches.length===1)setHit(0);}catch{}}}>生成原文快照</button>
    {evidence.length>0&&<label>已有快照<select value={doc?.id??''} onChange={e=>reset(e.target.value)}><option value="">选择出处</option>{evidence.map(e=><option key={e.id} value={e.id}>{e.title||e.source}</option>)}</select></label>}
    {doc&&<><a href={doc.url} target="_blank" rel="noreferrer">打开采用时的完整截图</a><p>{doc.supports} · {doc.source}</p>
      {doc.matches.map((m,i)=><label className="studio-choice" key={i}><input type="radio" name="source-match" checked={hit===i&&!box} onChange={()=>{setHit(i);setBox(null);}}/>{m.context}</label>)}
      <small>在原图上拖动可手动框选。</small>
      <div className="evidence-sheet" onPointerDown={e=>{if(e.button!==0)return;start.current=position(e);e.currentTarget.setPointerCapture(e.pointerId);setBox(null);}} onPointerMove={e=>{if(!start.current)return;const end=position(e),a=start.current;setBox({x:Math.min(a.x,end.x),y:Math.min(a.y,end.y),w:Math.abs(a.x-end.x),h:Math.abs(a.y-end.y)});}} onPointerUp={()=>{start.current=null;}} onPointerCancel={()=>{start.current=null;}}>
        <img src={doc.url} alt={doc.title} draggable={false}/>{selections.map((r,i)=><i key={i} style={{left:r.x*100+'%',top:r.y*100+'%',width:r.w*100+'%',height:r.h*100+'%'}}/>)}
      </div>
      {words.length>0&&<label>读到哪个词时高亮<select value={anchor||words[0].sourceId} onChange={e=>setAnchor(e.target.value)}>{words.map(w=><option key={w.sourceId} value={w.sourceId}>{(w.startMs/1000).toFixed(2)}s · {w.text}</option>)}</select></label>}
      <button disabled={disabled||!scene||!selections.length||!words.length} onClick={()=>void call('evidence-apply',{sceneId:scene.id,evidenceId:doc.id,sha256:doc.sha256,wordId:anchor||words[0]?.sourceId,...(box?{rects:[box]}:{match:hit})}).catch(()=>{})}>用于当前镜头</button>
    </>}
  </section>;
}
