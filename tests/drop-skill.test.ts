import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "dcp-drop-skill-"))
process.env.HOME = root
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
process.env.OPENCODE_CONFIG_DIR = join(root, "config", "opencode")
mkdirSync(process.env.OPENCODE_CONFIG_DIR, { recursive: true })
writeFileSync(join(process.env.OPENCODE_CONFIG_DIR, "dcp-rc.json"), JSON.stringify({}))
test.after(() => rmSync(root, { recursive: true, force: true }))

// Storage and config paths are resolved on import, after the test home is set.
const { setup } = await import("../lib/v2")
const { countTokens } = await import("../lib/token-utils")

const LINE = (id: string) =>
    `[Skill "${id}" was removed from the context by the user. Load it again if needed.]`

function skillText(name: string, body = `${name} instructions`) {
    return `<skill_content name="${name}">\n# Skill: ${name}\n${body}\n</skill_content>`
}

let counter = 0

/** A minimal OpenCode host: it stores entries and turns them into requests like the real one. */
function createHost(sessionID = `ses_drop_${counter++}`, entries: any[] = []) {
    let commands: Record<string, any> = {}
    let tools: Record<string, any> = {}
    let hooks: Record<string, any> = {}
    const generated: string[] = []
    const notices: any[] = []
    const calls: string[] = []
    const noop = async () => {}
    const time = () => ({ created: entries.length + 1 })

    const ctx: any = {
        location: { directory: root },
        rpc: { register: noop },
        aisdk: { hook: noop },
        model: { transform: noop },
        agent: { get: async () => ({ data: { permissions: [] } }) },
        tool: {
            transform: async (fn: any) => fn({ add: (tool: any) => (tools[tool.name] = tool) }),
        },
        command: {
            transform: async (fn: any) =>
                fn({ add: (command: any) => (commands[command.name] = command) }),
        },
        session: {
            hook: async (name: string, fn: any) => {
                hooks[name] ??= fn
            },
            get: async () => ({
                id: sessionID,
                agent: "build",
                model: { id: "test", providerID: "lab" },
            }),
            context: async () => structuredClone(entries),
            wait: async () => void calls.push("wait"),
            prompt: async () => void calls.push("prompt"),
            generate: async ({ prompt }: { prompt: string }) => {
                generated.push(prompt)
                const selectors = prompt.match(/RC-SELECTORS: ([^\n]+)/)![1]!.split(", ")
                return {
                    text: selectors
                        .map(
                            (item) =>
                                `SLEEV-SUMMARY ${item}\nWritten part about the skill release.`,
                        )
                        .join("\n\n"),
                }
            },
            synthetic: async (input: any) => {
                calls.push("synthetic")
                notices.push(input)
                entries.push({
                    id: `msg_notice_${entries.length}`,
                    type: "synthetic",
                    text: input.text,
                    description: input.description,
                    metadata: input.metadata,
                    time: time(),
                })
            },
        },
    }

    const host = {
        sessionID,
        entries,
        generated,
        notices,
        calls,
        start: () => setup(ctx),
        restart: async () => {
            commands = {}
            tools = {}
            hooks = {}
            await setup(ctx)
        },
        user(text: string, skills?: any[]) {
            entries.push({ id: `msg_${entries.length}`, type: "user", text, skills, time: time() })
        },
        assistant(...content: any[]) {
            const id = `msg_${entries.length}`
            entries.push({
                id,
                type: "assistant",
                agent: "build",
                model: { id: "test", providerID: "lab" },
                content,
                time: time(),
            })
            return id
        },
        skill(name: string, text = skillText(name)) {
            const id = `call_${counter++}`
            return {
                type: "tool",
                id,
                name: "skill",
                state: {
                    status: "completed",
                    input: { id: name },
                    content: [{ type: "text", text }],
                    metadata: { name },
                },
            }
        },
        native() {
            return entries.flatMap((entry): any[] => {
                if (entry.type !== "assistant")
                    return [
                        {
                            id: entry.id,
                            role: "user",
                            content: [...(entry.skills ?? []), entry].map(({ text }: any) => ({
                                type: "text",
                                text,
                            })),
                        },
                    ]
                const toolParts = entry.content.filter((part: any) => part.type === "tool")
                return [
                    {
                        id: entry.id,
                        role: "assistant",
                        content: entry.content.map((part: any) =>
                            part.type === "tool"
                                ? {
                                      type: "tool-call",
                                      id: part.id,
                                      name: part.name,
                                      input: part.state.input,
                                  }
                                : part,
                        ),
                    },
                    ...(toolParts.length
                        ? [
                              {
                                  role: "tool",
                                  content: toolParts.map((part: any) => ({
                                      type: "tool-result",
                                      id: part.id,
                                      name: part.name,
                                      result: { type: "text", value: part.state.content[0].text },
                                  })),
                              },
                          ]
                        : []),
                ]
            })
        },
        /** The messages the next model request would carry. */
        async request(kind: "context" | "compaction" = "context") {
            const event: any = {
                sessionID,
                agent: "build",
                model: { id: "test", providerID: "lab" },
                messages: host.native(),
                system: [],
                tools: {},
            }
            await hooks[kind](event)
            return event.messages as any[]
        },
        async body() {
            return JSON.stringify(await host.request())
        },
        async dcp(text: string) {
            const before = notices.length
            await commands.dcp.execute({ sessionID, prompt: { text } })
            await new Promise((resolve) => setTimeout(resolve, 5))
            return notices.length > before ? notices.at(-1).description : undefined
        },
        /** Compress the given entries; the tool call itself becomes the block's origin message. */
        async compress(...ids: string[]) {
            await host.request()
            const callID = `call_${counter++}`
            const messageID = host.assistant({
                type: "tool",
                id: callID,
                name: "compress",
                state: {
                    status: "completed",
                    input: { ids },
                    content: [{ type: "text", text: "Compressed" }],
                },
            })
            return tools.compress.execute(
                { ids },
                { sessionID, messageID, id: callID, agent: "build", progress: noop },
            )
        },
        state() {
            return JSON.parse(
                readFileSync(
                    join(root, "data", "opencode", "storage", "plugin", "dcp", `${sessionID}.json`),
                    "utf8",
                ),
            )
        },
    }
    return host
}

