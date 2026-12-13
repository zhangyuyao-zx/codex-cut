import React, {useRef, useState} from 'react';
import {ReviewVideo} from './ReviewVideo';
import type {StudioUpload} from './StudioEvidence';
type Box = {x: number; y: number; w: number; h: number};
export type DeskOps = {
  data: any;
  book: any;
  sceneId: string;
  disabled: boolean;
  run: (work: () => Promise<unknown>, message?: string) => Promise<void>;
  save: (input: Record<string, unknown>) => Promise<any>;
  api: (path: string, input?: any) => Promise<any>;
  upload: StudioUpload;
};
export const stamp = (ms: number) =>
  Math.floor(ms / 60000)
    .toString()
    .padStart(2, '0') +
  ':' +
  ((ms % 60000) / 1000).toFixed(2).padStart(5, '0');
export function LinkedPlayer({
  src,
  previous,
  at,
  box,
  onTime,
  onBox,
}: {
  src: string;
  previous?: string;
  at?: number;
  box?: Box;
  onTime?: (time: number) => void;
  onBox?: (b?: Box) => void;
}) {
  const a = useRef<HTMLVideoElement>(null),
    b = useRef<HTMLVideoElement>(null);
  const start = useRef<{x: number; y: number} | null>(null),
    [draw, setDraw] = useState(false),
    [message, setMessage] = useState('');
  const [swap, setSwap] = useState(false),
    [aspect, setAspect] = useState(16 / 9);
  const point = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect(),
      v = a.current!;
    const ratio = (v.videoWidth || 16) / (v.videoHeight || 9);
    const w = Math.min(r.width, r.height * ratio),
      h = w / ratio;
    return {
      x: Math.min(1, Math.max(0, (e.clientX - r.left - (r.width - w) / 2) / w)),
      y: Math.min(1, Math.max(0, (e.clientY - r.top - (r.height - h) / 2) / h)),
    };
  };
  const sync = (force = false) => {
    const x = a.current,
      y = b.current;
    if (!x) return;
    onTime?.(Math.round(x.currentTime * 1000));
    if (y && y.readyState && Number.isFinite(y.duration)) {
      const target = Math.min(x.currentTime, y.duration);
      if (force || Math.abs(y.currentTime - target) > 0.07) y.currentTime = target;
      y.playbackRate = x.playbackRate;
    }
  };
  React.useEffect(() => {
    if (a.current && at != null) {
      a.current.pause();
      a.current.currentTime = at / 1000;
      sync(true);
    }
  }, [at]);
  return (
    <div className="cc-sync">
      <div className={'cc-pair' + (previous ? ' compare' : '')}>
        <div>
          <div className="cc-screen" style={{aspectRatio: aspect}}>
            <ReviewVideo
              ref={a}
              key={src}
              src={src}
              muted={!!previous && swap}
              controls={!draw}
              onLoadedMetadata={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth && v.videoHeight) setAspect(v.videoWidth / v.videoHeight);
              }}
              onPlay={() => {
                setMessage('');
                sync(true);
                if (b.current) void b.current.play().catch(() => setMessage('旧版未播放，请检查文件或重试。'));
              }}
              onPause={() => {
                b.current?.pause();
                sync(true);
              }}
              onRateChange={() => sync(true)}
              onSeeked={() => sync(true)}
              onTimeUpdate={() => sync()}
            />
            {box && (
              <i
                className="cc-mark"
                style={{
                  left: box.x * 100 + '%',
                  top: box.y * 100 + '%',
                  width: box.w * 100 + '%',
                  height: box.h * 100 + '%',
                }}
              />
            )}
            {draw && (
              <div
                className="cc-draw"
                aria-label="拖动画出修改区域"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  start.current = point(e);
                  onBox?.();
                }}
                onPointerMove={(e) => {
                  const s = start.current;
                  if (!s) return;
                  const t = point(e);
                  if (Math.min(Math.abs(t.x - s.x), Math.abs(t.y - s.y)) > 0.005)
                    onBox?.({
                      x: Math.min(t.x, s.x),
                      y: Math.min(t.y, s.y),
                      w: Math.abs(t.x - s.x),
                      h: Math.abs(t.y - s.y),
                    });
                }}
                onPointerUp={() => {
                  start.current = null;
                  setDraw(false);
                }}
                onPointerCancel={() => {
                  start.current = null;
                  setDraw(false);
                }}
              />
            )}
          </div>
          <small>{previous ? '当前版本 · 主控播放与定位' : '当前样片'}</small>
        </div>
        {previous && (
          <div>
            <div className="cc-screen">
              <ReviewVideo
                src={previous}
                key={previous}
                ref={b}
                muted={!swap}
                onLoadedMetadata={() => {
                  sync(true);
                  if (a.current && !a.current.paused)
                    void b.current?.play().catch(() => setMessage('对照片尚未开始播放，请重试。'));
                }}
              />
            </div>
            <small>历史版本 · 从镜头起点同步</small>
          </div>
        )}
      </div>
      <div className="cc-actions">
        {onBox && (
          <button
            aria-pressed={draw}
            onClick={() => {
              a.current?.pause();
              setDraw(!draw);
            }}
          >
            {draw ? '退出框选' : '框选画面'}
          </button>
        )}
        {box && onBox && <button onClick={() => onBox?.()}>清除框选</button>}
        {previous && <button onClick={() => setSwap(!swap)}>声音来自{swap ? '旧版' : '新版'} · 切换</button>}
        {message && <small role="alert">{message}</small>}
      </div>
    </div>
  );
}
export function ReviewEditor({ops, at}: {ops: DeskOps; at?: number}) {
  const {data, api, book, sceneId, run, disabled, upload, save} = ops;
  const [time, setTime] = useState(0),
    [text, setText] = useState(''),
    [object, setObject] = useState(''),
    [word, setWord] = useState(''),
    [ref, setRef] = useState(''),
    [old, setOld] = useState(''),
    [box, setBox] = useState<Box>(),
    [start, setStart] = useState<number>(),
    [end, setEnd] = useState<number>();
  const review = data.segmentReviews.find((s: any) => s.sceneId === sceneId);
  const history = (review?.history ?? []).filter((r: any) => r.status === 'done' && r.url).reverse();
  const current = history.find((r: any) => r.current);
  const others = history.filter((r: any) => r.id !== current?.id);
  const offset = ((review?.from || 0) * 1000) / 30;
  const editor = data.sceneEditors?.[sceneId];
  const words = data.resolved.words.filter(
    (w: any) => Math.round(w.startMs * 0.03) >= review?.from && Math.round(w.startMs * 0.03) < review?.end,
  );
  if (!current)
    return <p className="cc-blank">当前镜头还没有可审的带声版本。请在制作页完成本镜头静态图确认并渲染样片。</p>;
  const put = () =>
    run(async () => {
      const duration = ((review.end - review.from) * 1000) / 30;
      await api('production/feedback', {
        expectedRevision: data.plan.revision,
        feedback: {
          sceneId,
          renderId: current.id,
          text,
          timeMs: Math.round(offset + Math.min(start ?? time, duration - 1)),
          ...(end != null ? {endMs: Math.round(offset + Math.min(end, duration))} : {}),
          box,
          objectId: object || undefined,
          wordId: word || undefined,
          referenceId: ref || undefined,
        },
      });
      setBox(undefined);
      setText('');
      setStart(undefined);
      setEnd(undefined);
      setRef('');
    }, '已绑定到所选样片和对象，返修后需重新查看。');
  return (
    <section>
      <div className="cc-line">
        <h3>画面批注</h3>
        {!!others.length && (
          <select aria-label="选择对照样片" value={old} onChange={(e) => setOld(e.target.value)}>
            <option value="">单片审阅</option>
            {others.map((r: any, n: number) => (
              <option key={r.id} value={r.id}>
                对比历史 {others.length - n} · {r.id.slice(0, 7)}
              </option>
            ))}
          </select>
        )}
      </div>
      <LinkedPlayer
        key={current.id}
        src={current.url}
        previous={others.find((r: any) => r.id === old)?.url}
        at={at}
        onTime={setTime}
        box={box}
        onBox={setBox}
      />
      <div className="cc-actions">
        <strong className="cc-time">{stamp(time)}</strong>
        <button
          onClick={() => {
            setStart(time);
            setEnd(undefined);
          }}
        >
          设为起点
        </button>
        <button disabled={start == null || time <= start} onClick={() => setEnd(time)}>
          设为终点
        </button>
        {start != null && (
          <button
            onClick={() => {
              setStart(undefined);
              setEnd(undefined);
            }}
          >
            {stamp(start)} {end != null ? '– ' + stamp(end) : ''} ×
          </button>
        )}
      </div>
      <div className="cc-fields">
        <label>
          目标对象
          <select value={object} onChange={(e) => setObject(e.target.value)}>
            <option value="">整个画面</option>
            {editor?.objects.map((o: any) => (
              <option key={o.id} value={o.id}>
                {o.label || o.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          关联口播
          <select
            value={word}
            onChange={(e) => {
              setWord(e.target.value);
              const w = words.find((w: any) => w.sourceId === e.target.value);
              if (w) {
                setStart(Math.max(0, w.startMs - offset));
                setEnd(Math.min(w.endMs - offset, ((review.end - review.from) * 1000) / 30));
              }
            }}
          >
            <option value="">按选定时间</option>
            {words.map((w: any) => (
              <option key={w.sourceId} value={w.sourceId}>
                {stamp(w.startMs - offset < 0 ? 0 : w.startMs - offset)} · {w.text}
              </option>
            ))}
          </select>
        </label>
        <label>
          参照图片
          <select value={ref} onChange={(e) => setRef(e.target.value)}>
            <option value="">不附图</option>
            {book.assets
              .filter((a: any) => a.kind === '参考图')
              .map((a: any) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          添加一张图
          <input
            disabled={disabled}
            type="file"
            accept=".jpg,.jpeg,.png,.webp"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f)
                void run(async () => {
                  const a = await save({action: 'asset', path: await upload(f), name: f.name, kind: '参考图'});
                  setRef(a.id);
                });
            }}
          />
        </label>
      </div>
      <textarea
        aria-label="返修要求"
        placeholder="这张申请单提交后再出现待复核，保留金额不变。"
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="cc-actions">
        <button disabled={disabled || !text.trim()} className="cc-primary" onClick={() => void put()}>
          记录返修意见
        </button>
      </div>
      {data.plan.feedback
        .filter((f: any) => f.sceneId === sceneId)
        .map((f: any) => {
          const original = history.find((r: any) => r.id === f.renderId),
            image = book.assets.find((a: any) => a.id === f.referenceId && a.kind === '参考图');
          const sceneStart = ((original?.from ?? review.from) * 1000) / 30;
          return (
            <details className="cc-note" key={f.id}>
              <summary>
                {stamp(Math.max(0, f.timeMs - sceneStart))}
                {f.endMs != null ? ' – ' + stamp(f.endMs - sceneStart) : ''} · {f.text}{' '}
                <small>{f.status === 'open' ? '待处理' : '已处理'}</small>
              </summary>
              <p>
                {f.objectId || '整幅画面'}
                {f.wordId ? ' · ' + (words.find((w: any) => w.sourceId === f.wordId)?.text || f.wordId) : ''}
                {original && original.id !== current.id ? ' · 来自旧版' : ''}
              </p>
              {original && <FeedbackClip src={original.url} at={Math.max(0, f.timeMs - sceneStart)} box={f.box} />}
              {image && <img alt={image.name} src={image.url} style={{maxWidth: '100%'}} />}
            </details>
          );
        })}
    </section>
  );
}
function FeedbackClip({src, at, box}: {src: string; at: number; box?: Box}) {
  const host = useRef<HTMLDivElement>(null),
    [open, setOpen] = useState(false);
  React.useEffect(() => {
    const d = host.current?.closest('details');
    if (!d) return;
    const toggle = () => setOpen(d.open);
    d.addEventListener('toggle', toggle);
    return () => d.removeEventListener('toggle', toggle);
  }, []);
  return <div ref={host}>{open && <LinkedPlayer src={src} at={at} box={box} />}</div>;
}
export function TakeOptions({task, ops}: {task: any; ops: DeskOps}) {
  const {disabled, save, api, run} = ops;
  const [active, setActive] = useState(-1),
    [index, setIndex] = useState(0),
    [playError, setError] = useState('');
  const v = useRef<HTMLVideoElement>(null);
  const keep = task.report.takes[active]?.keep,
    part = keep?.[index];
  React.useEffect(() => {
    if (!part || !v.current) return;
    const player = v.current;
    player.currentTime = part.startMs / 1000;
    void player.play().catch((e) => {
      if (e.name !== 'AbortError') setError('请手动点击播放以试听。');
    });
    const advance = () => {
      player.pause();
      if (index + 1 < keep.length) setIndex(index + 1);
      else setActive(-1);
    };
    const timer = setInterval(() => {
      if (!player.paused && player.currentTime * 1000 >= part.endMs) advance();
    }, 25);
    player.addEventListener('ended', advance);
    return () => {
      clearInterval(timer);
      player.removeEventListener('ended', advance);
    };
  }, [part, active, index]);
  return (
    <div>
      <ReviewVideo ref={v} controls src={task.source.url} />
      {playError}
      {task.report.takes.map((t: any, n: number) => (
        <article key={n}>
          <strong>{t.name}</strong>
          <p>{t.reason}</p>
          <small>{t.keep.map((r: any) => stamp(r.startMs) + '–' + stamp(r.endMs)).join(' / ')}</small>
          <div className="cc-actions">
            <button
              onClick={() => {
                setIndex(0);
                setActive(n);
              }}
            >
              连播方案 {n + 1}
            </button>
            <button
              disabled={disabled || !task.current}
              onClick={() => {
                if (confirm('应用到粗剪时间线？原素材保留，可在剪辑页撤销。已有词时间、样片和确认需重新核对。'))
                  void run(async () => {
                    const op = await save({action: 'take-preview', id: task.id, index: n});
                    await api(op.route, op.input);
                  }, '已更新粗剪，回到剪辑页可撤销或生成剪后预览。');
              }}
            >
              采用此剪法
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}
