import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import ignore from "ignore";

const MAX_FILE_BYTES = 1_048_576;
const EXCLUDED_DIRECTORIES = new Set([
  ".git",
  ".jj",
  ".agents",
  "node_modules",
  "dist",
  "build",
  ".cache",
  "coverage",
]);

export interface SourceFile {
  path: string;
  source: string;
}

export class ProjectFiles {
  readonly root: string;
  private readonly excluded: Set<string>;

  constructor(cwd: string, configDirectory: string) {
    this.root = realpathSync(cwd);
    if (!lstatSync(this.root).isDirectory())
      throw new Error("CWD is not a directory");
    this.excluded = new Set([...EXCLUDED_DIRECTORIES, configDirectory]);
    this.rules();
  }

  private entry(
    path: string,
  ): { path: string; absolute: string; stats: Stats } | undefined {
    const absolute = resolve(this.root, path);
    const local = relative(this.root, absolute);
    if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local))
      return;
    try {
      if (
        realpathSync(this.root) !== this.root ||
        lstatSync(this.root).isSymbolicLink()
      )
        return;
      const parts = local ? local.split(sep) : [];
      let current = this.root;
      let stats = lstatSync(current);
      for (let index = 0; index < parts.length; index++) {
        current = join(current, parts[index]);
        stats = lstatSync(current);
        if (stats.isSymbolicLink()) return;
        if (
          (index < parts.length - 1 || stats.isDirectory()) &&
          this.excluded.has(parts[index])
        )
          return;
        if (index < parts.length - 1 && !stats.isDirectory()) return;
      }
      const name = basename(absolute);
      if (name === ".DS_Store" || /\.sw[op]$/.test(name) || name.endsWith("~"))
        return;
      if (realpathSync(absolute) !== absolute) return;
      return { path: local.split(sep).join("/"), absolute, stats };
    } catch {
      return;
    }
  }

  private readText(path: string): string | undefined {
    const entry = this.entry(path);
    if (
      !entry?.stats.isFile() ||
      entry.stats.size > MAX_FILE_BYTES ||
      !(entry.stats.mode & 0o444)
    )
      return;
    let fd: number | undefined;
    try {
      fd = openSync(
        entry.absolute,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      const stats = fstatSync(fd);
      const current = this.entry(path);
      if (
        !current ||
        !stats.isFile() ||
        stats.size > MAX_FILE_BYTES ||
        stats.dev !== current.stats.dev ||
        stats.ino !== current.stats.ino
      )
        return;
      const buffer = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(
          fd,
          buffer,
          length,
          buffer.length - length,
          null,
        );
        if (!count) break;
        length += count;
      }
      const after = fstatSync(fd);
      if (
        length > MAX_FILE_BYTES ||
        after.size !== stats.size ||
        after.mtimeMs !== stats.mtimeMs
      )
        return;
      const bytes = buffer.subarray(0, length);
      if (bytes.includes(0)) return;
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private rules() {
    try {
      lstatSync(join(this.root, ".gitignore"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return ignore();
      throw new Error(
        ".gitignore: cannot read ignore rules; fix permissions or remove the file.",
      );
    }
    const source = this.readText(".gitignore");
    if (source === undefined)
      throw new Error(
        ".gitignore: unsafe or unreadable ignore rules; repair or remove the file.",
      );
    return ignore().add(source);
  }

  watchable(path: string): boolean {
    const entry = this.entry(path);
    return !!entry && (entry.stats.isDirectory() || entry.stats.isFile());
  }

  read(path: string): SourceFile | undefined {
    const rules = this.rules();
    const entry = this.entry(path);
    if (!entry?.path || !entry.stats.isFile() || rules.ignores(entry.path))
      return;
    const source = this.readText(entry.path);
    if (source !== undefined) return { path: entry.path, source };
  }
}
