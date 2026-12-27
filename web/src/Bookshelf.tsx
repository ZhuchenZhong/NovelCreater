import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ArrowUpDown, Bookmark, LayoutGrid, List, Plus, Search, X } from 'lucide-react';
import { ChoiceStrip, useViewSetting } from './StudioControls';
import { api, messageOf, projectPath } from './api';
import { coverPath, coverWorkspace } from './cover-api';
import { materialBrief } from './ProjectCreate';
import { useImagePreview } from './ImageAsset';
import { ImportBackupButton } from './ProjectBackups';
import { readingPlace, readingPlaces } from './reading-place';
import type { AcceptedChapter, Project } from './types';

interface ShelfProps {
  version: string; changes: () => void;
  projects: Project[];
  archived: boolean;
  images: boolean;
  open: (id: string) => void;
  create: () => void;
  importBackup: () => void;
  viewArchive: () => void;
}

const colors = ['olive', 'slate', 'sand', 'umber', 'fir', 'plum'];

function Jacket({ book, images }: { book: Project; images: boolean }) {
  const title = [...book.title];
  const pigment = title.reduce((sum, char) => sum + char.codePointAt(0)!, 0) % colors.length;
  const frame = useRef<HTMLSpanElement>(null);
  const [path, setPath] = useState('');
  const [visible, setVisible] = useState(false);
  const { url, error, setError } = useImagePreview(visible ? path : '');
  useEffect(() => {
    if (!images || !frame.current) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '150px' });
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, [images]);
  useEffect(() => {
    if (!visible || path) return;
    const abort = new AbortController();
    void coverWorkspace(book.id, abort.signal).then(({ current, restorationGeneration }) => {
      if (!abort.signal.aborted && current?.current && restorationGeneration === (book.restoration?.generation ?? 0)) {
        setPath(coverPath(book.id) + '/compositions/' + encodeURIComponent(current.composition.id) + '/view');
      }
    }).catch(() => { /* The title jacket also works when a cover is unavailable. */ });
    return () => abort.abort();
  }, [book.id, book.restoration?.generation, visible, path]);
  return <span ref={frame} className={'book-jacket ' + colors[pigment]} aria-hidden="true">
    {url && !error ? <img src={url} alt="" onError={() => setError('图片未能显示')}/> :
      <span>{title.length > 10 ? title.slice(0, 9).join('') + '…' : book.title}</span>}
  </span>;
}

function ContinueBook({ book, chapter, images, open }: { book: Project; chapter: number; images: boolean; open: ShelfProps['open'] }) {
  const [excerpt, setExcerpt] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!chapter) return;
    const abort = new AbortController();
    void api<{ chapter: AcceptedChapter }>(`${projectPath(book.id)}/chapters/${chapter}`, { signal: abort.signal })
      .then(({ chapter: item }) => {
        if (abort.signal.aborted) return;
        const text = item.text.replace(/^\s*第\s*\d+\s*章\s*(?:\r?\n|$)/u, '').trim();
        const first = text.split(/\r?\n/, 1)[0];
        setExcerpt([...(first.length >= 34 ? first : text)].slice(0, 180).join(''));
      }).catch(reason => { if (!abort.signal.aborted) setError(messageOf(reason)); });
    return () => abort.abort();
  }, [book.id, chapter, book.canonRevision]);
  const summary = excerpt || (book.brief !== materialBrief ? book.brief.slice(0, 320) : '');
  return <section className="recent-book" aria-label="继续写作">
    {images ? <Jacket book={book} images/> : <Bookmark size={17} strokeWidth={1.6}/>}
    <div className="book-intro">
      <div className="book-byline"><h2 title={book.title}>{book.title}</h2><span>第 {chapter} 章</span></div>
      {error ? <p className="shelf-warning" role="status">{error}</p> :
        summary ? <p className="book-excerpt">{summary}</p> : null}
    </div>
    <button className="continue-book" onClick={() => open(book.id)}>继续写作<ArrowRight size={15}/></button>
  </section>;
}

function VersionNotice({ version, changes, projects }: Pick<ShelfProps, 'version' | 'changes' | 'projects'>) {
  const [show, setShow] = useState(false);
  const seen = useRef('');
  useEffect(() => {
    if (!version || seen.current === version) return;
    seen.current = version;
    try {
      const key = 'novelcreater:last-version', previous = localStorage.getItem(key);
      // v0.1.0 predates this marker. Only recognize an old library when a
      // reading place and this installation have a book in common.
      const upgrade = previous ? /^0\.1\.\d+$/u.test(previous) : readingPlaces().some(place => projects.some(p => p.id === place.id));
      localStorage.setItem(key, version);
      setShow(version === '0.2.0' && upgrade);
    } catch { /* Change notes remain available from Software Updates. */ }
  }, [version, projects]);
  return show ? <aside className="shelf-update" aria-label="本次更新">
    <button className="text-button" onClick={() => { setShow(false); changes(); }}>
      v{version} · 正文编辑、连续阅读和选段改稿 <ArrowRight size={14}/>
    </button>
    <button className="icon-button" aria-label="收起更新提示" onClick={() => setShow(false)}><X size={14}/></button>
  </aside> : null;
}

