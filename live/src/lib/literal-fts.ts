export function serializeLiteralFtsQuery(input: string, operator: "AND" | "OR" = "AND"): string {
  return input
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(` ${operator} `)
}
