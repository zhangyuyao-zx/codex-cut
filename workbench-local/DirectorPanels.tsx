import React, {useState} from 'react';
import {ReviewVideo} from './ReviewVideo';
import {stamp, type DeskOps, LinkedPlayer} from './DirectorReview';
import type {Direction, SoundCue} from './director-core';

export function PlanEditor({
  ops,
  dirty,
  mark,
  select,
}: {
  ops: DeskOps;
  dirty: boolean;
  mark: (v: boolean) => void;
  select: (id: string) => void;
}) {
  const {book, sceneId, save, run, disabled} = ops;
  const [draft, setDraft] = useState<Direction[]>(book.shots);
  const shot = draft.find((r) => r.sceneId === sceneId);
  if (!shot) return <p>从文稿、配音或原视频建立分镜后即可编排。</p>;
  const change = (key: string, value: string) => {
    setDraft((rows) => rows.map((r) => (r === shot ? {...r, [key]: value} : r)));
    mark(true);
  };
  const t = book.clock.find((r: any) => r.sceneId === sceneId);
  const items = ops.data.plan.scenes;
  const history = book.plans.filter(
    (p: any) =>
      p.shots.length === draft.length && p.shots.every((s: any, n: number) => s.sceneId === draft[n].sceneId),
  );
  return (
    <section className="cc-plan">
      <div className="cc-line">
        <h3>全片节奏</h3>
        <small>
          {book.saved ? '已保存的编排' : '按口播生成的草案'} · {draft.length} 镜
        </small>
      </div>
      <div className="cc-strip">
        {draft.map((s, i) => {
          const c = book.clock.find((r: any) => r.sceneId === s.sceneId);
          return (
            <button
              key={s.sceneId}
              title={s.subject + ' · ' + s.pace}
              aria-label={'切换至第 ' + (i + 1) + ' 镜'}
              data-pace={s.pace}
              aria-pressed={s === shot}
              style={{flexGrow: Math.max(1, c?.endMs - c?.startMs || 1)}}
              onClick={() => select(s.sceneId)}
            >
              {i + 1}
            </button>
          );
        })}
      </div>
      <div className="cc-line">
        <small>浅色舒缓 · 中色平稳 · 深色紧凑</small>
        <small>
          {stamp(t?.startMs || 0)} — {stamp(t?.endMs || 0)}
        </small>
      </div>
      <blockquote>{items.find((s: any) => s.id === sceneId)?.intent}</blockquote>
      <div className="cc-fields">
        {(
          [
            ['subject', '视觉主体'],
            ['intent', '本镜讲清什么'],
            ['action', '物件与动作'],
            ['handoff', '怎样接到下一镜'],
            ['sound', '声音设计'],
            ['reference', '选材与参考'],
          ] as const
        ).map(([k, title]) => (
          <label key={k}>
            {title}
            <textarea rows={2} maxLength={600} value={shot[k] ?? ''} onChange={(e) => change(k, e.target.value)} />
          </label>
        ))}
        <label>
          节奏
          <select value={shot.pace} onChange={(e) => change('pace', e.target.value)}>
            {['舒缓', '平稳', '紧凑'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          实现方式
          <select value={shot.engine} onChange={(e) => change('engine', e.target.value)}>
            {['实拍', 'Remotion', 'Three.js', 'Blender', 'C++', 'Metal', 'HyperFrames', '外部视频'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="cc-actions">
        <button
          className="cc-primary"
          disabled={disabled}
          onClick={() =>
            void run(async () => {
              await save({action: 'plan', shots: draft.map((r) => ({...r, reference: r.reference || undefined}))});
              mark(false);
            }, '编排已保存。Codex 制作时可读取，已有画面不变。')
          }
        >
          保存全片编排
        </button>
        {dirty && (
          <button
            onClick={() => {
              setDraft(book.shots);
              mark(false);
            }}
          >
            放弃本轮修改
          </button>
        )}
        {history.length > 1 && (
          <select
            aria-label="载入历史编排"
            value=""
            onChange={(e) => {
              const p = history.find((p: any) => p.id === e.target.value);
              if (p) {
                setDraft(p.shots);
                mark(true);
              }
            }}
          >
            <option value="">载入历史编排</option>
            {history.map((p: any) => (
              <option key={p.id} value={p.id}>
                {new Date(p.at).toLocaleString()}
              </option>
            ))}
          </select>
        )}
      </div>
      <details>
        <summary>通读全片 · 查看衔接与重复</summary>
        {draft.map((s, n) => (
          <article key={s.sceneId}>
            <strong>
              {n + 1}. {s.subject} · {s.engine} · {s.pace}
            </strong>
            <p>{s.action}</p>
            <small>{s.handoff}</small>
            {n > 0 && s.action === draft[n - 1].action && (
              <p className="cc-warning">与上一镜的动作相同，核对是否有意延续。</p>
            )}
          </article>
        ))}
      </details>
    </section>
  );
}
export function AssetImport({ops, kind, done}: {ops: DeskOps; kind: string; done: (id: string) => void}) {
  const {disabled, run, save, upload} = ops;
  return (
    <label>
      导入{kind}
      <input
        type="file"
        disabled={disabled}
        accept={kind === '配乐' ? '.wav,.mp3,.aac,.flac,.m4a,.ogg' : '.mp4,.webm,.mov'}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          e.target.value = '';
          void run(async () => {
            const v = await save({action: 'asset', name: file.name, kind, path: await upload(file)});
            done(v.id);
          }, '素材已保存在本工程。');
        }}
      />
    </label>
  );
}

export function Experience({ops}: {ops: DeskOps}) {
  const {book, sceneId, save, run, disabled} = ops;
  const [q, setQ] = useState(''),
    [category, setCategory] = useState('导演');
  const fields = {
    title: '经验名称',
    when: '适合什么任务',
    avoid: '不应怎样使用',
    composition: '构图与主体',
    motion: '动作与触发点',
    sound: '声音',
    transition: '镜头交接',
    implementation: '实现与调整方法',
  };
  const [row, setRow] = useState<Record<string, string>>({});
  const all = [...book.lessons]
    .reverse()
    .concat(book.shared.filter((s: any) => !book.lessons.some((l: any) => l.id === s.id)));
  return (
    <section>
      <h3>创作经验</h3>
      <input
        aria-label="搜索经验"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="搜索适用场景、动作、否决原因…"
      />
      <details>
        <summary>从所选镜头记录经验</summary>
        <div className="cc-fields">
          <label>
            类型
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              {['导演', '造型', '动作', '声音', '否决案例', '返修经验'].map((kind) => (
                <option key={kind}>{kind}</option>
              ))}
            </select>
          </label>
          {Object.entries(fields).map(([key, name]) => (
            <label key={key}>
              {name}
              <input
                maxLength={600}
                value={row[key] || ''}
                onChange={(e) => setRow({...row, [key]: e.target.value})}
              />
            </label>
          ))}
        </div>
        <button
          disabled={disabled || !row.title?.trim() || !row.when?.trim()}
          onClick={() =>
            void run(async () => {
              await save({
                action: 'lesson',
                lesson: {
                  category,
                  ...Object.fromEntries(Object.keys(fields).map((k) => [k, row[k]?.trim() || '未指定'])),
                },
                sceneId,
              });
              setRow({});
            })
          }
        >
          保存为本片候选
        </button>
      </details>
      {!all.length && (
        <p className="cc-blank">
          参考片的分析结果和手动记录的镜头经验将显示在这里。只有你选定的经验会用于后续编排。
        </p>
      )}
      {all
        .filter((l: any) => JSON.stringify(l).toLowerCase().includes(q.toLowerCase()))
        .map((l: any) => {
          const local = book.lessons.some((x: any) => x.id === l.id),
            shared = book.shared.some((x: any) => x.id === l.id);
          const vote = (action: string) => run(() => save({action, id: l.id, confirm: true}));
          return (
            <article key={l.id}>
              <small>
                {l.category} · {shared ? '跨项目采用' : l.adopted ? '本片采用' : '待选择'}
              </small>
              <h4>{l.title}</h4>
              <p>{l.when}</p>
              <details>
                <summary>查看做法与依据</summary>
                {Object.entries(fields)
                  .slice(2)
                  .map(([k, v]) => (
                    <p key={k}>
                      <b>{v}　</b>
                      {l[k]}
                    </p>
                  ))}
                {l.source && <LinkedPlayer src={l.source.url} previous={l.previous?.url} />}
              </details>
              <div className="cc-actions">
                {local && (
                  <button disabled={disabled} onClick={() => vote(l.adopted ? 'withdraw' : 'adopt')}>
                    {l.adopted ? '取消本片采用' : '本片采用'}
                  </button>
                )}
                {shared ? (
                  <button disabled={disabled} onClick={() => vote('unshare')}>
                    撤回跨项目采用
                  </button>
                ) : (
                  l.adopted && (
                    <button
                      disabled={disabled}
                      onClick={() => {
                        if (confirm('将这条文字经验用于本机其他项目？请确认不含私密内容。不会共享素材。'))
                          void vote('share');
                      }}
                    >
                      用于今后项目
                    </button>
                  )
                )}
              </div>
            </article>
          );
        })}
    </section>
  );
}

export function SoundDesign({ops, tasks}: {ops: DeskOps; tasks: any[]}) {
  const {book, run, save, disabled, data} = ops;
  const [cues, setCues] = useState<SoundCue[]>([]),
    [music, setMusic] = useState(''),
    [result, setResult] = useState<any>();
  const [at, setAt] = useState(0),
    [type, setType] = useState<SoundCue['type']>('提示'),
    [len, setLen] = useState(350),
    [gain, setGain] = useState(-10);
  const bed = book.assets.find((s: any) => s.id === music);
  const target = book.shots.length
    ? Math.round(
        book.shots.reduce((a: number, v: Direction) => a + {舒缓: 76, 平稳: 98, 紧凑: 126}[v.pace], 0) /
          book.shots.length,
      )
    : 98;
  const distance = (b: any) => (b.profile?.bpm ? Math.abs(b.profile.bpm - target) : Infinity);
  const library = book.assets
    .filter((v: any) => v.kind === '配乐')
    .sort((a: any, b: any) => distance(a) - distance(b));
  const suggested = tasks.find((t) => t.current && t.report?.cues.length)?.report.cues;
  return (
    <section>
      <h3>声音设计</h3>
      <p>保留剪后原声，配乐随人声自动降低。动作音效按画面时间合成，可在制作台分轨试听与绑定。</p>
      <div className="cc-fields">
        <AssetImport ops={ops} kind="配乐" done={setMusic} />
        <label>
          配乐
          <select value={music} onChange={(e) => setMusic(e.target.value)}>
            <option value="">不添加配乐</option>
            {library.map((v: any) => (
              <option key={v.id} value={v.id}>
                {v.name}
                {v.profile?.bpm ? ' · 约 ' + v.profile.bpm + ' BPM' : ''}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!!library.length && (
        <p>
          <small>按全片节奏建议约 {target} BPM。前 75 秒节拍估算只用于排序，情绪和人声衔接请实际试听。</small>
        </p>
      )}
      {library[0]?.profile?.bpm && (
        <button onClick={() => setMusic(library[0].id)}>选用最接近的节奏 · {library[0].name}</button>
      )}
      {bed && (
        <>
          <audio key={bed.id} controls src={bed.url} />
          <small>
            {bed.profile?.bpm ? '节拍约 ' + bed.profile.bpm + ' BPM' : '未探测到稳定节拍'}
            {bed.profile ? ' · 平均电平 ' + bed.profile.levelDb + ' dBFS' : ''}
          </small>
        </>
      )}
      {!!data.timelineEvents.length && (
        <label>
          跟随口播动作
          <select value="" onChange={(e) => setAt(Number(e.target.value))}>
            <option value="">选择事件</option>
            {data.timelineEvents
              .filter((e: any) => e.timeMs != null)
              .map((e: any, n: number) => (
                <option key={n} value={Math.round(e.timeMs)}>
                  {stamp(e.timeMs)} · {e.label}
                </option>
              ))}
          </select>
        </label>
      )}
      <div className="cc-fields">
        <label>
          起点（秒）
          <input
            type="number"
            min={0}
            step={0.01}
            value={at / 1000}
            onChange={(e) => setAt(Math.round(+e.target.value * 1000))}
          />
        </label>
        <label>
          动作
          <select value={type} onChange={(e) => setType(e.target.value as SoundCue['type'])}>
            {['提示', '落点', '划过', '压低配乐', '留白'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          时长（毫秒）
          <input type="number" min={40} max={60000} value={len} onChange={(e) => setLen(+e.target.value)} />
        </label>
        <label>
          增益（dB）
          <input type="number" min={-48} max={0} value={gain} onChange={(e) => setGain(+e.target.value)} />
        </label>
      </div>
      <div className="cc-actions">
        <button
          onClick={() => setCues([...cues, {atMs: at, durationMs: len, type, gainDb: gain, reason: '手动调整'}])}
        >
          添加动作
        </button>
        {suggested && <button onClick={() => setCues([...suggested])}>载入本版听审建议</button>}
      </div>
      {cues.map((c, i) => (
        <div className="cc-line" key={i}>
          <span>
            {stamp(c.atMs)} · {c.type} · {c.durationMs} ms · {c.gainDb} dB
          </span>
          <button onClick={() => setCues(cues.filter((_, n) => n !== i))}>移除</button>
        </div>
      ))}
      <button
        className="cc-primary"
        disabled={disabled || (!music && !cues.length)}
        onClick={() =>
          void run(
            async () => setResult(await save({action: 'sound', musicId: music, cues})),
            '已生成独立混音，未替换原声。',
          )
        }
      >
        生成试听混音
      </button>
      {result && (
        <>
          <h4>{result.name}</h4>
          <audio controls src={result.url} />
        </>
      )}
    </section>
  );
}
