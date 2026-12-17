import test from "node:test"
import assert from "node:assert/strict"
process.env.PI_LOCAL_BATCH_FILTER = "1"
const { filterOutput } = await import("../filter.js")
const { mixedTool, names } = await import("../operations.js")

function run(operations, executeTool) {
  return mixedTool(new Set()).execute("filter", {operations}, undefined, undefined,
    {cwd:process.cwd(), tools:names.map(name => ({name})), executeTool})
}

test("literal matching keeps UTF-8 line numbers and merged context", () => {
  const input = "skip\r\nAA\r\n[ERR] 中文\r\n[err] 😊\r\nBB\r\nskip"
  const r = filterOutput(input, {contains:"[err]",context:1}, 21)
  assert.match(r.text, /2 matching lines of 6/)
  assert.match(r.text, /22: AA\n23: \[ERR\] 中文\n24: \[err\] 😊\n25: BB$/)
  assert.doesNotMatch(r.text, /skip/)
  assert.equal(r.before,Buffer.byteLength(input))
  assert.equal(r.after,Buffer.byteLength(r.text))
})
test("hits take priority over their context when lines are capped", () => {
  const r = filterOutput("a\nhit1\nb\nhit2\nhit3", {contains:"hit", context:5, maxLines:2})
  assert.match(r.text, /3 matching lines.*matches omitted.*\n2: hit1\n4: hit2$/)
})
test("retains Pi range and truncation notices even on zero matches", () => {
  const notice = "[13 more lines in file. Use offset=42 to continue.]"
  const r = filterOutput("private\n\n"+notice, {contains:"file"}, 41)
  assert.match(r.text, /0 matching lines of 1/)
  assert.ok(r.text.endsWith(notice))
  assert.doesNotMatch(r.text, /private/)
  const tail = filterOutput("aa\nbb\n\n[Showing lines 99-100 of 100. Full output: file]",{contains:"bb"})
  assert.match(tail.text, /Showing lines 99-100.*\n100: bb$/)
})
test("mixed filtering strips filter from native arguments, counts UTF-8, returns errors intact", async () => {
  const filter = {contains:"keep"}
  const read = {tool:"read", args:{path:"f", offset:15}, filter}
  const bash = {tool:"bash",args:{command:"test"},filter}
  const a = "discard\nkeep α", b = "keep β\ndiscard"
  const calls = []
  const r = await run([read,bash,bash],async (name,args) => {
    calls.push(args)
    const text = calls.length===1 ? a : calls.length===2 ? b : "failure detail"
    return {result:{content:[{type:"text",text}],structuredContent:{exit_code: calls.length===3 ? 1 : 0}}}
  })
  assert.deepEqual(calls,[read.args,bash.args,bash.args])
  assert.match(r.content[0].text,/16: keep α.*1: keep β.*ERROR.*failure detail/s)
  assert.doesNotMatch(r.content[0].text,/discard/)
  assert.deepEqual(r.details.filterBytes, {before: Buffer.byteLength(a+b),
    after:filterOutput(a,filter,15).after+filterOutput(b,filter).after})
})
test("invalid filters and filtering mutations are rejected before earlier side effects", async () => {
  const bash = {tool:"bash",args:{command:"first"}}
  let calls=0
  for (const second of [
    {...bash,filter:{contains:"x",context:6}},
    {...bash,filter:{contains:"x",maxLines:201}},
    {...bash,filter:{contains:"x\nx"}},
    {tool:"write",args:{path:"f",content:"content"},filter:{contains:"x"}}
  ]) await assert.rejects(run([bash,second],async()=>{ calls++ }), /filter/)
  assert.equal(calls,0)
})
