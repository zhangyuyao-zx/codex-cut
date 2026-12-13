import React, {useCallback, useEffect, useState} from 'react';
import {ReviewVideo} from './ReviewVideo';
import type {StudioCall, StudioUpload} from './StudioEvidence';
import type {Artifact} from './render-lab-engine';
import './render-lab.css';
const names = {
  cpp: 'C++ · 转子阵列',
  metal: 'Metal · 转子阵列',
  blender: 'Blender · 分层结构',
  hyperframes: 'HyperFrames',
  external: '外部视频工具',
};
const states = {running: '渲染中', ready: '已生成', brief: '待回传', failed: '失败', cancelled: '已取消'};
export function RenderLab({
  data,
  sceneId,
  call,
  upload,
  disabled,
}: {
  data: any;
  sceneId: string;
  call: StudioCall;
  upload: StudioUpload;
  disabled: boolean;
}) {
  const [lab, setLab] = useState<{active?: string; engines: Record<string, boolean>; versions: Artifact[]}>(),
    [kind, setKind] = useState<keyof typeof names>('cpp'),
    [count, setCount] = useState(5),
    [turns, setTurns] = useState(0.5);
  const [brief, setBrief] = useState('');
  const [video, setVideo] = useState<File>(),
    [source, setSource] = useState<File>(),
    [note, setNote] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    const r = await fetch('/api/production/studio/render-lab', {cache: 'no-store'});
    if (!r.ok) throw Error('无法读取本机渲染记录');
    setLab(await r.json());
  }, []);
  useEffect(() => {
    void refresh().catch((e) => setError(e.message));
  }, [refresh, data.plan.revision]);
  useEffect(() => {
    if (!lab?.active) return;
    const timer = setInterval(() => void refresh().catch((e) => setError(e.message)), 1500);
    return () => clearInterval(timer);
  }, [lab?.active, refresh]);
  const scene = data.plan.scenes.find((s: any) => s.id === sceneId);
  if (!scene) return <p>请先在「逐句与镜头」选择一个镜头。</p>;
  const locked = disabled || busy,
    renderLocked = locked || !!lab?.active;
  const act = async (action: string, v?: Artifact) => {
    setBusy(true);
    setError('');
    try {
      const extra =
        action === 'import' && video
          ? {
              path: await upload(video),
              sourcePath: source ? await upload(source) : undefined,
              label: video.name,
              provenance: note,
            }
          : action === 'brief' && note.trim()
            ? {provenance: note}
            : {};
      await call('render-lab', {
        action,
        sceneId,
        engine: kind,
        settings: {count, turns},
        id: v?.id ?? (action === 'import' ? brief || undefined : undefined),
        sha256: v?.sha256,
        ...extra,
      });
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const local = kind !== 'hyperframes' && kind !== 'external',
    versions = lab?.versions.filter((v) => v.sceneId === sceneId) ?? [];
  return (
    <section className="studio-group render-lab">
      <h3>镜头渲染 · {scene.title}</h3>
      <label>
        制作引擎
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as keyof typeof names);
            setBrief('');
          }}
        >
          {Object.entries(names).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
              {['cpp', 'metal'].includes(k) ? '（实验）' : ''}
            </option>
          ))}
        </select>
      </label>
      {local && (
        <>
          <div className="studio-actions">
            <label>
              {kind === 'blender' ? '分层数量' : '突出环序号'}
              <input
                type="number"
                min={2}
                max={8}
                value={count}
                onChange={(e) => setCount(Number(e.target.value))}
              />
            </label>
            <label>
              旋转圈数
              <input
                type="number"
                min={0.05}
                max={5}
                step={0.05}
                value={turns}
                onChange={(e) => setTurns(Number(e.target.value))}
              />
            </label>
          </div>
          <button disabled={renderLocked || !lab?.engines[kind]} onClick={() => void act('render')}>
            渲染内置示例 · 360p
          </button>
          {lab && !lab.engines[kind] && <small>本机缺少对应运行环境，可导入外部作品。</small>}
        </>
      )}
      <label>
        制作要求或来源、工具版本和参数
        <textarea
          value={note}
          rows={2}
          maxLength={2000}
          onChange={(e) => setNote(e.target.value)}
          placeholder="导入时必填，请勿填写密钥"
        />
      </label>
      <button disabled={locked} onClick={() => void act('brief')}>
        生成本镜制作单
      </button>
      <small>制作单供 Codex 或外部工具按镜头时长制作。这里不会上传素材或调用付费服务。</small>
      {versions.some((v) => v.engine === kind && v.status === 'brief') && (
        <label>
          关联制作单
          <select value={brief} onChange={(e) => setBrief(e.target.value)}>
            <option value="">独立导入</option>
            {versions
              .filter((v) => v.engine === kind && v.status === 'brief')
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {new Date(v.createdAt).toLocaleString()} · {v.provenance.slice(0, 32)}
                </option>
              ))}
          </select>
        </label>
      )}
      <label>
        回传视频
        <input type="file" accept=".mp4,.m4v,.webm,.mov" onChange={(e) => setVideo(e.target.files?.[0])} />
      </label>
      <label>
        可编辑工程（可选）
        <input type="file" accept=".zip,.blend" onChange={(e) => setSource(e.target.files?.[0])} />
      </label>
      <small>视频按镜头长度裁切，短片用末帧补齐。绑定后使用镜头原声。</small>
      <button disabled={renderLocked || !video || !note.trim()} onClick={() => void act('import')}>
        保留原件并生成预览
      </button>
      {error && (
        <p role="alert" className="studio-error">
          {error}
        </p>
      )}
      <div className="studio-actions">
        <strong>本镜版本 · {versions.length}</strong>
        <button disabled={locked} onClick={() => void refresh().catch((e) => setError(e.message))}>
          刷新
        </button>
      </div>
      {versions.map((v) => (
        <article key={v.id}>
          <strong>
            {v.label} · {states[v.status]}
          </strong>
          <small>
            {names[v.engine]} · {v.height}p · {v.frames} 帧 · {new Date(v.createdAt).toLocaleString()}
          </small>
          {v.error && <small className="studio-error">{v.error}</small>}
          {v.status === 'ready' && <ReviewVideo controls muted playsInline preload="metadata" src={v.url} />}
          <div className="studio-actions">
            {v.url && v.status === 'ready' && (
              <a href={v.url} download>
                下载视频
              </a>
            )}
            {v.sourceUrl && (
              <a href={v.sourceUrl} download>
                {v.status === 'brief' ? '下载制作单' : '源工程'}
              </a>
            )}
            {v.codeUrl && (
              <a href={v.codeUrl} download>
                源代码
              </a>
            )}
            {v.originalUrl && (
              <a href={v.originalUrl} download>
                视频原件
              </a>
            )}
            {v.status === 'running' && (
              <button disabled={locked} onClick={() => void act('cancel', v)}>
                取消
              </button>
            )}
            {['failed', 'cancelled'].includes(v.status) && (
              <button disabled={renderLocked} onClick={() => void act('retry', v)}>
                重试
              </button>
            )}
            {v.status === 'ready' && (
              <>
                <button disabled={renderLocked} onClick={() => void act('full', v)}>
                  {v.imported ? '原片转制' : '重渲染'} · 1080p
                </button>
                <button
                  disabled={locked || scene.program?.parameters.mediaId === 'lab-' + v.id}
                  onClick={() => void act('bind', v)}
                >
                  {scene.program?.parameters.mediaId === 'lab-' + v.id ? '当前使用' : '绑定到讲解镜头'}
                </button>
              </>
            )}
          </div>
          <small>{v.provenance}</small>
        </article>
      ))}
    </section>
  );
}
