import { DEFAULT_POLICY } from '../../dist/core/types.js';
import { hashPolicy } from '../../dist/core/domain.js';
import { hashText } from '../../dist/core/validation.js';
import { hashNarrativeValue } from '../../dist/narrative/planning.js';
import { bookIntentContextHash } from '../../dist/book-closure/intent-domain.js';

/** Synthetic domain data only. Production tests must use Store-created sources. */
export function sealIntent(context) {
  context.intent.scopeHash = bookIntentContextHash(context);
  return context;
}
export function intentContext(overrides = {}) {
  const text = '她𠮷把信放进口袋，登上最后一班船。';
  const policy = structuredClone(DEFAULT_POLICY);
  const context = {
    project: { id: 'intent-project', title: '归舟', genres: ['现实'], brief: '归还钥匙以后，仍可以保持距离。',
      canonRevision: 1, acceptedChapterCount: 1, policy, policyHash: hashPolicy(policy) },
    canon: { revision: 1, entries: [] }, chapter: 2,
    intent: { version: 'book-intent-input-v1', scopeId: 'intent-scope', scopeHash: '0'.repeat(64),
      completionTaskId: 'completion-task', stepId: 'completion-step', batch: 1,
      basis: { canonRevision: 1, policyHash: hashPolicy(policy), restorationGeneration: 0,
        accepted: { chapterCount: 1, hash: hashNarrativeValue([{ revisionId: 'published-1', textHash: hashText(text) }]),
          codePoints: [...text].length, hanCharacters: [...text].filter(value => /\p{Script=Han}/u.test(value)).length },
        creationRef: null, planRevision: null },
      coverage: null, windows: [{ revisionId: 'published-1', chapter: 1, textHash: hashText(text), start: 0, end: [...text].length, text }],
      coverageMode: 'selected-published-windows', omitted: { chapters: 0, codePoints: 0 }, maxContinueChapters: 8, previous: null },
    ...overrides,
  };
  return sealIntent(context);
}
export function intentSubmission(context, overrides = {}) {
  const window = context.intent.windows[0];
  const quote = [...window.text].slice(0, Math.min(3, [...window.text].length)).join('');
  return { version: 'book-intent-submission-v1', scopeId: context.intent.scopeId, scopeHash: context.intent.scopeHash,
    action: 'continue-writing', chapters: 2, instruction: '接着写归还钥匙后的选择，再核验这次关系变化是否已落地。',
    reason: '所给窗口只见登船动作，下一步可推进归还钥匙的后果。',
    evidence: [{ revisionId: window.revisionId, textHash: window.textHash, start: window.start, end: window.start + [...quote].length, quote }],
    limitations: ['只阅读所给窗口，没有据此裁决全书完成。'], ...overrides };
}