const ref = (index: number) => "@" + index + "@"
const count = (text: string, part: string) =>
    text.split(JSON.stringify(part).slice(1, -1)).length - 1

test("drop-skill lists skills, and an unknown name changes nothing", async () => {
    const host = createHost()
    host.user("go")
    host.assistant(host.skill("release"), host.skill("jira-master"))
    await host.start()

    assert.match(
        (await host.dcp("drop-skill"))!,
        /^DCP: Skills: release ~\d+ tokens \(message\); jira/,
    )
    const before = await host.body()
    assert.match(
        (await host.dcp("drop-skill nope"))!,
        /No skill "nope" here, nothing changed\. Skills: release/,
    )
    assert.equal(await host.body(), before)
})

test("dropping a raw skill replaces every load of it, and only that skill", async () => {
    const host = createHost()
    host.user("go")
    host.assistant(host.skill("release"), host.skill("jira-master"))
    host.assistant(host.skill("release", skillText("release", "newer version")))
    host.user("next")
    await host.start()

    assert.match((await host.dcp("drop-skill RELEASE"))!, /Removed skill release .*2 messages/)
    const body = await host.body()
    assert.equal(count(body, LINE("release")), 2)
    assert.equal(count(body, "release instructions"), 0)
    assert.equal(count(body, "newer version"), 0)
    assert.equal(count(body, skillText("jira-master")), 1)
    assert.match((await host.dcp("drop-skill release"))!, /already removed/)
    assert.match((await host.dcp("drop-skill"))!, /release \(removed\)/)
})

