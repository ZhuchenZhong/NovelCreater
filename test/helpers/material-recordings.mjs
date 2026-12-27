import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep accepting the original local layouts. An explicit directory selects
// the whole set: missing or changed files must fail their tests, not skip.
const directory = process.env.NOVEL_MATERIAL_ARCHIVE_DIR;
const selected = file => directory ? resolve(directory, file) : undefined;
function local(file) {
  const path = resolve('.local', file);
  return existsSync(path) ? path : undefined;
}

const plan = file => selected(file) ?? local(file);
export const emptyPlan = plan('material-application-plan-empty-complete45.json');
export const rewritePlan = plan('material-application-plan-rewrite-complete44.json');
export const sealedImpact = selected('sealed-schema43.json') ?? process.env.NOVEL_MATERIAL_TOPOLOGY_ARCHIVE;
export const pendingVerification = selected('pending-verification45.json') ??
  (process.env.NOVEL_MATERIAL_VERIFY_RETRY === '1' ? local('test-data/material-application-adoption-StjyRc/pending-verification45.json') : undefined);
