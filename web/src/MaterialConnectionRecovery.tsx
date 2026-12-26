import { TaskConnectionRecovery } from './TaskConnectionRecovery';
import type { MaterialUpdateView } from './material-update-api';

export function MaterialConnectionRecovery(props: { path: string; changed(): void; settings(): void; disabled: boolean }) {
  return <TaskConnectionRecovery<MaterialUpdateView['expectation']> {...props} label="恢复材料更新的模型连接"
    successMessage="本机连接已恢复。任务仍保持停止，请核对后点击“继续更新”；总预算与历史用量不变。"/>;
}
