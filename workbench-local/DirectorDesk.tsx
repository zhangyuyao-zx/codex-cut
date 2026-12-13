import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ReviewVideo} from './ReviewVideo';
import {modeNames, type Mode} from './director-core';
import {ReviewEditor, TakeOptions, stamp, type DeskOps} from './DirectorReview';
import {PlanEditor, AssetImport, Experience, SoundDesign} from './DirectorPanels';
import {RenderLab} from './RenderLab';
import './director.css';
type Tab = Mode | 'lessons' | 'render';
const labels = {
  plan: '全片编排',
  shot: '审片返修',
  film: '连续审片',
  reference: '参考学习',
  take: '表演粗剪',
  sound: '声音设计',
  lessons: '创作经验',
  render: '渲染工坊',
};
const explain = {
  plan: '先安排每一镜讲什么、看哪里，再决定用实拍、图解还是三维动画。',
  shot: '圈出要改的地方，或让 Codex 听看当前带声样片。',
  film: '连续检查成片的节奏、衔接和声音。',
  reference: '从原片分析构图、运动和转场，再用本期素材重新设计。',
  take: '听语气、看表演。对比多个保留方案，采用后才更新粗剪。',
  sound: '让提示音跟着动作走，给重要的话留出空间。',
  lessons: '保存适合复用的做法，也保留不应重复的尝试。',
  render: '先看低清动态，再渲染正式素材。原工程、参数和版本分别保留。',
};
type Api = (path: string, body?: any) => Promise<any>;
export function DirectorDesk({
  api,
  token,
  onDirty,
  onStudio,
}: {
  api: Api;
  token: string;
  onDirty: (b: boolean) => void;
  onStudio: () => void;
}) {
  const [data, setData] = useState<any>(),
    [book, setBook] = useState<any>(),
    [id, setId] = useState(''),
    [tab, setTab] = useState<Tab>('plan');
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [dirty, setDirty] = useState(false);
  const [request, setRequest] = useState(''),
    [assetId, setAsset] = useState(''),
    [at, setAt] = useState<number>(),
    [copied, setCopied] = useState('');
  const ref = useRef(api);
  ref.current = api;
  const serial = useRef(0);
  const reload = useCallback(async () => {
    const n = ++serial.current;
    const [c, b] = await Promise.all([ref.current('production'), ref.current('production/studio/director')]);
    if (n !== serial.current) return;
    if (b.revision !== c.plan.revision || b.cutRevision !== c.cut.revision)
      throw Error('工程正在变化，请刷新后继续');
    setData(c);
    setBook(b);
    setId((old) =>
      c.plan.scenes.some((s: any) => s.id === old)
        ? old
        : c.selection?.sceneId && c.plan.scenes.some((s: any) => s.id === c.selection.sceneId)
          ? c.selection.sceneId
          : c.plan.scenes[0]?.id || '',
    );
  }, []);
  useEffect(() => {
    void reload().catch((e) => setError(e.message));
    return () => {
      serial.current++;
    };
  }, [reload]);
  useEffect(() => {
    onDirty(dirty || busy);
    return () => onDirty(false);
  }, [dirty, busy, onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => {
    if (busy || dirty || !book?.pending.length) return;
    const timer = setInterval(() => {
      if (!document.hidden)
        void ref
          .current('production/studio/director')
          .then((b) => {
            if (b.version !== book.version) void reload().catch((e) => setError(e.message));
          })
          .catch(() => {});
    }, 6500);
    return () => clearInterval(timer);
  }, [book, busy, dirty, reload]);
  const run: DeskOps['run'] = async (work, message = '已保存') => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      await reload();
      setNotice(message);
    } catch (e) {
      setError((e as Error).message);
      if (!dirty) await reload().catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  if (!data || !book)
    return (
      <div role="status" className="loading">
        {error || '正在读取导演台…'}
        {error && <button onClick={() => void run(reload, '')}>重试</button>}
      </div>
    );
  const locked =
    busy ||
    data.selection?.hasUnsavedChanges ||
    data.cut.busy ||
    data.sample?.status === 'rendering' ||
    data.job?.status === 'rendering';
  const call = (route: string, input: Record<string, unknown>) =>
    api('production/studio/' + route, {...input, expectedRevision: data.plan.revision});
  const save = (input: Record<string, unknown>) =>
    call('director', {...input, cutRevision: data.cut.revision, version: book.version});
  const upload = async (file: File) => {
    const res = await fetch('/api/production/studio/upload?name=' + encodeURIComponent(file.name), {
      method: 'POST',
      headers: {'Content-Type': 'application/octet-stream', 'X-Workbench-Token': token},
      body: file,
    });
    const result = await res.json();
    if (!res.ok) throw Error(result.error || '导入失败');
    return result.path;
  };
  const ops: DeskOps = {api, data, book, sceneId: id, run, save, disabled: locked, upload};
  const currentShot = data.plan.scenes.find((s: any) => s.id === id),
    review = data.segmentReviews.find((s: any) => s.sceneId === id);
  const movie = review?.history.filter((r: any) => r.current && r.status === 'done').at(-1);
  const options = book.assets.filter((a: any) => a.kind === '参考视频'),
    asset = options.find((a: any) => a.id === assetId) ?? options.at(-1);
  const tasks = book.tasks
    .filter(
      (t: any) =>
        t.mode === tab && (!t.sceneId || t.sceneId === id) && (tab !== 'reference' || t.source?.id === asset?.id),
    )
    .reverse();
  const current = tasks.find((t: any) => t.current && !t.report);
  const media =
    tab === 'reference'
      ? asset
      : tab === 'film'
        ? data.job?.current && data.job
        : tab === 'take' || tab === 'sound'
          ? (tab === 'sound' && data.job?.current && data.job) ||
            (data.cut.preview?.revision === data.cut.revision && data.cut.preview)
          : movie;
  const create = () =>
    run(async () => {
      await save({action: 'task', mode: tab, sceneId: id, assetId: asset?.id, request: request.trim()});
      setRequest('');
      setCopied('');
    }, '任务已创建。复制下方指令发给 Codex，或选择独立 API。');
  const instruction = (t: any) =>
    '使用 Codex Cut 的 video-workbench 处理导演台任务 ' +
    t.id +
    '（' +
    labels[t.mode as Tab] +
    '）。先 read_project section=director, query=' +
    t.id +
    '，按返回的 packet 和该任务的媒体时间执行并通过 production/studio/director 提交 report。' +
    (t.mode === 'shot' ? '检查反馈和锁，只修改确认范围内的问题，局部渲染后再次实际听看，保留修改前后对照。' : '') +
    '不要代我确认。';
  const select = (v: string) => {
    setId(v);
    setAt(undefined);
    setNotice('');
  };
  const open = (key: Tab) => {
    setTab(key);
    setAt(undefined);
    setNotice('');
    setError('');
    setRequest('');
  };
  async function fix(t: any, f: any) {
    if (!t.current || movie?.id !== t.source?.id || movie?.key !== review?.key)
      throw Error('样片已变化，请重新审片');
    const event = data.timelineEvents.find((e: any) => e.sceneId === id && e.id === f.eventId);
    if (
      !event ||
      event.issue ||
      currentShot.editor?.eventTimings?.[event.id] ||
      currentShot.editor?.locks?.length ||
      currentShot.editor?.objectLocks?.length
    )
      throw Error('存在手动调整、锁或失效动作，请在制作页核对。');
    const before = await api('production/studio/director?taskId=' + encodeURIComponent(t.id));
    if (before.revision !== data.plan.revision) throw Error('工程已变化，请刷新');
    const updated = await api('production/event-edit', {
      expectedRevision: data.plan.revision,
      actor: 'codex',
      sceneId: id,
      eventId: event.id,
      offsetFrames: f.offsetFrames,
    });
    let latest;
    try {
      const start = await api('production/render', {expectedRevision: updated.plan.revision, sceneId: id});
      const task = start.sample?.id;
      if (!task) throw Error('未返回本次渲染任务');
      for (let n = 0; n < 240; n++) {
        await new Promise((ok) => setTimeout(ok, 1500));
        latest = await api('production');
        if (latest.sample?.id !== task || latest.plan.revision !== updated.plan.revision)
          throw Error('制作已变化，请按新版本复查');
        if (latest.sample.status !== 'rendering') break;
      }
      if (latest?.sample?.status !== 'done') throw Error(latest?.sample?.error || '请在制作页查看渲染进度');
      const fresh = await api('production/studio/director');
      await api('production/studio/director', {
        expectedRevision: latest.plan.revision,
        cutRevision: latest.cut.revision,
        version: fresh.version,
        action: 'task',
        mode: 'shot',
        sceneId: id,
        request: '复查返修前的具体问题，原审片 ' + t.id + '。' + f.observation + '。' + f.suggestion,
      });
    } catch (e) {
      throw Error('时序已修改，可在制作页撤销。重渲染或复查待继续。' + (e as Error).message);
    }
  }
  const scoped = tab === 'plan' || tab === 'shot' || tab === 'render' || tab === 'lessons';
  return (
    <main className="cut-studio cc-director">
      <aside className="cc-index">
        <h2>导演台</h2>
        {Object.entries(labels).map(([k, label], i) => (
          <button
            key={k}
            disabled={busy || dirty}
            aria-current={k === tab ? 'page' : undefined}
            onClick={() => open(k as Tab)}
          >
            <span>{String(i + 1).padStart(2, '0')}</span>
            {label}
          </button>
        ))}
        <div className="cc-stats">
          <b>{data.plan.scenes.length} 镜</b> · {stamp(data.resolved.durationMs || 0)}
          <br />
          {book.pending.length} 个任务待处理
        </div>
      </aside>
      <div className="cc-view">
        <div className="cc-line">
          <h2>{labels[tab]}</h2>
          <div className="cc-actions">
            <button disabled={busy || dirty} onClick={() => void run(async () => {}, '已同步当前版本')}>
              刷新
            </button>
            <button disabled={dirty || busy} onClick={onStudio}>
              回制作页
            </button>
          </div>
        </div>
        <p className="cc-lead">{explain[tab]}</p>
        {error && (
          <p role="alert" className="cc-warning">
            {error}
          </p>
        )}
        {busy ? (
          <p role="status">正在处理，请稍候…</p>
        ) : (
          notice && (
            <p role="status" className="cc-success">
              {notice}
            </p>
          )
        )}
        {locked && !busy && <p className="cc-warning">存在未保存修改或进行中的任务。请先完成，再刷新。</p>}
        {scoped && currentShot && (
          <div className="cc-scene">
            <select aria-label="当前镜头" value={id} onChange={(e) => select(e.target.value)} disabled={busy}>
              {data.plan.scenes.map((s: any, i: number) => (
                <option key={s.id} value={s.id}>
                  {i + 1}　{s.title}
                </option>
              ))}
            </select>
            <small>
              制作 r{data.plan.revision} · 剪辑 r{data.cut.revision}
            </small>
          </div>
        )}
        {scoped && !currentShot && tab !== 'lessons' && (
          <article>
            <h3>从口播建立镜头</h3>
            <p>先在剪辑页导入文稿、旁白或视频，核对词时间。</p>
            <button
              disabled={locked || !data.resolved.words.length}
              onClick={() => void run(() => call('shots', {}))}
            >
              建立可编辑分镜
            </button>
          </article>
        )}
        <div className={tab in modeNames ? 'cc-body' : 'cc-single'}>
          <div className="cc-panel">
            {tab === 'plan' && currentShot && (
              <PlanEditor key={book.saved || 'draft'} ops={ops} dirty={dirty} mark={setDirty} select={select} />
            )}
            {tab === 'shot' && currentShot && <ReviewEditor key={id + movie?.id} ops={ops} at={at} />}
            {tab === 'reference' && (
              <>
                <div className="cc-fields">
                  <AssetImport ops={ops} kind="参考视频" done={setAsset} />
                  <label>
                    本片参考
                    <select value={asset?.id || ''} onChange={(e) => setAsset(e.target.value)}>
                      {options.map((v: any) => (
                        <option value={v.id} key={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {asset && (
                  <p>
                    {asset.name} · {stamp(asset.durationMs)}
                  </p>
                )}
              </>
            )}
            {(tab === 'film' || tab === 'take' || tab === 'reference') &&
              (media?.url ? (
                <ReviewVideo src={media.url} key={media.url} controls />
              ) : (
                <p className="cc-blank">
                  {tab === 'reference'
                    ? '导入参考视频。无声素材只分析画面。'
                    : tab === 'film'
                      ? '全片合成后可在这里连续审片。'
                      : '先在剪辑页生成剪后预览。'}
                </p>
              ))}
            {tab === 'take' && (
              <>
                <h3>优先听看</h3>
                <small>以下为转写线索，需要结合实际表演判断。</small>
                {book.performance.map((v: any, n: number) => (
                  <p key={n}>
                    {stamp(v.startMs)}　{v.kind}　{v.text}
                  </p>
                ))}
              </>
            )}
            {tab === 'sound' && (
              <>
                {media?.url && (
                  <details>
                    <summary>听看本次审阅依据 · {media === data.job ? '整片' : '剪后原声'}</summary>
                    <ReviewVideo src={media.url} controls />
                  </details>
                )}
                <SoundDesign ops={ops} tasks={tasks} />
              </>
            )}
            {tab === 'lessons' && <Experience ops={ops} />}
            {tab === 'render' && currentShot && (
              <RenderLab
                key={id}
                data={data}
                sceneId={id}
                call={async (r: string, v: Record<string, unknown>) => {
                  try {
                    const out = await call(r, v);
                    await reload();
                    return out;
                  } catch (e) {
                    setError((e as Error).message);
                    throw e;
                  }
                }}
                upload={upload}
                disabled={locked}
              />
            )}
          </div>
          {tab in modeNames && (
            <div className="cc-queue">
              <div className="cc-line">
                <h3>交给 Codex</h3>
                <small>{book.cloudAvailable ? '独立 API 已配置' : '使用当前会话'}</small>
              </div>
              {!current ? (
                <>
                  <textarea
                    aria-label="导演任务要求"
                    placeholder="要重点看什么？留空使用本页检查要求。"
                    maxLength={2500}
                    value={request}
                    onChange={(e) => setRequest(e.target.value)}
                  />
                  <button
                    className="cc-primary"
                    disabled={locked || dirty || (tab === 'plan' ? !currentShot : !media?.url)}
                    onClick={() => void create()}
                  >
                    创建{labels[tab]}任务
                  </button>
                  <small>默认只在本机准备素材和指令，交给 Codex 后才开始分析。</small>
                </>
              ) : (
                <>
                  <small>待处理 · {current.id.slice(0, 8)}</small>
                  <p>{current.request.slice(0, 150)}</p>
                  <div className="cc-actions">
                    <button
                      className="cc-primary"
                      disabled={busy}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(instruction(current));
                          setCopied(current.id);
                        } catch {
                          setError('请展开任务指令手动复制');
                        }
                      }}
                    >
                      {copied === current.id ? '已复制 · 发给 Codex' : '复制任务指令'}
                    </button>
                    <button
                      disabled={locked}
                      onClick={() => void run(() => save({action: 'cancel', id: current.id}))}
                    >
                      取消任务
                    </button>
                  </div>
                  <details>
                    <summary>任务指令</summary>
                    <p>{instruction(current)}</p>
                  </details>
                  {book.cloudAvailable && (
                    <button
                      disabled={locked || dirty}
                      onClick={() => {
                        if (
                          confirm(
                            '将本任务的所选媒体、相关口播、意见和已采用经验发送至 OpenAI API 分析，使用单独计费。继续吗？',
                          )
                        )
                          void run(
                            () => save({action: 'astra', id: current.id, consent: 'send-selected-to-openai'}),
                            '独立 API 审阅已返回，待核对。',
                          );
                      }}
                    >
                      使用独立 Astra API
                    </button>
                  )}
                </>
              )}
              {tasks
                .filter((t: any) => t.report)
                .slice(0, 8)
                .map((t: any) => (
                  <article className="cc-result" key={t.id}>
                    <small>
                      {t.via} · {t.current ? '本版' : '历史'} · {new Date(t.completedAt).toLocaleString()}
                    </small>
                    <p>{t.report.summary}</p>
                    {t.report.findings.map((f: any, i: number) => (
                      <div key={i} className="cc-note">
                        <button
                          disabled={!t.current || !t.source}
                          onClick={() => {
                            setAt(f.startMs);
                            const v = document.querySelector<HTMLVideoElement>('.cc-panel video');
                            if (v) {
                              const container = v.closest('details');
                              if (container) container.open = true;
                              v.pause();
                              v.currentTime = f.startMs / 1000;
                            }
                          }}
                        >
                          {stamp(f.startMs)} · {f.topic}
                        </button>
                        <p>{f.observation}</p>
                        <small>{f.suggestion}</small>
                        {f.eventId && t.current && tab === 'shot' && (
                          <button
                            disabled={locked}
                            onClick={() => {
                              if (
                                confirm('将动作设为相对锚点 ' + f.offsetFrames + ' 帧，局部重渲染并创建复查任务？')
                              )
                                void run(() => fix(t, f), '已局部渲染，复查任务已创建。');
                            }}
                          >
                            调整时序并重渲染
                          </button>
                        )}
                      </div>
                    ))}
                    {!!t.report.takes.length && <TakeOptions task={t} ops={ops} />}
                    {!!t.report.lessons.length && (
                      <button disabled={busy || dirty} onClick={() => open('lessons')}>
                        查看提炼经验
                      </button>
                    )}
                  </article>
                ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
