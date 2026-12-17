import { reportStats } from "./stats.js"
import { allowFilters, filterSchema, filterOutput, validateFilter } from "./filter.js"
import { mixedTool, names } from "./operations.js"

const item = {
  type: "object", additionalProperties: false, required: ["path"],
  properties: {
    ...(allowFilters ? {filter: filterSchema} : {}),
    path: { type: "string", minLength: 1, maxLength: 1024 },
    offset: { type: "integer", minimum: 1, description: "First line (1-based)" },
    limit: { type: "integer", minimum: 1, description: "Number of lines" }
  }
}

async function batch(items, ctx, signal) {
  if (!ctx?.executeTool || !ctx.tools.some(t => t.name === "read"))
    throw new Error("read_batch requires Pi 1.10+ and an available read tool.")
  if (!Array.isArray(items) || !items.length || items.length > 8)
    throw new Error("Expected 1–8 reads.")
  for (const item of items) {
    if (!allowFilters && item.filter !== undefined) throw Error("Batch filtering is disabled.")
    validateFilter(item.filter)
  }
  const results = new Array(items.length)
  let next = 0
  async function worker() {
    while (next < items.length) {
      signal?.throwIfAborted()
      const i = next++
      const {filter, ...args} = items[i]
      try {
        const { result, isError } = await ctx.executeTool("read", { ...args }, { signal })
        const blocks = result.content
        const nonText = blocks.some(b => b.type !== "text")
        const text = nonText ? "Non-text result. Use read directly." : blocks.map(b => b.text).join("\n")
        const failed = !!(isError || result.isError || nonText)
        const filtered = !failed && filter ? filterOutput(text, filter, args.offset) : undefined
        results[i] = { failed, text: filtered?.text ?? text, filtered }
      } catch {
        results[i] = { failed: true, text: "Read failed. Check the path and access." }
      }
      signal?.throwIfAborted()
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker))
  const failed = results.filter(r => r.failed).length
  const text = results.map((r, i) =>
    "[" + (i + 1) + (r.failed ? " ERROR" : " OK") + "] " + JSON.stringify(items[i]) + "\n" + r.text
  ).join("\n\n")
  const details = { requested: items.length, failed }
  for (const {filtered} of results) {
    if (!filtered) continue
    details.filterBytes ??= {before:0, after:0}
    details.filterBytes.before += filtered.before
    details.filterBytes.after += filtered.after
  }
  return { content: [{ type: "text", text }], details }
}

export default function localBatch(pi) {
  const disabled = new Set()
  // Remember only tools this command actually removed. An "on" must not
  // override the user's CLI exclusions or re-enable unrelated tools.
  const removed = new Set()
  function syncTools() {
    const active = new Set(pi.getActiveTools())
    for (const [tool, allowed] of [
      ["read_batch", !disabled.has("read") && active.has("read")],
      ["batch", names.some(name => active.has(name) && !disabled.has(name))]
    ]) {
      if (!allowed && active.delete(tool)) removed.add(tool)
      if (allowed && removed.delete(tool)) active.add(tool)
    }
    pi.setActiveTools([...active])
  }
  pi.registerTool(mixedTool(disabled))
  pi.registerTool({
    name: "read_batch", label: "Batch read",
    description: "Group 2–8 necessary independent text reads. Supply path and optional offset/limit for each. All native text results are returned in order. Use read for images.",
    promptSnippet: "Read several files or line ranges locally in one round trip",
    promptGuidelines: [
      "Batch only reads you already know are needed. If reading A might make B unnecessary, read A alone first and decide afterward. Do not prefetch speculative files. Request targeted ranges for large files.",
      "When codemode is enabled, group independent local searches and checks in one script and return only relevant evidence. Use bounded local polling for read-only status checks. Keep dependent steps and side effects ordered. Never replay successful writes."
    ],
    parameters: {
      type: "object", additionalProperties: false, required: ["items"],
      properties: { items: { type: "array", minItems: 1, maxItems: 8, items: item } }
    },
    reachesTools: () => ["read"],
    async execute(_id, { items }, signal, _update, ctx) {
      if (disabled.has("read")) throw Error("Read batching disabled.")
      return batch(items, ctx, signal)
    }
  })

  pi.registerCommand("local-batch", {
    description: "Batch status, stats, code, or on/off [read|bash|edit|write] for this session",
    async handler(args, ctx) {
      const [mode, name, extra] = args.trim().split(/\s+/)
      if (mode === "stats") return ctx.ui.notify(reportStats(ctx), "info")
      if (mode === "off" || mode === "on") {
        if (extra || (name && !names.includes(name))) return ctx.ui.notify("Use read, bash, edit or write", "warning")
        for (const n of name ? [name] : names) {
          if (mode === "off") disabled.add(n)
          else disabled.delete(n)
        }
        syncTools()
      }
      const active = () => pi.getActiveTools()
      if (args.trim() === "code" && !active().includes("codemode")) {
        if (!active().includes("read_batch") || !active().includes("read"))
          return ctx.ui.notify("Enable read and read_batch first.", "warning")
        pi.setActiveTools([...active(), "codemode"])
      }
      const tools = active()
      const enabled = names.filter(n => tools.includes(n) && !disabled.has(n))
      const ready = tools.includes("read_batch") && enabled.includes("read")
      ctx.ui.notify("batch: " + (tools.includes("batch") && enabled.length ? enabled.join(", ") : "OFF") +
        " · read_batch " + (ready ? "ON" : "OFF") + " · codemode " +
        (tools.includes("codemode") ? "ON" : "OFF") +
        (ready || (tools.includes("batch") && enabled.length) ? " · 8 operations/batch · 4 workers" : ""), "info")
    }
  })
}
