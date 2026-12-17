// Only the user starting Pi can enable this lossy operation. Omit its
// declaration entirely in ordinary sessions, including after a reload.
export const allowFilters = process.env.PI_LOCAL_BATCH_FILTER === "1"
export const filterSchema = {
  type: "object", additionalProperties: false, required: ["contains"],
  description: "Locally filter successful read/bash output by a case-insensitive literal. Returns counts and numbered lines from the available output only.",
  properties: {
    contains: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^\\r\\n]+$" },
    context: { type: "integer", minimum: 0, maximum: 5, description: "Adjacent lines per side (default 0)." },
    maxLines: { type: "integer", minimum: 1, maximum: 200, description: "Limit including context lines (default 40)." }
  }
}

export function validateFilter(filter) {
  if (filter === undefined) return
  if (!filter || typeof filter.contains !== "string" || !filter.contains.length ||
      [...filter.contains].length > 512 || /[\r\n]/.test(filter.contains) ||
      Object.keys(filter).some(k => !Object.hasOwn(filterSchema.properties, k)) ||
      (filter.context !== undefined && (!Number.isInteger(filter.context) || filter.context < 0 || filter.context > 5)) ||
      (filter.maxLines !== undefined && (!Number.isInteger(filter.maxLines) || filter.maxLines < 1 || filter.maxLines > 200)))
    throw Error("Invalid filter. Use a nonempty single-line literal, context 0–5 and maxLines 1–200.")
}

// Pi appends these notices outside the returned file range / command output.
// Keep them visible even when the search has no hits.
const noticePattern = /(?:^|\r?\n\r?\n)(\[(?:Showing lines (\d+)-\d+ of \d+|Showing last .+? of line (\d+)|\d+ more lines in file\. Use offset=|Line \d+ is .+?, exceeds ).*\])\s*$/

// Use only the returned body to evaluate a condition, never Pi's footer.
export function readBody(text) {
  const notice = noticePattern.exec(text)
  return notice ? text.slice(0, notice.index) : text
}

export function filterOutput(text, filter, offset = 1) {
  const before = Buffer.byteLength(text)
  if (filter === undefined) return { text, before, after: before }
  validateFilter(filter)
  const { contains, context = 0, maxLines = 40 } = filter
  const notice = noticePattern.exec(text)
  const firstLine = Number(notice?.[2] || notice?.[3] || offset)
  const lines = (notice ? text.slice(0, notice.index) : text).split(/\r?\n/)
  if (lines.at(-1) === "") lines.pop()
  const query = contains.toLowerCase()
  const hits = []
  for (const [i, line] of lines.entries()) {
    if (line.toLowerCase().includes(query)) hits.push(i)
  }
  // Reserve space for matches before adding neighboring context.
  const selected = new Set(hits.slice(0, maxLines))
  for (let d = 1; d <= context && selected.size < maxLines; d++) {
    for (const i of hits) {
      if (i >= d) selected.add(i - d)
      if (selected.size >= maxLines) break
      if (i + d < lines.length) selected.add(i + d)
      if (selected.size >= maxLines) break
    }
  }
  const shown = [...selected].sort((a,b) => a - b).map(i => (firstLine + i) + ": " + lines[i])
  const summary = "[Filtered available output: " + hits.length + " matching lines of " + lines.length +
    "; showing " + shown.length + " lines including context" + (hits.length > maxLines ? "; matches omitted" : "") + "]"
  const output = [summary, ...(notice ? [notice[1]] : []), ...shown].join("\n")
  return { text: output, before, after: Buffer.byteLength(output) }
}
