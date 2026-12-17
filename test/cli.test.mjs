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

test("Pi loads the package and returns two local reads in one tool message", async t => {
  const cli = await piCli()
  const cwd = await mkdtemp(join(tmpdir(), "pi-batch-test-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const agent = join(cwd, "agent")
  await mkdir(agent)
  await writeFile(join(cwd, "a.txt"), "FIRST_MARKER")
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
      const items = [{ path: "a.txt" }, { path: "b.txt", offset: 2, limit: 1 }]
      send({ role: "assistant", tool_calls: [{ index: 0, id: "call_batch", type: "function",
        function: { name: "read_batch", arguments: JSON.stringify({ items }) } }] })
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
    "--print", "Read both fixtures."
  ], { cwd, windowsHide: true, timeout: 35000, env: {
    ...process.env, PI_CODING_AGENT_DIR: agent, PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", NO_PROXY: "127.0.0.1"
  } })
  execution.child.stdin.end()
  const { stdout } = await execution
  assert.match(stdout, /BATCH_DONE/)
  assert.equal(requests.length, 2)
  assert.ok(requests[0].tools.some(tool => tool.function?.name === "read_batch"))
  const results = requests[1].messages.filter(m => m.role === "tool")
  assert.equal(results.length, 1)
  assert.equal(results[0].tool_call_id, "call_batch")
  const output = JSON.stringify(results[0].content)
  assert.match(output, /FIRST_MARKER/)
  assert.match(output, /SECOND_MARKER/)
  assert.doesNotMatch(output, /BEFORE_MARKER|AFTER_MARKER/)
})
