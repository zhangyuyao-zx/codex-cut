import React, {forwardRef, useState, useEffect} from 'react';

export const ReviewVideo = forwardRef<HTMLVideoElement, React.VideoHTMLAttributes<HTMLVideoElement>>(
  function ReviewVideo({src, onError, ...props}, ref) {
    const [alt, setAlt] = useState<{src: string; url: string} | null>(null),
      [retry, setRetry] = useState(0),
      [busy, setBusy] = useState(false),
      [error, setError] = useState('');
    const url = alt?.src === src ? alt?.url : src;
    useEffect(() => {
      setError('');
    }, [src]);
    async function convert() {
      setBusy(true);
      try {
        const {token} = await (await fetch('/api/bootstrap')).json();
        const response = await fetch('/api/production/studio/director', {
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'X-Workbench-Token': token},
          body: JSON.stringify({action: 'compatibility', url: src}),
        });
        const output = await response.json();
        if (!response.ok) throw Error(output.error);
        setAlt({src: src!, url: output.url});
        setError('');
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    }
    return (
      <>
        <video
          {...props}
          playsInline
          ref={ref}
          key={String(url) + retry}
          src={url}
          onError={(e) => {
            const code = e.currentTarget.error?.code;
            setError(
              code === 2
                ? '未能读取媒体，请检查本地服务。'
                : code === 3
                  ? '画面解码失败。'
                  : code === 4
                    ? '文件失效或当前浏览器不支持该格式。'
                    : '播放中断，请重新加载。',
            );
            onError?.(e);
          }}
        />
        {error && (
          <div className="cc-player-error" role="alert">
            {error}
            <button
              type="button"
              onClick={() => {
                setAlt(null);
                setError('');
                setRetry((v) => v + 1);
              }}
            >
              重新加载
            </button>
            {src && /^\/(production|cut)-media\//.test(src) && (
              <button type="button" disabled={busy} onClick={() => void convert()}>
                {busy ? '生成中…' : '生成兼容预览'}
              </button>
            )}
            {src && (
              <a href={src} download>
                下载原文件
              </a>
            )}
          </div>
        )}
        {!error && url !== src && <small>正在播放兼容副本，正式输出保持原文件。</small>}
      </>
    );
  },
);