export function Bookshelf({ version, changes, projects, archived, images, open, create, importBackup, viewArchive }: ShelfProps) {
  const [view, setView] = useViewSetting('bookshelf-view', ['grid', 'list'] as const, 'grid');
  const grid = view === 'grid';
  const [order, setOrder] = useViewSetting('bookshelf-order', ['recent', 'title', 'length'] as const, 'recent');
  const [query, setQuery] = useState('');
  const [places] = useState(readingPlaces);
  const books = projects.filter(project => Boolean(project.archive?.archived) === archived);
  const search = query.trim().toLocaleLowerCase();
  const result = books.filter(book => !search || [book.title, ...book.genres].some(text => text.toLocaleLowerCase().includes(search)));
  const opened = new Map(books.map(book => [book.id, readingPlace(book, places)?.opened ?? 0]));
  const recent = !archived && !search ? places.map(place => books.find(book =>
    book.id === place.id && book.acceptedChapterCount && readingPlace(book, [place]))).find(Boolean) ?? books.find(book => book.acceptedChapterCount) : undefined;
  const current = recent && readingPlace(recent, places)?.chapter;
  if (order === 'title') {
    const collator = new Intl.Collator('zh-CN', { numeric: true });
    result.sort((a, b) => collator.compare(a.title, b.title));
  } else if (order === 'length') result.sort((a, b) => b.acceptedChapterCount - a.acceptedChapterCount);
  else result.sort((a, b) => (opened.get(b.id) ?? 0) - (opened.get(a.id) ?? 0));
  const archiveOnly = !archived && !books.length && projects.length > 0;
  const actions = <div className="shelf-actions">
    <ImportBackupButton open={importBackup}/>
    <button className="primary" onClick={create}><Plus size={17}/>新建小说</button>
  </div>;
  return <section className="bookshelf" aria-label="小说书架">
    <header className="shelf-title">
      <div className="shelf-name">
        <h1>{archived ? '已归档' : '我的小说'}</h1>
        {books.length ? <span aria-live="polite" aria-atomic="true">{search ? result.length + ' / ' : ''}{books.length} 本</span> : null}
      </div>
      {books.length ? <div className="shelf-mode">
        <label className="book-search"><Search size={15}/><input aria-label="搜索小说" type="search" value={query}
          placeholder="搜索书名或题材" onChange={event => setQuery(event.target.value)}/></label>
        <label className="shelf-order">
          <ArrowUpDown size={14}/>
          <select aria-label="小说排序" value={order} onChange={event => setOrder(event.target.value as typeof order)}>
            <option value="recent">最近打开</option><option value="title">书名顺序</option><option value="length">章节最多</option>
          </select>
        </label>
        <ChoiceStrip className="view-switch" label="书架视图" value={view} onChoose={setView} iconsOnly
          choices={[{ id: 'grid', label: '封面视图', icon: LayoutGrid }, { id: 'list', label: '列表视图', icon: List }]}/>
      </div> : null}
      {books.length || archived ? actions : null}
    </header>
    {!archived && <VersionNotice version={version} changes={changes} projects={projects}/>}
    {!books.length ? <div className="empty-shelf">
      <img src="/books-and-pen.png" alt="" width="186" height="124"/>
      <h2>{archived ? '暂无归档小说' : archiveOnly ? '作品都已归档' : '书架还是空的'}</h2>
      {archiveOnly ? <button className="continue-book" onClick={viewArchive}>查看已归档的小说<ArrowRight size={16}/></button> : null}
      {!archived ? actions : null}
    </div> : <>
      {recent ? <ContinueBook key={recent.id + ':' + (recent.restoration?.generation ?? 0)} book={recent} images={images} open={open}
        chapter={current && current <= recent.acceptedChapterCount ? current : recent.acceptedChapterCount}/> : null}
      <ul className={grid ? 'shelf-list shelf-grid' : 'shelf-list'}>{result.map(book => {
        const place = readingPlace(book, places);
        return <li key={book.id + ':' + (book.restoration?.generation ?? 0)}>
          <button className="shelf-row" onClick={() => open(book.id)} aria-label={`${book.title} ${book.acceptedChapterCount} 章正式稿件`}>
            <Jacket book={book} images={images}/>
            <span className="book-record"><strong title={book.title}>{book.title}</strong>
              <span className="book-byline"><span>{book.genres.join(' · ')}</span><span>{book.acceptedChapterCount} 章</span>
                {place ? <time dateTime={new Date(place.opened).toISOString()}>上次打开 {new Date(place.opened).toLocaleDateString('zh-CN')}</time> : null}
              </span>
            </span>
            <ArrowRight className="open-indicator" size={17}/>
          </button>
        </li>;
      })}</ul>
      {!result.length ? <div className="no-books-found"><p>没有找到匹配的小说</p><button onClick={() => setQuery('')}><X size={14}/>清空搜索</button></div> : null}
    </>}
  </section>;
}
