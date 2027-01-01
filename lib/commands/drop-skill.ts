/**
 * DCP drop-skill command handler.
 *
 * Usage:
 *   /dcp drop-skill         - List the skills loaded in this session
 *   /dcp drop-skill <name>  - Remove that skill's text from everything sent to the model
 */

import { droppedSkillText, findSkillLoads, skillSection, type SkillLoad } from "../dropped-skills"
import type { Logger } from "../logger"
import { syncCompressionBlocks } from "../messages"
import type { SessionState, WithParts } from "../state"
import { saveSessionState } from "../state/persistence"
import { countTokens } from "../token-utils"
import { formatTokenCount } from "../ui/utils"

export interface DropSkillCommandContext {
    state: SessionState
    logger: Logger
    messages: WithParts[]
}

/** Command result for the user: one line, plus details the client can show on demand. */
export interface CommandNotice {
    title: string
    details: string
}

interface SkillUsage {
    id: string
    name: string
    loads: SkillLoad[]
    /** Tokens of copies still in a message. */
    messageTokens: number
    messageCopies: number
    /** Tokens of copies inside active compressed blocks. */
    blockTokens: number
    blockIds: number[]
}

function collectSkills(state: SessionState, messages: WithParts[]): SkillUsage[] {
    const skills = new Map<string, SkillUsage>()
    for (const load of findSkillLoads(messages)) {
        const skill = skills.get(load.id) ?? {
            id: load.id,
            name: load.name,
            loads: [],
            messageTokens: 0,
            messageCopies: 0,
            blockTokens: 0,
            blockIds: [],
        }
        skills.set(load.id, skill)
        if (state.droppedSkills.has(load.key)) continue
        skill.loads.push(load)

        const compressed = state.prune.messages.byMessageId.get(load.messageId)
        const pruned = load.callId !== undefined && state.prune.tools.has(load.callId)
        if (!compressed?.activeBlockIds.length && !pruned) {
            skill.messageTokens += countTokens(load.text)
            skill.messageCopies++
        }
    }

    for (const skill of skills.values()) {
        for (const text of new Set(skill.loads.map((load) => load.text))) {
            const tokens = countTokens(text)
            for (const block of state.prune.messages.blocksById.values()) {
                if (!block.active) continue
                const copies = block.summary.split(skillSection(text)).length - 1
                if (copies === 0) continue
                skill.blockTokens += tokens * copies
                if (!skill.blockIds.includes(block.blockId)) skill.blockIds.push(block.blockId)
            }
        }
    }
    return [...skills.values()]
}

function formatSkill(skill: SkillUsage): string {
    if (skill.loads.length === 0) return `${skill.id} (removed)`
    const places: string[] = []
    if (skill.messageCopies > 0)
        places.push(skill.messageCopies === 1 ? "message" : `${skill.messageCopies} messages`)
    if (skill.blockIds.length > 0)
        places.push(
            `block${skill.blockIds.length === 1 ? "" : "s"} ${skill.blockIds.map((id) => `b${id}`).join(", ")}`,
        )
    if (places.length === 0) return `${skill.id} (no text in context)`
    const tokens = formatTokenCount(skill.messageTokens + skill.blockTokens)
    return `${skill.id} ~${tokens} (${places.join(" + ")})`
}

function formatList(prefix: string, skills: SkillUsage[]): CommandNotice {
    if (skills.length === 0)
        return { title: `${prefix}no skills loaded in this session`, details: "" }
    const items = skills.map(formatSkill)
    return {
        title: `${prefix}${items.join("; ")}`,
        details: [
            ...items.map((item) => `- ${item}`),
            "",
            "Remove one: /dcp drop-skill <name>",
        ].join("\n"),
    }
}

export async function handleDropSkillCommand(
    ctx: DropSkillCommandContext,
    name: string,
): Promise<CommandNotice> {
    const { state, logger, messages } = ctx
    syncCompressionBlocks(state, logger, messages)
    const skills = collectSkills(state, messages)

    const wanted = name.trim().toLowerCase()
    if (!wanted) return formatList("Skills: ", skills)

    const skill =
        skills.find((skill) => skill.id.toLowerCase() === wanted) ??
        skills.find((skill) => skill.name.toLowerCase() === wanted)
    if (!skill)
        return formatList(`No skill "${name.trim()}" here, nothing changed. Skills: `, skills)
    if (skill.loads.length === 0)
        return { title: `Skill "${skill.id}" is already removed`, details: "" }

    for (const load of skill.loads) state.droppedSkills.set(load.key, skill.id)

    // Inactive blocks are edited too: decompress and recompress can bring them back.
    // Longest first, so a text that starts with an older, shorter version is removed whole.
    const sections = [...new Set(skill.loads.map((load) => skillSection(load.text)))].sort(
        (a, b) => b.length - a.length,
    )
    for (const block of state.prune.messages.blocksById.values()) {
        const summary = sections.reduce(
            (text, section) => text.split(section).join(skillSection(droppedSkillText(skill.id))),
            block.summary,
        )
        if (summary === block.summary) continue
        block.summary = summary
        block.summaryTokens = countTokens(summary)
    }

    // Block copies already count against the saving through summaryTokens.
    state.stats.totalPruneTokens += skill.messageTokens
    await saveSessionState(state, logger)

    logger.info("Skill dropped", {
        skill: skill.id,
        loads: skill.loads.length,
        messageTokens: skill.messageTokens,
        blockTokens: skill.blockTokens,
        blockIds: skill.blockIds,
    })
    return {
        title: `Removed skill ${formatSkill(skill)}`,
        details: "The model now sees one short line instead. Load the skill again if you need it.",
    }
}
