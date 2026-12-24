/** A database that a copy command reads from. It must never change it. */
export interface CopySource {
  /** Every table that holds data, with its columns. Search indexes are left out: the target builds its own. */
  readonly tables: ReadonlyMap<string, readonly string[]>;
  /** The rows in insertion order, with integers as numbers, text as strings and vectors as Float32Array. */
  rows(table: string, columns: readonly string[]): Iterable<unknown[]>;
  /** The highest id the table ever gave out, deleted rows included. 0 when it never did. */
  lastId(table: string): number;
  close(): void;
}
