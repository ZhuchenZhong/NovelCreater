import { createHash } from 'node:crypto';
import { parseDocument, visit } from 'yaml';
import { DomainError } from '../core/domain.js';

export const SKILL_PACKAGE_LIMITS = Object.freeze({
  maxFiles: 64,
  maxManifestBytes: 32 * 1024,
  maxManifestJsonBytes: 32 * 1024,
  maxFrontmatterBytes: 16 * 1024,
  maxResourceBytes: 128 * 1024,
  maxTotalBytes: 512 * 1024,
  maxPathCharacters: 240,
  maxPathSegments: 8,
  maxPathBytesTotal: 8 * 1024,
});

export interface SkillResource {
  path: string;
  sha256: string;
  bytes: number;
  kind: 'reference' | 'asset' | 'script' | 'other';
}

export interface ParsedSkillPackage {
  name: string;
  description: string;
  body: string;
  /** Original bytes expressed as validated UTF-8 text, including frontmatter. */
  skillMarkdown: string;
  files: Record<string, string>;
  resources: SkillResource[];
  hash: string;
  totalBytes: number;
  license?: string;
  compatibility?: string;
  metadata: Record<string, string>;
  allowedTools?: string;
  disableModelInvocation: boolean;
  /** Unknown fields are retained for inspection, never interpreted as permissions. */
  frontmatter: Record<string, unknown>;
  diagnostics: string[];
}

function fail(message: string): never { throw new DomainError('INVALID_SKILL_PACKAGE', message); }
const compare = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const loneSurrogate = /[\uD800-\uDFFF]/u;

function object(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(`${label} must be a plain object.`);
}

function text(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.includes('\0') || loneSurrogate.test(value)) {
    fail(`${label} must be well-formed Unicode text without NUL.`);
  }
}

