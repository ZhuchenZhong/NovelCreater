import type { ReceivedModelSubmission, ReceivedModelSubmissionSummary } from '../submissions/types.js';

/** Deliberate allowlist: project polling never carries generated payloads or host input bindings. */
export function receivedResultSummary(row: ReceivedModelSubmissionSummary) {
  return { id: row.id, requestId: row.requestId, jobId: row.jobId, chapter: row.chapter,
    operation: row.operation, contextHash: row.contextHash, payloadHash: row.payloadHash,
    codePoints: row.codePoints, bytes: row.bytes, createdAt: row.createdAt, status: row.status,
    toolNames: row.toolNames, callCount: row.callCount };
}

export function receivedResultText(row: ReceivedModelSubmission): string | null {
  const call = row.calls.length === 1 ? row.calls[0] : undefined;
  if (!call || call.toolName !== 'submit_text' || !call.payload || typeof call.payload !== 'object' || Array.isArray(call.payload)) return null;
  return 'text' in call.payload && typeof call.payload.text === 'string' ? call.payload.text : null;
}
