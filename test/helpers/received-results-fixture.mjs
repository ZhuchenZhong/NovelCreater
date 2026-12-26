import { hashText } from '../../dist/core/domain.js';

// Original local-only receipts, with no model endpoint or account credentials.
export function receivedResultFixture(store, title = '接收结果机制夹具') {
  const project = store.createProject({ title, brief: '验证创作结果在接收后可查阅和导出，不评价文学质量。', genres: ['机制'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy', budget: { maxRequests: 100, unknownUsagePolicy: 'allow-with-request-cap' } });
  const lease = store.claimJob(project.id, job.id, 600_000);
  store.setPhase(lease, 'draft');
  return { project, job, lease, receive(payload, { operation = 'draft', toolName = 'submit_text', calls } = {}) {
    const request = store.beginModelRequest(lease, { connectionId: 'local-receipt-fixture', modelId: 'fixture/no-network', protocol: 'openai-completions' },
      { output: { operation, contextHash: hashText('synthetic bound context'), chapter: 1, policyHash: project.policyHash, canonRevision: 0 } });
    const receipt = store.recordReceivedModelSubmission(lease, request.id, calls ?? [{ toolCallId: `call-${request.id}`, toolName, payload }]);
    store.finishModelRequest(lease, request.id, { status: 'succeeded', usage: { status: 'known', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, reasoningTokens: 0 }, errorCode: null });
    store.closeModelRequestAccounting(lease, request.id); store.closeModelRequestOutput(lease, request.id);
    return receipt;
  } };
}
