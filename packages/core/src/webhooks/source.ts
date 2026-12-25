/** Request header with the caller's own name for what makes a change. The CLI and the MCP proxy send `AGENT_FS_SOURCE`. */
export const SOURCE_HEADER = "X-Agent-FS-Source";

/** The value when it is 1 to 200 printable ASCII characters, else undefined: a bad one never fails a write. */
export function parseSource(raw: string | null | undefined): string | undefined {
  const value = raw?.trim();
  return value && /^[\x20-\x7e]{1,200}$/.test(value) ? value : undefined;
}
