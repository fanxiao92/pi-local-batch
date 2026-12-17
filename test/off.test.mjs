import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("Pi hides batch declarations and prompt hints when off, and restores them when on", async () => {
  const install = join(homedir(), ".pi", "agent", "install")
  const cli = process.env.PI_TEST_CLI || join(install, "releases",
    (await readFile(join(install, "current-version"), "utf8")).trim(),
    "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")
  const cwd = await mkdtemp(join(tmpdir(), "pi-batch-off-"))
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end()
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body)
    res.writeHead(200, { "content-type": "text/event-stream" })
    const event = { id: "fixture-" + requests.length, object: "chat.completion.chunk", created: 1,
      model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "Done" }, finish_reason: "stop" }] }
    res.end("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n")
  })
  let child
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    await writeFile(join(cwd, "settings.json"), JSON.stringify({
      packages: [fileURLToPath(new URL("../", import.meta.url))], retry: { enabled: false }
    }))
    await writeFile(join(cwd, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", api: "openai-completions",
      apiKey: "fixture-only", models: [{ id: "fixture", name: "Fixture" }]
    } } }))
    child = spawn(process.execPath, [cli, "--agent-dir", cwd, "--no-mcp", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--no-approve", "--no-session", "--mode", "rpc",
      "--provider", "fixture", "--model", "fixture"], { cwd, windowsHide: true, timeout: 25000, env: {
      ...process.env, PI_CODING_AGENT_DIR: cwd, PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1", NO_PROXY: "127.0.0.1"
    } })
    child.stderr.resume()
    async function* records() {
      let rest = ""
      for await (const chunk of child.stdout.setEncoding("utf8")) {
        const lines = (rest + chunk).split("\n")
        rest = lines.pop()
        for (const line of lines) if (line.trim()) yield JSON.parse(line)
      }
    }
    const events = records()
    async function prompt(id, message, disposition) {
      child.stdin.write(JSON.stringify({ type: "prompt", id, message }) + "\n")
      let accepted = false, settled = disposition === "handled"
      while (!accepted || !settled) {
        const { value: event, done } = await events.next()
        assert.ok(!done, "Pi ended before handling " + id)
        if (event.type === "response" && event.id === id) {
          assert.ok(event.success, event.error)
          assert.equal(event.data.disposition, disposition)
          accepted = true
        }
        if (event.type === "agent_settled") settled = true
      }
    }
    for (const state of ["off", "on"]) {
      await prompt(state, "/local-batch " + state, "handled")
      await prompt("probe-" + state, "What is in this directory?", "started")
    }
    assert.equal(requests.length, 2)
    const tools = body => body.tools.map(tool => tool.function.name)
    const [off, on] = requests
    for (const name of ["read", "bash", "edit", "write"]) assert.ok(tools(off).includes(name))
    for (const name of ["batch", "read_batch"]) {
      assert.ok(!tools(off).includes(name), name + " still visible after off")
      assert.ok(tools(on).includes(name), name + " missing after on")
    }
    assert.doesNotMatch(JSON.stringify(off.messages), /read_batch|Prefer batch for|group independent local searches|Run multiple local operations in one round trip/)
  } finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      const exit = once(child, "exit")
      child.kill()
      await exit
    }
    server.closeAllConnections()
    server.close()
    await rm(cwd, { recursive: true, force: true })
  }
})
