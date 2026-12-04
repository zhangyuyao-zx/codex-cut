import React,{useState} from 'react';
import type {StudioCall} from './StudioEvidence';

type Kind='text'|'image'|'video'|'shape';
type Item={id:string;label:string;kind:Kind;value:string;mediaId?:string;wordId?:string;x:number;y:number;w:number;h:number;fontSize:number};
type Word={sourceId:string;text:string};
type Material={id:string;description:string;status:string};
const kinds:Record<Kind,string>={text:'文字',image:'图片',video:'视频',shape:'色块'};
const newItem=(n:number):Item=>({id:'item-'+crypto.randomUUID().slice(0,8),label:'物件 '+(n+1),kind:'text',value:'',x:.08,y:Math.min(.83,.12+n*.16),w:.72,h:.15,fontSize:64});

export function StudioObjectLayout({scene,layout,words,materials,call,disabled}:{scene:{id:string;title:string};layout?:{objects:Item[]}|null;words:Word[];materials:Material[];call:StudioCall;disabled:boolean}){
  const [rows,setRows]=useState<Item[]>(()=>layout?.objects??[{...newItem(0),id:'title',label:'标题',value:scene.title}]);
  const edit=(id:string,patch:Partial<Item>)=>setRows(list=>list.map(o=>o.id===id?{...o,...patch}:o));
  return <details className="studio-group"><summary>自定义本镜物件</summary>
    <p>为本镜选择要单独移动、换内容或绑定口播词的物件。采用后可在画布上调整和锁定。</p>
    {rows.map(o=><fieldset key={o.id}><legend>{o.label}</legend>
      <div className="studio-actions"><label>名称<input value={o.label} onChange={e=>edit(o.id,{label:e.target.value})}/></label>
        <label>类型<select value={o.kind} onChange={e=>edit(o.id,{kind:e.target.value as Kind})}>{Object.entries(kinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label></div>
      {o.kind==='text'&&<label>屏幕文字<input value={o.value} onChange={e=>edit(o.id,{value:e.target.value})}/></label>}
      {(o.kind==='image'||o.kind==='video')&&<label>本镜素材<select value={o.mediaId??''} onChange={e=>edit(o.id,{mediaId:e.target.value})}><option value="">选择已提供的素材</option>{materials.filter(m=>m.status==='provided').map(m=><option key={m.id} value={m.id}>{m.description}</option>)}</select></label>}
      <label>出现时点<select value={o.wordId??''} onChange={e=>edit(o.id,{wordId:e.target.value})}><option value="">镜头开始</option>{words.map(w=><option key={w.sourceId} value={w.sourceId}>{w.text}</option>)}</select></label>
      <button disabled={rows.length<2} onClick={()=>setRows(list=>list.filter(item=>item.id!==o.id))}>移除此物件</button>
    </fieldset>)}
    <div className="studio-actions"><button disabled={disabled||rows.length>=35} onClick={()=>setRows(items=>[...items,newItem(items.length)])}>添加物件</button>
      <button disabled={disabled||rows.some(o=>!o.label.trim()||((o.kind==='image'||o.kind==='video')&&!o.mediaId))} onClick={()=>void call('scene',{sceneId:scene.id,objects:rows}).catch(()=>{})}>采用这组物件</button></div>
  </details>;
}
