import React,{useCallback,useEffect,useRef,useState} from 'react';
import {StudioEvidence,type StudioUpload} from './StudioEvidence';
import {StudioStoryboard,PhrasePlayer} from './StudioStoryboard';
import {StudioMixer,StudioDeliveries} from './StudioDelivery';
import {StudioObjectLayout} from './StudioObjectLayout';
import './studio-workspace.css';
type Api=(path:string,input?:any)=>Promise<any>;
type Tab='scene'|'board'|'sound'|'delivery'|'editions';
const tabs:{key:Tab;label:string}[]=[{key:'scene',label:'逐句与镜头'},{key:'board',label:'全片分镜'},{key:'sound',label:'分轨混音'},{key:'delivery',label:'交付验收'},{key:'editions',label:'派生版本'}];
export function StudioWorkspace({api,token,data,selected,disabled,onRefresh,editions}:{api:Api;token:string;data:any;selected:string;disabled:boolean;onRefresh:()=>Promise<any>;editions?:React.ReactNode}){
  const dialog=useRef<HTMLDialogElement>(null),sequence=useRef(0),[open,setOpen]=useState(false),[tab,setTab]=useState<Tab>('scene'),[id,setId]=useState(''),[detail,setDetail]=useState<any>(),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState(''),[query,setQuery]=useState('');
  const selectedId=id||selected||data.plan.scenes[0]?.id||'',scene=data.plan.scenes.find((s:any)=>s.id===selectedId);
  const scope=data.resolved.scenes.find((s:any)=>s.id===selectedId);
  const words=data.resolved.words.filter((w:any)=>scope&&w.startMs>=scope.startMs&&w.startMs<scope.endMs);
  const load=useCallback(async()=>{
    const n=++sequence.current;
    const result=await api('production/studio?sceneId='+encodeURIComponent(selectedId)+(query?'&query='+encodeURIComponent(query):''));
    if(n===sequence.current)setDetail(result);
  },[selectedId,query]);
  useEffect(()=>{if(!open)return;void load().catch(e=>setError(e.message));return()=>{sequence.current++;};},[open,load,data.plan.revision,data.cut.revision, data.sample?.id,data.sample?.status,data.job?.status]);
  useEffect(()=>{if(open&&!dialog.current?.open)dialog.current?.showModal();},[open]);
  const call=async(route:string,input:Record<string,unknown>)=>{
    setBusy(true);setError('');setMessage('');
    try{const result=await api('production/studio/'+route,{...input,expectedRevision:detail?.revision??data.plan.revision});
      await onRefresh();await load();setMessage('已保存到当前工程');return result;
    }catch(e){setError((e as Error).message);throw e;}finally{setBusy(false);}
  };
  const upload:StudioUpload=async(file)=>{try{const res=await fetch('/api/production/studio/upload?name='+encodeURIComponent(file.name),{method:'POST',headers:{'X-Workbench-Token':token,'Content-Type':'application/octet-stream'},body:file});
    const result=await res.json();if(!res.ok)throw Error(result.error||'上传失败');return result.path;
  }catch(e){setError((e as Error).message);throw e;}};
  const locked=busy||disabled, launch=(t:Tab)=>{setTab(t);setId(selected);setQuery('');setOpen(true);};
  return <><div className="studio-launch"><button onClick={()=>launch('scene')}>镜头制作台</button><button onClick={()=>launch('board')}>审全片分镜</button></div>
    {open&&<dialog ref={dialog} className="cut-studio" aria-label="镜头制作台" onClose={()=>{setOpen(false);setDetail(undefined);setError('');setMessage('');}}>
      <header><h2>镜头制作台</h2><button aria-label="关闭制作台" onClick={()=>dialog.current?.close()}>关闭</button></header>
      <nav>{tabs.map(t=><button key={t.key} style={tab===t.key?{backgroundColor:'#315a48',color:'white'}:undefined} aria-current={tab===t.key?'page':undefined} onClick={()=>setTab(t.key)}>{t.label}</button>)}</nav>
      {error&&<p role="alert" className="studio-error">{error}</p>}{busy&&<p role="status">正在处理…</p>}{message&&!busy&&<small role="status">{message}</small>}
      {!detail?<p>正在读取镜头…</p>:<>
        {tab==='scene'&&<><div className="studio-topline"><label>当前镜头<select value={selectedId} onChange={e=>{setId(e.target.value);setQuery('');}}>{data.plan.scenes.map((s:any,i:number)=><option value={s.id} key={s.id}>{i+1}. {s.title}</option>)}</select></label>
          {!scene&&<button disabled={locked||!data.resolved.words.length} onClick={()=>void call('shots',{}).catch(()=>{})}>从口播建立可编辑分镜</button>}</div>
          {scene&&<div className="studio-columns"><div className="studio-group"><h3>逐句听看</h3>{detail.phrases.map((p:any)=><article className="studio-phrase" key={p.id}><strong>{p.text}</strong><small>{(p.startMs/1000).toFixed(2)}–{(p.endMs/1000).toFixed(2)} 秒{p.estimated?' · 临时词时间':''}</small>
            <p>{(p.actions.length?p.actions.map((a:any)=>[a.objectId,a.action,a.after].filter(Boolean).join(' · ')):p.beats.map((b:any)=>b.label)).join(' / ')||'当前句尚未标出动作'}</p>
            {p.missing.length?<small>待生成当前带声样片 · {p.missing.join('、')}</small>:<PhrasePlayer key={p.id+p.clips.map((x:any)=>x.url).join('')} clips={p.clips}/>}
            {p.anchors?.map((a:any)=><div key={a.id}><small>{(a.timeMs/1000).toFixed(2)} 秒 · {a.text} · {[...a.actions.map((e:any)=>[e.objectId,e.action,e.after].filter(Boolean).join(' → ')),...a.beats.map((b:any)=>b.label)].join(' / ')}</small>{!a.missing.length&&<PhrasePlayer clips={a.clips} label={'看“'+a.text+'”的动作'}/>}</div>)}
            {p.transitions?.map((v:any)=><div key={v.label}>{v.missing.length?<small>{v.label} · 待生成 {v.missing.join('、')}</small>:<PhrasePlayer clips={v.clips} label={v.label}/>}</div>)}
          </article>)}
          <h3>按这句话找参考</h3><label>口播或表达任务<input value={query} placeholder={scene.intent} onChange={e=>setQuery(e.target.value)}/></label>
          {detail.suggestions.map((s:any)=><article key={s.id}><strong>{s.label}</strong><p>{s.reason}</p>{s.avoid&&<small>{s.avoid}</small>}<video controls playsInline preload="none" src={s.url+'#t='+s.from+','+s.to}/><small>{s.scope}</small>{s.adaptation?.replace?.length>0&&<small>本期需替换 · {s.adaptation.replace.join('、')}</small>}{s.adaptation?.eventSequence?.length>0&&<details><summary>参考里的动作顺序</summary><ol>{s.adaptation.eventSequence.map((event:string)=><li key={event}>{event}</li>)}</ol></details>}
            <button disabled={locked} onClick={()=>void call('scene',{sceneId:scene.id,referenceId:s.id,query:query||scene.intent}).catch(()=>{})}>按此做法起稿</button></article>)}
          {!detail.suggestions.length&&<small>当前没有匹配的已确认片段，可直接为本句设计。</small>}
          {scene.program?.moduleId!=='editable-explainer'&&<button disabled={locked} onClick={()=>void call('scene',{sceneId:scene.id}).catch(()=>{})}>采用可编辑讲解镜头</button>}
          <StudioObjectLayout key={scene.id+(detail.layout?.id??'')} scene={scene} layout={detail.layout} words={words} materials={data.plan.requests.filter((r:any)=>r.sceneId===scene.id)} call={call} disabled={locked}/>
          </div><StudioEvidence key={scene.id} scene={scene} words={words} evidence={detail.evidence} call={call} upload={upload} disabled={locked}/></div>}
        </>}
        {tab==='board'&&<StudioStoryboard plan={data.plan} stills={detail.stills} reviews={data.segmentReviews} call={call} upload={upload} disabled={locked}/>}
        {tab==='sound'&&<StudioMixer mixes={detail.mixes} call={call} upload={upload} disabled={locked}/>}
        {tab==='delivery'&&<StudioDeliveries rows={detail.deliveries} call={call} upload={upload} disabled={locked}/>}
        {tab==='editions'&&editions}
      </>}
    </dialog>}
  </>;
}
