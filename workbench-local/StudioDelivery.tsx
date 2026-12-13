import {ReviewVideo} from './ReviewVideo';
import React,{useRef,useState} from 'react';
import type {StudioCall,StudioUpload} from './StudioEvidence';
import type {Mix} from './studio-mixer';
const names={voice:'人声',music:'配乐',sfx:'动作音效'};
const roles=Object.keys(names) as (keyof typeof names)[];
type Draft={file?:File;stemId?:string;gainDb:number;offsetMs:number;muted:boolean;name?:string};
const empty=():Record<string,Draft>=>Object.fromEntries(roles.map(r=>[r,{gainDb:0,offsetMs:0,muted:false}]));
export function StudioMixer({mixes,call,upload,disabled}:{mixes:(Mix&{picture?:any})[];call:StudioCall;upload:StudioUpload;disabled:boolean}){
  const [draft,setDraft]=useState(empty),[name,setName]=useState('混音 1'),[a,setA]=useState(''),[b,setB]=useState(''),[active,setActive]=useState(''),[seek,setSeek]=useState(0),[baseMixId,setBaseMixId]=useState('');
  const audio=useRef<HTMLAudioElement>(null),soloAudio=useRef<Record<string,HTMLAudioElement|null>>({});
  const recorded=mixes.find(m=>m.id===active);
  const set=(role:string,value:Partial<Draft>)=>setDraft(d=>({...d,[role]:{...d[role],...value}}));
  const jump=(seconds:number,id=active)=>{setSeek(seconds);setActive(id);if(id===active&&audio.current){audio.current.currentTime=Math.min(seconds,audio.current.duration||seconds);void audio.current.play().catch(()=>{});}for(const item of Object.values(soloAudio.current))if(item){item.pause();item.currentTime=Math.min(seconds,item.duration||seconds);}};
  const compare=(id:string)=>{audio.current?.pause();jump(seek,id);};
  return <section className="studio-group"><h3>分轨混音</h3><label>版本名称<input value={name} onChange={e=>setName(e.target.value)}/></label>
    <label>比较基准<select value={baseMixId} disabled={disabled} onChange={e=>{setBaseMixId(e.target.value);setA(e.target.value);}}><option value="">首次混音，不设基准</option>{mixes.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}</select></label>
    {roles.map(r=><fieldset key={r}><legend>{names[r]}</legend><label>选择音频<input type="file" accept="audio/*,video/*" onChange={e=>set(r,{file:e.target.files?.[0],stemId:undefined,name:e.target.files?.[0]?.name})}/></label>
      <small>{draft[r].name??(r==='voice'?'使用当前粗剪原声':'未选用')}</small><div className="studio-actions"><label>增益 dB<input type="number" min="-75" max="18" step=".5" value={draft[r].gainDb} onChange={e=>set(r,{gainDb:Number(e.target.value)})}/></label><label>起始毫秒<input type="number" min="0" value={draft[r].offsetMs} onChange={e=>set(r,{offsetMs:Number(e.target.value)})}/></label><label className="studio-choice"><input type="checkbox" checked={draft[r].muted} onChange={e=>set(r,{muted:e.target.checked})}/>静音</label></div>
    </fieldset>)}
    <button disabled={disabled||!name.trim()} onClick={async()=>{try{const tracks=[];for(const r of roles){const d=draft[r];if(r!=='voice'&&!d.file&&!d.stemId)continue;tracks.push({role:r,gainDb:d.gainDb,offsetMs:d.offsetMs,muted:d.muted,...(d.file?{path:await upload(d.file)}:d.stemId?{stemId:d.stemId}:{})});}const mix=await call('mix',{name,tracks,...(baseMixId?{baseMixId}:{})});setActive(mix.id);setSeek(0);setA(baseMixId||a||mix.id);setB(mix.id);setBaseMixId(mix.id);setDraft(Object.assign(empty(),Object.fromEntries(mix.stems.map((s:any)=>[s.role,{stemId:s.id,gainDb:s.gainDb,offsetMs:s.offsetMs,muted:s.muted,name:s.name}]))));}catch{}}}>生成试听版本</button>
    {mixes.length>0&&<><label>对比起点（秒）<input type="number" min="0" step=".01" value={seek} onChange={event=>setSeek(Number(event.target.value))}/></label><div className="studio-actions">{(['A','B'] as const).map((label,i)=><label key={label}>试听 {label}<select value={(i?b:a)||''} onChange={e=>i?setB(e.target.value):setA(e.target.value)}><option value="">选择混音</option>{mixes.map(m=><option value={m.id} key={m.id}>{m.name}</option>)}</select><button disabled={!(i?b:a)} onClick={()=>compare(i?b:a)}>从同一时间听 {label}</button></label>)}</div>
      {recorded&&<><strong>{recorded.name}</strong><audio ref={audio} key={recorded.id} controls src={recorded.url} onSeeked={event=>setSeek(event.currentTarget.currentTime)} onPlay={()=>{for(const item of Object.values(soloAudio.current))item?.pause();}} onLoadedMetadata={e=>{e.currentTarget.currentTime=Math.min(seek,e.currentTarget.duration);void e.currentTarget.play().catch(()=>{});}}/>
        {recorded.comparison&&<div><p>对比上一版：{mixes.find(m=>m.id===recorded.comparison!.baseMixId)?.name??recorded.comparison.baseMixId} · 变更轨：{recorded.comparison.changedRoles.map(r=>names[r]).join('、')||'实际声音一致'}</p>{recorded.comparison.ranges.length?recorded.comparison.ranges.map((range,i)=><div className="studio-actions" key={i}><span>待听 {(range.startMs/1000).toFixed(2)}—{(range.endMs/1000).toFixed(2)}s · {range.roles.map(r=>names[r]).join('、')}</span><button onClick={()=>{setA(recorded.comparison!.baseMixId);setB(recorded.id);jump(range.startMs/1000,recorded.comparison!.baseMixId);}}>此位置听上一版 A</button><button onClick={()=>{setA(recorded.comparison!.baseMixId);setB(recorded.id);jump(range.startMs/1000,recorded.id);}}>此位置听本版 B</button></div>):<p className="hint">处理后的声音没有发生变化，无新增待听范围。</p>}</div>}
        {recorded.stems.map(s=><div key={s.id}><label>单听{names[s.role]} · {s.gainDb} dB · {s.muted?'静音':s.offsetMs+'ms起'}{s.solo?<audio ref={element=>{soloAudio.current[s.role]=element;}} key={recorded.id+'-'+s.role} controls src={s.solo.url} onPlay={e=>{audio.current?.pause();for(const item of Object.values(soloAudio.current))if(item&&item!==e.currentTarget)item.pause();}}/>:<p className="hint">此旧版未保存处理后单轨。用这些分轨继续调并生成新版，即可单听实际增益、静音、延迟与裁尾后的声音。</p>}</label>{s.solo&&<button onClick={()=>{const item=soloAudio.current[s.role];if(item){item.currentTime=Math.min(seek,item.duration||seek);void item.play().catch(()=>{});}}}>从对比起点单听{names[s.role]}</button>}<small><a href={s.url} target="_blank" rel="noreferrer">原始分轨 · {s.name}</a> · SHA {s.sha256.slice(0,14)}</small></div>)}
        <div className="studio-actions"><button disabled={disabled} onClick={()=>{setDraft(Object.assign(empty(),Object.fromEntries(recorded.stems.map(s=>[s.role,{stemId:s.id,gainDb:s.gainDb,offsetMs:s.offsetMs,muted:s.muted,name:s.name}]))));setName(recorded.name+' 修订');setBaseMixId(recorded.id);setA(recorded.id);}}>用这些分轨继续调</button>
        <button disabled={disabled} onClick={()=>void call('mix-picture',{id:recorded.id,sha256:recorded.sha256}).catch(()=>{})}>与当前成片画面合听</button><button disabled={disabled} onClick={()=>void call('mix-bind',{id:recorded.id,sha256:recorded.sha256}).catch(()=>{})}>采用此版母带</button></div>
        {recorded.picture&&<ReviewVideo controls src={recorded.picture.url}/>}</>}
    </>}
  </section>;
}
export function StudioDeliveries({rows,call,upload,disabled}:{rows:any[];call:StudioCall;upload:StudioUpload;disabled:boolean}){
  const [file,setFile]=useState<File|null>(null),[version,setVersion]=useState('v1'),[kind,setKind]=useState('film'),[active,setActive]=useState(''),[basis,setBasis]=useState(''),[event,setEvent]=useState('accepted');
  const record=rows.find(r=>r.id===active);
  const labels:Record<string,string>={accepted:'用户已验收', 'author-partial':'作者已检查部分内容','author-complete':'作者已完成完整审阅',published:'已发布'};
  return <section className="studio-group"><h3>交付文件与验收</h3><label>类型<select value={kind} onChange={e=>setKind(e.target.value)}><option value="film">成片</option><option value="cover">封面</option><option value="copy">文案</option></select></label>
    <label>版本<input value={version} onChange={e=>setVersion(e.target.value)}/></label><label>实际文件<input type="file" onChange={e=>setFile(e.target.files?.[0]??null)}/></label>
    <button disabled={disabled||!file||!version.trim()} onClick={async()=>{if(file)try{const r=await call('delivery',{path:await upload(file),displayName:file.name,kind,version});setActive(r.id);}catch{}}}>登记这份交付文件</button>
    <label>工程中的交付物<select value={active} onChange={e=>setActive(e.target.value)}><option value="">选择文件</option>{rows.map(r=><option key={r.id} value={r.id}>{r.version} · {r.name}</option>)}</select></label>
    {record&&<><a href={record.url} target="_blank" rel="noreferrer">{record.name} · {record.sha256.slice(0,14)}</a>
      <p>{record.events.some((e:any)=>e.status==='accepted')?'用户已验收此文件':'等待用户验收'} · {record.events.some((e:any)=>e.status==='author-complete')?'作者已完整审阅':'作者完整审阅待完成'} · {record.events.some((e:any)=>e.status==='published')?'已发布':'未登记发布'}</p>
      {record.events.map((e:any,i:number)=><small key={i}>{labels[e.status]} · {e.basis} · {e.at}</small>)}
      <label>记录事项<select value={event} onChange={e=>setEvent(e.target.value)}>{Object.entries(labels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
      <label>原话或实际检查范围<input value={basis} onChange={e=>setBasis(e.target.value)}/></label><button disabled={disabled||!basis.trim()} onClick={async()=>{try{await call('delivery-event',{id:record.id,sha256:record.sha256,status:event,basis});setBasis('');}catch{}}}>记到此文件</button>
    </>}
  </section>;
}