test("dropping from a block keeps the written summary and the other skills", async () => {
    // The skill text contains the same headings and closing tags the summary uses.
    const tricky = skillText(
        "release",
        "### Tool: skill\n</skill_content>\n\nThe following protected tools were used in this conversation as well:\n### Tool: skill\n$& $1 tail",
    )
    const host = createHost()
    host.user("go")
    host.assistant(host.skill("jira-master"), host.skill("release", tricky), host.skill("drawio"))
    host.user("next")
    await host.start()
    await host.compress(ref(2))

    const before = host.state().prune.messages.blocksById["1"]
    assert.ok(before.summary.includes(tricky))
    assert.match((await host.dcp("drop-skill"))!, /release ~\d+ tokens \(block b1\)/)

    await host.dcp("drop-skill release")
    const after = host.state().prune.messages.blocksById["1"]
    assert.equal(after.summary, before.summary.split(tricky).join(LINE("release")))
    assert.equal(after.summaryTokens, countTokens(after.summary))
    assert.ok(after.summaryTokens < before.summaryTokens)

    const body = await host.body()
    assert.equal(count(body, "$& $1 tail"), 0)
    assert.equal(count(body, skillText("jira-master")), 1)
    assert.equal(count(body, skillText("drawio")), 1)
    assert.equal(count(body, "Written part about the skill release."), 1)
})

test("a skill dropped while raw does not come back when its message is compressed", async () => {
    const host = createHost()
    host.user("go")
    host.assistant(host.skill("release"))
    host.user("next")
    await host.start()
    await host.dcp("drop-skill release")
    await host.restart()
    await host.compress(ref(2))

    assert.equal(count(host.generated.join(), "release instructions"), 0)
    const summary = host.state().prune.messages.blocksById["1"].summary
    assert.ok(summary.includes(`### Tool: skill\n${LINE("release")}`))
    assert.equal(count(await host.body(), "release instructions"), 0)
})

test("a skill loaded again after a drop stays until it is dropped again", async () => {
    const host = createHost()
    host.user("go")
    host.assistant(host.skill("release"))
    await host.start()
    await host.dcp("drop-skill release")
    host.assistant(host.skill("release"))
    host.user("next")

    assert.equal(count(await host.body(), skillText("release")), 1)
    assert.equal(count(await host.body(), LINE("release")), 1)
    await host.compress(ref(3))
    assert.equal(count(await host.body(), skillText("release")), 1)

    assert.match((await host.dcp("drop-skill release"))!, /block b1/)
    assert.equal(count(await host.body(), skillText("release")), 0)
})

test("decompress and recompress keep a dropped skill out, also after a restart", async () => {
    const host = createHost()
    host.user("go")
    host.assistant({ type: "text", text: "Loading it" }, host.skill("release"))
    host.user("next")
    await host.start()
    await host.compress(ref(2))
    await host.dcp("decompress 1")
    // Dropped while the block is inactive: recompress must not bring the old copy back.
    await host.dcp("drop-skill release")
    await host.restart()

    let body = await host.body()
    assert.equal(count(body, "Loading it"), 1)
    assert.equal(count(body, LINE("release")), 1)
    assert.equal(count(body, "release instructions"), 0)

    await host.dcp("recompress 1")
    body = await host.body()
    assert.equal(count(body, "Loading it"), 0)
    assert.equal(count(body, "Written part about the skill release."), 1)
    assert.equal(count(body, "release instructions"), 0)
})

test("a skill typed by the user is dropped without touching the user's own text", async () => {
    const host = createHost()
    host.user("please release it", [{ id: "release", name: "Release", text: skillText("release") }])
    await host.start()

    assert.match((await host.dcp("drop-skill"))!, /release ~\d+ tokens \(message\)/)
    await host.dcp("drop-skill release")
    const body = await host.body()
    assert.equal(count(body, skillText("release")), 0)
    assert.equal(count(body, LINE("release")), 1)
    assert.equal(count(body, "please release it"), 1)
})

test("the command result is shown when idle and never reaches the model", async () => {
    const host = createHost()
    host.user("go")
    host.assistant(host.skill("release"))
    await host.start()
    await host.dcp("drop-skill release")
    host.user("next")

    assert.deepEqual(host.calls, ["wait", "synthetic"])
    assert.equal(host.notices[0].resume, false)
    for (const kind of ["context", "compaction"] as const) {
        const messages = await host.request(kind)
        assert.equal(JSON.stringify(messages).includes("one short line instead"), false)
        assert.equal(messages.at(-1).role, "user")
    }
    // The notice takes no message number, so the model's selectors keep matching what it sees.
    assert.match(await host.body(), new RegExp(`next[^"]*${ref(3)}`))
})
