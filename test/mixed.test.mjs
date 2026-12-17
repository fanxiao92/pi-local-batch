import test from "node:test"
import assert from "node:assert/strict"
import { setTimeout as wait } from "node:timers/promises"
import { mixedTool, names } from "../operations.js"
import { fileURLToPath } from "node:url"

const bash = command => ({ tool: "bash", args: { command } })
const write = path => ({ tool: "write", independent: true, args: { path, content: "x" } })
const ok = {result:{content:[]}, isError:false}
function run(operations, executeTool, {disabled=[], signal, timeout}={}) {
  return mixedTool(new Set(disabled)).execute("id", {operations, timeout}, signal, undefined,
    {cwd:process.cwd(), tools:names.map(name => ({name})), executeTool})
}
test("parallel query group ends before a compound command", async () => {
  const log = []
  await run([bash("pwd"), bash("git status"), bash("git status && echo x")], async (_, {command}) => {
    log.push(command)
    await wait(10)
    log.push("done")
    return ok
  })
  assert.deepEqual(log, ["pwd","git status","done","done","git status && echo x","done"])
})
test("independent files overlap but same path aliases cannot", async () => {
  const events = []
  await run([write("a.fixture"),write("b.fixture"),write("./a.fixture")], async (_, {path}) => {
    events.push(path)
    await wait(30)
    events.push("done")
    return ok
  })
  assert.deepEqual(events.slice(0,2).sort(), ["a.fixture","b.fixture"])
  assert.deepEqual(events.slice(2), ["done","done","./a.fixture","done"])
})
test("existing file requires overwrite and the switch is checked before any execution", async () => {
  let calls = 0
  const fake = async () => { calls++; return ok }
  const op = write(fileURLToPath(new URL("../package.json", import.meta.url)))
  const blocked = await run([op], fake)
  assert.equal(blocked.isError,true)
  await assert.rejects(run([bash("pwd"),op], fake, {disabled:["write"]}), /unavailable/)
  assert.equal(calls,0)
  await run([{...op,overwrite:true}], fake)
  assert.equal(calls,1)
})
test("shell exit stops later changes without replaying completed ones", async () => {
  const calls = []
  const r = await run([bash("first"),bash("second"),bash("third")], async (_, {command}) => {
    calls.push(command)
    return command==="second" ? {result:{content:[],structuredContent:{exit_code:1}}} : ok
  })
  assert.deepEqual(calls,["first","second"])
  assert.deepEqual(r.details.statuses,["OK","ERROR","SKIPPED"])
})
test("deadline signals active tool and stops queue", async () => {
  const r = await run([bash("slow"),bash("never")], async (_,args,{signal}) => {
    await wait(2500, undefined, {signal})
    return ok
  }, {timeout:1})
  assert.equal(r.details.reason,"TIMEOUT")
  assert.deepEqual(r.details.statuses,["ERROR","SKIPPED"])
})

test("native success and failure retain all text including the middle of long output", async () => {
  const raw = "a".repeat(17500) + "\nEXCEPTION: retry disabled\n" + "b".repeat(17500)
  const result = await run([bash("first"), bash("second")], async (_, {command}) =>
    ({result:{content:[{type:"text",text:raw}]}, isError:command==="second"}))
  assert.deepEqual(result.details.statuses, ["OK","ERROR"])
  assert.equal(result.content[0].text.split(raw).length, 3)
})
