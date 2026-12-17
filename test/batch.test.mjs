import assert from "node:assert/strict"
import test from "node:test"
import register from "../index.js"

let tool, command
const active = ["read", "read_batch", "edit"]
register({
  registerTool(t) { tool = t },
  registerCommand(name, c) { command = c },
  getActiveTools() { return [...active] },
  setActiveTools(tools) { active.splice(0, active.length, ...tools) }
})
const run = (paths, executeTool, signal, tools = [{ name: "read" }]) =>
  tool.execute("test", {items: paths.map(path => ({path}))}, signal, undefined, { tools, executeTool })
const ok = text => ({ isError: false, result: { content: [{type: "text", text}] } })

function conditional(items, read) {
  return tool.execute("test", {items}, undefined, undefined,
    {tools:[{name:"read"}], executeTool: async (_, args) => read(args)})
}

test("conditional reads wait for their own prerequisite, skipped branches perform no I/O", async () => {
  const seen = []
  const items = [
    {path:"A"},
    {path:"B", when:{item:1,contains:"include B"}},
    {path:"C", when:{item:1,contains:"include C"}},
    {path:"D", when:{item:3,contains:"anything",negate:true}},
    {path:"E", when:{item:1,contains:"include E",negate:true}}
  ]
  const result = await conditional(items, async args => {
    seen.push(args)
    return ok(args.path === "A" ? "include B" : args.path)
  })
  assert.deepEqual(seen,[{path:"A"},{path:"B"},{path:"E"}])
  assert.equal(result.details.skipped,2)
  assert.match(result.content[0].text,/2 OK.*3 SKIPPED.*4 SKIPPED.*5 OK/s)
})

test("a failed or partial read never proves absence, and a footer cannot trigger a read", async () => {
  for (const source of [
    {...ok("missing"),isError:true},
    ok("head\n\n[13 more lines in file. Use offset=42 to continue.]"),
    {...ok("part"),result:{...ok("part").result,details:{truncation:{truncated:true}}}}
  ]) {
    const seen = []
    const r = await conditional([{path:"A"},
      {path:"B",when:{item:1,contains:"offset=42"}},
      {path:"C",when:{item:1,contains:"needle",negate:true}}
    ], async ({path}) => { seen.push(path); return source })
    assert.deepEqual(seen,["A"])
    assert.equal(r.details.skipped,2)
  }
})

test("reject forward or circular dependencies before starting any reads", async () => {
  let count = 0
  await assert.rejects(conditional([{path:"A"}, {path:"B",when:{item:2,contains:"loop"}}],
    () => { count++; return ok("x") }), /earlier item/)
  assert.equal(count,0)
})

test("preserves order, limits concurrency, and reports denied reads independently", async () => {
  let running = 0, max = 0
  const result = await run(["a","b","c","d","e"], async (name, {path}) => {
    assert.equal(name, "read")
    max = Math.max(max, ++running)
    await new Promise(resolve => setTimeout(resolve, path === "a" ? 20 : 1))
    running--
    return path === "b" ? {...ok("blocked"), isError:true} : ok("file-" + path)
  })
  assert.equal(max, 4)
  assert.equal(result.details.failed, 1)
  assert.match(result.content[0].text, /file-a.*2 ERROR.*blocked.*file-c.*file-e/s)
})
test("does not bypass disabled read or process oversized batches", async () => {
  let calls = 0
  const call = () => { calls++ }
  await assert.rejects(run(["a"], call, undefined, []), /available read/)
  await assert.rejects(run(Array(9).fill("a"), call), /1–8/)
  assert.equal(calls, 0)
})
test("cancellation stops the remaining queue", async () => {
  const ac = new AbortController()
  let count = 0
  await assert.rejects(run(Array(8).fill("a"), async () => {
    count++
    ac.abort()
    return ok("x")
  }, ac.signal), { name: "AbortError" })
  assert.equal(count, 1)
})
test("a large read keeps its body and native continuation notice alongside smaller results", async () => {
  const large = "中😊".repeat(8000) + "\n\n[13 more lines in file. Use offset=42 to continue.]"
  const r = await run(["a","b","c","d","e","f","g","h"], async (_, {path}) => ok(path === "a" ? large : "end-" + path))
  assert.ok(r.content[0].text.includes(large))
  assert.match(r.content[0].text, /end-h$/)
})
test("codemode is opt-in and preserves selected tools", async () => {
  const ctx = {ui: { notify() {} }}
  await command.handler("", ctx)
  assert.deepEqual(active, ["read","read_batch","edit"])
  await command.handler("code", ctx)
  assert.deepEqual(active, ["read","read_batch","edit","codemode"])
})

test("off removes both tools, on preserves exclusions and concurrent user changes", async () => {
  let tools = ["batch", "read_batch", "read", "bash", "codemode"]
  let toggle
  const ctx = {ui:{notify(){}}}
  register({
    registerTool() {},
    registerCommand(_, c) { toggle = arg => c.handler(arg, ctx) },
    getActiveTools: () => [...tools],
    setActiveTools: next => { tools = next }
  })
  await toggle("off")
  await toggle("off")
  assert.deepEqual(tools, ["read","bash","codemode"])
  tools.push("edit")
  await toggle("on bash")
  assert.deepEqual(tools, ["read","bash","codemode","edit","batch"])
  await toggle("on")
  assert.ok(tools.includes("read_batch"))
  tools = tools.filter(t => t !== "batch")
  await toggle("off")
  await toggle("on")
  assert.ok(!tools.includes("batch"))
})
