/**
 * Context Capsules - Agent-controlled context window management
 *
 * Part of the Pringles x DoD collaboration.
 *
 * Uses a fold-map model: capsules are non-overlapping intervals over session tree
 * entry IDs. View computation is a single pass that checks all folds per message,
 * naturally handling nesting (outermost fold wins).
 *
 * Messages are tagged with stable entry IDs (e.g. [msg:a1b2c3]) that never change
 * when capsules are collapsed or expanded. Tools accept these IDs directly.
 *
 * Tools: collapse_context_to_capsule, expand_capsule_to_context, list_capsules.
 */

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { Type } from "@sinclair/typebox";

interface Fold {
	id: string;
	startEntryId: string;
	endEntryId: string;
	summary: string;
}

interface FoldData {
	id: string;
	startEntryId: string;
	endEntryId: string;
	summary: string;
}

interface UnfoldData {
	id: string;
}

export default function (pi: ExtensionAPI) {
	const folds = new Map<string, Fold>();
	let nextId = 1;

	const reconstructState = (ctx: ExtensionContext) => {
		folds.clear();
		nextId = 1;

		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom") continue;

			if (entry.customType === "capsule_fold") {
				const data = entry.data as FoldData;
				folds.set(data.id, {
					id: data.id,
					startEntryId: data.startEntryId,
					endEntryId: data.endEntryId,
					summary: data.summary,
				});
				const idNum = parseInt(data.id.replace("capsule-", ""), 10);
				if (idNum >= nextId) nextId = idNum + 1;
			}

			if (entry.customType === "capsule_unfold") {
				const data = entry.data as UnfoldData;
				folds.delete(data.id);
			}
		}
	};

	pi.on("session_start", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_switch", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_fork", async (_event, ctx) => reconstructState(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));

	pi.on("context", async (event, ctx) => {
		const messages = event.messages;

		// Build timestamp → entryId correlation from the session tree.
		// AgentMessage objects only carry timestamps, not entry IDs, so we
		// correlate by matching timestamps between getBranch() entries and messages.
		const timestampToEntryId = new Map<number, string>();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message" && "timestamp" in entry.message) {
				timestampToEntryId.set((entry.message as any).timestamp, entry.id);
			}
		}

		// Assign entry IDs to each message
		const messageEntryIds: (string | null)[] = messages.map((m) => {
			if ("timestamp" in m && (m as any).timestamp != null) {
				return timestampToEntryId.get((m as any).timestamp) ?? null;
			}
			return null;
		});

		// Resolve each fold to message index range
		interface ResolvedFold {
			fold: Fold;
			startIdx: number;
			endIdx: number;
		}

		const resolvedFolds: ResolvedFold[] = [];
		for (const fold of folds.values()) {
			let startIdx = -1;
			let endIdx = -1;
			for (let i = 0; i < messageEntryIds.length; i++) {
				if (messageEntryIds[i] === fold.startEntryId) startIdx = i;
				if (messageEntryIds[i] === fold.endEntryId) endIdx = i;
			}
			resolvedFolds.push({ fold, startIdx, endIdx });
		}

		// Identify compacted folds (entries no longer in messages)
		const compactedFolds = resolvedFolds.filter((rf) => rf.startIdx === -1);

		// Find insertion point for compacted fold placeholders.
		// If a compaction summary exists, insert after it. Otherwise insert at the
		// start of the message list (compactionEnd stays 0).
		let compactionEnd = 0;
		for (let i = 0; i < messages.length; i++) {
			if ((messages[i] as any).role === "compactionSummary") {
				compactionEnd = i + 1;
				break;
			}
		}

		// Single pass: build filtered message array with fold placeholders
		const filtered: AgentMessage[] = [];
		const emittedFolds = new Set<string>();

		for (let i = 0; i < messages.length; i++) {
			// At the insertion point, inject placeholders for compacted folds
			if (i === compactionEnd && compactedFolds.length > 0) {
				for (const { fold } of compactedFolds) {
					filtered.push({
						role: "user",
						content: `[CAPSULE ${fold.id}] ${fold.summary}\nUse expand_capsule_to_context("${fold.id}") to restore original content.`,
						timestamp: -1,
					} as AgentMessage);
					emittedFolds.add(fold.id);
				}
			}

			// Check if this message is inside any resolved fold.
			// If multiple folds contain this index, pick the outermost (widest range).
			let outermostFold: ResolvedFold | null = null;
			for (const rf of resolvedFolds) {
				if (rf.startIdx === -1 || rf.endIdx === -1) continue;
				if (i >= rf.startIdx && i <= rf.endIdx) {
					if (!outermostFold || (rf.endIdx - rf.startIdx) > (outermostFold.endIdx - outermostFold.startIdx)) {
						outermostFold = rf;
					}
				}
			}

			if (outermostFold) {
				// Emit placeholder for the outermost fold (once)
				if (!emittedFolds.has(outermostFold.fold.id)) {
					emittedFolds.add(outermostFold.fold.id);
					filtered.push({
						role: "user",
						content: `[CAPSULE ${outermostFold.fold.id}] ${outermostFold.fold.summary}\nUse expand_capsule_to_context("${outermostFold.fold.id}") to restore original content.`,
						timestamp: -1,
					} as AgentMessage);
				}
				continue; // skip this message
			}

			// Not inside any fold — emit with [msg:ID] prepended to content
			const entryId = messageEntryIds[i];
			const tag = entryId ? `[msg:${entryId}] ` : "";

			const msg = { ...messages[i] };
			if (typeof msg.content === "string") {
				msg.content = `${tag}${msg.content}`;
			} else if (Array.isArray(msg.content)) {
				if (tag) {
					msg.content = [{ type: "text", text: tag }, ...msg.content];
				}
			}
			filtered.push(msg as AgentMessage);
		}

		return { messages: filtered };
	});

	pi.registerTool({
		name: "collapse_context_to_capsule",
		label: "Collapse Context to Capsule",
		description:
			"Collapse a range of context messages into a named capsule. " +
			"Messages are identified by their [msg:ID] tags visible in your context. " +
			"The 'from' ID is INCLUSIVE (first message collapsed) and 'to' ID is EXCLUSIVE (first message NOT collapsed). " +
			"You must provide a summary of the collapsed content. " +
			"The original messages can be restored with expand_capsule_to_context. " +
			"These IDs are stable — they never change when capsules are collapsed or expanded.",
		parameters: Type.Object({
			from: Type.String({ description: "Entry ID of the first message to collapse (inclusive), from [msg:ID] tag" }),
			to: Type.String({ description: "Entry ID of the first message to KEEP (exclusive), from [msg:ID] tag. All messages before this one (back to 'from') will be collapsed." }),
			summary: Type.String({ description: "Your summary of the content being collapsed" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { from, to, summary } = params as { from: string; to: string; summary: string };

			// Build ordered list of message entry IDs from the branch
			const branchEntryIds: string[] = [];
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "message") {
					branchEntryIds.push(entry.id);
				}
			}

			const fromPos = branchEntryIds.indexOf(from);
			const toPos = branchEntryIds.indexOf(to);

			if (fromPos === -1) {
				return {
					content: [{ type: "text", text: `Error: entry ID '${from}' not found. Use the [msg:ID] tags visible in your context.` }],
					details: { capsuleId: "", from, to },
				};
			}
			if (toPos === -1) {
				return {
					content: [{ type: "text", text: `Error: entry ID '${to}' not found. Use the [msg:ID] tags visible in your context.` }],
					details: { capsuleId: "", from, to },
				};
			}

			if (fromPos >= toPos) {
				return {
					content: [{ type: "text", text: `Error: 'from' must come before 'to' in the message sequence.` }],
					details: { capsuleId: "", from, to },
				};
			}

			// Exclusive 'to': the last entry to collapse is the one before 'to'
			const endEntryId = branchEntryIds[toPos - 1];

			// Check for partial overlap with existing folds
			const proposedStartPos = fromPos;
			const proposedEndPos = toPos - 1;

			for (const existing of folds.values()) {
				const existingStartPos = branchEntryIds.indexOf(existing.startEntryId);
				const existingEndPos = branchEntryIds.indexOf(existing.endEntryId);

				if (existingStartPos === -1 || existingEndPos === -1) continue;

				const overlaps = proposedStartPos <= existingEndPos && existingStartPos <= proposedEndPos;
				if (!overlaps) continue;

				const proposedContainsExisting = proposedStartPos <= existingStartPos && proposedEndPos >= existingEndPos;
				const existingContainsProposed = existingStartPos <= proposedStartPos && existingEndPos >= proposedEndPos;

				if (!proposedContainsExisting && !existingContainsProposed) {
					return {
						content: [{ type: "text", text: `Error: range partially overlaps with ${existing.id}. Expand it first with expand_capsule_to_context("${existing.id}"), then collapse the desired range.` }],
						details: { capsuleId: "", from, to },
					};
				}
			}

			const id = `capsule-${nextId++}`;
			const fold: Fold = { id, startEntryId: from, endEntryId, summary };
			folds.set(id, fold);

			pi.appendEntry("capsule_fold", {
				id,
				startEntryId: from,
				endEntryId,
				summary,
			} as FoldData);

			const messageCount = proposedEndPos - proposedStartPos + 1;
			return {
				content: [{ type: "text", text: `Created ${id}: collapsed ${messageCount} messages (from ${from} up to but not including ${to})\nSummary: ${summary}` }],
				details: { capsuleId: id, from, to: endEntryId, messageCount },
			};
		},
	});

	pi.registerTool({
		name: "expand_capsule_to_context",
		label: "Expand Capsule to Context",
		description:
			"Restore a previously collapsed capsule's original messages back into the context. " +
			"Use list_capsules to see available capsules and their IDs.",
		parameters: Type.Object({
			capsule_id: Type.String({ description: "ID of the capsule to expand (e.g. 'capsule-1')" }),
		}),

		async execute(_toolCallId, params) {
			const { capsule_id } = params as { capsule_id: string };

			const fold = folds.get(capsule_id);
			if (!fold) {
				return {
					content: [{ type: "text", text: `Error: capsule '${capsule_id}' not found. Use list_capsules to see available capsules.` }],
					details: { capsuleId: capsule_id },
				};
			}

			folds.delete(capsule_id);
			pi.appendEntry("capsule_unfold", { id: capsule_id } as UnfoldData);

			return {
				content: [{ type: "text", text: `Expanded ${capsule_id} — original content restored to context.` }],
				details: { capsuleId: capsule_id },
			};
		},
	});

	pi.registerTool({
		name: "list_capsules",
		label: "List Capsules",
		description: "Show all capsules and their current state (summary, entry range).",
		parameters: Type.Object({}),

		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			if (folds.size === 0) {
				return {
					content: [{ type: "text", text: "No capsules exist." }],
					details: { count: 0 },
				};
			}

			const lines: string[] = [];
			for (const fold of folds.values()) {
				let hasOriginals = false;
				for (const entry of ctx.sessionManager.getBranch()) {
					if (entry.id === fold.startEntryId) {
						hasOriginals = true;
						break;
					}
				}

				const status = hasOriginals ? "originals available" : "compacted";
				lines.push(`${fold.id} [${status}] (${fold.startEntryId}..${fold.endEntryId}): ${fold.summary}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: folds.size },
			};
		},
	});
}
