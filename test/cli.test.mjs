import test from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

async function piCli() {
  if (process.env.PI_TEST_CLI) return process.env.PI_TEST_CLI
  const install = join(homedir(), ".pi", "agent", "install")
  const version = (await readFile(join(install, "current-version"), "utf8")).trim()
  assert.match(version, /^[a-zA-Z0-9][a-zA-Z0-9._+-]*$/)
  return join(install, "releases", version, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")
}

async function runBatch(t, name, args, { blockWrite = false, filtering = false, first = "FIRST_MARKER" } = {}) {
  const cli = await piCli()
  const cwd = await mkdtemp(join(tmpdir(), "pi-batch-test-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const agent = join(cwd, "agent")
  await mkdir(agent)
  if (blockWrite) {
    await mkdir(join(agent, "extensions"))
    await writeFile(join(agent, "extensions", "guard.ts"), `
      import { appendFileSync } from "node:fs"
      export default function guard(pi) {
        pi.on("tool_call", event => {
          if (!event.parentToolCallId) return
          appendFileSync("nested.log", event.toolName + "\\n")
          if (event.toolName === "write") return { block: true, reason: "FIXTURE_DENIED" }
        })
      }
    `)
  }
  await writeFile(join(cwd, "a.txt"), first)
  await writeFile(join(cwd, "b.txt"), "BEFORE_MARKER\nSECOND_MARKER\nAFTER_MARKER")
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end()
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    res.writeHead(200, { "content-type": "text/event-stream" })
    const send = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
      id: "fixture-" + requests.length, object: "chat.completion.chunk", created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }]
    }) + "\n\n")
    if (requests.length === 1) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: "call_batch", type: "function",
        function: { name, arguments: JSON.stringify(args) } }] })
      send({}, "tool_calls")
    } else {
      send({ role: "assistant", content: "BATCH_DONE" })
      send({}, "stop")
    }
    res.end("data: [DONE]\n\n")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  await writeFile(join(agent, "settings.json"), JSON.stringify({
    packages: [fileURLToPath(new URL("../", import.meta.url))], retry: { enabled: false }
  }))
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", api: "openai-completions",
    apiKey: "fixture-only", models: [{ id: "batch-test", name: "Batch test" }]
  } } }))
  const execution = promisify(execFile)(process.execPath, [
    cli, "--agent-dir", agent, "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes",
    "--no-context-files", "--no-approve", "--no-session", "--provider", "fixture", "--model", "batch-test",
    "--print", "Run the fixture batch."
  ], { cwd, windowsHide: true, timeout: 35000, env: {
    ...process.env, PI_CODING_AGENT_DIR: agent, PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", NO_PROXY: "127.0.0.1",
    PI_LOCAL_BATCH_FILTER: filtering ? "1" : "0"
  } })
  execution.child.stdin.end()
  const { stdout } = await execution
  assert.match(stdout, /BATCH_DONE/)
  assert.equal(requests.length, 2)
  assert.ok(requests[0].tools.some(tool => tool.function?.name === name))
  for (const toolName of ["batch", "read_batch"]) {
    const tool = requests[0].tools.find(t => t.function?.name === toolName)
    assert.ok(tool)
    const list = toolName === "batch" ? "operations" : "items"
    assert.equal(Object.hasOwn(tool.function.parameters.properties[list].items.properties, "filter"), filtering)
  }
  const results = requests[1].messages.filter(m => m.role === "tool")
  assert.equal(results.length, 1)
  assert.equal(results[0].tool_call_id, "call_batch")
  return { cwd, output: JSON.stringify(results[0].content) }
}

test("Pi loads the package and returns two local reads in one tool message", async t => {
  const items = [{ path: "a.txt" }, { path: "b.txt", offset: 2, limit: 1 }]
  const { output } = await runBatch(t, "read_batch", { items })
  assert.match(output, /FIRST_MARKER/)
  assert.match(output, /SECOND_MARKER/)
  assert.doesNotMatch(output, /BEFORE_MARKER|AFTER_MARKER/)
})

const operations = [
  { tool: "write", args: { path: "new.txt", content: "foo" } },
  { tool: "edit", args: { path: "new.txt", edits: [{ oldText: "foo", newText: "bar" }] } },
  { tool: "bash", args: { command: "echo SHELL_OK" } },
  { tool: "read", args: { path: "new.txt" } }
]

test("Pi writes, edits, runs bash and reads back the result in one tool message", async t => {
  const { cwd, output } = await runBatch(t, "batch", { operations })
  assert.equal(await readFile(join(cwd, "new.txt"), "utf8"), "bar")
  assert.match(output, /SHELL_OK.*bar/s)
})

test("Pi's nested tool_call hook can deny a write and prevent dependent execution", async t => {
  const { cwd, output } = await runBatch(t, "batch", { operations: operations.slice(0, 2) }, { blockWrite: true })
  assert.match(output, /FIXTURE_DENIED/)
  assert.match(output, /SKIPPED/)
  assert.equal(await readFile(join(cwd, "nested.log"), "utf8"), "write\n")
  await assert.rejects(readFile(join(cwd, "new.txt")), { code: "ENOENT" })
})

test("Pi preserves a 40,000-character read and a second file range in one tool message", async t => {
  const first = "0123456789".repeat(4000)
  const items = [{ path: "a.txt" }, { path: "b.txt", offset: 2, limit: 1 }]
  const { output } = await runBatch(t, "read_batch", { items }, { first })
  assert.ok(output.includes(first))
  assert.match(output, /SECOND_MARKER/)
  assert.doesNotMatch(output, /BEFORE_MARKER|AFTER_MARKER|clipped/)
})

test("Pi sends only matching read lines and the local summary when filtering is enabled",async t=>{
  const items=[{path:"a.txt"},{path:"b.txt",filter:{contains:"second_marker"}}]
  const {output}=await runBatch(t,"read_batch",{items},{filtering:true})
  assert.match(output,/2: SECOND_MARKER/)
  assert.match(output,/1 matching lines of 3/)
  assert.doesNotMatch(output,/BEFORE_MARKER|AFTER_MARKER/)
})

test("Pi skips a conditional read when the first file lacks the marker", async t => {
  const items = [{ path: "a.txt" }, { path: "b.txt", when: { item: 1, contains: "MISSING_IN_A" } }]
  const { cwd, output } = await runBatch(t, "read_batch", { items }, { blockWrite: true })
  assert.match(output, /FIRST_MARKER.*SKIPPED/s)
  assert.doesNotMatch(output, /BEFORE_MARKER|SECOND_MARKER|AFTER_MARKER/)
  assert.equal(await readFile(join(cwd, "nested.log"), "utf8"), "read\n")
})
