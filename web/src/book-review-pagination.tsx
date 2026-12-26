import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, messageOf } from './api';
import { number } from './labels';
import type { ReviewPage } from './book-review-api';

const pageSize = 10;
export function usePage<T, P extends ReviewPage<T> = ReviewPage<T>>(path: string, revision: number | string, bind?: (page: P) => string) {
  const [offset, updateOffset] = useState(0), [retry, setRetry] = useState(0);
  // Byte-bounded APIs may return fewer rows than the requested page size.
  const [visited, setVisited] = useState([0]);
  const setOffset = (next: number) => {
    setVisited(previous => { const index = previous.indexOf(next); return index < 0 ? [...previous, next] : previous.slice(0, index + 1); });
    updateOffset(next);
  };
  const [result, setResult] = useState<{ key: string; page: P }>(), [error, setError] = useState<{ key: string; message: string }>();
  const key = `${path}:${offset}`;
  const frozen = useRef({ path, query: '' });
  useEffect(() => {
    const abort = new AbortController();
    if (frozen.current.path !== path) frozen.current = { path, query: '' };
    const boundPath = frozen.current.query ? `${path}${path.includes('?') ? '&' : '?'}${frozen.current.query}` : path;
    void api<P>(`${boundPath}${boundPath.includes('?') ? '&' : '?'}offset=${offset}&limit=${pageSize}`, { signal: abort.signal }).then(page => {
      if (!abort.signal.aborted) {
        if (bind && !frozen.current.query) frozen.current.query = bind(page);
        setResult({ key, page }); setError(undefined);
      }
    }).catch(reason => { if (!abort.signal.aborted) setError({ key, message: messageOf(reason) }); });
    return () => abort.abort();
  }, [path, offset, revision, retry, key, bind]);
  return { page: result?.key === key ? result.page : undefined, error: error?.key === key ? error.message : '', offset, setOffset, previousOffset: visited.at(-2) ?? 0, retry: () => setRetry(value => value + 1) };
}
export function Pager({ page, offset, change, label, previousOffset }: { page: ReviewPage<unknown>; offset: number; change: (value: number) => void; label: string; previousOffset?: number }) {
  return <nav className="book-review-pager" aria-label={label}><button disabled={!offset} onClick={() => change(previousOffset ?? Math.max(0, offset - pageSize))}>上一页</button><span>{page.total ? `${number(offset + 1)}–${number(offset + page.items.length)}` : '0'} / 共 {number(page.total)} 条</span><button disabled={page.nextOffset === null} onClick={() => { if (page.nextOffset !== null) change(page.nextOffset); }}>下一页</button></nav>;
}
export function PageState({ error, retry, children }: { error: string; retry: () => void; children: ReactNode }) {
  return <>{error ? <div className="error-text" role="alert">{error} <button onClick={retry}>重新读取</button></div> : null}{children}</>;
}
