import React,{useEffect,useState} from 'react';
import type {RoughcutState} from './roughcut-service';
export function NativeInputPanel({state,pending,onUpload,onCreateScript,onDirtyChange}:{state:RoughcutState;pending:boolean;onUpload:(file:File,replace?:boolean)=>Promise<void>;onCreateScript:(text:string)=>Promise<void>;onDirtyChange?:(dirty:boolean)=>void}){
  const [entry,setEntry]=useState<'video'|'narration'|'script'>('video'),[text,setText]=useState('');
  useEffect(()=>{onDirtyChange?.(!!text.trim());return()=>onDirtyChange?.(false);},[text,onDirtyChange]);
  const input=state.input;
  const effectiveEntry=state.asset?(input?.mode==='narration'?'narration':'video'):entry;
  const upload=(replace=false)=><label className="upload">{replace?'替换正式录音':effectiveEntry==='narration'?'＋ 导入旁白音频':'＋ 导入真人视频'}<input type="file" disabled={pending} accept={replace||effectiveEntry==='narration'?'audio/*':'video/*'} onChange={event=>{const file=event.target.files?.[0];if(file)void onUpload(file,replace);event.target.value='';}}/></label>;
  return <section aria-label="开工素材入口">
    <h2>文稿与声音</h2>
    {!state.asset&&<><div role="group" aria-label="选择开工方式">{([['video','真人视频'],['narration','纯旁白'],['script','文稿']] as const).map(([value,label])=><button type="button" aria-pressed={entry===value} disabled={pending} key={value} onClick={()=>setEntry(value)}>{label}</button>)}</div>
      {entry==='script'?<><label className="field">文稿<textarea aria-label="开工文稿" rows={7} value={text} disabled={pending} onChange={e=>setText(e.target.value)} placeholder="按句写下讲述内容，即可开始分镜。"/></label><p className="hint">先按文稿估时。正式录音替换后，保留分镜与素材，并重新对齐声音和动作。</p><button disabled={pending||!text.trim()} onClick={()=>void onCreateScript(text).then(()=>{setText('');}).catch(()=>undefined)}>从文稿开工</button></>:upload()}
    </>}
    {state.asset&&<>
      <p className="hint">{input?.mode==='script'?'文稿开工':input?.mode==='narration'?'旁白音频':'真人视频'}</p>
      {input?.mode!=='script'&&upload()}
      {input&&input.mode!=='video'&&!state.timeline&&upload(true)}
      {input?.timing==='estimated'&&<p role="status" className="hint">估时：尚无真实录音。可制作分镜；正式输出前需替换录音并校准。</p>}
      {input?.timing==='needs-alignment'&&<p role="status" className="hint">待重对：{input.realignmentRequired?.reason}（{input.realignmentRequired?.wordIds.length??0} 个词点）。导入带时间的转写或启动本地转写进行校准。</p>}
      {!!input?.sentences.length&&<details><summary>{input.sentences.length} 句文稿 · {input.timing==='verified'?'已按录音对齐':input.timing==='estimated'?'估时':'待重对'}</summary>{input.sentences.map(sentence=><p key={sentence.id}>{sentence.text}</p>)}</details>}
    </>}
  </section>;
}
