import { imageTaskStable } from '../images/domain.js';

const names = new Set(['submit_image_brief', 'submit_image_review']);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** A separate strict collector for independent image tools. It never widens the
 * legacy writing received-submission schema or creates a writing submission. */
export class ImageSubmissionWireCollector {
  private readonly chunks = new Map<number, { id: string; name: string; args: string }>();
  private completed: unknown[] | undefined;
  constructor(private readonly protocol: 'openai-completions' | 'openai-responses') {}
  observe(value: unknown): void {
    if (!object(value)) return;
    if (this.protocol === 'openai-responses') {
      if (value.type === 'response.completed' && object(value.response) && value.response.status === 'completed' && Array.isArray(value.response.output)) this.completed = value.response.output;
      return;
    }
    if (!Array.isArray(value.choices)) return;
    for (const choice of value.choices) if (object(choice) && choice.index === 0 && object(choice.delta) && Array.isArray(choice.delta.tool_calls))
      for (const call of choice.delta.tool_calls) {
        if (!object(call) || !Number.isSafeInteger(call.index) || Number(call.index) < 0 || !object(call.function)) continue;
        const old = this.chunks.get(Number(call.index)) ?? { id: '', name: '', args: '' };
        if (typeof call.id === 'string') old.id += call.id;
        if (typeof call.function.name === 'string') old.name += call.function.name;
        if (typeof call.function.arguments === 'string') old.args += call.function.arguments;
        this.chunks.set(Number(call.index), old);
      }
  }
  matches(sdk: { name: string; arguments: unknown }[]): boolean {
    try {
      const calls = this.protocol === 'openai-responses'
        ? (this.completed ?? []).flatMap(item => object(item) && item.type === 'function_call' && typeof item.name === 'string' ? [{ name: item.name, args: item.arguments }] : [])
        : [...this.chunks.entries()].sort(([a], [b]) => a - b).map(([, v]) => v);
      const raw = calls.filter(v => names.has(v.name)).map(v => {
        if (typeof v.args !== 'string') throw new Error();
        return { name: v.name, arguments: JSON.parse(v.args) as unknown };
      });
      return imageTaskStable(raw) === imageTaskStable(sdk.filter(v => names.has(v.name)).map(v => ({ name: v.name, arguments: v.arguments })));
    } catch { return false; }
  }
}
