import type { ImageParameters } from '../../src/agent/image-provider';
import type { ImageDirectorOption, ImageRunSettings, PublicImageConnection } from './image-api';

export const emptyImageSettings = (): ImageRunSettings => ({ directorConnectionId: '', imageConnectionId: '', parameters: {} });
export function imageSettingsProblem(settings: ImageRunSettings, connections: PublicImageConnection[], referenceCount: number, directors: ImageDirectorOption[]): string {
  if (!settings.directorConnectionId || !settings.imageConnectionId) return '请选择构图审图模型和绘图连接。';
  const director = directors.find(item => item.id === settings.directorConnectionId);
  if (!director) return '构图审图连接已不可用，请重新选择支持视觉的连接。';
  if (director.unavailableReason) return director.unavailableReason;
  const connection = connections.find(item => item.id === settings.imageConnectionId);
  if (!connection) return '绘图连接已不可用，请重新选择。';
  const endpoint = connection.profile.endpoint, refs = endpoint.parameters.input_references;
  if (refs?.type === 'range' ? referenceCount < refs.min || referenceCount > refs.max : referenceCount > 0) return refs?.type === 'range' ? `所选绘图连接需要 ${refs.min}–${refs.max} 张参考图。` : '所选绘图连接不支持参考图片，请更换连接或移除参考。';
  if (!endpoint.operations.includes(referenceCount ? 'reference-edit' : 'generate')) return '所选绘图连接不支持当前参考图用法。';
  const parameters = settings.parameters ?? {};
  if (parameters.size === undefined && parameters.aspect_ratio === undefined) return '请选择明确的图片尺寸或比例。';
  if (parameters.size !== undefined && !/^[1-9]\d{1,3}x[1-9]\d{1,3}$/u.test(String(parameters.size))) return '图片尺寸请填写为宽x高，例如 1024x1536。';
  if (parameters.background === 'transparent' && !['png', 'webp'].includes(String(parameters.output_format))) return '透明背景需要选择 PNG 或 WebP 格式。';
  if (parameters.output_compression !== undefined && !['jpeg', 'webp'].includes(String(parameters.output_format))) return '压缩质量只适用于 JPEG 或 WebP 格式。';
  return '';
}
const names: Partial<Record<keyof ImageParameters, string>> = { quality: '绘图质量', output_format: '图片格式', background: '背景', input_fidelity: '参考保真度', response_format: '返回格式', resolution: '分辨率档位', output_compression: '压缩质量', seed: '随机种子' };
export function ImageRunFields({ directors, images, value, change, disabled, settings }: { directors: ImageDirectorOption[]; images: PublicImageConnection[]; value: ImageRunSettings; change: (value: ImageRunSettings) => void; disabled: boolean; settings: () => void }) {
  const director = directors.find(item => item.id === value.directorConnectionId);
  const selected = images.find(item => item.id === value.imageConnectionId), capabilities = selected?.profile.endpoint.parameters ?? {};
  const shapeOptions: Array<{ name: 'size' | 'aspect_ratio'; value: string }> = [];
  for (const name of ['size', 'aspect_ratio'] as const) {
    const capability = capabilities[name];
    if (capability?.type === 'enum') for (const item of capability.values) if ((name === 'size' ? /^[1-9]\d{1,3}x[1-9]\d{1,3}$/u : /^[1-9]\d?:[1-9]\d?$/u).test(item)) shapeOptions.push({ name, value: item });
  }
  const customSize = capabilities.size?.type === 'boolean';
  const shape = value.parameters?.size !== undefined ? `size=${value.parameters.size}` : value.parameters?.aspect_ratio !== undefined ? `aspect_ratio=${value.parameters.aspect_ratio}` : '';
  function parameter(name: keyof ImageParameters, item: string) {
    const parameters = { ...value.parameters };
    if (!item) delete parameters[name]; else parameters[name] = ['seed', 'output_compression'].includes(name) ? Number(item) : item;
    change({ ...value, parameters });
  }
  function field(name: keyof ImageParameters) {
    const capability = capabilities[name]; if (!capability || name === 'resolution' && value.parameters?.size !== undefined) return null;
    if (capability.type === 'boolean' && name !== 'seed') return null;
    return <label key={name}>{names[name]}{capability.type === 'enum' ? <select value={value.parameters?.[name] ?? ''} onChange={event => parameter(name, event.target.value)}><option value="">服务默认</option>{capability.values.map(item => <option key={item} value={item}>{item}</option>)}</select> : <input type="number" min={capability.type === 'range' ? capability.min : 0} max={capability.type === 'range' ? capability.max : 4294967295} step={1} value={value.parameters?.[name] ?? ''} placeholder="服务默认" onChange={event => parameter(name, event.target.value)}/>}</label>;
  }
  const labels = { api: 'API', chatgpt: 'ChatGPT 套餐', copilot: 'Copilot 订阅 · 实验性' };
  return <fieldset disabled={disabled} className="image-run-fields"><div className="image-field-grid"><label>构图与审图模型<select required value={value.directorConnectionId} onChange={event => change({ ...value, directorConnectionId: event.target.value })}><option value="">选择构图与审图模型</option>{directors.map(item => <option key={item.id} value={item.id} disabled={!!item.unavailableReason}>{item.displayName} · {labels[item.kind]}{item.unavailableReason ? ` · ${item.unavailableReason}` : ''}</option>)}</select></label><label>绘图连接<select required value={value.imageConnectionId} onChange={event => change({ ...value, imageConnectionId: event.target.value, parameters: {} })}><option value="">选择绘图服务</option>{images.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label></div>
    {!directors.some(item => !item.unavailableReason) || !images.length ? <p className="image-empty-settings">{!directors.length ? '尚无可用于图片的构图审图连接。' : !directors.some(item => !item.unavailableReason) ? '请先处理构图审图账号状态，或刷新工作台。' : ''}{!images.length ? '尚未添加绘图连接。' : ''}<button type="button" onClick={settings}>前往模型连接</button></p> : null}
    <p className="form-hint">构图与审图可使用 API、ChatGPT 套餐或 Copilot 订阅。绘图使用独立的 Images 连接，另行计费；订阅用量单列，不换算成 API 美元费用。所有请求仍计入本任务的累计预算。</p>
    {director?.kind === 'copilot' ? <p className="form-hint">Copilot 为实验性接入。运行前由本机宿主读取账号的最新模型目录并确认视觉支持，当前选择不代表已验证读图。</p> : director ? <p className="form-hint">此连接已明确声明支持图片输入；声明与实际读图能力仍有区别，运行时会继续核对。</p> : null}
    {director?.unavailableReason ? <p className="warning">{director.unavailableReason}。</p> : null}
    {selected ? <><p className="form-hint">{selected.profile.modelId} · {selected.profile.endpoint.providerName}{capabilities.input_references?.type === 'range' ? ` · 参考图 ${capabilities.input_references.min}–${capabilities.input_references.max} 张` : ' · 不支持参考图'}</p><div className="image-field-grid">{customSize ? <label>图片尺寸（宽x高）<input required pattern="[1-9][0-9]{1,3}x[1-9][0-9]{1,3}" placeholder="例如 1024x1536" value={value.parameters?.size ?? ''} onChange={event => { const parameters = { ...value.parameters }; delete parameters.aspect_ratio; delete parameters.resolution; parameters.size = event.target.value; change({ ...value, parameters }); }}/></label> : <label>图片尺寸或比例<select required value={shape} onChange={event => { const parameters = { ...value.parameters }; delete parameters.size; delete parameters.aspect_ratio; const [name, item] = event.target.value.split('='); if (name === 'size' || name === 'aspect_ratio') parameters[name] = item; if (name === 'size') delete parameters.resolution; change({ ...value, parameters }); }}><option value="">选择图片尺寸或比例</option>{shapeOptions.map(item => <option key={`${item.name}=${item.value}`} value={`${item.name}=${item.value}`}>{item.value}{item.name === 'size' ? ' 像素' : ' 比例'}</option>)}</select></label>}{field('quality')}{field('output_format')}</div>{!customSize && !shapeOptions.length ? <p className="warning">此连接没有可用的明确尺寸或比例，请修改连接的能力设置。</p> : null}<details className="image-advanced"><summary>其他绘图参数</summary><div className="image-field-grid">{(['resolution', 'background', 'input_fidelity', 'response_format', 'output_compression', 'seed'] as const).map(field)}</div></details></> : null}
  </fieldset>;
}
