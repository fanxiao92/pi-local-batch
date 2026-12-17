import { lstat, realpath } from "node:fs/promises"
import { resolve, dirname, basename } from "node:path"
import { filterSchema, filterOutput, validateFilter } from "./filter.js"

export const names = ["read", "bash", "edit", "write"]
const string = { type: "string" }
const positive = { type: "integer", minimum: 1 }
const properties = {
  path: { ...string, minLength: 1, maxLength: 1024 },
  offset: positive, limit: positive, content: string,
  command: { ...string, minLength: 1 }, timeout: { ...positive, maximum: 1800 },
  edits: { type: "array", minItems: 1, items: {
    type: "object", required: ["oldText", "newText"], additionalProperties: false,
    properties: { oldText: string, newText: string }
  } }
}
const operation = {
  type: "object", additionalProperties: false, required: ["tool", "args"],
  properties: {
    tool: { type: "string", enum: names },
    args: { type: "object", additionalProperties: false, properties },
    filter: filterSchema,
    independent: { type: "boolean", description: "Group adjacent independent file mutations only when order does not matter." },
    overwrite: { type: "boolean", description: "Only for an intentional, previously inspected full file rewrite." }
  }
}
const parameters = {
  type: "object", additionalProperties: false, required: ["operations"],
  properties: {
    operations: { type: "array", minItems: 1, maxItems: 8, items: operation },
    timeout: { ...positive, maximum: 1800, description: "Batch deadline in seconds (default 300)." }
  }
}

function validate(operations, ctx, disabled) {
  if (!operations.length || operations.length > 8) throw Error("Expected 1–8 operations.")
  for (const {tool, args, overwrite, filter} of operations) {
    validateFilter(filter)
    if (filter && tool !== "read" && tool !== "bash") throw Error("Only read and bash support filter. Nothing ran.")
    if (!names.includes(tool) || disabled.has(tool) || !ctx.tools.some(t => t.name === tool))
      throw Error(tool + " unavailable for batching. Nothing ran.")
    const allowed = { read: ["path","offset","limit"], edit: ["path","edits"],
      write: ["path","content"], bash: ["command","timeout"] }[tool]
    if (Object.keys(args).some(k => !allowed.includes(k)) ||
        (overwrite && tool !== "write") ||
        (tool === "bash" ? !args.command?.trim() : !args.path?.trim()) ||
        (tool === "write" && typeof args.content !== "string") ||
        (tool === "edit" && !args.edits?.length))
      throw Error("Invalid " + tool + " arguments. Nothing ran.")
    // Keep the local existence check and Pi's path interpretation identical.
    if (["edit","write"].includes(tool) &&
        (/^(@|~|file:)|[\0\u00a0\u2000-\u200a\u202f\u205f\u3000]/i.test(args.path) ||
         (process.platform === "win32" && /^(?:[\\/]|[a-z]:(?![\\/]))/i.test(args.path))))
      throw Error("Use a plain relative or native absolute file path. Nothing ran.")
  }
}

// Exact, single-line queries only. Never infer independence from a shell prefix.
function kind(op) {
  if (op.tool === "read") return "query"
  if (op.tool === "bash") return /^(?:pwd|whoami|git status(?: --short)?|git diff(?: --stat)?|git branch --show-current|git rev-parse HEAD)$/.test(op.args.command) ? "query" : "serial"
  return op.independent && !op.overwrite ? "files" : "serial"
}

async function target(path, cwd) {
  const full = resolve(cwd, path)
  let current = full
  const tail = []
  while (true) {
    try {
      const s = await lstat(current, { bigint: true })
      if (!tail.length && !s.isFile()) throw Error("Expected regular file")
      const canonical = resolve(await realpath(current), ...tail).normalize().toLowerCase()
      return { exists: !tail.length, canonical, inode: !tail.length ? String(s.dev) + "/" + s.ino : null }
    } catch (err) {
      if (err.code !== "ENOENT" || current === dirname(current)) throw err
      tail.unshift(basename(current))
      current = dirname(current)
    }
  }
}

async function width(ops, start, cwd) {
  const mode = kind(ops[start])
  if (mode === "serial") return 1
  const seen = []
  let n = 0
  for (const op of ops.slice(start, start + 4)) {
    if (kind(op) !== mode) break
    if (mode === "files") {
      let file
      try { file = await target(op.args.path, cwd) } catch { break }
      if (seen.some(f => (f.inode && f.inode === file.inode) || f.canonical === file.canonical ||
          f.canonical.startsWith(file.canonical + "/") || file.canonical.startsWith(f.canonical + "/"))) break
      seen.push(file)
    }
    n++
  }
  return n || 1
}

