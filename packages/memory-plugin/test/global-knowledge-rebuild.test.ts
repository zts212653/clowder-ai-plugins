import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { EVIDENCE_SCHEMA_V84 } from "../dist/evidence-schema-v84.js";
import { memorySqliteBinding } from "../dist/open-memory-storage.js";
import { createGlobalKnowledgeRebuild } from "../dist/operations/global-knowledge-rebuild.js";

test("global rebuild preserves unscanned namespaces and removes reclassified personal memory from shared search", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "global-rebuild-fixture-"));
	const skillsRoot = join(directory, "skills");
	const memoryRoot = join(directory, "projects");
	const distilledRoot = join(directory, "distilled-truths");
	const global = new Database(":memory:", {
		nativeBinding: memorySqliteBinding(),
	});
	const personal = new Database(":memory:", {
		nativeBinding: memorySqliteBinding(),
	});
	t.after(async () => {
		global.close();
		personal.close();
		await rm(directory, { recursive: true, force: true });
	});
	for (const db of [global, personal]) db.exec(EVIDENCE_SCHEMA_V84);

	const ownerUserId = "fixture-owner";
	const legacySkill = "global:skill/old-review";
	const legacyShared = "global:memory/synthetic/reclassified";
	const legacyTruth = "distilled:historical-fixture";
	const personalAnchor = "domain:personal-memory/synthetic/reclassified";
	const seed = global.prepare(`
    INSERT INTO evidence_docs (anchor, kind, status, title, summary, updated_at)
    VALUES (?, 'lesson', 'active', ?, ?, '2026-11-01T00:00:00.000Z')
  `);
	seed.run(legacySkill, "Old skills entry", "Synthetic old skill");
	seed.run(legacyShared, "PriorPublicWitness", "Old shared search text");
	seed.run(legacyTruth, "Reviewed truth", "Synthetic reviewed note");

	let globalOpens = 0;
	const rebuild = createGlobalKnowledgeRebuild(
		{
			async runWrite<T>(work: () => T | Promise<T>) {
				return work();
			},
		},
		{
			async caller() {
				return {
					userId: ownerUserId,
					viewer: { type: "user" },
					threadId: "default",
					invocationId: "fixture",
				};
			},
			async assertCurrent() {},
		},
		{
			ownerUserId,
			skillsRoot,
			memoryRoot,
			distilledRoot,
			openGlobal() {
				globalOpens++;
				return global;
			},
			openPersonal: () => personal,
		},
	);
	const command = { operation: "index.global.rebuild", input: {} };
	const anchors = (db: Database.Database) =>
		db
			.prepare<[], string>("SELECT anchor FROM evidence_docs ORDER BY anchor")
			.pluck()
			.all();
	const searched = (db: Database.Database, term: string) =>
		db
			.prepare<[string], number>(
				"SELECT count(*) FROM evidence_fts WHERE evidence_fts MATCH ?",
			)
			.pluck()
			.get(term);

	assert.equal((await rebuild(command)).docsIndexed, 0);
	assert.equal(globalOpens, 0);
	assert.deepEqual(anchors(global), [legacyTruth, legacyShared, legacySkill]);
	assert.equal(searched(global, "PriorPublicWitness"), 1);

	const skill = join(skillsRoot, "current-review");
	await mkdir(skill, { recursive: true });
	await writeFile(join(skill, "SKILL.md"), "# Current review\n");
	assert.equal((await rebuild(command)).docsIndexed, 1);
	assert.deepEqual(anchors(global), [
		legacyTruth,
		legacyShared,
		"global:skill/current-review",
	]);
	assert.equal(searched(global, "PriorPublicWitness"), 1);

	const memory = join(memoryRoot, "-synthetic", "memory");
	await mkdir(memory, { recursive: true });
	await writeFile(join(memory, "MEMORY.md"), "# Table of contents\n");
	await writeFile(
		join(memory, "reclassified.md"),
		"---\nname: PrivateReclassificationWitness\nmalformed: invalid: token\nscope: personal\n---\n",
	);
	const result = await rebuild(command);
	assert.deepEqual(result.privacyAudit, {
		personalSources: 1,
		purgedFromGlobal: 1,
		reLayeredPrivate: 1,
	});
	assert.deepEqual(anchors(global), [
		legacyTruth,
		"global:skill/current-review",
	]);
	assert.deepEqual(anchors(personal), [personalAnchor]);
	assert.equal(searched(global, "PriorPublicWitness"), 0);
	assert.equal(searched(global, "PrivateReclassificationWitness"), 0);
	assert.equal(searched(personal, "PrivateReclassificationWitness"), 1);
});
