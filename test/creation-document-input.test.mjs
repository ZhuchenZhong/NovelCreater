import assert from 'node:assert/strict';
import test from 'node:test';
import { creationInputWithMaterials, validateCreationInputV2, validateCreationInputV3 } from '../dist/creation/intake.js';
import { hashCreationInput } from '../dist/creation/domain.js';
import { initialCreationState, advanceCreationAttempt, advanceMaterialIntakeAttempt } from '../dist/creation/persistence.js';

const project = { id: 'compat-project', title: '固定标题', genres: ['奇幻'], brief: '固定构思' };
const code = expected => error => error.code === expected;
const source = { source: { materialId: 'compat-source', version: 1, hash: 'a'.repeat(64) }, purpose: 'idea', textHash: 'b'.repeat(64), codePoints: 13000 };
const planned = material => ({ version: 'material-read-plan-v1', windows: [{ start: 0, end: material.extraction.codePoints, units: 1000 }] });

test('creation v1 and v2 keep pre-document input, state, attempt and work-item hashes exactly', () => {
  // Captured from the previous compiled implementation before adding v3.
  const v1 = initialCreationState({ version: 'creation-input-v1', project, sources: [] });
  assert.equal(v1.inputHash, '80a921a30d64a5bcdccbe461990d68e70a4391e987e4e2baabcf21f696548e3a');
  assert.equal(v1.hash, 'f5dc0c1afa83a528984b93987adb44d77e08b70daa367cfc258acac43cabc1f5');
  assert.equal(advanceCreationAttempt(v1).hash, 'd0c099c2c2c2c785760023d596c8f54daf98ea79221578ae5eebc9e0138a8de0');
  const v2 = initialCreationState({ version: 'creation-input-v2', project, sources: [source] });
  assert.equal(v2.inputHash, 'fcd187e1c7b106bbbdb0d9c528796f1076d6b4a724b1e86241bd9535afb2e419');
  assert.equal(v2.hash, '73f52bb153e8dc9d518bc2cc7fe13efd1d0b00a8ff04296ef03092c8a3e6c4b0');
  assert.equal(advanceMaterialIntakeAttempt(v2).hash, 'b18c34af7f61351481d08d02429bf366baf0641a4e8f3d36d0f138db6b4c0c46');
  assert.deepEqual(v2.intake.workItems.map(work => work.id), ['9e78108a0a17a1cf0690cf5ae9a8a2a8b05a2a7b5f8f3fd77a32b131ac4e73f5', '16e107ceed13c6c752903edff2e6144045337e788e6eaf059016cf20119cfd7f']);
});

function documentVersion() {
  return { projectId: project.id, materialId: 'document-source', version: 2, hash: 'c'.repeat(64), purpose: 'requirement',
    format: 'pdf', encoding: 'binary', selected: true, hidden: false,
    acceptedTextOnly: { artifactHash: 'd'.repeat(64) },
    extraction: { recipe: 'pdf-pdfjs-6.4.299-stream-v1', status: 'ready', artifactHash: 'd'.repeat(64), coverage: 'text-only',
      issues: [{ code: 'reading-order-unverified', count: 1 }, { code: 'images-not-read', count: 2 }], textHash: 'e'.repeat(64), textBytes: 24, codePoints: 12 } };
}

test('document input pins exact extraction omissions and acceptance; text-only sources still use v2', () => {
  const material = documentVersion(), input = creationInputWithMaterials(project, [material], planned);
  assert.equal(input.version, 'creation-input-v3'); validateCreationInputV3(input);
  assert.deepEqual(input.sources[0].document, { format: 'pdf', artifactHash: material.extraction.artifactHash, coverage: 'text-only',
    issues: material.extraction.issues, acceptedTextOnly: material.acceptedTextOnly });
  assert.equal(initialCreationState(input).version, 'creation-state-v2');
  const changed = structuredClone(input); changed.sources[0].document.issues[1].count = 1;
  assert.notEqual(hashCreationInput(changed), hashCreationInput(input));
  material.extraction.issues.length = 0;
  assert.equal(input.sources[0].document.issues.length, 2, 'pinned omissions cannot change through a caller-owned object');
  const text = { ...material, materialId: source.source.materialId, version: 1, hash: source.source.hash, purpose: 'idea', format: 'txt', encoding: 'utf-8',
    extraction: { recipe: 'text-lf-bom-v1', status: 'ready', textHash: source.textHash, textBytes: source.codePoints, codePoints: source.codePoints } };
  delete text.acceptedTextOnly;
  assert.deepEqual(creationInputWithMaterials(project, [text]), { version: 'creation-input-v2', project, sources: [source] });
});

test('document admission rejects missing or stale acceptance, failed extraction and version-shape downgrade', () => {
  const material = documentVersion();
  for (const change of [m => { delete m.acceptedTextOnly; }, m => { m.acceptedTextOnly.artifactHash = 'f'.repeat(64); },
    m => { m.extraction.status = 'failed'; }, m => { m.extraction.status = 'unprocessed'; }, m => { m.selected = false; }]) {
    const invalid = structuredClone(material); change(invalid);
    assert.throws(() => creationInputWithMaterials(project, [invalid]), code('MATERIAL_NOT_READY'));
  }
  assert.throws(() => creationInputWithMaterials(project, [material]), code('MATERIAL_READ_PLAN_REQUIRED'));
  const input = creationInputWithMaterials(project, [material], planned);
  assert.throws(() => validateCreationInputV2({ ...input, version: 'creation-input-v2' }), code('INVALID_CREATION_INPUT'));
  const noDocuments = structuredClone(input); delete noDocuments.sources[0].document;
  assert.throws(() => validateCreationInputV3(noDocuments), code('INVALID_CREATION_INPUT'));
  const forged = structuredClone(input); forged.sources[0].document.acceptedTextOnly.artifactHash = 'f'.repeat(64);
  assert.throws(() => validateCreationInputV3(forged), code('INVALID_CREATION_INPUT'));
});
