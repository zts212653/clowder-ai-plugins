import type Database from "better-sqlite3";
import {
	replaceDocumentPassages,
	writeEvidenceItems,
} from "@clowder-ai/plugin-memory-contract/index-writes";
import {
	type MemoryIndexDocumentsCommit,
	type MemoryIndexDocumentsMaintain,
	memoryIndexDocumentsCommit,
	memoryIndexDocumentsMaintain,
} from "@clowder-ai/plugin-memory-contract/maintenance";
import { EntityRegistryStore } from "../entity/EntityRegistry.js";
import { indexVectorRetirement } from "./index-vector-retirement.js";
import { mirrorDocAliases } from "./doc-alias-mirror.js";
import type { MemoryHostPorts } from "../host-port.js";
import type { openMemoryStorage } from "../open-memory-storage.js";

export async function dispatchIndexDocuments(
	storage: Pick<
		Awaited<ReturnType<typeof openMemoryStorage>>,
		"db" | "runWrite"
	>,
	source: MemoryHostPorts["memorySource"],
	value: unknown,
) {
	const { input } = memoryIndexDocumentsCommit.parse(value);
	const { viewer } = await source.caller();
	if (viewer.type !== "user")
		throw new Error("index_document_owner_scope_required");
	return storage.runWrite(async () => {
		await source.assertCurrent();
		return commitIndexDocuments(storage.db, input.documents);
	});
}

export function commitIndexDocuments(
	db: Database.Database,
	documents: MemoryIndexDocumentsCommit["input"]["documents"],
) {
	const current = db.prepare<
		[string],
		{ source_hash: string | null; source_path: string | null }
	>("SELECT source_hash,source_path FROM evidence_docs WHERE anchor = ?");
	return db.transaction(() => {
		const retireDocument = indexVectorRetirement(db, "document");
		const retirePassage = indexVectorRetirement(db, "passage");
		const committed: string[] = [];
		for (const { item, passages } of documents) {
			const before = current.get(item.anchor);
			writeEvidenceItems(db, [item]);
			const row = current.get(item.anchor);
			// Publication triggers can ignore a write when the approved source moved.
			if (
				row?.source_hash !== (item.sourceHash ?? null) ||
				row.source_path !== (item.sourcePath ?? null)
			)
				continue;
			if (
				before &&
				(before.source_hash !== row.source_hash ||
					before.source_path !== row.source_path)
			) {
				retireDocument(item.anchor);
				const members = db
					.prepare<[string], { passage_id: string }>(
						"SELECT passage_id FROM evidence_passages WHERE doc_anchor=?",
					)
					.all(item.anchor);
				for (const { passage_id } of members)
					retirePassage(JSON.stringify([item.anchor, passage_id]));
			}
			if (passages)
				replaceDocumentPassages(db, [{ item, passages }], retirePassage);
			committed.push(item.anchor);
		}
		return { committed };
	})();
}

export async function dispatchIndexMaintenance(
	storage: Pick<
		Awaited<ReturnType<typeof openMemoryStorage>>,
		"db" | "runWrite"
	>,
	source: MemoryHostPorts["memorySource"],
	value: unknown,
) {
	const { input } = memoryIndexDocumentsMaintain.parse(value);
	const { viewer } = await source.caller();
	if (viewer.type !== "user")
		throw new Error("index_document_owner_scope_required");
	return storage.runWrite(async () => {
		await source.assertCurrent();
		return maintainIndexDocuments(storage.db, input);
	});
}

export function maintainIndexDocuments(
	db: Database.Database,
	input: MemoryIndexDocumentsMaintain["input"],
) {
	db.transaction(() => {
		switch (input.kind) {
			case "remove": {
				const passages = db.prepare(
					"DELETE FROM evidence_passages WHERE doc_anchor = ?",
				);
				const docs = db.prepare(
					"DELETE FROM evidence_docs WHERE anchor = ? AND kind <> 'thread'",
				);
				const members = db.prepare<[string], { passage_id: string }>(
					"SELECT passage_id FROM evidence_passages WHERE doc_anchor=?",
				);
				const retireDocument = indexVectorRetirement(db, "document");
				const retirePassage = indexVectorRetirement(db, "passage");
				for (const anchor of input.anchors) {
					const keys = members.all(anchor);
					if (!docs.run(anchor).changes) continue;
					retireDocument(anchor);
					for (const { passage_id } of keys)
						retirePassage(JSON.stringify([anchor, passage_id]));
					passages.run(anchor);
				}
				break;
			}
			case "edges": {
				const predicate =
					"((provenance = 'frontmatter' AND relation IN ('related', 'related_to', 'supersedes')) OR provenance = 'content')";
				if (input.anchors) {
					const deleteEdges = db.prepare(
						`DELETE FROM edges WHERE from_anchor = ? AND ${predicate}`,
					);
					for (const anchor of input.anchors) deleteEdges.run(anchor);
				} else {
					db.prepare(`DELETE FROM edges WHERE ${predicate}`).run();
				}
				const add = db.prepare(
					"INSERT OR IGNORE INTO edges (from_anchor, to_anchor, relation, provenance, created_at) VALUES (?, ?, ?, ?, ?)",
				);
				const now = new Date().toISOString();
				for (const edge of input.edges)
					add.run(
						edge.fromAnchor,
						edge.toAnchor,
						edge.relation,
						edge.provenance,
						now,
					);
				break;
			}
			case "mentions":
				new EntityRegistryStore(db).refreshMentions(input.anchors);
				break;
			case "finish": {
				const put = db.prepare(
					"INSERT OR REPLACE INTO embedding_meta (key, value) VALUES (?, ?)",
				);
				put.run("document_source_claims", JSON.stringify(input.claims));
				if (input.indexingVersion !== undefined)
					put.run("indexing_version", String(input.indexingVersion));
				mirrorDocAliases(db);
				break;
			}
			case "checkpoint": {
				const { kind: _kind, ...checkpoint } = input;
				db.prepare(
					"INSERT OR REPLACE INTO embedding_meta (key, value) VALUES (?, ?)",
				).run("published_document_checkpoint_v1", JSON.stringify(checkpoint));
				break;
			}
		}
	})();
	return null;
}
