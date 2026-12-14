import React,{useEffect,useRef,useState} from 'react';
import type {siblingProjects,storageReport} from './storage-policy';
import './storage-panel.css';

type Report=Awaited<ReturnType<typeof storageReport>>;
type Projects=Awaited<ReturnType<typeof siblingProjects>>;

function size(bytes:number) {
  const units=['B','KB','MB','GB','TB'];
  const unit=bytes>0?Math.min(4,Math.floor(Math.log10(bytes)/3)):0;
  return Number((bytes/1000**unit).toFixed(2))+' '+units[unit];
}

export function StoragePanel({api,onClose,hasDraft}:{
  api:(path:string,body?:any)=>Promise<any>;onClose:()=>void;hasDraft:boolean;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  const [data,setData]=useState<Report>(),[projects,setProjects]=useState<Projects>();
  const [busy,setBusy]=useState(true),[confirm,setConfirm]=useState(false);
  const [error,setError]=useState(''),[note,setNote]=useState('');
  async function refresh(token?:string) {
    setBusy(true);setConfirm(false);setError('');setNote('');setProjects(undefined);
    try {
      if (token) {
        const result=await api('checkpoints/storage',{planToken:token});
        setNote('已清理 '+result.count+' 项，文件合计 '+size(result.bytes)+'。');
      }
      setData(await api('checkpoints/storage'));
    } catch(e) {
      setData(undefined);setError(e instanceof Error?e.message:String(e));
    } finally {setBusy(false);}
  }
  async function showProjects() {
    setBusy(true);setError('');
    try {setProjects(await api('checkpoints/storage/projects'));}
    catch(e) {setError(e instanceof Error?e.message:String(e));}
    finally {setBusy(false);}
  }
  useEffect(()=>{ref.current?.showModal();void refresh();},[]);
  const rows=data?[
    {label:'工程保留内容',value:data.protectedBytes,info:'含原素材、成片、审阅记录和关联文件'},
    {label:'共享编译缓存',value:data.cacheBytes,info:'超过 5 GB 时自动从最旧的开始清理'},
    {label:'过期样片',value:data.sampleBytes,info:'已满 14 天、校验通过且无任何工程记录引用'},
    {label:'中断任务的临时文件',value:data.scratchBytes,info:'原进程已退出，至少 24 小时未更新'},
  ]:[];
  return <dialog className="checkpoint-panel storage-panel" ref={ref} aria-labelledby="storage-title"
      onCancel={e=>{e.preventDefault();onClose();}}>
    <div className="checkpoint-heading">
      <div><small>外观与工具</small><h2 id="storage-title">存储管理</h2></div>
      <button onClick={onClose} aria-label="关闭存储管理">关闭</button>
    </div>
    {data&&<>
      <section className="storage-overview">
        <h3>{data.projectName}</h3>
        <div className="storage-totals">
          <div>当前工程<strong>{size(data.projectBytes)}</strong></div>
          <div>可清理（含共享缓存）<strong>{size(data.reclaimable)}</strong></div>
        </div>
        <p>渲染目录 {size(data.renderBytes)} · 带声样片 {data.reviews} 份 · 无声画面 {data.pictures} 份</p>
      </section>
      <dl>{rows.map(row=><div key={row.label}>
        <dt>{row.label}<small>{row.info}</small></dt><dd>{size(row.value)}</dd>
      </div>)}</dl>
      <details className="storage-projects" onToggle={e=>{if(e.currentTarget.open&&!projects&&!busy)void showProjects();}}>
        <summary>查看同级内容工程占用</summary>
        {projects?.map(row=><div key={row.id}><span>{row.current?'当前 · ':''}{row.name}<small>{row.id}</small></span><b>{size(row.bytes)}</b></div>)}
        {projects&&!projects.length&&<p>此目录下未识别到标准内容工程。</p>}
        {!projects&&!busy&&<button onClick={showProjects}>重新统计</button>}
        {!!projects?.length&&<small>按大小排列。只清理当前工程及共享缓存。</small>}
      </details>
      <p className="storage-help">启动时和运行期间每天自动检查。旧版无标记渲染、仍有引用的样片及已有备份保留。按文件大小统计，实际释放空间可能更少。</p>
    </>}
    <div role="status">{busy?'正在处理存储清单…':note}</div>
    {(error||hasDraft)&&<p role="alert">{error||'请先保存当前的修改。'}</p>}
    {confirm&&data&&<p className="checkpoint-warning">确认清理这 {data.count} 项（{size(data.reclaimable)}）？将清空上面列出的共享编译缓存，并移除符合条件的过期样片和临时文件。删除后无法撤销。</p>}
    <div className="checkpoint-actions">
      {confirm?<button onClick={()=>setConfirm(false)}>取消</button>:<button disabled={busy} onClick={()=>void refresh()}>刷新</button>}
      <button className="primary" disabled={busy||hasDraft||!data?.count}
        onClick={()=>confirm?void refresh(data?.token):setConfirm(true)}>
        {confirm?'确认清理':data&&!data.count?'暂无可清理文件':'清理可回收文件'}
      </button>
    </div>
  </dialog>;
}
