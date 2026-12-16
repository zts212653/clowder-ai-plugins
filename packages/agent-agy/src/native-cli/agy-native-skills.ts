import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { canonicalNativePath, isNativeLink, nativeLinkTarget, removeNativeLink, sameNativePath } from './path-links.ts';
const SHARED_SKILL_REFS_ALIAS = '.cat-cafe-shared-refs';
const isValidSkillName = (name: string) => /^[a-z][a-z0-9-]*$/.test(name);

function directory(path: string): void {
  if (existsSync(path)) {
    const entry = lstatSync(path);
    if (!entry.isDirectory() || isNativeLink(path, entry))
      throw new Error(`Native skill directory is not host-owned: ${path}`);
  } else mkdirSync(path, { mode: 0o700 });
}

const SNAPSHOT_PREFIX = '.cat-cafe-skills-';
const RECEIPT = '.cat-cafe-links.json';
const hash = (body: string) => createHash('sha256').update(body).digest('hex');

function verifyLink(path: string, target: string): void {
  const entry = lstatSync(path);
  if (!isNativeLink(path, entry) || !sameNativePath(nativeLinkTarget(path, entry), target)) {
    throw new Error(`Native skill link changed outside the host: ${path}`);
  }
}

function readPublishedSnapshot(path: string, parents: readonly string[]): string {
  const entry = lstatSync(path);
  if (!isNativeLink(path, entry)) throw new Error('Native skills pointer changed outside the host');
  const target = nativeLinkTarget(path, entry);
  const allowedParents = parents.flatMap((parent) => {
    const resolved = resolve(parent);
    try {
      const canonical = canonicalNativePath(parent);
      return sameNativePath(canonical, resolved) ? [resolved] : [resolved, canonical];
    } catch {
      return [resolved];
    }
  });
  if (
    !allowedParents.some((parent) => sameNativePath(dirname(target), parent)) ||
    !new RegExp(`^${SNAPSHOT_PREFIX.replaceAll('.', '\\.')}[a-f0-9]{64}$`).test(basename(target))
  ) {
    throw new Error('Native skills pointer changed outside the host');
  }
  const targetEntry = lstatSync(target, { throwIfNoEntry: false });
  if (!targetEntry || !targetEntry.isDirectory() || isNativeLink(target, targetEntry)) {
    throw new Error('Native skills pointer changed outside the host');
  }
  const receiptPath = join(target, RECEIPT);
  const receiptEntry = lstatSync(receiptPath);
  if (!receiptEntry.isFile() || isNativeLink(receiptPath, receiptEntry)) throw new Error('Invalid native skills receipt');
  const body = readFileSync(receiptPath, 'utf8');
  if (basename(target) !== `${SNAPSHOT_PREFIX}${hash(body)}`)
    throw new Error('Native skills receipt changed outside the host');
  const links = JSON.parse(body) as Record<string, string>;
  for (const [name, source] of Object.entries(links)) verifyLink(join(target, name), source);
  if (readdirSync(target).length !== Object.keys(links).length + 1) throw new Error('Unexpected native skill entry');
  return target;
}

function publishSkillPointer(target: string, destination: string, previous: string | undefined, empty: boolean): void {
  if (previous && sameNativePath(previous, target)) return;
  const temporary = join(dirname(destination), `.cat-cafe-skills-pointer-${randomUUID()}`);
  symlinkSync(target, temporary, process.platform === 'win32' ? 'junction' : 'dir');
  if (empty) rmdirSync(destination);
  if (process.platform === 'win32' && previous) {
    // Windows cannot rename a junction over an existing directory junction.
    const backup = `${temporary}-previous`;
    renameSync(destination, backup);
    try {
      renameSync(temporary, destination);
    } catch (error) {
      renameSync(backup, destination);
      throw error;
    }
    removeNativeLink(backup, previous);
  } else {
    renameSync(temporary, destination);
  }
}