/** Canonical archive member paths only. This function never opens a filesystem path. */
export function normalizeSkillResourcePath(value: string): string {
  text(value, 'Skill path');
  if (!value || /^[\\/]/u.test(value) || /[\u0000-\u001f\u007f<>:"|?*]/u.test(value)) {
    fail('Skill paths must be relative portable paths without control characters.');
  }
  const path = value.replaceAll('\\', '/').normalize('NFC');
  const segments = path.split('/');
  if ([...path].length > SKILL_PACKAGE_LIMITS.maxPathCharacters || segments.length > SKILL_PACKAGE_LIMITS.maxPathSegments
    || segments.some(part => !part || part === '.' || part === '..' || /^[. ]|[. ]$/u.test(part)
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) {
    fail('Skill path has an empty, reserved, dot, overlong or unsafe component.');
  }
  return path;
}

function scalar(value: unknown, field: string, maximum: number, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  text(value, `Skill ${field}`);
  if (!value.trim() || [...value].length > maximum) fail(`Skill ${field} must contain 1–${maximum} characters.`);
  return value;
}

function checkedFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
  const normalized = raw.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  if (!normalized.startsWith('---\n')) fail('SKILL.md must start with YAML frontmatter.');
  const boundary = /^---[ \t]*$/gmu;
  boundary.lastIndex = 4;
  const closing = boundary.exec(normalized);
  if (!closing) fail('SKILL.md is missing its closing YAML frontmatter delimiter.');
  const yaml = normalized.slice(4, closing.index);
  if (Buffer.byteLength(yaml, 'utf8') > SKILL_PACKAGE_LIMITS.maxFrontmatterBytes) fail('Skill frontmatter is too large.');
  let data: unknown;
  try {
    const document = parseDocument(yaml, { version: '1.2', schema: 'core', customTags: [], resolveKnownTags: false,
      merge: false, uniqueKeys: true, strict: true, stringKeys: true, logLevel: 'silent' });
    if (document.errors.length || document.warnings.length) fail('Skill frontmatter contains invalid YAML or unsupported tags.');
    visit(document, { Alias() { fail('YAML aliases are not supported in skill frontmatter.'); } });
    data = document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    fail('Skill frontmatter could not be parsed safely.');
  }
  object(data, 'Skill frontmatter');
  // Bound unknown extension fields too, before retaining them for inspection.
  const pending: Array<{ value: unknown; depth: number }> = [{ value: data, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (++count > 256 || depth > 8) fail('Skill frontmatter is too complex.');
    if (typeof value === 'string') text(value, 'Frontmatter value');
    else if (typeof value === 'number') { if (!Number.isFinite(value)) fail('Skill frontmatter numbers must be finite.'); }
    else if (value !== null && typeof value === 'object') {
      if (!Array.isArray(value)) object(value, 'Frontmatter mapping');
      for (const [key, child] of Object.entries(value)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === '<<') fail('Skill frontmatter contains an unsupported mapping key.');
        pending.push({ value: child, depth: depth + 1 });
      }
    } else if (value !== null && typeof value !== 'boolean') fail('Skill frontmatter contains an unsupported value.');
  }
  return { frontmatter: data, body: normalized.slice(closing.index + closing[0].length).trim() };
}

function resourceKind(path: string): SkillResource['kind'] {
  if (path.startsWith('scripts/') || /\.(?:[cm]?js|[cm]?ts|tsx|jsx|py|sh|bash|zsh|ps1|bat|cmd|exe|com|dll)$/iu.test(path)) return 'script';
  if (path.startsWith('references/')) return 'reference';
  if (path.startsWith('assets/')) return 'asset';
  return 'other';
}

/** Parse an explicit text package; no path scanning, script execution or external reads. */
export function parseSkillPackage(input: Record<string, string>): ParsedSkillPackage {
  object(input, 'Skill files');
  const entries = Object.entries(input);
  if (!entries.length || entries.length > SKILL_PACKAGE_LIMITS.maxFiles) fail(`A skill package must contain 1–${SKILL_PACKAGE_LIMITS.maxFiles} files.`);
  const normalized: Array<[string, string]> = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let pathBytes = 0;
  for (const [originalPath, content] of entries) {
    const path = normalizeSkillResourcePath(originalPath);
    const collisionKey = path.toLowerCase();
    if (seen.has(collisionKey)) fail('Skill package contains colliding paths.');
    seen.add(collisionKey);
    pathBytes += Buffer.byteLength(path, 'utf8');
    if (pathBytes > SKILL_PACKAGE_LIMITS.maxPathBytesTotal) fail('Skill package resource paths exceed their catalog size limit.');
    if (path !== 'SKILL.md' && path.split('/').at(-1)?.toLowerCase() === 'skill.md') fail('Import exactly one root SKILL.md per package.');
    text(content, `Skill file ${path}`);
    const bytes = Buffer.byteLength(content, 'utf8');
    const maximum = path === 'SKILL.md' ? SKILL_PACKAGE_LIMITS.maxManifestBytes : SKILL_PACKAGE_LIMITS.maxResourceBytes;
    if (bytes > maximum) fail(`Skill file ${path} exceeds its ${maximum}-byte limit.`);
    if (path === 'SKILL.md' && Buffer.byteLength(JSON.stringify(content), 'utf8') > SKILL_PACKAGE_LIMITS.maxManifestJsonBytes) {
      fail('SKILL.md exceeds its JSON tool-result size limit.');
    }
    totalBytes += bytes;
    if (totalBytes > SKILL_PACKAGE_LIMITS.maxTotalBytes) fail('Skill package exceeds its total text size limit.');
    normalized.push([path, content]);
  }
  normalized.sort(([a], [b]) => compare(a, b));
  for (const [path] of normalized) {
    const segments = path.toLowerCase().split('/');
    for (let count = 1; count < segments.length; count++) {
      if (seen.has(segments.slice(0, count).join('/'))) fail('Skill package uses the same path as both a file and a directory.');
    }
  }
  const files = Object.fromEntries(normalized);
  const skillMarkdown = files['SKILL.md'];
  if (skillMarkdown === undefined) fail('Skill package requires a file named exactly SKILL.md at its root.');
  const { frontmatter, body } = checkedFrontmatter(skillMarkdown);
  const name = scalar(frontmatter.name, 'name', 64, true)!;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name)) fail('Skill name must use lowercase ASCII letters, digits and single internal hyphens.');
  const description = scalar(frontmatter.description, 'description', 1024, true)!;
  const license = scalar(frontmatter.license, 'license', 1024);
  const compatibility = scalar(frontmatter.compatibility, 'compatibility', 500);
  const allowedTools = scalar(frontmatter['allowed-tools'], 'allowed-tools', 4096);
  if (frontmatter['disable-model-invocation'] !== undefined && typeof frontmatter['disable-model-invocation'] !== 'boolean') {
    fail('Skill disable-model-invocation must be a boolean when provided.');
  }
  const metadata: Record<string, string> = {};
  if (frontmatter.metadata !== undefined) {
    object(frontmatter.metadata, 'Skill metadata');
    for (const [key, value] of Object.entries(frontmatter.metadata)) {
      text(value, `Skill metadata ${key}`);
      metadata[key] = value;
    }
  }
  const resources = normalized.filter(([path]) => path !== 'SKILL.md').map(([path, content]) => ({
    path, sha256: sha256(content), bytes: Buffer.byteLength(content, 'utf8'), kind: resourceKind(path),
  }));
  const diagnostics: string[] = [];
  if (allowedTools !== undefined) diagnostics.push('allowed-tools is descriptive only; it does not grant tools or permissions.');
  if (resources.some(resource => resource.kind === 'script')) diagnostics.push('Script files are retained as text only and cannot be executed by this skill runtime.');
  const supported = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools', 'disable-model-invocation']);
  if (Object.keys(frontmatter).some(key => !supported.has(key))) diagnostics.push('Unknown frontmatter fields are preserved for inspection and are not applied.');
  return { name, description, body, skillMarkdown, files, resources,
    hash: sha256(JSON.stringify({ format: 'novelcreater-skill-text-v1', files: normalized })), totalBytes,
    ...(license === undefined ? {} : { license }), ...(compatibility === undefined ? {} : { compatibility }),
    ...(allowedTools === undefined ? {} : { allowedTools }), metadata,
    disableModelInvocation: frontmatter['disable-model-invocation'] === true, frontmatter, diagnostics };
}
