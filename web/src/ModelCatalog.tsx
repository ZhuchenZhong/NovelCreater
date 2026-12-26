import { Combobox } from '@base-ui/react/combobox';
import { Check, ChevronsUpDown, Search } from 'lucide-react';
import './model-catalog.css';

type Model = { id: string; name: string };
type Props = {
  label: string;
  models: readonly Model[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  disabled?: boolean;
  hideLabel?: boolean;
};

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim();
function matches(item: Model, query: string) {
  const words = normalize(query);
  if (!words) return true;
  const text = normalize(item.name + ' ' + item.id);
  return words.split(/\s+/u).every(word => text.includes(word));
}

// A query only filters the visible catalog. Only choosing an actual option
// can update a connection or start looking up a drawing endpoint.
export function ModelCatalog({ label, models, value, onChange, placeholder = '请选择写作模型', disabled, hideLabel }: Props) {
  const selected = models.find(item => item.id === value);
  const unavailable = value && !selected && !disabled;
  return <div className={hideLabel ? 'model-field compact' : 'model-field'}>
    <Combobox.Root<Model> items={models} value={selected ?? null} disabled={disabled || !models.length}
      itemToStringValue={item => item.id} itemToStringLabel={item => item.name}
      isItemEqualToValue={(a, b) => a.id === b.id} filter={matches} autoHighlight
      onValueChange={item => { if (item && item.id !== value) onChange(item.id); }}>
      <Combobox.Label className={hideLabel ? 'sr-only' : undefined}>{label}</Combobox.Label>
      <Combobox.Trigger type="button" className="model-trigger" aria-required="true"
        title={selected && selected.name !== selected.id ? selected.name + ' · ' + selected.id : undefined}>
        {selected ? <><span>{selected.name}</span>
          {selected.name !== selected.id ? <small>{selected.id}</small> : null}</> :
          <span className={unavailable ? 'model-stale' : 'model-placeholder'}>
            {unavailable ? value + '（当前目录不可用）' : !disabled && !models.length ? '暂无可用模型' : placeholder}
          </span>}
        <ChevronsUpDown size={15} aria-hidden="true"/>
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner className="catalog-positioner" align="start" sideOffset={5} collisionPadding={10}>
          <Combobox.Popup className="catalog-popup" aria-label={label + '目录'}>
            <div className="catalog-search">
              <Search size={15} aria-hidden="true"/>
              <Combobox.Input aria-label="搜索模型" placeholder="搜索模型名称或 ID" spellCheck={false} autoComplete="off"/>
            </div>
            <Combobox.Empty className="catalog-empty">没有匹配的模型</Combobox.Empty>
            <Combobox.List className="catalog-options" aria-label={label}>
              {(item: Model) => <Combobox.Item key={item.id} value={item} className="catalog-item">
                <span><strong>{item.name}</strong>{item.name !== item.id ? <small>{item.id}</small> : null}</span>
                <Combobox.ItemIndicator><Check size={15} aria-hidden="true"/></Combobox.ItemIndicator>
              </Combobox.Item>}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  </div>;
}
