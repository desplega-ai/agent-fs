import { Help, type Command } from "commander";

/**
 * One short line per command for `agent-fs --help`. The full description stays
 * in `agent-fs <command> --help`. A command whose description already fits one
 * line needs no entry; command-registration.test.ts fails when one is missing.
 */
const SUMMARIES: Record<string, string> = {
  write: "Write a file from --file, --content or stdin",
  cat: "Read a text file, or part (--offset, --limit)",
  edit: "Replace a string in a file (--old, --new)",
  append: "Add text to the end of a file",
  ls: "List a folder",
  stat: "Show size, version, type and dates of a file",
  reveal: "List every parent folder of a file, plus its stat",
  rm: "Delete a file",
  mv: "Move or rename a file, with its history",
  cp: "Copy a file",
  tail: "Read the last lines of a file (-n, default 20)",
  log: "Show the version history of a file",
  diff: "Compare two versions of a file (--v1, --v2)",
  revert: "Go back to an earlier version (--to)",
  recent: "Show recent changes (--since 24h)",
  grep: "Search file content with a regular expression",
  fts: "Search file content for words",
  search: "Search by meaning and by keyword",
  "vec-search": "Search by meaning only (needs embeddings)",
  reindex: "Index files again that failed or were missed",
  tree: "List files and folders recursively (--depth)",
  glob: "Find files by pattern, such as '**/*.md'",
  find: "Find files by approximate name",
  "signed-url": "Create a temporary direct download URL",
  "share-create": "Create a public link to a file or folder",
  "share-revoke": "Turn off share links",
  "favorite-add": "Star a file or folder for yourself",
  "favorite-remove": "Remove your star from a file or folder",
  "favorite-list": "List your starred files and folders",
  "share-list": "List share links (--mine for only your own)",
  sql: "Query CSV, Parquet, JSON, xlsx or SQLite files",
  onboard: "Set up storage, embeddings, database, first user",
  webhook: "Send signed HTTP POSTs on file and comment events",
  member: "Manage org members (--drive for one drive)",
  mount: "Mount agent-fs as a local folder",
  umount: "Unmount agent-fs",
  open: "Open a mounted file or folder in the web app",
};

/** The most used commands, first in `agent-fs --help`. docs explains all the others. */
const COMMON_COMMANDS = new Set(["docs", "write", "cat", "ls", "stat", "search", "download"]);

/** Make `agent-fs --help` one line per command. Call it after every command is added. */
export function shortenHelp(program: Command): void {
  program
    .configureHelp({ subcommandTerm: (cmd) => new Help().subcommandTerm(cmd).replace(" [options]", "") })
    .addHelpText("after", "\nOptions and details: agent-fs <command> --help");
  for (const cmd of program.commands) {
    const name = cmd.name();
    if (SUMMARIES[name]) cmd.summary(SUMMARIES[name]);
    cmd.helpGroup(COMMON_COMMANDS.has(name) ? "Common commands:" : "Other commands:");
  }
  program.commandsGroup("Other commands:").helpCommand(true);
}
