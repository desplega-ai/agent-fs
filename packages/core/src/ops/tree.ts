import type { OpContext, TreeParams, TreeResult, TreeEntry } from "./types.js";
import { listFolder, liveFiles, type LiveFile } from "./live-files.js";
import { normalizePrefix } from "./paths.js";

type Folder = TreeEntry & { children: TreeEntry[] };

const fileEntry = ({ path, ...file }: LiveFile): TreeEntry => ({
  name: path.slice(path.lastIndexOf("/") + 1),
  type: "file",
  ...file,
});

export async function tree(
  ctx: OpContext,
  params: TreeParams
): Promise<TreeResult> {
  const prefix = normalizePrefix(params.path ?? "/");
  const { depth } = params;
  if (depth === 1) return { tree: await topLevel(ctx, prefix) };

  const root: Folder = { name: "", type: "directory", children: [] };
  const folders = new Map([[prefix, root]]);
  const folderOf = (dir: string): Folder => {
    let folder = folders.get(dir);
    if (!folder) {
      const cut = dir.lastIndexOf("/", dir.length - 2) + 1;
      const name = dir.slice(cut, -1);
      const parent = folderOf(dir.slice(0, cut));
      // `a//b.md` shows in the folder `a`.
      folder = name ? { name, type: "directory", children: [] } : parent;
      folders.set(dir, folder);
      if (name) parent.children.push(folder);
    }
    return folder;
  };
  for (const file of await liveFiles(ctx, prefix)) {
    const dir = file.path.slice(0, file.path.lastIndexOf("/") + 1);
    const names = dir.slice(prefix.length).split("/").filter(Boolean);
    if (depth !== undefined && names.length >= depth) folderOf(`${prefix}${names.slice(0, depth).join("/")}/`);
    else {
      const folder = folderOf(dir);
      if (dir !== file.path) folder.children.push(fileEntry(file));
    }
  }
  return { tree: root.children };
}

/** Depth 1 seeks past the files in each folder. */
async function topLevel(ctx: OpContext, prefix: string): Promise<TreeEntry[]> {
  const { folders, files } = await listFolder(ctx, prefix);
  const entries: Array<{ key: string; entry: TreeEntry }> = [
    ...folders.map((name) => ({ key: `${name}/`, entry: { name, type: "directory" as const, children: [] } })),
    ...files.map((file) => ({ key: file.path.slice(prefix.length), entry: fileEntry(file) })),
  ];
  // The order of the full tree: a folder sorts by its name with the slash.
  return entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key))).map(({ entry }) => entry);
}