async function runOne({tool, args, overwrite, filter}, ctx, signal, budget) {
  const error = text => ({ status: "ERROR", text })
  try {
    if (tool === "write") {
      const file = await target(args.path, ctx.cwd)
      if (file.exists && !overwrite) return error("File exists. Inspect it before requesting overwrite:true or use edit.")
    }
    if (signal.aborted) return { status: "SKIPPED", text: "Cancelled before start." }
    const {result, isError} = await ctx.executeTool(tool, {...args}, {signal})
    if (result.content.some(b => b.type !== "text")) return error("Non-text result. Inspect separately.")
    const failed = isError || result.isError || result.structuredContent?.exit_code
    const raw = result.content.map(b => b.text).join("\n")
    const filtered = filter && !failed ? filterOutput(raw, filter, args.offset) : undefined
    const output = filtered?.text ?? raw
    const text = output.length <= budget ? output :
      output.slice(0, budget / 2) + "\n[clipped]\n" + output.slice(-budget / 2)
    return {status: failed ? "ERROR" : "OK", text, filtered}
  } catch {
    return error("Check path, permissions and actual state before continuing.")
  }
}

export function mixedTool(disabled) {
  return {
    name: "batch", label: "Local batch", parameters, executionMode: "sequential",
    prepareLoadout({ callable }) {
      const allowed = names.filter(name => !disabled.has(name) && callable.some(t => t.name === name))
      if (allowed.length === names.length) return
      return { descriptions: { batch: "Submit 1–8 operations as {tool,args} using native arguments. Only these tools are available in this batch: " +
        allowed.join(", ") + ". Stop on failure. Mark only unrelated file mutations independent:true. Full rewrites require overwrite:true." } }
    },
    description: "Submit 1–8 operations as {tool,args}. Use native read(path,offset?,limit?), bash(command,timeout?), edit(path,edits:[{oldText,newText}]), write(path,content). Ordered stages stop on failure. Reads and simple status queries may overlap. Only mark independent:true on unrelated file mutations. Existing files require overwrite:true on the operation for a full rewrite.",
    promptSnippet: "Run multiple local operations in one round trip",
    promptGuidelines: [
      "For focused searches in verbose read/bash output, set filter: {contains, context?, maxLines?} beside args. Filtering only covers the returned range.",
      "Prefer batch for known sequences of enabled local tools, including independent shell checks, edits and verification. Never guess later arguments that depend on unseen results. Use edit for targeted changes. Inspect files before overwriting. After failure or interruption verify actual state and never replay successful operations."
    ],
    reachesTools: input => Array.isArray(input.operations) ? input.operations.map(op => op?.tool).filter(t => names.includes(t)) : [],
    async execute(_id, {operations, timeout = 300}, signal, _update, ctx) {
      validate(operations, ctx, disabled)
      const deadline = AbortSignal.timeout(timeout * 1000)
      const stop = signal ? AbortSignal.any([deadline, signal]) : deadline
      const results = []
      while (results.length < operations.length && !stop.aborted) {
        const i = results.length
        const n = await width(operations, i, ctx.cwd)
        if (stop.aborted) break
        const group = await Promise.all(operations.slice(i, i+n).map(op =>
          runOne(op, ctx, stop, Math.floor(32000 / operations.length))))
        results.push(...group)
        if (group.some(r => r.status !== "OK")) break
      }
      while (results.length < operations.length) results.push({status: "SKIPPED", text: "Stopped before execution."})
      const statuses = results.map(r => r.status)
      const text = results.map((r, i) => "[" + (i+1) + " " + r.status + "] " + operations[i].tool + "\n" + r.text).join("\n\n")
      const reason = deadline.aborted ? "TIMEOUT" : stop.aborted ? "CANCELLED" : statuses.includes("ERROR") ? "FAILED" : ""
      const note = reason ? reason + ". Check actual state before continuing. No rollback or automatic retry.\n" : ""
      const details = {statuses, reason}
      for (const {filtered} of results) {
        if (!filtered) continue
        details.filterBytes ??= { before: 0, after: 0 }
        details.filterBytes.before += filtered.before
        details.filterBytes.after += filtered.after
      }
      return { content: [{type:"text", text: note + text}], details, isError: Boolean(reason) }
    }
  }
}