/** Project/global mounted skills remain the authority; this is only AGY's profile-local view. */
export function materializeAgyNativeSkills(input: {
  profileHome: string;
  workspace: string;
  candidates: readonly string[];
  /** A run owns config/skills; the account data directory must not gain a run-specific alias. */
  canonicalOnly?: boolean;
  /** Also mount safe workspace-local `.agents/skills` when `--add-dir workspace` is omitted. */
  includeWorkspaceAgentsSkills?: boolean;
}): string[] {
  const links: Record<string, string> = {};
  const readableRoots: string[] = [];
  for (const candidate of input.candidates) {
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) continue;
    readableRoots.push(canonicalNativePath(candidate));
    for (const name of readdirSync(candidate)) {
      if ((!isValidSkillName(name) && name !== SHARED_SKILL_REFS_ALIAS) || links[name]) continue;
      const source = join(candidate, name);
      if (!existsSync(source) || !statSync(source).isDirectory()) continue;
      if (name !== SHARED_SKILL_REFS_ALIAS && !existsSync(join(source, 'SKILL.md'))) continue;
      links[name] = canonicalNativePath(source);
    }
  }
  if (input.includeWorkspaceAgentsSkills) {
    const wsRoot = canonicalNativePath(input.workspace);
    const wsAgentsSkills = join(wsRoot, '.agents', 'skills');
    const wsDirStat = existsSync(wsAgentsSkills) ? lstatSync(wsAgentsSkills) : null;
    if (wsDirStat && !isNativeLink(wsAgentsSkills, wsDirStat) && wsDirStat.isDirectory()) {
      for (const name of readdirSync(wsAgentsSkills)) {
        if (!isValidSkillName(name) || links[name]) continue;
        const source = join(wsAgentsSkills, name);
        const sourceStat = lstatSync(source, { throwIfNoEntry: false });
        if (!sourceStat || isNativeLink(source, sourceStat) || !sourceStat.isDirectory()) continue;
        const resolvedSource = canonicalNativePath(source);
        const rel = relative(wsRoot, resolvedSource);
        if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) continue;
        if (!existsSync(join(resolvedSource, 'SKILL.md'))) continue;
        links[name] = resolvedSource;
      }
    }
  }
  // CLI 1.3.5 migrates its documented legacy skills path into config/skills
  // on first boot. Publish at that canonical location and retain only its alias.
  const homeEntry = lstatSync(input.profileHome, { throwIfNoEntry: false });
  if (!homeEntry || !homeEntry.isDirectory() || isNativeLink(input.profileHome, homeEntry))
    throw new Error('Native skill profile path must not redirect');
  const profileHome = canonicalNativePath(input.profileHome);
  const parent = join(profileHome, '.gemini', 'config');
  const legacyParent = join(profileHome, '.gemini', 'antigravity-cli');
  directory(join(profileHome, '.gemini'));
  directory(parent);
  if (!input.canonicalOnly) directory(legacyParent);
  const destination = join(parent, 'skills');
  const legacy = join(legacyParent, 'skills');
  const allowedParents = [parent, legacyParent];
  let emptyBootstrap = false;
  let published: string | undefined;
  const entry = lstatSync(destination, { throwIfNoEntry: false });
  if (entry) {
    if (isNativeLink(destination, entry)) published = readPublishedSnapshot(destination, allowedParents);
    else if (entry.isDirectory() && readdirSync(destination).length === 0) emptyBootstrap = true;
    else throw new Error('Native skills conflict with an existing profile entry');
  }
  let emptyLegacy = false;
  let publishedAlias: string | undefined;
  if (!input.canonicalOnly) {
    try {
      const entry = lstatSync(legacy);
      if (isNativeLink(legacy, entry)) {
        const target = nativeLinkTarget(legacy, entry);
        const destinationEntry = lstatSync(destination, { throwIfNoEntry: false });
        const destinationIsLink = destinationEntry ? isNativeLink(destination, destinationEntry) : false;
        const pointsToDestination = destinationIsLink && (
          sameNativePath(target, destination) ||
          sameNativePath(target, canonicalNativePath(destination))
        );
        publishedAlias = pointsToDestination
          ? destination
          : readPublishedSnapshot(legacy, allowedParents);
      } else if (entry.isDirectory() && readdirSync(legacy).length === 0) emptyLegacy = true;
      else throw new Error('Native skills conflict with an existing legacy profile entry');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  // Build the immutable view before changing the profile pointer. After an
  // interrupted publication, the next pass can finish from the canonical mounts.
  const body = JSON.stringify(Object.fromEntries(Object.entries(links).sort(([a], [b]) => a.localeCompare(b))));
  const snapshot = join(parent, `${SNAPSHOT_PREFIX}${hash(body)}`);
  directory(snapshot);
  for (const name of readdirSync(snapshot)) {
    if (name !== RECEIPT && !Object.hasOwn(links, name)) throw new Error('Unexpected native skill snapshot entry');
  }
  for (const [name, target] of Object.entries(links)) {
    const path = join(snapshot, name);
    try {
      verifyLink(path, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');
    }
  }
  const receiptPath = join(snapshot, RECEIPT);
  if (existsSync(receiptPath)) {
    if (!lstatSync(receiptPath).isFile() || readFileSync(receiptPath, 'utf8') !== body)
      throw new Error('Native skills receipt changed outside the host');
  } else writeFileSync(receiptPath, body, { mode: 0o600, flag: 'wx' });
  publishSkillPointer(snapshot, destination, published, emptyBootstrap);
  if (!input.canonicalOnly) publishSkillPointer(destination, legacy, publishedAlias, emptyLegacy);
  return [...new Set(readableRoots)];
}

/** Retire only the previous host-published alias before concurrent views are introduced. */
export function retireAgyNativeLegacySkillAlias(profileHome: string): void {
  const parent = join(profileHome, '.gemini', 'config');
  const legacyParent = join(profileHome, '.gemini', 'antigravity-cli');
  const legacy = join(legacyParent, 'skills');
  const entry = lstatSync(legacy, { throwIfNoEntry: false });
  if (!entry) return;
  if (!isNativeLink(legacy, entry)) {
    if (entry.isDirectory() && readdirSync(legacy).length === 0) {
      rmdirSync(legacy);
      return;
    }
    throw new Error('Native legacy skills are not a host-owned alias');
  }
  const legacyTarget = nativeLinkTarget(legacy, entry);
  const destination = join(parent, 'skills');
  const destinationEntry = lstatSync(destination, { throwIfNoEntry: false });
  const destinationIsLink = destinationEntry ? isNativeLink(destination, destinationEntry) : false;
  const pointsToDestination = destinationIsLink && (
    sameNativePath(legacyTarget, destination) ||
    sameNativePath(legacyTarget, canonicalNativePath(destination))
  );
  const confirmed = readPublishedSnapshot(pointsToDestination ? destination : legacy, [parent, legacyParent]);
  removeNativeLink(legacy, confirmed);
}
