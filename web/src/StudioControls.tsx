import { useEffect, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { Feather, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

// Customizable native selects bubble Escape from the focused <option>.
// Leave that key to the picker so it won't also dismiss the containing UI.
export function isDismissKey(event: globalThis.KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return false;
  if (event.target instanceof HTMLOptionElement) return false;
  return !(event.target instanceof HTMLSelectElement && CSS.supports('selector(select:open)') && event.target.matches(':open'));
}

type Choice<T extends string> = { id: T; label: string; icon?: LucideIcon };

// The highlight is a single surface shared by this group alone. The text and
// focus ring stay on the actual buttons, including during a quick reversal.
export function ChoiceStrip<T extends string>({ label, choices, value, onChoose, className, iconsOnly = false, disabled = false, role = 'group' }: {
  label: string; choices: readonly Choice<T>[]; value: T; onChoose: (id: T) => void; className: string; disabled?: boolean; iconsOnly?: boolean; role?: 'group' | 'navigation';
}) {
  const index = choices.findIndex(item => item.id === value);
  function move(event: KeyboardEvent<HTMLButtonElement>, current: number) {
    const n = choices.length;
    const target = event.key === 'ArrowRight' ? (current + 1) % n : event.key === 'ArrowLeft' ? (current + n - 1) % n
      : event.key === 'Home' ? 0 : event.key === 'End' ? n - 1 : -1;
    if (target < 0 || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.currentTarget.parentElement?.querySelectorAll('button')[target]?.focus();
    if (target !== current) onChoose(choices[target].id);
  }
  return <div className={'choice-strip ' + className} role={role} aria-label={label}
    style={{ '--index': Math.max(0, index), '--count': choices.length } as CSSProperties}>
    {choices.map(({ id, label: name, icon: Icon }, i) => <button key={id} type="button" disabled={disabled} aria-label={name}
      title={iconsOnly ? name : undefined} aria-pressed={id === value} className={id === value ? 'active' : ''}
      onClick={() => onChoose(id)} onKeyDown={event => move(event, i)}>
      {Icon ? <Icon size={15} aria-hidden="true"/> : null}{iconsOnly ? null : name}
    </button>)}
  </div>;
}

export function useViewSetting<T extends string>(key: string, values: readonly T[], fallback: T) {
  const [value, set] = useState<T>(() => {
    try { return values.find(candidate => candidate === localStorage.getItem('novelcreater:' + key)) ?? fallback; }
    catch { return fallback; }
  });
  return [value, (next: T) => {
    set(next);
    try { localStorage.setItem('novelcreater:' + key, next); } catch { /* Private windows may disable storage. */ }
  }] as const;
}

export interface RailItem { label: string; short?: string; icon: LucideIcon; active?: boolean; run: () => void }
export function NavigationRail({ primary, utility }: { primary: RailItem[]; utility: RailItem[] }) {
  const [width, setWidth] = useViewSetting('navigation', ['open', 'closed'] as const, 'closed');
  const expanded = width === 'open';
  const [interactive, setInteractive] = useState(false);
  useEffect(() => setInteractive(true), []);
  const render = ({ label, short, icon: Icon, active, run }: RailItem) =>
    <button key={label} type="button" aria-current={active ? 'page' : undefined} aria-label={label}
      className={'rail-button' + (active ? ' selected' : '')} onClick={run}>
      <Icon size={20} strokeWidth={active ? 1.85 : 1.6} aria-hidden="true"/><span>{label}</span>
      {short && <span className="rail-short" aria-hidden="true">{short}</span>}
    </button>;
  return <nav className="global-rail" aria-label="工作区导航" data-expanded={expanded} data-ready={interactive}>
    <button type="button" className="rail-button rail-toggle" aria-expanded={expanded} aria-label={expanded ? '收起导航栏' : '展开导航栏'}
      onClick={() => setWidth(expanded ? 'closed' : 'open')}>
      <span className="rail-mark" aria-hidden="true"><Feather size={21} strokeWidth={1.55}/><PanelLeftOpen size={19} strokeWidth={1.6}/></span>
      <span>NovelCreater</span><PanelLeftClose className="rail-close" size={17} strokeWidth={1.6}/>
    </button>
    {primary.map(render)}
    <div className="rail-spacer"/>
    {utility.map(render)}
  </nav>;
}
