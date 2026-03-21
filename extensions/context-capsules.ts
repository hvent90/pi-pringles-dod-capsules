/**
 * Context Capsules - Agent-controlled context window management
 *
 * Part of the Pringles x DoD collaboration.
 *
 * Uses a fold-map model: capsules are non-overlapping intervals over session tree
 * entry IDs. View computation is a single pass that checks all folds per message,
 * naturally handling nesting (outermost fold wins).
 *
 * Tools: collapse_context, expand_context, list_capsules.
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
	let viewToEntryId: Map<number, string> = new Map();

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
		const newViewToEntryId = new Map<number, string>();
		const emittedFolds = new Set<string>();

		for (let i = 0; i < messages.length; i++) {
			// At the insertion point, inject placeholders for compacted folds
			if (i === compactionEnd && compactedFolds.length > 0) {
				for (const { fold } of compactedFolds) {
					const viewIdx = filtered.length;
					filtered.push({
						role: "user",
						content: `[ctx:${viewIdx}] [CAPSULE ${fold.id}] ${fold.summary}\nUse expand_capsule_to_context("${fold.id}") to restore original content.`,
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
					const viewIdx = filtered.length;
					filtered.push({
						role: "user",
						content: `[ctx:${viewIdx}] [CAPSULE ${outermostFold.fold.id}] ${outermostFold.fold.summary}\nUse expand_capsule_to_context("${outermostFold.fold.id}") to restore original content.`,
						timestamp: -1,
					} as AgentMessage);
				}
				continue; // skip this message
			}

			// Not inside any fold — emit with [ctx:N] prepended to content
			const viewIdx = filtered.length;
			const entryId = messageEntryIds[i];
			if (entryId) {
				newViewToEntryId.set(viewIdx, entryId);
			}

			const msg = { ...messages[i] };
			if (typeof msg.content === "string") {
				msg.content = `[ctx:${viewIdx}] ${msg.content}`;
			} else if (Array.isArray(msg.content)) {
				msg.content = [{ type: "text", text: `[ctx:${viewIdx}] ` }, ...msg.content];
			}
			filtered.push(msg as AgentMessage);
		}

		viewToEntryId = newViewToEntryId;
		return { messages: filtered };
	});

	pi.registerTool({
		name: "collapse_context_to_capsule",
		label: "Collapse Context to Capsule",
		description:
			"Collapse a contiguous range of context messages into a named capsule. " +
			"Messages are identified by their [ctx:N] index markers visible in your context. " +
			"You must provide a summary of the collapsed content. " +
			"The original messages can be restored with expand_capsule_to_context.",
		parameters: Type.Object({
			from: Type.Number({ description: "Start index (inclusive), as shown by [ctx:N] markers" }),
			to: Type.Number({ description: "End index (inclusive), as shown by [ctx:N] markers" }),
			summary: Type.String({ description: "Your summary of the content being collapsed" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { from, to, summary } = params as { from: number; to: number; summary: string };

			if (from > to) {
				return {
					content: [{ type: "text", text: `Error: 'from' (${from}) must be <= 'to' (${to})` }],
					details: { capsuleId: "", from, to },
				};
			}

			// Resolve view indices to entry IDs
			const startEntryId = viewToEntryId.get(from);
			const endEntryId = viewToEntryId.get(to);

			if (!startEntryId || !endEntryId) {
				const maxIdx = Math.max(...Array.from(viewToEntryId.keys()), -1);
				return {
					content: [{ type: "text", text: `Error: range [${from}, ${to}] out of bounds (max index: ${maxIdx}). Note: capsule placeholders are not addressable.` }],
					details: { capsuleId: "", from, to },
				};
			}

			// Check for partial overlap using tree-level entry ordering.
			// We need the ordered list of all entry IDs on this branch to determine
			// whether the proposed range fully contains, is fully contained by,
			// or partially overlaps existing folds.
			const branchEntryIds: string[] = [];
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "message") {
					branchEntryIds.push(entry.id);
				}
			}

			const proposedStartPos = branchEntryIds.indexOf(startEntryId);
			const proposedEndPos = branchEntryIds.indexOf(endEntryId);

			for (const existing of folds.values()) {
				const existingStartPos = branchEntryIds.indexOf(existing.startEntryId);
				const existingEndPos = branchEntryIds.indexOf(existing.endEntryId);

				// Skip folds whose entries are no longer in the branch (compacted)
				if (existingStartPos === -1 || existingEndPos === -1) continue;

				// Check overlap: two intervals [a,b] and [c,d] overlap if a <= d && c <= b
				const overlaps = proposedStartPos <= existingEndPos && existingStartPos <= proposedEndPos;
				if (!overlaps) continue;

				// Check full containment (either direction — both are allowed)
				const proposedContainsExisting = proposedStartPos <= existingStartPos && proposedEndPos >= existingEndPos;
				const existingContainsProposed = existingStartPos <= proposedStartPos && existingEndPos >= proposedEndPos;

				if (!proposedContainsExisting && !existingContainsProposed) {
					// Partial overlap
					return {
						content: [{ type: "text", text: `Error: range partially overlaps with ${existing.id}. Expand it first with expand_capsule_to_context("${existing.id}"), then collapse the desired range.` }],
						details: { capsuleId: "", from, to },
					};
				}
			}

			const id = `capsule-${nextId++}`;
			const fold: Fold = { id, startEntryId, endEntryId, summary };
			folds.set(id, fold);

			pi.appendEntry("capsule_fold", {
				id,
				startEntryId,
				endEntryId,
				summary,
			} as FoldData);

			const messageCount = to - from + 1;
			return {
				content: [{ type: "text", text: `Collapsed [ctx:${from}] through [ctx:${to}] into ${id} (${messageCount} messages)\nSummary: ${summary}` }],
				details: { capsuleId: id, from, to, messageCount },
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
				// Check if originals still exist in the tree
				let hasOriginals = false;
				for (const entry of ctx.sessionManager.getBranch()) {
					if (entry.id === fold.startEntryId) {
						hasOriginals = true;
						break;
					}
				}

				const status = hasOriginals ? "originals available" : "compacted";
				lines.push(`${fold.id} [${status}]: ${fold.summary}`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: folds.size },
			};
		},
	});
}
