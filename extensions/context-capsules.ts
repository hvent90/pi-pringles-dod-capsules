/**
 * Context Capsules - Agent-controlled context window management
 *
 * Part of the Pringles x DoD collaboration.
 *
 * Lets the agent collapse ranges of context messages into named "capsules" (summaries),
 * then expand or query them later. Tools: collapse_context, expand_context, query_capsule, list_capsules.
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { Type } from "@sinclair/typebox";

interface Capsule {
	id: string;
	summary: string;
	entryTimestamps: number[];
	originalMessages: AgentMessage[];
	collapsed: boolean;
}

interface CapsuleCollapseData {
	id: string;
	summary: string;
	entryTimestamps: number[];
	originalMessages: AgentMessage[];
}

interface CapsuleExpandData {
	id: string;
}

export default function (pi: ExtensionAPI) {
	const capsules = new Map<string, Capsule>();
	let nextId = 1;
	let cachedMessages: AgentMessage[] = [];

	const reconstructState = (ctx: ExtensionContext) => {
		capsules.clear();
		nextId = 1;

		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;

			if (entry.customType === "capsule_collapse") {
				const data = entry.data as CapsuleCollapseData;
				capsules.set(data.id, {
					id: data.id,
					summary: data.summary,
					entryTimestamps: data.entryTimestamps,
					originalMessages: data.originalMessages,
					collapsed: true,
				});
				const idNum = parseInt(data.id.replace("capsule-", ""), 10);
				if (idNum >= nextId) nextId = idNum + 1;
			}

			if (entry.customType === "capsule_expand") {
				const data = entry.data as CapsuleExpandData;
				const capsule = capsules.get(data.id);
				if (capsule) capsule.collapsed = false;
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_switch", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_fork", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	pi.on("context", async (event) => {
		let messages = event.messages;

		// Pass 1: Replace collapsed capsule spans with placeholders.
		// Safe to mutate `messages` iteratively because findIndex re-scans by timestamp value,
		// not by stored index — prior replacements don't affect subsequent capsule lookups.
		for (const capsule of capsules.values()) {
			if (!capsule.collapsed) continue;

			const startIdx = messages.findIndex(
				(m) => "timestamp" in m && m.timestamp === capsule.entryTimestamps[0]
			);

			if (startIdx === -1) {
				// Originals compacted away — inject standalone placeholder
				// Find the compaction summary or insert at start
				let insertIdx = 0;
				for (let i = 0; i < messages.length; i++) {
					if ((messages[i] as any).role === "compactionSummary") {
						insertIdx = i + 1;
						break;
					}
				}
				const placeholder: AgentMessage = {
					role: "user",
					content: `[CAPSULE ${capsule.id}] ${capsule.summary}\nUse expand_context("${capsule.id}") or query_capsule("${capsule.id}") to access original content.`,
					timestamp: -1,
				} as AgentMessage;
				messages = [
					...messages.slice(0, insertIdx),
					placeholder,
					...messages.slice(insertIdx),
				];
				continue;
			}

			// Verify contiguous match
			let contiguous = true;
			for (let i = 0; i < capsule.entryTimestamps.length; i++) {
				const msg = messages[startIdx + i];
				if (!msg || !("timestamp" in msg) || (msg as any).timestamp !== capsule.entryTimestamps[i]) {
					contiguous = false;
					break;
				}
			}

			if (!contiguous) {
				// Non-contiguous — treat as orphaned, inject standalone
				let insertIdx = 0;
				for (let i = 0; i < messages.length; i++) {
					if ((messages[i] as any).role === "compactionSummary") {
						insertIdx = i + 1;
						break;
					}
				}
				const placeholder: AgentMessage = {
					role: "user",
					content: `[CAPSULE ${capsule.id}] ${capsule.summary}\nUse expand_context("${capsule.id}") or query_capsule("${capsule.id}") to access original content.`,
					timestamp: -1,
				} as AgentMessage;
				messages = [
					...messages.slice(0, insertIdx),
					placeholder,
					...messages.slice(insertIdx),
				];
				continue;
			}

			// Replace the contiguous span with a placeholder
			const placeholder: AgentMessage = {
				role: "user",
				content: `[CAPSULE ${capsule.id}] ${capsule.summary}\nUse expand_context("${capsule.id}") or query_capsule("${capsule.id}") to access original content.`,
				timestamp: -1,
			} as AgentMessage;
			messages = [
				...messages.slice(0, startIdx),
				placeholder,
				...messages.slice(startIdx + capsule.entryTimestamps.length),
			];
		}

		// Step 2: Cache real messages (before marker injection) for tool index resolution
		cachedMessages = [...messages];

		// Step 3: Inject [ctx:N] index markers as synthetic user messages
		const withMarkers: AgentMessage[] = [];
		for (let i = 0; i < messages.length; i++) {
			withMarkers.push({
				role: "user",
				content: `[ctx:${i}]`,
				timestamp: -1,
			} as AgentMessage);
			withMarkers.push(messages[i]);
		}

		return { messages: withMarkers };
	});

	pi.registerTool({
		name: "collapse_context",
		label: "Collapse Context",
		description:
			"Collapse a contiguous range of context messages into a named capsule. " +
			"Messages are identified by their [ctx:N] index markers visible in your context. " +
			"You must provide a summary of the collapsed content. " +
			"The original messages can be restored with expand_context or read with query_capsule.",
		parameters: Type.Object({
			from: Type.Number({ description: "Start index (inclusive), as shown by [ctx:N] markers" }),
			to: Type.Number({ description: "End index (inclusive), as shown by [ctx:N] markers" }),
			summary: Type.String({ description: "Your summary of the content being collapsed" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			const { from, to, summary } = params as { from: number; to: number; summary: string };

			// Validate range
			if (from > to) {
				return {
					content: [{ type: "text", text: `Error: 'from' (${from}) must be <= 'to' (${to})` }],
					details: { capsuleId: "", from, to, messageCount: 0 },
				};
			}
			if (from < 0 || to >= cachedMessages.length) {
				return {
					content: [{ type: "text", text: `Error: range [${from}, ${to}] out of bounds (0-${cachedMessages.length - 1})` }],
					details: { capsuleId: "", from, to, messageCount: 0 },
				};
			}

			// Nested collapses are safe: each collapsed capsule is a single placeholder message,
			// so a range either fully contains it or doesn't — partial overlap is impossible.
			const targetMessages = cachedMessages.slice(from, to + 1);

			// Collect timestamps (skip synthetic markers with timestamp -1)
			const entryTimestamps = targetMessages
				.filter((m) => "timestamp" in m && (m as any).timestamp !== -1)
				.map((m) => (m as any).timestamp as number);

			// Create capsule
			const id = `capsule-${nextId++}`;
			const capsule: Capsule = {
				id,
				summary,
				entryTimestamps,
				originalMessages: targetMessages,
				collapsed: true,
			};

			capsules.set(id, capsule);
			pi.appendEntry("capsule_collapse", {
				id,
				summary,
				entryTimestamps,
				originalMessages: targetMessages,
			} as CapsuleCollapseData);

			return {
				content: [{ type: "text", text: `Collapsed [ctx:${from}] through [ctx:${to}] into ${id} (${targetMessages.length} messages)` }],
				details: { capsuleId: id, from, to, messageCount: targetMessages.length },
			};
		},
	});

	pi.registerTool({
		name: "expand_context",
		label: "Expand Context",
		description:
			"Restore a previously collapsed capsule's original messages back into the context. " +
			"Use list_capsules to see available capsules and their IDs.",
		parameters: Type.Object({
			capsule_id: Type.String({ description: "ID of the capsule to expand (e.g. 'capsule-1')" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { capsule_id } = params as { capsule_id: string };

			const capsule = capsules.get(capsule_id);
			if (!capsule) {
				return {
					content: [{ type: "text", text: `Error: capsule '${capsule_id}' not found. Use list_capsules to see available capsules.` }],
					details: { capsuleId: capsule_id, messageCount: 0 },
				};
			}
			if (!capsule.collapsed) {
				return {
					content: [{ type: "text", text: `Capsule '${capsule_id}' is already expanded.` }],
					details: { capsuleId: capsule_id, messageCount: capsule.originalMessages.length },
				};
			}

			// Check if originals were compacted away by scanning session entries (not cachedMessages,
			// which already has capsule replacements applied and wouldn't contain the original timestamps)
			let hasOriginals = false;
			if (capsule.entryTimestamps.length > 0) {
				const firstTs = capsule.entryTimestamps[0];
				for (const entry of ctx.sessionManager.getBranch()) {
					if (entry.type === "message" && "timestamp" in entry.message &&
							(entry.message as any).timestamp === firstTs) {
						hasOriginals = true;
						break;
					}
				}
			}

			capsule.collapsed = false;
			pi.appendEntry("capsule_expand", { id: capsule_id } as CapsuleExpandData);

			let warning = "";
			if (!hasOriginals) {
				warning = "\n\nNote: The original messages were removed by compaction. " +
					"Expanding restores them alongside the compaction summary, which may duplicate some information. " +
					"Consider using query_capsule instead for selective retrieval.";
			}

			return {
				content: [{ type: "text", text: `Expanded ${capsule_id} — original content (${capsule.originalMessages.length} messages) restored to context.${warning}` }],
				details: { capsuleId: capsule_id, messageCount: capsule.originalMessages.length },
			};
		},
	});

	pi.registerTool({
		name: "query_capsule",
		label: "Query Capsule",
		description:
			"Read the original content of a collapsed capsule without expanding it back into context. " +
			"This is useful for checking specific details without restoring the full content.",
		parameters: Type.Object({
			capsule_id: Type.String({ description: "ID of the capsule to query (e.g. 'capsule-1')" }),
		}),

		async execute(_toolCallId, params) {
			const { capsule_id } = params as { capsule_id: string };

			const capsule = capsules.get(capsule_id);
			if (!capsule) {
				return {
					content: [{ type: "text", text: `Error: capsule '${capsule_id}' not found. Use list_capsules to see available capsules.` }],
					details: { capsuleId: capsule_id, messageCount: 0 },
				};
			}

			// Format original messages as readable text
			const lines: string[] = [`=== Capsule ${capsule.id} (${capsule.collapsed ? "collapsed" : "expanded"}) ===`];
			lines.push(`Summary: ${capsule.summary}`);
			lines.push(`Messages: ${capsule.originalMessages.length}`);
			lines.push("---");

			for (const msg of capsule.originalMessages) {
				if ("role" in msg) {
					const role = (msg as any).role as string;
					let content = "";

					if (typeof (msg as any).content === "string") {
						content = (msg as any).content;
					} else if (Array.isArray((msg as any).content)) {
						content = ((msg as any).content as any[])
							.filter((c: any) => c.type === "text")
							.map((c: any) => c.text)
							.join("\n");
					}

					if (role === "toolResult") {
						lines.push(`[${role}: ${(msg as any).toolName}]`);
					} else {
						lines.push(`[${role}]`);
					}
					if (content) lines.push(content);
					lines.push("");
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { capsuleId: capsule_id, messageCount: capsule.originalMessages.length },
			};
		},
	});

	pi.registerTool({
		name: "list_capsules",
		label: "List Capsules",
		description: "Show all capsules and their current state (collapsed/expanded, summary, message count).",
		parameters: Type.Object({}),

		async execute() {
			if (capsules.size === 0) {
				return {
					content: [{ type: "text", text: "No capsules exist." }],
					details: { count: 0 },
				};
			}

			const lines: string[] = [];
			for (const capsule of capsules.values()) {
				const status = capsule.collapsed ? "collapsed" : "expanded";
				lines.push(
					`${capsule.id} [${status}] (${capsule.originalMessages.length} messages): ${capsule.summary}`
				);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: capsules.size },
			};
		},
	});
}
