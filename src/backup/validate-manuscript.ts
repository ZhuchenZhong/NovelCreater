import { DomainError } from '../core/domain.js';
import type { Candidate } from '../core/types.js';
import { validateImportInput } from '../manuscript/persistence.js';
import type { CreateImportJob } from '../manuscript/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { StageLookup } from './stage-rows.js';

type Row = Record<string, string | number | null>;
const check = (condition: unknown) => { if (!condition) throw new DomainError('INVALID_BACKUP', 'Source manuscript identity or content is inconsistent.'); };
/** Original bytes, normalized bytes, section boundaries and every candidate link agree. */
export function validateManuscriptArchive(rows: Record<string, Row[]>, db: DatabaseSync): void {
  const sources = new StageLookup<string, Row>(id => db.prepare('SELECT id,text_hash,chapter_count FROM manuscript_sources WHERE id=?').get(id) as Row | undefined, 4);
  const jobs = new Map(rows.jobs!.map(row => [String(row.id), row]));
  const imports = new Map(rows.manuscript_import_jobs!.map(row => [String(row.job_id), row]));
  for (const source of rows.manuscript_sources!) {
    const parts = db.prepare('SELECT * FROM manuscript_sections WHERE source_id=? ORDER BY source_order').all(source.id!) as Row[];
    check(parts.every((part, i) => part.source_order === i + 1));
    const input = { filename: source.filename, format: source.format, encoding: source.encoding, rawBase64: source.raw_base64,
      sections: parts.map(row => ({ title: row.title, start: row.start, end: row.end })), expectedProjectFingerprint: '0'.repeat(64) } as CreateImportJob;
    const { decoded, hashes, texts, splitHash } = validateImportInput(input);
    check(source.normalization === 'lf-bom-v1' && source.raw_hash === decoded.rawHash && source.raw_bytes === decoded.bytes && source.text === decoded.text && source.text_hash === decoded.textHash
      && source.code_points === decoded.codePoints && source.han_characters === decoded.hanCharacters && source.chapter_count === parts.length && source.split_hash === splitHash);
    parts.forEach((part, index) => { check(part.text_hash === hashes[index] && part.text === texts[index]); });
    check([...imports.values()].filter(row => row.source_id === source.id).length === 1);
  }
  for (const imported of imports.values()) {
    const job = jobs.get(String(imported.job_id)), source = sources.get(String(imported.source_id));
    check(job && source && job.target_chapters === source.chapter_count && !rows.revision_jobs!.some(row => row.job_id === job.id));
    check(rows.narrative_jobs!.some(row => row.job_id === imported.job_id && row.mode === 'source' && row.plan_id === null && row.plan_revision === null));
    if (job && ['queued', 'running'].includes(String(job.status))) check(imported.configured === 1);
    const committed = rows.chapter_versions!.filter(row => rows.candidates!.some(candidate => candidate.id === row.candidate_id && candidate.job_id === imported.job_id));
    check(committed.length === job?.completed_chapters);
  }
  for (const binding of rows.narrative_jobs!) if (binding.mode === 'source') check(imports.has(String(binding.job_id)));
  const links = new Map(rows.manuscript_candidates!.map(row => [String(row.candidate_id), row]));
  for (const candidateRow of rows.candidates!) {
    const c = JSON.parse(String(candidateRow.payload)) as Candidate, imported = imports.get(c.jobId), link = links.get(c.id);
    if (!imported) { check(!link); continue; }
    const job = jobs.get(c.jobId)!, source = sources.get(String(imported.source_id))!;
    check(link && link.job_id === c.jobId && link.source_id === source.id && link.source_hash === source.text_hash && link.source_order === c.chapter - Number(job.start_chapter) + 1);
    const section = link && db.prepare('SELECT text,text_hash FROM manuscript_sections WHERE source_id=? AND source_order=?').get(source.id!, link.source_order!);
    check(section && link?.section_hash === section.text_hash && (c.parentId === null ? link?.rewrite_authorized === 0 && c.text === section.text && c.textHash === section.text_hash : link?.rewrite_authorized === 1));
    check(!rows.candidate_contexts!.some(row => row.candidate_id === c.id));
  }
}
