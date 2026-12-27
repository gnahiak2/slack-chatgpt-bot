import { constants } from 'node:fs';
import { lstat, open as openFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type SkillSource = 'bundled' | 'workspace';

export type Skill = {
  name: string;
  description: string;
  dir: string;
  filePath: string;
  source: SkillSource;
};

export type SkillLimits = {
  maxSkillBytes: number;
  maxDescriptionChars: number;
  maxSkills: number;
};

export const DEFAULT_SKILL_LIMITS: SkillLimits = {
  maxSkillBytes: 64 * 1024,
  maxDescriptionChars: 500,
  maxSkills: 100,
};

export const MAX_SLACK_SECTION_TEXT = 3000;

/** Bundled skills shipped with the bot, next to `src/`. */
export const BUNDLED_SKILLS_DIR = resolve(import.meta.dir, '..', 'skills');

export type SkillErrorCode =
  | 'invalid_name'
  | 'invalid_front_matter'
  | 'too_large'
  | 'symlink'
  | 'invalid_path'
  | 'not_found';

export class SkillError extends Error {
  readonly code: SkillErrorCode;

  constructor(code: SkillErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SkillError';
    this.code = code;
  }
}

export type SkillFrontMatter = {
  name: string;
  description: string;
};

export type SkippedSkill = {
  name: string;
  source: SkillSource;
  reason: string;
};

export type DiscoverSkillsOptions = {
  bundledDir?: string;
  /** Root of the user's workspace; skills live in `<workspaceDir>/skills/`. */
  workspaceDir?: string;
  limits?: Partial<SkillLimits>;
};

export type SkillInspection = {
  skills: Skill[];
  skipped: SkippedSkill[];
};

const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FRONT_MATTER_LINE_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function normalizeSkillLimits(limits?: Partial<SkillLimits>): SkillLimits {
  const merged = { ...DEFAULT_SKILL_LIMITS, ...limits };
  const entries: [keyof SkillLimits, number][] = [
    ['maxSkillBytes', merged.maxSkillBytes],
    ['maxDescriptionChars', merged.maxDescriptionChars],
    ['maxSkills', merged.maxSkills],
  ];
  for (const [key, value] of entries) {
    if (!Number.isInteger(value) || value < 1) {
      throw new SkillError('invalid_path', `Invalid skill limit "${key}"`);
    }
  }
  return merged;
}

export function validateSkillName(name: string): string {
  if (typeof name !== 'string' || name.length === 0 || name.length > 64 || !SKILL_NAME_PATTERN.test(name)) {
    throw new SkillError(
      'invalid_name',
      'Skill name must be lowercase letters and digits separated by single hyphens, at most 64 characters',
    );
  }
  return name;
}

function unquoteFrontMatterValue(raw: string): string {
  const value = raw.trim();
  if (value.length === 0) {
    throw new SkillError('invalid_front_matter', 'Front matter values cannot be empty');
  }
  if (value === '|' || value === '>' || value === '|-' || value === '>-' || value === '|+' || value === '>+') {
    throw new SkillError('invalid_front_matter', 'Multiline front matter values are not supported');
  }
  const first = value[0];
  if (first === '"' || first === "'") {
    const quote = first;
    if (value.length < 2 || value[value.length - 1] !== quote) {
      throw new SkillError('invalid_front_matter', 'Unterminated quoted front matter value');
    }
    const inner = value.slice(1, -1);
    if (quote === "'") {
      const decoded = inner.replace(/''/g, "'");
      if (decoded.includes("'") && !inner.includes("''")) {
        throw new SkillError('invalid_front_matter', 'Invalid single-quoted front matter value');
      }
      return decoded;
    }
    let decoded = '';
    for (let i = 0; i < inner.length; i += 1) {
      const char = inner[i];
      if (char !== '\\') {
        decoded += char;
        continue;
      }
      i += 1;
      const escaped = inner[i];
      if (escaped === '\\' || escaped === '"') decoded += escaped;
      else if (escaped === 'n') decoded += '\n';
      else if (escaped === 't') decoded += '\t';
      else if (escaped === 'r') decoded += '\r';
      else throw new SkillError('invalid_front_matter', 'Unsupported escape in front matter');
    }
    return decoded;
  }
  return value;
}

/**
 * Parse the small YAML-like front matter block at the start of a SKILL.md file.
 * Only scalar `key: value` entries are accepted; `name` and `description` are required.
 */
export function parseSkillFrontMatter(content: string): SkillFrontMatter {
  if (typeof content !== 'string') {
    throw new SkillError('invalid_front_matter', 'Skill file must be text');
  }
  if (content.includes('\u0000')) {
    throw new SkillError('invalid_front_matter', 'Skill file contains a NUL byte');
  }
  const normalized = content.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0] !== '---') {
    throw new SkillError('invalid_front_matter', 'SKILL.md must start with a front matter block');
  }
  let closeIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === '---') {
      closeIndex = i;
      break;
    }
  }
  if (closeIndex === -1) {
    throw new SkillError('invalid_front_matter', 'Front matter block is not closed with "---"');
  }

  const values = new Map<string, string>();
  for (const line of lines.slice(1, closeIndex)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (/^[ \t]/.test(line)) {
      throw new SkillError('invalid_front_matter', 'Front matter must use flat "key: value" lines');
    }
    const match = FRONT_MATTER_LINE_PATTERN.exec(line);
    if (!match) {
      throw new SkillError('invalid_front_matter', 'Malformed front matter line');
    }
    const key = match[1] as string;
    const rawValue = match[2] ?? '';
    if (values.has(key)) {
      throw new SkillError('invalid_front_matter', `Duplicate front matter key "${key}"`);
    }
    values.set(key, unquoteFrontMatterValue(rawValue));
  }

  const nameValue = values.get('name');
  const descriptionValue = values.get('description');
  if (nameValue === undefined) {
    throw new SkillError('invalid_front_matter', 'Front matter is missing "name"');
  }
  if (descriptionValue === undefined) {
    throw new SkillError('invalid_front_matter', 'Front matter is missing "description"');
  }
  const name = validateSkillName(nameValue);
  if (CONTROL_CHAR_PATTERN.test(descriptionValue) || descriptionValue.includes('\n') || descriptionValue.trim() === '') {
    throw new SkillError('invalid_front_matter', 'Front matter "description" must be a single non-empty line');
  }
  const description = descriptionValue.trim();
  if (description.length > 4000) {
    throw new SkillError('invalid_front_matter', 'Skill description is too long');
  }
  return { name, description };
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? '';
}

