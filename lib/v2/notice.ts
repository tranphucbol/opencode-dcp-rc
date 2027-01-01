import type { Message } from "@opencode/ai/schema/messages"
import type { Plugin } from "@opencode/plugin"
import type { CommandNotice } from "../commands/drop-skill"
import type { Logger } from "../logger"

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

const NOTICE_SOURCE = "dcp-notice"

export function isNotice(entry: History[number]): boolean {
    return entry.type === "synthetic" && entry.metadata?.source === NOTICE_SOURCE
}

/**
 * Show a command result in the conversation. V2 has no display-only message, so this stores a
 * synthetic one and `stripNotices` keeps it out of every request. It waits until the session is idle:
 * a message that arrives during a turn makes OpenCode run one more model step for it.
 */
export async function postNotice(
    ctx: Plugin.Context,
    logger: Logger,
    sessionID: string,
    notice: CommandNotice,
): Promise<void> {
    try {
        await ctx.session.wait({ sessionID })
        await ctx.session.synthetic({
            sessionID,
            description: `DCP: ${notice.title}`,
            text: notice.details || notice.title,
            metadata: { source: NOTICE_SOURCE },
            resume: false,
        })
    } catch (error) {
        logger.warn("Could not show a command result", {
            sessionID,
            error: error instanceof Error ? error.message : String(error),
        })
    }
}

export function stripNotices(messages: Message[], entries: History): Message[] {
    const ids = new Set(entries.filter(isNotice).map((entry) => entry.id as string))
    if (ids.size === 0) return messages
    const kept = messages.filter((message) => !message.id || !ids.has(message.id))
    // Providers can reject a request that ends with an assistant message. Only possible when a
    // notice alone started a step; sending the short line is then the smaller problem.
    return kept.at(-1)?.role === "assistant" ? messages : kept
}
