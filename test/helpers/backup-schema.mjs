import assert from 'node:assert/strict';
import { IMAGE_PORTABLE_TABLES } from '../../dist/images/persistence.js';
import { COVER_PORTABLE_TABLES } from '../../dist/images/cover-persistence.js';
import { BOOK_REVIEW_TABLES } from '../../dist/book-closure/task-schema.js';
import { BOOK_REVIEW_EXECUTION_TABLES } from '../../dist/book-closure/execution-schema.js';
import { BOOK_READER_TABLES } from '../../dist/book-closure/reader-schema.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../../dist/book-closure/synthesis-schema.js';
import { BOOK_COMPLETION_TABLES } from '../../dist/book-closure/completion-schema.js';
import { BOOK_INTENT_TABLES } from '../../dist/book-closure/intent-schema.js';
import { BOOK_REPAIR_WORK_EXECUTION_TABLES } from '../../dist/book-closure/repair-work-execution-schema.js';
import { BOOK_REPAIR_WORK_TABLES } from '../../dist/book-closure/repair-work-schema.js';
import { MATERIAL_UPDATE_PORTABLE_TABLES } from '../../dist/creation/material-update-task-schema.js';
import { hashNarrativeValue } from '../../dist/narrative/planning.js';

/** Inspect actual paid/new-owner snapshots without changing any inner payload.
 * The retained raw variant is supplied by a real replacement restore, never by
 * deleting its application rows or inventing a historical delivery proof. */
export function assertMaterialPlanBatchArchiveGate(store, input) {
  const archive = typeof input === 'string' ? JSON.parse(input) : structuredClone(input);
  assert.equal(archive.schema, 57);
  const recipes = [
    ...archive.rows.material_applications.map(row => JSON.parse(row.header).plannerInputVersion),
    ...archive.rows.material_application_steps.map(row => JSON.parse(row.payload).header.plannerInputVersion),
    ...archive.rows.material_application_anchors.map(row => JSON.parse(row.payload).header.plannerInputVersion),
    ...archive.rows.material_application_plan_work.map(row => JSON.parse(row.payload).input.version),
    ...['material_application_plan_requests', 'material_application_plan_received_outputs'].flatMap(table => archive.rows[table].flatMap(row => {
      const binding = JSON.parse(row.binding);
      return [binding.header.plannerInputVersion, JSON.parse(binding.packet.text).scope.input.version];
    })),
  ];
  assert(recipes.includes('material-application-plan-input-v3'), 'The gate fixture must contain real v3 workflow evidence.');
  assert.doesNotThrow(() => store.inspectProjectBackup(JSON.stringify(archive)));
  const { hash: _hash, ...old } = archive; old.schema = 54;
  assert.throws(() => store.inspectProjectBackup(JSON.stringify({ ...old, hash: hashNarrativeValue(old) })), { code: 'INVALID_BACKUP' });
}

/** A legacy fixture may omit only empty tables which did not exist in its
 * format. Never erase an application, retained owner anchor or impact proof. */
export function omitEmptyMaterialApplicationTables(archive) {
  omitEmptyBookReaderTables(archive);
  const tables = [
    ...(archive.schema < 42 ? ['material_applications', 'material_application_steps', 'material_application_anchors'] : []),
    ...(archive.schema < 43 ? ['material_application_evidence'] : []),
    ...(archive.schema < 44 ? ['material_application_plan_work', 'material_application_plan_requests', 'material_application_plan_received_outputs'] : []),
    ...(archive.schema < 45 ? ['material_application_adoptions', 'material_application_publications'] : []),
  ].filter(table => Object.hasOwn(archive.rows, table));
  for (const table of tables) assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
  for (const table of tables) delete archive.rows[table];
  if (archive.schema < 45) for (const row of archive.rows.creation_jobs ?? []) if (Object.hasOwn(row, 'design_ref')) {
    if (row.design_ref !== null) {
      const ref = JSON.parse(row.design_ref);
      assert.deepEqual(Object.keys(ref).sort(), ['hash', 'inputHash', 'revision']);
      assert.equal(ref.revision, row.design_revision); assert.equal(ref.hash, row.design_hash);
    }
    delete row.design_ref;
  }
  if (archive.schema < 44) for (const row of archive.rows.material_applications ?? []) {
    for (const column of ['lease_token', 'lease_until']) if (Object.hasOwn(row, column)) {
      assert.equal(row[column], null, 'legacy fixture cannot carry a planner lease'); delete row[column];
    }
  }
}

