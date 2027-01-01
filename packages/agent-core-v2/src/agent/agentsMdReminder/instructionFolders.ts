import { dirname, join, normalize } from 'pathe';

import { AGENTS_MD_PLAIN_NAMES, dotKimiAgentsMdPath } from '#/agent/profile/context';
import { isGitWorkTreeRoot } from '#/app/git/workTree';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { isHostFsNotFound } from '#/os/interface/hostFsErrors';

export interface InstructionFolder {
  readonly path: string;
  /** Files that may hold instructions. They can still be empty or gone. */
  readonly files: readonly string[];
}

const MOST_KNOWN_FOLDERS = 10_000;

// A few network drives never change the time of a folder.
const KNOWN_FOR_MS = 60_000;

// Some file systems keep times in steps of two seconds, so a folder that changed just now can change again without showing it.
const SETTLED_AFTER_MS = 3_000;

const knownFolders = new WeakMap<IHostFileSystem, Map<string, Folder>>();

/** What is in a folder, as long as its time stays the same. */
class Folder {
  private projectRoot: Promise<boolean> | undefined;
  private files: Promise<readonly string[]> | undefined;

  constructor(
    private readonly fs: IHostFileSystem,
    readonly path: string,
    readonly mtimeMs: number | undefined,
    readonly seenAt: number,
  ) {}

  isProjectRoot(): Promise<boolean> {
    return (this.projectRoot ??= isGitWorkTreeRoot(this.fs, this.path));
  }

  instructionFiles(): Promise<readonly string[]> {
    return (this.files ??= this.findInstructionFiles());
  }

  private async findInstructionFiles(): Promise<readonly string[]> {
    const files = [];
    if (await this.mayHold('.kimi-code')) files.push(dotKimiAgentsMdPath(this.path));
    for (const name of AGENTS_MD_PLAIN_NAMES) if (await this.mayHold(name)) files.push(join(this.path, name));
    return files;
  }

  private async mayHold(name: string): Promise<boolean> {
    try {
      await this.fs.lstat(join(this.path, name));
      return true;
    } catch (error) {
      return !isHostFsNotFound(error);
    }
  }
}

/**
 * Undefined when there is no such folder.
 *
 * The subagents of a swarm come through the same few folders with every tool call, and looking for each file takes a file operation of its own.
 * A file that appears or goes changes the time of its folder. So for a known folder, one look at its time is enough.
 */
async function lookAt(fs: IHostFileSystem, path: string): Promise<Folder | undefined> {
  let mtimeMs: number | undefined;
  try {
    ({ mtimeMs } = await fs.stat(path));
  } catch (error) {
    if (isHostFsNotFound(error)) return undefined;
  }
  const folders = knownFolders.get(fs) ?? new Map<string, Folder>();
  knownFolders.set(fs, folders);
  const now = Date.now();
  const known = folders.get(path);
  if (known !== undefined && known.mtimeMs === mtimeMs && now - known.seenAt < KNOWN_FOR_MS) return known;
  folders.delete(path);
  const folder = new Folder(fs, path, mtimeMs, now);
  if (mtimeMs !== undefined && now - mtimeMs >= SETTLED_AFTER_MS) {
    const [oldest] = folders.keys();
    if (folders.size >= MOST_KNOWN_FOLDERS && oldest !== undefined) folders.delete(oldest);
    folders.set(path, folder);
  }
  return folder;
}

/** The folder and those above it, from the root of the project down. Outside of a project, only the folder itself counts. */
async function projectFolders(fs: IHostFileSystem, path: string): Promise<readonly Folder[]> {
  const folders: Folder[] = [];
  for (let current = path; ; current = dirname(current)) {
    const folder = await lookAt(fs, current);
    if (folder !== undefined) folders.unshift(folder);
    if (await folder?.isProjectRoot()) return folders;
    if (dirname(current) === current) return folders.filter((candidate) => candidate.path === path);
  }
}

/** The folders whose instructions count for this one and that may hold some. */
export async function instructionFolders(fs: IHostFileSystem, path: string): Promise<readonly InstructionFolder[]> {
  const found: InstructionFolder[] = [];
  for (const folder of await projectFolders(fs, normalize(path))) {
    const files = await folder.instructionFiles();
    if (files.length > 0) found.push({ path: folder.path, files });
  }
  return found;
}

/** Whether a search for instructions can find any, in the folders of the user or for this one. */
export async function mayHoldInstructions(
  fs: IHostFileSystem,
  path: string,
  personal: { readonly fs: IHostFileSystem; readonly folders: readonly string[] },
): Promise<boolean> {
  for (const own of personal.folders) {
    const files = await (await lookAt(personal.fs, normalize(own)))?.instructionFiles();
    if (files !== undefined && files.length > 0) return true;
  }
  return (await instructionFolders(fs, path)).length > 0;
}
