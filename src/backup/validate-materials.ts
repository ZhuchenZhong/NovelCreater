import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { validateMaterialArchive } from '../materials/persistence.js';
import { validateCreationArchiveSchema } from './validate-creation.js';

function check(value: unknown): asserts value {
  if (!value) throw new DomainError('INVALID_BACKUP', 'Creative material history or its immutable read bindings are inconsistent.');
}

/** Cheap format gates run before document workers and prevent retaining new
 * material evidence inside an archive which claims an older table contract. */
export function validateMaterialArchiveSchema(db: DatabaseSync, projectId: string, schema: number): void {
  try {
    validateCreationArchiveSchema(db, projectId, schema);
    for (const table of ['material_blobs', 'material_versions', 'material_read_scopes', 'material_reads']) {
      if (Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id=?`).get(projectId)!.n)) check(schema >= 14);
    }
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM material_extractions WHERE project_id=?').get(projectId)!.n)) check(schema >= 15);
    for (const table of ['material_image_views', 'material_images']) {
      if (Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id=?`).get(projectId)!.n)) check(schema >= 16);
    }
    if (Number(db.prepare('SELECT COUNT(*) AS n FROM material_image_deliveries WHERE project_id=?').get(projectId)!.n)) check(schema >= 17);
    if (db.prepare("SELECT 1 FROM events WHERE project_id=? AND type='material.image-read' LIMIT 1").get(projectId)) check(schema >= 17);
    for (const row of db.prepare('SELECT payload FROM material_versions WHERE project_id=?').iterate(projectId)) {
      const version = JSON.parse(String(row.payload)) as { format?: string };
      if (version.format === 'docx' || version.format === 'pdf') check(schema >= 15);
      if (['png', 'jpeg', 'webp'].includes(String(version.format))) check(schema >= 16);
    }
    const inputVersions: { revision: number; version?: string }[] = [];
    const checkInputVersion = (input: { version?: string }) => {
      if (input.version === 'creation-input-v2') check(schema >= 14);
      if (input.version === 'creation-input-v3') check(schema >= 15);
      if (input.version === 'creation-input-v4') check(schema >= 17);
    };
    let creationRevision: number | undefined;
    for (const row of db.prepare('SELECT input,revision FROM creation_projects WHERE project_id=?').iterate(projectId)) {
      const input = JSON.parse(String(row.input)) as { version?: string };
      checkInputVersion(input);
      creationRevision = Number(row.revision); inputVersions.push({ revision: 0, version: input.version });
    }
    // The first input stays immutable. Scope format is selected by the round
    // active at its global admission revision; full replay later proves the
    // restart, input contents, and exact scope/admitted-state relationship.
    for (const row of db.prepare("SELECT revision,payload FROM creation_versions WHERE project_id=? AND json_extract(payload,'$.kind')='restart' ORDER BY revision").iterate(projectId)) {
      check(schema >= 47 && creationRevision !== undefined && Number(row.revision) <= creationRevision);
      const transition = JSON.parse(String(row.payload)) as { restart?: { input?: { version?: string } } };
      const input = transition.restart?.input; check(input); checkInputVersion(input);
      inputVersions.push({ revision: Number(row.revision), version: input.version });
    }
    for (const row of db.prepare('SELECT payload,seal_revision FROM material_read_scopes WHERE project_id=?').iterate(projectId)) {
      const scope = JSON.parse(String(row.payload)) as { version?: string; binding?: { creationRevision?: number } };
      if (scope.version === 'material-read-v2') check(schema >= 17);
      check(creationRevision !== undefined && Number.isSafeInteger(scope.binding?.creationRevision)
        && Number(scope.binding?.creationRevision) <= creationRevision);
      const input = inputVersions.findLast(value => value.revision <= Number(scope.binding?.creationRevision));
      check(input?.version === 'creation-input-v2' || input?.version === 'creation-input-v3' || input?.version === 'creation-input-v4');
      if (row.seal_revision !== null) check(Number(row.seal_revision) <= creationRevision);
    }
    for (const row of db.prepare('SELECT query,result,request_anchor FROM material_reads WHERE project_id=?').iterate(projectId)) {
      const query = JSON.parse(String(row.query)) as { kind?: string }, result = JSON.parse(String(row.result)) as { kind?: string };
      if (query.kind === 'image' || result.kind === 'image' || row.request_anchor !== null) check(schema >= 17);
    }
  } catch { check(false); }
}

/** Validate raw data and replay recorded reads before design replay consumes
 * source evidence. Document provenance is supplied only by this stage's host. */
export function validateMaterialsArchive(db: DatabaseSync, projectId: string, schema: number,
  options?: Parameters<typeof validateMaterialArchive>[2]): void {
  validateMaterialArchiveSchema(db, projectId, schema);
  try { validateMaterialArchive(db, projectId, options); }
  catch (error) {
    if (error instanceof DomainError && error.code === 'BACKUP_FILE_REQUIRED') throw error;
    check(false);
  }
}
