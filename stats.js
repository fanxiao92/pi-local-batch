const tools = ["read", "bash", "edit", "write"]
const types = ["batch", "read_batch"]
const count = n => Number.isSafeInteger(n) && n >= 0
const bytes = n => n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KiB"

// Rebuild from the active branch so /reload, resume, and branching need no
// persistence of their own. Nested calls are evidence for a batch, not rounds.
export function reportStats(ctx) {
  const requests = new Map()
  const byTool = new Map(tools.map(name => [name, 0]))
  let batches = 0, single = 0, ok = 0, failed = 0, skipped = 0, unknown = 0
  let avoided = 0, before = 0, after = 0, filtered = 0
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "message") continue
    const m = entry.message
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const call of m.content) {
        if (call.type !== "toolCall" || call.name !== "batch") continue
        const ops = call.arguments?.operations
        if (Array.isArray(ops)) requests.set(call.id, ops.map(op => op?.tool))
      }
    }
    if (m.role !== "toolResult" || m.parentToolCallId) continue
    if (tools.includes(m.toolName)) single++
    if (!types.includes(m.toolName)) continue
    batches++
    const details = m.details ?? {}
    const sizes = details.filterBytes
    if (count(sizes?.before) && count(sizes?.after)) {
      before += sizes.before
      after += sizes.after
      filtered++
    }
    const names = requests.get(m.toolCallId)
    requests.delete(m.toolCallId)
    const calls = m.nestedCalls?.calls
    let attempted = 0
    function record(name, status) {
      if (status === "SKIPPED") { skipped++; return }
      if (status === "OK") ok++
      else if (status === "ERROR") failed++
      else { unknown++; return }
      attempted++
      if (byTool.has(name)) byTool.set(name, byTool.get(name) + 1)
    }
    if (m.toolName === "read_batch" && count(details.requested) && details.requested <= 8 &&
        count(details.failed) && details.failed <= details.requested) {
      const omitted = count(details.skipped) && details.skipped <= details.requested - details.failed ? details.skipped : 0
      skipped += omitted
      attempted = details.requested - omitted
      ok += attempted - details.failed
      failed += details.failed
      byTool.set("read", byTool.get("read") + attempted)
    } else if (Array.isArray(details.statuses)) {
      details.statuses.forEach((status, i) => record(names?.[i], status))
    } else if (Array.isArray(calls) && calls.length) {
      for (const call of calls) record(call.name, { ok: "OK", error: "ERROR" }[call.status])
    } else {
      unknown++
    }
    avoided += Math.max(0, attempted - 1)
  }

  const total = ok + failed
  const lines = [
    "当前分支 · 合批 " + batches + " 次 · 单独调用 " + single + " 次",
    "批内操作 " + total + " 项 · 成功 " + ok + " · 失败 " + failed + " · 跳过 " + skipped,
    [...byTool].map(([name, n]) => name + " " + n).join(" · "),
    "相比逐项调用，预计少 " + avoided + " 个工具回合"
  ]
  if (filtered) lines.push("本地过滤 " + filtered + " 批 · " + bytes(before) + " → " + bytes(after))
  if (unknown) lines.push("部分记录不完整，未确认的操作不计入估算")
  return lines.join("\n")
}
