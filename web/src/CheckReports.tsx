import { checkLabels, layerLabels } from './labels';
import { Evidence, RawData } from './primitives';
import { isRecord, isReportFormat } from './review-format';
import { TemporalChanges } from './TemporalDetails';
import { NetworkChanges } from './NetworkChanges';
import type { StateDelta } from '../../src/temporal/types';

export function Checks({ checks, standalone = false }: { checks: unknown; standalone?: boolean }) {
  if (!Array.isArray(checks)) return <div className="checks"><p className="warning">原始审稿列表格式不完整。</p><RawData value={checks}/></div>;
  if (!checks.length) return <p className="muted">尚未收到审稿报告。</p>;
  return <div className="checks">{!standalone && <p className="form-hint">报告只针对送审时的候选稿。收录情况请看稿件状态。</p>}{checks.map((check: unknown, index) => {
    const key = isRecord(check) && typeof check.id === 'string' ? `${check.id}-${index}` : index;
    if (!isReportFormat(check)) {
      const kind = isRecord(check) && typeof check.kind === 'string' && Object.hasOwn(checkLabels, check.kind) ? checkLabels[check.kind as keyof typeof checkLabels] : '审稿记录';
      return <details key={key} className="check-report check-incomplete" open><summary><span>{kind}</span><span className="check-status check-unavailable">原始格式不完整</span></summary><p>这份原始记录缺少完整的意见、依据或变更结构，不能据此认定审核通过。记录已保留，可查看原始数据。</p>{isRecord(check) && typeof check.summary === 'string' ? <p>{check.summary}</p> : null}<RawData value={check}/></details>;
    }
    return <details key={key} className="check-report" open={standalone || check.status !== 'pass'}><summary><span>{checkLabels[check.kind]}</span><span className={`check-status check-${check.status}`}>{check.status === 'pass' ? '报告结果：通过' : check.status === 'fail' ? '报告结果：未通过' : '检查不可用'}</span></summary><p>{check.summary}</p>
      {check.issues.map((issue, issueIndex) => <div className="check-issue" key={`${issue.code}-${issueIndex}`}><p><span className={`severity severity-${issue.severity}`}>{issue.severity === 'critical' ? '严重' : issue.severity === 'major' ? '主要' : '提示'}</span>{issue.message}</p><Evidence spans={issue.evidence}/></div>)}
      {check.proposedDelta ? <StateChanges delta={check.proposedDelta}/> : null}
      <RawData value={check}/>
    </details>;
  })}</div>;
}

function StateChanges({ delta }: { delta: StateDelta }) {
  if ('version' in delta) return delta.version === 3
    ? <><StateChanges delta={delta.state}/><NetworkChanges delta={delta.network}/></>
    : <TemporalChanges delta={delta}/>;
  return <div className="proposed-delta"><h4>拟议正史变更</h4>
    {delta.upsert.map((entry, index) => <div key={`${entry.id}-${index}`}><strong>{layerLabels[entry.layer]} · {entry.subject}</strong><p>{entry.value}</p><Evidence spans={entry.evidence}/></div>)}
    {delta.remove.map((entry, index) => <div key={`${entry.id}-${index}`}><strong>移除条目</strong><p>{entry.reason}</p><Evidence spans={entry.evidence}/></div>)}
    {!delta.upsert.length && !delta.remove.length ? <p className="muted">本章没有正史变更。</p> : null}
  </div>;
}