/** Historical fixtures may omit new reader tables only when truly empty. */
export function omitEmptyBookReaderTables(archive) {
  omitEmptyStructureRevisionTables(archive);
  if (archive.schema >= 49) return;
  for (const table of BOOK_READER_TABLES) {
    if (!Object.hasOwn(archive.rows, table)) continue;
    assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
    delete archive.rows[table];
  }
}

/** Historical fixtures may omit only genuinely empty host structure history. */
export function omitEmptyStructureRevisionTables(archive) {
  if (archive.schema < 52) for (const table of ['structure_plan_tasks','structure_plan_work','structure_plan_requests','structure_plan_received_outputs','structure_plan_adoptions'])
    if (Object.hasOwn(archive.rows, table)) {
      assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
      delete archive.rows[table];
    }
  if (archive.schema < 51) for (const table of ['structure_revision_writers', 'structure_writing_scopes', 'structure_writing_reads', 'structure_writing_deliveries', 'structure_writing_adoptions'])
    if (Object.hasOwn(archive.rows, table)) {
      assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
      delete archive.rows[table];
    }
  if (archive.schema >= 50) return;
  for (const table of ['structure_revision_preparations', 'structure_revision_publications']) {
    if (!Object.hasOwn(archive.rows, table)) continue;
    assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
    delete archive.rows[table];
  }
}

/** An older archive may omit only genuinely empty independent update tables. */
export function omitEmptyMaterialUpdateTables(archive) {
  omitEmptyMaterialApplicationTables(archive);
  if (archive.schema >= 41) return;
  for (const table of MATERIAL_UPDATE_PORTABLE_TABLES) {
    if (!Object.hasOwn(archive.rows, table)) continue;
    assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
    delete archive.rows[table];
  }
}

/** Old formats omit only a null marker. An actual network action must retain
 * its marker so production rejects attempts to disguise it as old history. */
export function omitLegacyNetworkRevisionColumn(archive) {
  omitEmptyMaterialUpdateTables(archive);
  if (archive.schema >= 37) return;
  for (const row of archive.rows.revision_jobs ?? []) if (row.network_source_hash === null) delete row.network_source_hash;
}

/** Older-contract fixtures may omit only empty new tables. Never manufacture
 * compatibility by dropping actual repair work or rewriting its contracts. */
export function omitEmptyBookRepairWorkTables(archive) {
  omitLegacyNetworkRevisionColumn(archive);
  for (const table of [...BOOK_REPAIR_WORK_EXECUTION_TABLES, ...BOOK_REPAIR_WORK_TABLES]) {
    if (!Object.hasOwn(archive.rows, table)) continue;
    assert.deepEqual(archive.rows[table], [], `legacy fixture must not discard ${table}`);
    delete archive.rows[table];
  }
}

export function omitBookIntentTables(archive) {
  for (const table of BOOK_INTENT_TABLES) delete archive.rows[table];
  omitEmptyBookRepairWorkTables(archive);
}

export function omitBookCompletionTables(archive) {
  for (const table of BOOK_COMPLETION_TABLES) delete archive.rows[table];
  omitBookIntentTables(archive);
}

export function omitBookReviewSynthesisTables(archive) {
  for (const table of BOOK_REVIEW_SYNTHESIS_TABLES) delete archive.rows[table];
  omitBookCompletionTables(archive);
}

export function omitBookReviewExecutionTables(archive) {
  for (const table of BOOK_REVIEW_EXECUTION_TABLES) delete archive.rows[table];
  omitBookReviewSynthesisTables(archive);
}

export function omitBookReviewTables(archive) {
  for (const table of BOOK_REVIEW_TABLES) delete archive.rows[table];
  omitBookReviewExecutionTables(archive);
}

/** Deliberate old-contract fixtures must omit every table introduced in 19.
 * Production still rejects both missing current tables and extra old tables. */
export function omitImageTables(archive) {
  for (const table of IMAGE_PORTABLE_TABLES) delete archive.rows[table];
  for (const table of COVER_PORTABLE_TABLES) delete archive.rows[table];
  delete archive.rows.planning_coverage_receipts;
  omitBookReviewTables(archive);
}
