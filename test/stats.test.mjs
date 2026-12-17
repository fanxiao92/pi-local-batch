import test from "node:test"
import assert from "node:assert/strict"
import { reportStats } from "../stats.js"

const context = messages => ({
  sessionManager: { getBranch: () => messages.map(message => ({ type: "message", message })) }
})
const result = (toolName, details, extra) => ({role:"toolResult", toolName, details, ...extra})

test("conditional reads that never ran do not inflate saved round trips", () => {
  const text = reportStats(context([result("read_batch",{requested:3,failed:0,skipped:2})]))
  assert.match(text,/成功 1 · 失败 0 · 跳过 2/)
  assert.match(text,/read 1 · bash 0/)
  assert.match(text,/少 0 个工具回合/)
})

test("counts attempted operations once and excludes skipped dependencies from estimated savings", () => {
  const branch = context([
    {role:"assistant", content:[{type:"toolCall", id:"mixed", name:"batch", arguments:{
      operations:[{tool:"bash",args:{command:"private-command"}},{tool:"edit"},{tool:"write"}]
    }}]},
    result("batch", { statuses:["OK","ERROR","SKIPPED"], filterBytes:{before:2048,after:1024} },
      {toolCallId:"mixed", isError:true, nestedCalls:{calls:[{name:"bash",status:"ok"}]}}),
    result("read_batch", {requested:3,failed:1,filterBytes:{before:2048,after:0}}),
    result("read", {}, {parentToolCallId:"mixed"}),
    result("bash", {}),
    result("unrelated", {})
  ])
  const text = reportStats(branch)
  assert.match(text,/合批 2 次 · 单独调用 1 次/)
  assert.match(text,/成功 3 · 失败 2 · 跳过 1/)
  assert.match(text,/read 3 · bash 1 · edit 1 · write 0/)
  assert.match(text,/少 3 个工具回合/)
  assert.match(text,/4.0 KiB → 1.0 KiB/)
  assert.doesNotMatch(text,/private-command/)
  assert.equal(reportStats(branch), text)
  assert.match(reportStats(context([])), /合批 0 次/)
})

test("missing outcomes and unfinished nested calls do not inflate savings", () => {
  const text = reportStats(context([
    result("batch", undefined, {isError:true}),
    result("read_batch", undefined, {nestedCalls:{calls:[
      {name:"read",status:"ok"}, {name:"read",status:"unfinished"}
    ], complete:false}})
  ]))
  assert.match(text,/成功 1 · 失败 0 · 跳过 0/)
  assert.match(text,/少 0 个工具回合/)
  assert.match(text,/不完整/)
})
