type Tables = ReadonlyMap<string, readonly string[]>;

/** A database that a copy command reads from. It must never change it. */
export interface CopySource {
  /** Every table that holds data, with its columns. Search indexes are left out: the target builds its own. */
  readonly tables: Tables;
  /** The rows in insertion order, with integers as numbers, text as strings and vectors as Float32Array. */
  rows(table: string, columns: readonly string[]): Iterable<unknown[]>;
  /** The highest id the table ever gave out, deleted rows included. 0 when it never did. */
  lastId(table: string): number;
  close(): void;
}

/** The tables and columns that only one side has. A copy would lose those without a word. */
export function schemaDifferences(source: Tables, target: Tables): string[] {
  const problems: string[] = [];
  for (const [table, columns] of target) {
    const found = source.get(table) ?? [];
    for (const name of columns) if (!found.includes(name)) problems.push(`${table}.${name} is missing in the source`);
    for (const name of found) if (!columns.includes(name)) problems.push(`${table}.${name} is unknown`);
  }
  for (const table of source.keys()) if (!target.has(table)) problems.push(`${table} is unknown`);
  return problems;
}
