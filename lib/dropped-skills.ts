import { formatProtectedToolSection } from "./compress/protected-content"
import type { SessionState, WithParts } from "./state"
import { stringifyWithoutMedia } from "./stringify"

/** One copy of a skill in the conversation: a `skill` tool result, or a skill typed by the user. */
export interface SkillLoad {
    /** Identifies this load only, so loading the skill again later is not affected by a drop. */
    key: string
    id: string
    name: string
    text: string
    messageId: string
    callId?: string
    replace(text: string): void
}

export function droppedSkillText(id: string): string {
    return `[Skill "${id}" was removed from the context by the user. Load it again if needed.]`
}

export function findSkillLoads(messages: WithParts[]): SkillLoad[] {
    const loads: SkillLoad[] = []
    for (const message of messages) {
        const messageId = message.info.id
        for (const part of message.parts) {
            if (
                part.type === "tool" &&
                part.tool === "skill" &&
                part.state.status === "completed"
            ) {
                const state = part.state
                const id = String(
                    state.input?.id ?? state.input?.name ?? state.metadata?.name ?? "",
                )
                if (!id || !state.output) continue
                loads.push({
                    key: `${messageId}:${part.callID}`,
                    id,
                    name: String(state.metadata?.name ?? id),
                    text:
                        typeof state.output === "string"
                            ? state.output
                            : stringifyWithoutMedia(state.output),
                    messageId,
                    callId: part.callID,
                    replace: (text) => {
                        state.output = text
                    },
                })
            }
            if (part.type === "text" && part.metadata?.skill) {
                const skill = part.metadata.skill as { id: string; name: string }
                loads.push({
                    key: `${messageId}:skill:${skill.id}`,
                    id: skill.id,
                    name: skill.name,
                    text: part.text,
                    messageId,
                    replace: (text) => {
                        part.text = text
                    },
                })
            }
        }
    }
    return loads
}

/** Replace the text of dropped loads. Works on projected copies; stored history is not changed. */
export function applyDroppedSkills(state: SessionState, messages: WithParts[]): void {
    if (state.droppedSkills.size === 0) return
    for (const load of findSkillLoads(messages)) {
        if (state.droppedSkills.has(load.key)) load.replace(droppedSkillText(load.id))
    }
}

/**
 * The exact copy compression appended to a summary. Matching the whole text, instead of looking for
 * headings or closing tags, is safe for skills that contain those themselves. The end is trimmed
 * because stored summaries are.
 */
export function skillSection(text: string): string {
    return formatProtectedToolSection("skill", text.trimEnd())
}
