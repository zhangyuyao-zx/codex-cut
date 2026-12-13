import {ReviewVideo} from './ReviewVideo';
import React,{useEffect,useRef,useState} from 'react';
import type {StudioCall,StudioUpload} from './StudioEvidence';
import type {ClipPart} from './studio-direction';
export function PhrasePlayer({clips,label='原速听看'}:{clips:ClipPart[];label?:string}){
  const [notice,setNotice]=useState(''),[part,setPart]=useState(-1),video=useRef<HTMLVideoElement>(null),clip=clips[part],advanced=useRef(false);
  useEffect(()=>{const v=video.current;if(!v||!clip)return;advanced.current=false;
    const next=()=>{if(advanced.current)return;advanced.current=true;v.pause();setPart(p=>p+1<clips.length?p+1:-1);};
    const tick=()=>{if(!v.paused&&v.currentTime>=clip.end-.014)next();};
    let raf:number;const watch=()=>{tick();raf=requestAnimationFrame(watch);};raf=requestAnimationFrame(watch);
    v.addEventListener('ended',next);return()=>{cancelAnimationFrame(raf);v.removeEventListener('ended',next);};
  },[part,clip,clips.length]);
  return <div>{clip?<><ReviewVideo key={part} ref={video} controls playsInline src={clip.url} onLoadedMetadata={e=>{const v=e.currentTarget;v.playbackRate=1;v.currentTime=clip.start;setNotice('');void v.play().catch(err=>{if(err.name==='NotAllowedError')setNotice('浏览器暂停了自动播放，请点击画面中的播放按钮。');});}}/><button onClick={()=>{video.current?.pause();setPart(-1);}}>停止</button>{notice&&<p role="status">{notice}</p>}</>:<button disabled={!clips.length} onClick={()=>setPart(0)}>{label}</button>}</div>;
}
export function StudioStoryboard({plan,stills,reviews,call,upload,disabled}:{plan:any;stills:any[];reviews:any[];call:StudioCall;upload:StudioUpload;disabled:boolean}){
  const [decisions,setDecisions]=useState<Record<string,{decision:'approve'|'revise';sha256:string;visualKey:string;note?:string}>>({}),[basis,setBasis]=useState('');
  const [view,setView]=useState<Record<string,string>>({});
  const current=stills.filter(s=>s.frame&&['pending','approved','revise'].includes(s.status));
  const set=(s:any,decision:'approve'|'revise',note?:string)=>setDecisions(prev=>({...prev,[s.sceneId]:{decision,sha256:s.frame.sha256,visualKey:s.frame.visualKey,note}}));
  const selected=Object.entries(decisions).filter(([id,d])=>current.some(s=>s.sceneId===id&&s.frame.sha256===d.sha256&&s.frame.visualKey===d.visualKey));
  return <section className="studio-group"><div className="studio-actions"><button disabled={disabled||!current.length} onClick={()=>setDecisions(Object.fromEntries(current.map(s=>[s.sceneId,{decision:'approve',sha256:s.frame.sha256,visualKey:s.frame.visualKey}])))}>选中全部当前图片</button><button onClick={()=>setDecisions({})}>清除选择</button></div>
    <div className="studio-board">{plan.scenes.map((scene:any,i:number)=>{
      const s=stills.find(row=>row.sceneId===scene.id),sample=reviews.find(r=>r.sceneId===scene.id),renders=(sample?.history??[]).filter((r:any)=>r.status==='done'&&r.url),selectedView=view[scene.id]??'current';
      const historical=s?.history??[],shown=selectedView.startsWith('old-')?historical[Number(selectedView.slice(4))]:s?.frame,video=selectedView.startsWith('video-')?renders.find((r:any)=>r.id===selectedView.slice(6)):null;
      const chosen=selected.find(([id])=>id===scene.id)?.[1];
      return <article key={scene.id}><strong>{i+1}. {scene.title}</strong>
        <select aria-label={'版本 '+scene.title} value={selectedView} onChange={e=>setView({...view,[scene.id]:e.target.value})}><option value="current">当前静态图</option>{historical.map((f:any,j:number)=><option value={'old-'+j} key={j}>旧图 {j+1} · {f.createdAt?.slice(0,10)}</option>)}{renders.map((r:any)=><option value={'video-'+r.id} key={r.id}>{r.current?'当前':'历史'}带声样片 · {r.id.slice(-6)}</option>)}</select>
        {video?<ReviewVideo controls playsInline src={video.url}/>:shown?.url?<><a href={shown.url} target="_blank" rel="noreferrer"><img src={shown.url} alt={scene.title}/></a>{selectedView.startsWith('old-')&&s.frame?.url&&<img src={s.frame.url} alt="当前静态图对照"/>}<small>{shown.revisionRequest?.note??shown.approval?.basis}</small></>:<small>{shown?'本机缺少此版工程内图片，可重新登记原图':'待生成静态图'}</small>}
        <div className="studio-actions"><button disabled={disabled} onClick={()=>void call('still',{sceneId:scene.id}).catch(()=>{})}>从场景取静帧</button><label className="studio-file">登记图片<input disabled={disabled} type="file" accept="image/png,image/jpeg,image/webp" onChange={async e=>{const f=e.target.files?.[0];if(f)try{await call('still',{sceneId:scene.id,path:await upload(f),source:f.name});}catch{}}}/></label></div>
        {s?.frame&&<><small>{({approved:'此图已确认',revise:'已退回',pending:'待确认',stale:'设计已变化'} as Record<string,string>)[s.status]}</small>
          {current.includes(s)&&<div className="studio-actions"><button disabled={disabled} aria-pressed={chosen?.decision==='approve'} onClick={()=>set(s,'approve')}>通过</button><button disabled={disabled} aria-pressed={chosen?.decision==='revise'} onClick={()=>set(s,'revise')}>退回</button></div>}
          {chosen?.decision==='revise'&&<input aria-label={'修改意见 '+scene.title} value={chosen.note??''} placeholder="具体修改意见" onChange={e=>set(s,'revise',e.target.value)}/>}
        </>}
      </article>;
    })}</div>
    <label>本轮确认或反馈原话<input value={basis} onChange={e=>setBasis(e.target.value)}/></label>
    <button disabled={disabled||!selected.length||!basis.trim()} onClick={async()=>{try{await call('still-review',{basis,decisions:selected.map(([sceneId,d])=>({sceneId,...d,...(!d.note?{note:undefined}:{})}))});setDecisions({});setBasis('');}catch{}}}>记录 {selected.length} 张图片的决定</button>
  </section>;
}