async function readSkillText(filePath: string, maxBytes: number): Promise<string> {
  let stat;
  try {
    stat = await lstat(filePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new SkillError('not_found', 'SKILL.md is missing', { cause: error });
    }
    throw new SkillError('invalid_path', 'SKILL.md could not be inspected', { cause: error });
  }
  if (stat.isSymbolicLink()) {
    throw new SkillError('symlink', 'SKILL.md must not be a symlink');
  }
  if (!stat.isFile()) {
    throw new SkillError('invalid_path', 'SKILL.md must be a regular file');
  }
  if (stat.size > maxBytes) {
    throw new SkillError('too_large', `SKILL.md exceeds ${maxBytes} bytes`);
  }

  let handle;
  try {
    handle = await openFile(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await handle.stat();
    if (!opened.isFile()) {
      throw new SkillError('invalid_path', 'SKILL.md must be a regular file');
    }
    if (opened.size > maxBytes) {
      throw new SkillError('too_large', `SKILL.md exceeds ${maxBytes} bytes`);
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > maxBytes) {
      throw new SkillError('too_large', `SKILL.md exceeds ${maxBytes} bytes`);
    }
    return buffer.subarray(0, total).toString('utf8');
  } catch (error) {
    if (error instanceof SkillError) throw error;
    if (errorCode(error) === 'ELOOP') {
      throw new SkillError('symlink', 'SKILL.md must not be a symlink', { cause: error });
    }
    throw new SkillError('invalid_path', 'SKILL.md could not be read', { cause: error });
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // Read result or failure has already been determined.
      }
    }
  }
}

async function loadSkillDirectory(
  dir: string,
  expectedName: string,
  source: SkillSource,
  limits: SkillLimits,
): Promise<Skill> {
  let dirStat;
  try {
    dirStat = await lstat(dir);
  } catch (error) {
    throw new SkillError('invalid_path', 'Skill directory could not be inspected', { cause: error });
  }
  if (dirStat.isSymbolicLink()) {
    throw new SkillError('symlink', 'Skill directory must not be a symlink');
  }
  if (!dirStat.isDirectory()) {
    throw new SkillError('invalid_path', 'Skill path must be a directory');
  }

  const filePath = join(dir, 'SKILL.md');
  const content = await readSkillText(filePath, limits.maxSkillBytes);
  const frontMatter = parseSkillFrontMatter(content);
  if (frontMatter.name !== expectedName) {
    throw new SkillError('invalid_front_matter', 'Front matter "name" must match the skill directory name');
  }
  if (frontMatter.description.length > limits.maxDescriptionChars) {
    throw new SkillError(
      'invalid_front_matter',
      `Skill description exceeds ${limits.maxDescriptionChars} characters`,
    );
  }
  const absoluteDir = resolve(dir);
  return {
    name: frontMatter.name,
    description: frontMatter.description,
    dir: absoluteDir,
    filePath: join(absoluteDir, 'SKILL.md'),
    source,
  };
}

