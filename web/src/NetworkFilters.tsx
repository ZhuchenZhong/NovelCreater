import { useId, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import type { CanonLayer } from '../../src/core/types';
import type { NetworkBrowseScopeInput, NetworkEvidenceFilter, NetworkFilterOptionsPage } from '../../src/network/query-types';
import type { TemporalRelation, TimeFrame } from '../../src/temporal/types';
import { layerLabels } from './labels';
import { useNetworkRequest } from './network-api';

interface Props {
  projectId: string;
  scope: NetworkBrowseScopeInput;
  scopeKey: string;
  value: NetworkEvidenceFilter;
  onChange: (value: NetworkEvidenceFilter) => void;
}
type Option = NetworkFilterOptionsPage['options'][number];
type OptionKind = 'holders' | 'timeframes';
type FixedScope = Pick<Props, 'projectId' | 'scope' | 'scopeKey'>;
const layers: CanonLayer[] = ['fact', 'knowledge', 'belief', 'reader', 'plan', 'rule', 'promise'];
const relations: TemporalRelation[] = ['match', 'uncertain', 'incomparable', 'outside'];
const relationLabels: Record<TemporalRelation, string> = { match: '时间相符', uncertain: '时间未确定', incomparable: '时间不可比', outside: '时点之外' };
const frameKey = (frame: TimeFrame) => JSON.stringify([frame.worldId, frame.axisId, frame.coordinateSystem]);
const frameLabel = (frame: TimeFrame) => `${frame.worldId} / ${frame.axisId}`;
const optionKey = (option: Option) => option.kind === 'holder' ? option.holder.id : frameKey(option.frame);
const optionLabel = (option: Option) => option.kind === 'holder' ? option.holder.label : frameLabel(option.frame);
const toggle = <T,>(items: T[], item: T) => items.includes(item) ? items.filter(value => value !== item) : [...items, item];

interface Draft {
  layers: CanonLayer[];
  holderId?: string;
  holderLabel?: string;
  frame?: TimeFrame;
  frameLabel?: string;
  at: string;
  relations: TemporalRelation[];
  order: 'reading' | 'world';
}
function draftFrom(value: NetworkEvidenceFilter, previous?: Draft): Draft {
  const sameFrame = value.time && previous?.frame && frameKey(value.time.frame) === frameKey(previous.frame);
  return {
    layers: value.layers ?? [], holderId: value.holderId,
    holderLabel: value.holderId === previous?.holderId ? previous?.holderLabel : undefined,
    frame: value.time?.frame, frameLabel: sameFrame ? previous?.frameLabel : undefined,
    at: value.time?.at === undefined ? '' : String(value.time.at),
    relations: value.time?.relations ?? ['match'], order: value.time?.order ?? 'reading',
  };
}
function draftFilter(draft: Draft): NetworkEvidenceFilter {
  return {
    ...(draft.layers.length ? { layers: layers.filter(layer => draft.layers.includes(layer)) } : {}),
    ...(draft.holderId ? { holderId: draft.holderId } : {}),
    ...(draft.frame ? { time: { frame: draft.frame, ...(draft.at.trim() ? { at: Number(draft.at),
      relations: relations.filter(relation => draft.relations.includes(relation)) } : {}), order: draft.order } } : {}),
  };
}

/** A new reading scope discards its drafts, selected labels and pending option requests. */
export function NetworkFilters(props: Props) {
  return <FilterForm key={`${props.projectId}:${props.scopeKey}:${JSON.stringify(props.scope)}`} {...props}/>;
}
function FilterForm({ projectId, scope, scopeKey, value, onChange }: Props) {
  const [draft, setDraft] = useState(() => draftFrom(value));
  const [previousValue, setPreviousValue] = useState(JSON.stringify(value));
  const [error, setError] = useState(''), [pickerEpoch, setPickerEpoch] = useState(0);
  const serialized = JSON.stringify(value);
  // Synchronize an externally replaced applied filter before children render;
  // labels from this exact scope survive our own Apply action.
  if (previousValue !== serialized) {
    setPreviousValue(serialized); setDraft(draftFrom(value, draft)); setError('');
  }
  const fixed = { projectId, scope, scopeKey };
  const appliedCount = [value.layers?.length, value.holderId, value.time].filter(Boolean).length;
  const dirty = JSON.stringify(draftFilter(draft)) !== JSON.stringify(draftFilter(draftFrom(value)));
  function apply() {
    if (draft.frame && draft.at.trim() && (!Number.isFinite(Number(draft.at)) || Math.abs(Number(draft.at)) > Number.MAX_SAFE_INTEGER)) {
      setError('故事坐标需为有效数字，可使用负数或小数；过大的数值无法精确表示。'); return;
    }
    if (draft.frame && draft.at.trim() && !draft.relations.length) { setError('请至少保留一种时间匹配类别。'); return; }
    setError(''); onChange(draftFilter(draft));
  }
  function clear() {
    setDraft(draftFrom({})); setError(''); setPickerEpoch(value => value + 1); onChange({});
  }
  return <section className="network-filters" aria-label="关系与进展筛选">
    <div className="network-filter-heading"><h3>关系与进展筛选</h3><span className="network-filter-status" role="status">{appliedCount ? `已应用 ${appliedCount} 类条件` : '尚未限定声明类别、持有者或时间'}</span></div>
    <p>仅筛选关系与进展的依据声明。对象与故事线仍用作导航，显示在这里不表示某个人物知道它们。</p>
    <form className="network-filter-form" onSubmit={event => { event.preventDefault(); apply(); }}>
      <fieldset><legend>声明类别</legend><div className="network-filter-checks">{layers.map(layer => <label className="network-filter-check" key={layer}><input type="checkbox" checked={draft.layers.includes(layer)} onChange={() => setDraft(value => ({ ...value, layers: toggle(value.layers, layer) }))}/>{layerLabels[layer]}</label>)}</div><p className="network-small">不勾选则不限类别；人物信念、计划与叙事承诺不等于已发生的事实。</p></fieldset>
      <div className="network-filter-grid">
        <OptionPicker key={`holders:${pickerEpoch}`} fixed={fixed} kind="holders" selectedKey={draft.holderId} selectedLabel={draft.holderLabel}
          select={option => { if (option.kind === 'holder') setDraft(value => ({ ...value, holderId: option.holder.id, holderLabel: option.holder.label })); }}
          clear={() => setDraft(value => ({ ...value, holderId: undefined, holderLabel: undefined }))}/>
        <OptionPicker key={`timeframes:${pickerEpoch}`} fixed={fixed} kind="timeframes" selectedKey={draft.frame ? frameKey(draft.frame) : undefined} selectedLabel={draft.frameLabel ?? (draft.frame ? frameLabel(draft.frame) : undefined)}
          select={option => { if (option.kind === 'timeframe') setDraft(value => ({ ...value, frame: option.frame, frameLabel: frameLabel(option.frame) })); }}
          clear={() => setDraft(value => ({ ...value, frame: undefined, frameLabel: undefined, at: '', relations: ['match'], order: 'reading' }))}/>
      </div>
      {draft.holderId ? <p className="network-small">按所选持有者的声明筛选；不会把关联对象或其他人的所知自动算作此人的认知。</p> : null}
      {draft.frame ? <div className="network-filter-time">
        <p className="network-small">时间按声明成立的时期筛选；人物认知存在的时期，不是其谈到的时期。</p>
        <div className="network-filter-grid"><div className="network-filter-field"><label>故事坐标<input type="number" step="any" value={draft.at} onChange={event => setDraft(value => ({ ...value, at: event.target.value }))} placeholder="可留空，支持负数与小数"/></label></div>
          <div className="network-filter-field"><label>排列方式<select value={draft.order} onChange={event => setDraft(value => ({ ...value, order: event.target.value as Draft['order'] }))}><option value="reading">按阅读记录章</option><option value="world">按故事时间的已知起点</option></select></label></div></div>
        <fieldset disabled={!draft.at.trim()}><legend>时间匹配</legend><div className="network-filter-checks">{relations.map(relation => <label className="network-filter-check" key={relation}><input type="checkbox" checked={draft.relations.includes(relation)} onChange={() => setDraft(value => ({ ...value, relations: toggle(value.relations, relation) }))}/>{relationLabels[relation]}</label>)}</div></fieldset>
        {!draft.at.trim() ? <p className="network-small">故事坐标留空时不按时点筛选；输入坐标后可选择时间匹配类别。</p> : null}
        <p className="network-small">未知与不可比时间不会被推断成否定。按故事时间排列只比较已知起点，不保证区间互不重叠。</p>
      </div> : <p className="network-small">选择已有时间参照后，可限定故事坐标或按已知起点排列；不自行把坐标换算为日期。</p>}
      {error ? <p className="error-text" role="alert">{error}</p> : null}
      <div className="network-filter-actions"><button type="submit" className="primary">应用筛选</button><button type="button" onClick={clear}>清除筛选</button>{dirty ? <span>条件已修改，应用后更新结果。</span> : null}</div>
    </form>
  </section>;
}

function OptionPicker({ fixed, kind, selectedKey, selectedLabel, select, clear }: {
  fixed: FixedScope; kind: OptionKind; selectedKey?: string; selectedLabel?: string;
  select: (option: Option) => void; clear: () => void;
}) {
  const [open, setOpen] = useState(false), [text, setText] = useState('');
  const [search, setSearch] = useState({ text: '', epoch: 0 });
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId(), label = kind === 'holders' ? '认知持有者' : '时间参照';
  function searchOptions() { setSearch(value => ({ text: text.trim(), epoch: value.epoch + 1 })); }
  return <div className="network-filter-field">
    <div className="network-filter-label" id={`${id}-label`}>{label}</div>
    <div className="network-filter-picker-actions"><button ref={trigger} type="button" className="network-filter-picker-trigger" aria-labelledby={`${id}-label`} aria-expanded={open} aria-controls={`${id}-options`} onClick={() => setOpen(value => !value)}><span>{selectedKey ? selectedLabel ?? `已选择${label}` : `不限${label}`}</span><ChevronDown size={15}/></button>{selectedKey ? <button type="button" className="network-filter-clear" aria-label={`清除${label}`} onClick={clear}>清除</button> : null}</div>
    {open ? <div className="network-filter-options" id={`${id}-options`}>
      <div className="network-filter-search"><label>搜索{label}<input maxLength={200} value={text} onChange={event => setText(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (!event.nativeEvent.isComposing) searchOptions(); } }} placeholder={kind === 'holders' ? '名称或已知别名' : '时间参照名称'}/></label><button type="button" aria-label={`搜索${label}选项`} onClick={searchOptions}><Search size={14}/>搜索</button></div>
      <OptionsPage key={`${search.text}:${search.epoch}`} fixed={fixed} kind={kind} text={search.text} selectedKey={selectedKey} select={option => { select(option); setOpen(false); trigger.current?.focus(); }} retry={searchOptions}/>
    </div> : null}
  </div>;
}
function OptionsPage({ fixed, kind, text, selectedKey, select, retry }: {
  fixed: FixedScope; kind: OptionKind; text: string; selectedKey?: string;
  select: (option: Option) => void; retry: () => void;
}) {
  const [cursors, setCursors] = useState<Array<string | undefined>>([undefined]), [index, setIndex] = useState(0);
  const result = useNetworkRequest<NetworkFilterOptionsPage>(fixed.projectId, 'filter-options', {
    scope: fixed.scope, scopeKey: fixed.scopeKey, kind, ...(text ? { text } : {}),
    ...(cursors[index] ? { cursor: cursors[index] } : {}), limit: 12, maxBytes: 16 * 1024,
  });
  const label = kind === 'holders' ? '认知持有者' : '时间参照';
  function next() {
    const cursor = result.data?.page.nextCursor;
    if (cursor) { setCursors(values => [...values.slice(0, index + 1), cursor]); setIndex(index + 1); }
  }
  if (result.error) return <div className="network-problem" role="alert"><p>{result.error}</p><p>阅读范围发生变化时，请刷新故事网络后重新选择。</p><button type="button" onClick={retry}>重新读取{label}</button></div>;
  if (!result.data) return <p className="network-loading" role="status">正在读取{label}…</p>;
  const page = result.data;
  return <>
    <ul className="network-filter-option-list" aria-label={`${label}选项`}>{page.options.map(option => <li key={optionKey(option)}><button type="button" aria-pressed={optionKey(option) === selectedKey} onClick={() => select(option)}><span>{optionLabel(option)}</span>{option.kind === 'timeframe' ? <small>{option.frame.coordinateSystem}</small> : <>{option.description ? <small>{option.description}</small> : null}{option.holder.status !== 'active' ? <small>{option.holder.status === 'retracted' ? '对象记录已撤回，历史声明仍可查看' : '对象资料缺失'}</small> : null}</>}</button></li>)}</ul>
    {!page.options.length ? <p className="network-empty-note">当前范围没有匹配的{label}；可换一个搜索词或阅读范围。</p> : null}
    <div className="network-page-controls"><span>第 {index + 1} 页 · 本页 {page.options.length} 项</span><div><button type="button" aria-label={`上一页${label}`} disabled={index === 0} onClick={() => setIndex(value => value - 1)}><ChevronLeft size={14}/>上一页</button><button type="button" aria-label={`下一页${label}`} disabled={!page.page.nextCursor} onClick={next}>下一页<ChevronRight size={14}/></button></div>{page.page.skipped ? <p>{page.page.skipped} 项超出单页容量，未在这里显示。</p> : null}{page.page.truncated && !page.page.nextCursor ? <p>部分选项尚未显示，可缩小搜索范围。</p> : null}</div>
  </>;
}
