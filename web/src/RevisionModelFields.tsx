import { useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import type { Connection } from './types';
import { BudgetFields, defaultRequestLimit } from './WritingControl';
import type { BudgetDraft } from './WritingControl';

export type RevisionSettings = { source: string; budget?: BudgetDraft };

// The same ID can be edited in another window. Keep only the public identity in memory.
function choices(connections: Connection[], allowFixture: boolean) {
  const options = connections.filter(item => item.kind !== 'api' || item.hasCredential).map(item => {
    const identity = item.kind === 'api' ? [item.revision, item.profile.protocol, item.profile.baseUrl]
      : item.kind === 'chatgpt' ? item.profile.registrationId : item.kind === 'local' ? item.profile.provider : item.profile.accountId;
    const source = JSON.stringify([item.kind, item.id, item.profile.modelId, identity]);
    const channel = item.kind === 'chatgpt' ? 'ChatGPT 套餐' : item.kind === 'copilot' ? 'Copilot 订阅' : item.kind === 'local' ? '订阅' : 'API';
    const label = [...new Set([item.displayName, channel, item.profile.modelId].filter(Boolean))].join(' · ');
    return { source, id: item.id, label };
  });
  if (allowFixture) options.push({ source: 'fixture', id: 'fixture', label: '离线验证（模拟）' });
  return options;
}

export function useRevisionModel(connections: Connection[], allowFixture: boolean, saved?: RevisionSettings, budget?: BudgetDraft) {
  const picker = useRef<HTMLSelectElement>(null);
  const options = choices(connections, allowFixture);
  const [initial] = useState<RevisionSettings>(() => ({ source: options[0]?.source ?? '', ...(budget ? { budget } : {}) }));
  const [edited, setEdited] = useState(saved);
  const settings = edited ?? initial;
  const selected = options.find(option => option.source === settings.source);
  const prompt = !options.length ? '请先配置模型连接' : settings.source ? '连接已变更，请重新选择' : '请选择修订模型';
  return {
    picker, options, selected, settings, prompt, edited: !!edited,
    select: (id: string) => {
      const option = options.find(option => option.id === id);
      if (option) setEdited({ ...settings, source: option.source });
    },
    setBudget: (budget: BudgetDraft) => setEdited({ ...settings, budget }),
    reset: () => setEdited(undefined),
    matches: (latest: Connection[]) => choices(latest, allowFixture).some(option => option.source === settings.source),
  };
}
type Model = ReturnType<typeof useRevisionModel>;

function ModelPicker({ model }: { model: Model }) {
  return <label>修订模型<select ref={model.picker} aria-label="修订模型" name="connectionId" required value={model.selected?.id ?? ''}
    onChange={event => model.select(event.target.value)}>
    {!model.selected ? <option value="" disabled>{model.prompt}</option> : null}
    {model.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
  </select></label>;
}

export function RevisionModelFields({ connections, allowFixture }: { connections: Connection[]; allowFixture: boolean }) {
  const model = useRevisionModel(connections, allowFixture);
  return <><ModelPicker model={model}/><BudgetFields/></>;
}

export function ChapterModelFields({ model }: { model: Model }) {
  const { budget } = model.settings;
  const limits = [budget && !budget.maxRequests ? '请填写请求上限' : `${budget?.maxRequests ?? defaultRequestLimit} 次`,
    budget?.incompleteTokens ? '请重新输入阈值' : budget?.maxTotalTokens && `${budget.maxTotalTokens} token 软阈值`,
    budget?.unknownUsagePolicy === 'allow-with-request-cap' && '用量未知时继续'].filter(Boolean).join(' · ');
  return <details className="model-disclosure" onInvalidCapture={event => { event.currentTarget.open = true; }}>
    <summary><SlidersHorizontal size={15} aria-hidden="true"/><span>
      <span className="sr-only">模型与预算 </span>
      <span role="status" className={model.selected ? 'model-name' : 'model-warning'}>{model.selected?.label ?? model.prompt}</span>
      <span className="model-limits">{limits}</span>
    </span></summary>
    <ModelPicker model={model}/>
    <BudgetFields budget={budget} onEdit={model.setBudget}/>
  </details>;
}