async function scanSkillRoot(
  root: string,
  source: SkillSource,
  limits: SkillLimits,
  skills: Map<string, Skill>,
  skipped: SkippedSkill[],
): Promise<void> {
  const absoluteRoot = resolve(root);
  let rootStat;
  try {
    rootStat = await lstat(absoluteRoot);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    skipped.push({ name: '*', source, reason: 'skill root could not be inspected' });
    return;
  }
  if (rootStat.isSymbolicLink()) {
    skipped.push({ name: '*', source, reason: 'skill root must not be a symlink' });
    return;
  }
  if (!rootStat.isDirectory()) {
    skipped.push({ name: '*', source, reason: 'skill root is not a directory' });
    return;
  }

  let entries: string[];
  try {
    entries = (await readdir(absoluteRoot)).sort();
  } catch {
    skipped.push({ name: '*', source, reason: 'skill root could not be listed' });
    return;
  }

  for (const entryName of entries) {
    let validName: string;
    try {
      validName = validateSkillName(entryName);
    } catch {
      skipped.push({ name: entryName.slice(0, 80), source, reason: 'invalid skill directory name' });
      continue;
    }
    if (skills.size >= limits.maxSkills && !skills.has(validName)) {
      skipped.push({ name: validName, source, reason: 'skill limit reached' });
      continue;
    }
    const dir = join(absoluteRoot, validName);
    let entryStat;
    try {
      entryStat = await lstat(dir);
    } catch {
      skipped.push({ name: validName, source, reason: 'skill directory could not be inspected' });
      continue;
    }
    if (entryStat.isSymbolicLink()) {
      skipped.push({ name: validName, source, reason: 'skill directory must not be a symlink' });
      continue;
    }
    if (!entryStat.isDirectory()) {
      continue;
    }
    try {
      const skill = await loadSkillDirectory(dir, validName, source, limits);
      skills.set(skill.name, skill);
    } catch (error) {
      const reason = error instanceof SkillError ? error.message : 'skill could not be loaded';
      skipped.push({ name: validName, source, reason });
    }
  }
}

/**
 * Discover valid skills from the bundled root and the user's workspace. Workspace
 * skills override bundled skills with the same name. Invalid entries are skipped
 * and reported in `skipped`.
 */
export async function inspectSkills(options: DiscoverSkillsOptions): Promise<SkillInspection> {
  const limits = normalizeSkillLimits(options?.limits);
  const skills = new Map<string, Skill>();
  const skipped: SkippedSkill[] = [];

  if (options?.bundledDir) {
    await scanSkillRoot(options.bundledDir, 'bundled', limits, skills, skipped);
  }
  if (options?.workspaceDir) {
    const resolvedWorkspace = resolve(options.workspaceDir);
    let workspaceStat;
    try {
      workspaceStat = await lstat(resolvedWorkspace);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        skipped.push({ name: '*', source: 'workspace', reason: 'workspace could not be inspected' });
      }
      workspaceStat = undefined;
    }
    if (workspaceStat && (workspaceStat.isSymbolicLink() || !workspaceStat.isDirectory())) {
      skipped.push({ name: '*', source: 'workspace', reason: 'workspace must be a real directory' });
    } else if (workspaceStat) {
      await scanSkillRoot(join(resolvedWorkspace, 'skills'), 'workspace', limits, skills, skipped);
    }
  }

  return {
    skills: [...skills.values()].sort((a, b) => a.name.localeCompare(b.name)),
    skipped,
  };
}

/** Return only the valid skills, sorted by name. */
export async function discoverSkills(options: DiscoverSkillsOptions): Promise<Skill[]> {
  return (await inspectSkills(options)).skills;
}

/** Return the absolute skill directories a backend should load. */
export function skillDirectories(skills: readonly Skill[]): string[] {
  const seen = new Set<string>();
  const directories: string[] = [];
  for (const skill of skills) {
    if (seen.has(skill.dir)) continue;
    seen.add(skill.dir);
    directories.push(skill.dir);
  }
  return directories;
}

function escapeSlackText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Format skills for `!skills` as one Slack-safe section under 3000 characters. */
export function formatSkillList(skills: readonly Skill[]): string {
  if (skills.length === 0) {
    return 'No skills are available yet.';
  }
  const header = '*Skills*';
  const lines: string[] = [header];
  for (const skill of skills) {
    const name = escapeSlackText(skill.name);
    const description = escapeSlackText(skill.description.replace(/\s+/g, ' ').trim());
    lines.push(`• *${name}* — ${description}`);
  }
  const joined = lines.join('\n');
  if (joined.length <= MAX_SLACK_SECTION_TEXT) return joined;

  let result = header;
  for (const line of lines.slice(1)) {
    const next = `${result}\n${line}`;
    if (next.length <= MAX_SLACK_SECTION_TEXT - 2) {
      result = next;
      continue;
    }
    const remaining = MAX_SLACK_SECTION_TEXT - result.length - 2;
    if (remaining > 1) {
      result = `${result}\n${line.slice(0, remaining - 1).trimEnd()}…`;
    } else {
      result = `${result}…`;
    }
    break;
  }
  return result.length <= MAX_SLACK_SECTION_TEXT ? result : `${result.slice(0, MAX_SLACK_SECTION_TEXT - 1)}…`;
}
