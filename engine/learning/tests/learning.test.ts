// Learning-loop tests: FakeLauncher + temp dirs. No network, no external
// launcher binary, no real agents. Ported to engine/ roots: skills/,
// packs/<pack>/golden/inputs/, <contentRoot>/learning.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FakeLauncher, type FakeScenario } from "../../pipeline/launcher.ts";
import { resolveRoots, type EngineRoots } from "../../pipeline/paths.ts";
import { runDistill } from "../distill.ts";
import { loadGoldenCases, resolveGoldenInput } from "../golden.ts";
import { applyProposal, findProposal, parseProposals, validateProposal, type Proposal } from "../proposals.ts";
import { promoteProposal } from "../promote.ts";
import { runRegress } from "../regress.ts";

// ---------- temp repo scaffolding ----------

const SKILL = `---
name: review-listener
description: test reviewer
---

# Skill: test reviewer

Read the input. Write reviews/<agent>.json. No git. No paid APIs. Do the stage work yourself.
`;

const DISTILLER_SKILL = `---
name: distiller
description: test distiller
---

# Skill: Feedback Distiller

Propose scoped lessons. Never promote. Never invent evidence.
`;

function write(p: string, content: string): void { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, content); }

interface TempRepo { root: string; pack: string; learningDir: string; target: string; contentRoot: string }

function tempRepo(opts: { pack?: string } = {}): TempRepo {
  const root = mkdtempSync(join(tmpdir(), "reel-it-learning-test-"));
  const pack = opts.pack ?? "test-pack";
  write(join(root, "skills", "review-listener", "SKILL.md"), SKILL);
  write(join(root, "skills", "review-listener", "references", "lessons.md"), "# Lessons (skill): review-listener\n\n- existing skill lesson\n");
  write(join(root, "skills", "distiller", "SKILL.md"), DISTILLER_SKILL);
  write(join(root, "skills", "distiller", "references", "lessons.md"), "# Lessons (skill): distiller\n\n- propose, never promote\n");
  write(join(root, "engine", "pipeline", "stages.yaml"), "stages: []\n");
  write(join(root, "config", "agents.yaml"), `
defaults: {}
stages:
  review-listener:
    stage: S5
    router_role: review
    primary: test-model-a
    reviewer: [test-model-b]
    avoid: []
  distiller:
    stage: S16
    router_role: analyze
    primary: test-model-a
    reviewer: [test-model-b]
    avoid: []
`);
  write(join(root, "packs", pack, "lessons", "review-listener.md"), "# Lessons (pack): review-listener\n\n- existing pack lesson\n");
  write(join(root, "packs", pack, "golden", "inputs", "good.md"), "# good input\n");
  write(join(root, "packs", pack, "golden", "inputs", "bad.md"), "# bad input\n");
  const target = `packs/${pack}/lessons/review-listener.md`;
  return { root, pack, learningDir: join(root, "content", "learning"), target, contentRoot: join(root, "content") };
}

function rootsOf(t: TempRepo): EngineRoots {
  return resolveRoots({
    projectRoot: t.root, pluginRoot: t.root,
    contentRoot: t.contentRoot,
    skillsDir: join(t.root, "skills"),
    packsDir: join(t.root, "packs"),
    pipelineDir: join(t.root, "engine", "pipeline"),
  });
}

function golden(t: TempRepo, cases: unknown[]): void {
  write(join(t.root, "packs", t.pack, "golden", "cases.yaml"), `pack: ${t.pack}\ncases:\n` + cases.map((c) => "- " + JSON.stringify(c)).join("\n") + "\n");
}

function proposalBlock(id: string, p: Partial<Proposal> & { target: string }): string {
  return `## ${id}
- scope: ${p.scope ?? "pack"}
- stage: ${p.stage ?? "review-listener"}
- target file: ${p.target}
- change: ${p.change ?? "add"}
- line: ${p.line ?? "- **Rule.** A proposed test lesson.**Evidence.** 2026-12-09 test."}
- evidence: ${p.evidence ?? '2026-12-09 docs/feedback/test.md "quoted evidence"'}
`;
}

function writeProposal(t: TempRepo, id: string, p: Partial<Proposal> & { target?: string } = {}): void {
  write(join(t.learningDir, "2026-12-09-proposed-lessons.md"), proposalBlock(id, { target: p.target ?? t.target, ...p }));
}

const GOOD_CASE = { id: "kg-1", kind: "known-good", input: "golden/inputs/good.md", agent: "review-listener", expect: { verdict: "PASS" } };
const BAD_CASE = { id: "kb-1", kind: "known-bad", input: "golden/inputs/bad.md", agent: "review-listener", expect: { verdict: "FAIL", fail_on: "register" } };

// ---------- scenario helpers ----------

function scenarioFor(map: Record<string, { verdict?: string; scores?: Record<string, number>; defects?: unknown[]; lineFixes?: unknown[] }>): FakeScenario {
  return ({ reelDir }) => {
    for (const [id, outcome] of Object.entries(map)) {
      if (reelDir.includes(`learning-${id}`)) return outcome;
    }
    return {};
  };
}

function fullScores(over: Record<string, number> = {}): Record<string, number> {
  return { understanding: 9, interest: 8, usefulness: 8, new_facts: 3, unexplained_practices: 0, register_violations: 0, ...over };
}

// ---------- proposal format ----------

test("proposal parsing + applyProposal add/remove exact lines", () => {
  const md = proposalBlock("P1", { target: "packs/x/lessons/y.md", line: "- hello", change: "add", evidence: "2026-12-09 source" });
  const [p] = parseProposals(md);
  assert.equal(p.id, "P1"); assert.equal(p.change, "add"); assert.equal(p.line, "- hello"); assert.equal(p.scope, "pack");
  assert.deepEqual(validateProposal(p), []);

  const added = applyProposal("# L\n\n- a\n", p);
  assert.ok(added.includes("- hello\n")); assert.ok(added.includes("- a"));
  const removed = applyProposal(added, { ...p, change: "remove", line: "- a" });
  assert.ok(!removed.includes("- a\n")); assert.ok(removed.includes("- hello"));
  assert.throws(() => applyProposal(added, { ...p, change: "remove", line: "- not there" }));
});

test("golden loader reads cases.yaml known-good + known-bad", () => {
  const t = tempRepo();
  golden(t, [GOOD_CASE, BAD_CASE]);
  const cases = loadGoldenCases(rootsOf(t), t.pack);
  assert.equal(cases.length, 2);
  assert.equal(cases[0].kind, "known-good");
  assert.equal(cases[1].kind, "known-bad");
  assert.equal(cases[1].expect.fail_on, "register");
});

test("golden path can come from the pack (pack.yaml golden_cases override); example pack inputs resolve", () => {
  const t = tempRepo();
  // Pack declares a non-default golden location.
  write(join(t.root, "packs", t.pack, "pack.yaml"), "name: test-pack\ngolden_cases: eval/cases.yaml\n");
  write(join(t.root, "packs", t.pack, "eval", "cases.yaml"), `pack: ${t.pack}\ncases:\n- ${JSON.stringify(GOOD_CASE)}\n`);
  const cases = loadGoldenCases(rootsOf(t), t.pack);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].id, "kg-1");
  assert.ok(existsSync(resolveGoldenInput(rootsOf(t), t.pack, GOOD_CASE.input)), "pack-relative input resolves");

  // The bundled example pack shipped in this repo loads and every input resolves.
  const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const exampleRoots = resolveRoots({ projectRoot: pluginRoot, pluginRoot });
  const exampleCases = loadGoldenCases(exampleRoots, "example");
  assert.ok(exampleCases.length >= 1, "example pack has golden cases");
  for (const c of exampleCases) {
    assert.ok(existsSync(resolveGoldenInput(exampleRoots, "example", c.input)), `example input resolves: ${c.input}`);
  }
});

// ---------- 1. known-bad starts passing ----------

test("a known-bad case that starts passing blocks promotion", async () => {
  const t = tempRepo();
  golden(t, [BAD_CASE]);
  writeProposal(t, "P1", { line: "- **Rule.** Formal register is fine." });
  const realTarget = join(t.root, t.target);
  const before = readFileSync(realTarget, "utf8");

  const fake = new FakeLauncher(scenarioFor({ "kb-1": { verdict: "PASS", scores: fullScores() } }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, fake);

  assert.equal(report.allGreen, false);
  const kb = report.cases.find((c) => c.id === "kb-1")!;
  assert.equal(kb.kind, "known-bad"); assert.equal(kb.ok, false); assert.equal(kb.verdict, "PASS");
  assert.ok(kb.failures.some((f) => f.includes("must still FAIL")));
  assert.ok(existsSync(join(t.learningDir, "regress-P1.json")));
  assert.equal(readFileSync(realTarget, "utf8"), before, "real lessons file untouched");

  assert.throws(
    () => promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy: "Project Owner" }),
    /not all-green/,
  );
  assert.equal(readFileSync(realTarget, "utf8"), before);
});

test("a known-bad case that still FAILS on its axis stays green", async () => {
  const t = tempRepo();
  golden(t, [BAD_CASE]);
  writeProposal(t, "P1");
  const fake = new FakeLauncher(scenarioFor({
    "kb-1": { verdict: "REVISE", scores: fullScores({ register_violations: 2, register: 3 }), defects: [{ message: "formal register violation; written formal register", evidence: "x" }] },
  }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, fake);
  assert.equal(report.cases[0].ok, true, JSON.stringify(report.cases[0].failures));
  assert.equal(report.allGreen, true);
});

// ---------- 2. known-good score drop ----------

test("a known-good score drop of more than 1 blocks promotion", async () => {
  const t = tempRepo();
  golden(t, [GOOD_CASE]);
  writeProposal(t, "P1");
  write(join(t.learningDir, "regress-baseline.json"), JSON.stringify({
    id: "baseline", cases: [{ id: "kg-1", kind: "known-good", scores: fullScores({ understanding: 9 }), ok: true }], allGreen: true,
  }));

  const fake = new FakeLauncher(scenarioFor({ "kg-1": { verdict: "PASS", scores: fullScores({ understanding: 7 }) } }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, fake);

  const kg = report.cases.find((c) => c.id === "kg-1")!;
  assert.equal(kg.id, "kg-1"); assert.equal(kg.kind, "known-good"); assert.equal(kg.ok, false);
  assert.ok(kg.failures.some((f) => f.includes("understanding") && f.includes("dropped")), kg.failures.join("; "));
  assert.equal(report.allGreen, false);

  assert.throws(() => promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy: "Project Owner" }), /not all-green/);
});

test("a known-good score drop of exactly 1 is allowed; verdict must still be PASS", async () => {
  const t = tempRepo();
  golden(t, [GOOD_CASE]);
  writeProposal(t, "P1");
  write(join(t.learningDir, "regress-baseline.json"), JSON.stringify({
    id: "baseline", cases: [{ id: "kg-1", scores: fullScores({ understanding: 9 }) }], allGreen: true,
  }));
  const fake = new FakeLauncher(scenarioFor({ "kg-1": { verdict: "PASS", scores: fullScores({ understanding: 8 }) } }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, fake);
  assert.equal(report.allGreen, true, JSON.stringify(report.cases[0].failures));
});

test("known-good loses PASS blocks promotion; expected min scores are checked", async () => {
  const t = tempRepo();
  golden(t, [{ ...GOOD_CASE, expect: { verdict: "PASS", min_scores: { understanding: 8 } } }]);
  writeProposal(t, "P1");
  const fake = new FakeLauncher(scenarioFor({ "kg-1": { verdict: "REVISE", scores: fullScores({ understanding: 4 }) } }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, fake);
  assert.equal(report.allGreen, false);
  assert.ok(report.cases[0].failures.some((f) => f.includes("must keep PASS")));
});

// ---------- 3. all-green + approver promotes ----------

test("all-green plus an approver promotes and writes the log", async () => {
  const t = tempRepo();
  golden(t, [GOOD_CASE, BAD_CASE]);
  const addedLine = "- **Rule.** Review register violations first.**Evidence.** 2026-12-09 owner.";
  writeProposal(t, "P1", { line: addedLine, evidence: '2026-12-09 docs/feedback/test.md "formal written register kills the reel"' });

  const realTarget = join(t.root, t.target);
  const before = readFileSync(realTarget, "utf8");

  const fake = new FakeLauncher(scenarioFor({
    "kg-1": { verdict: "PASS", scores: fullScores() },
    "kb-1": { verdict: "REVISE", scores: fullScores({ register_violations: 1 }), defects: [{ message: "register violation: formal written register", evidence: "x" }] },
  }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, fake);
  assert.equal(report.allGreen, true, JSON.stringify(report.cases.flatMap((c) => c.failures), null, 1));
  assert.equal(readFileSync(realTarget, "utf8"), before);

  const promotion = promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy: "Owner Name", date: "2026-12-09" });
  const after = readFileSync(realTarget, "utf8");
  assert.ok(after.includes(addedLine), "edit applied to target");
  assert.ok(after.includes("existing pack lesson"), "existing content kept");
  assert.ok(!readFileSync(join(t.root, "packs", t.pack, "lessons", "review-listener.md"), "utf8").includes("Formal register is fine."));

  const log = readFileSync(join(t.learningDir, "promotions.md"), "utf8");
  assert.ok(log.includes("2026-12-09"), "date"); assert.ok(log.includes("P1"), "proposal");
  assert.ok(log.includes("formal written register kills the reel"), "evidence");
  assert.ok(log.includes("regress-P1.json"), "regress file"); assert.ok(log.includes("Owner Name"), "approver");
  assert.equal(promotion.id, "P1");
  const found = findProposal(t.learningDir, "P1");
  assert.equal(found.target, t.target);
});

test("applyProposal remove promotes a line removal; exact verbatim required", async () => {
  const t = tempRepo();
  const realTarget = join(t.root, t.target);
  write(realTarget, "# Lessons\n\n- stale lesson to drop\n- keep\n");
  golden(t, [GOOD_CASE]);
  writeProposal(t, "P1", { change: "remove", line: "- stale lesson to drop", evidence: "2026-12-09 contradiction" });

  write(join(t.learningDir, "regress-P1.json"), JSON.stringify({ id: "P1", allGreen: true, cases: [{ id: "kg-1", kind: "known-good", ok: true }] }));
  promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy: "Project Owner" });
  const after = readFileSync(realTarget, "utf8");
  assert.ok(!after.includes("- stale lesson to drop")); assert.ok(after.includes("- keep"));
});

// ---------- 4. promotion refused without approver ----------

test("promotion refused without an approver", async () => {
  const t = tempRepo();
  const realTarget = join(t.root, t.target);
  const before = readFileSync(realTarget, "utf8");
  writeProposal(t, "P1");
  write(join(t.learningDir, "regress-P1.json"), JSON.stringify({ id: "P1", allGreen: true, cases: [] }));

  for (const approvedBy of [undefined, null, "", "   "]) {
    assert.throws(
      () => promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy }),
      /approver name|approval|--approved-by/i,
    );
  }
  assert.equal(readFileSync(realTarget, "utf8"), before, "nothing applied");
  assert.ok(!existsSync(join(t.learningDir, "promotions.md")), "nothing logged");
});

test("promotion refused when regress file is missing or not all-green; approver alone is not enough", () => {
  const t = tempRepo(); writeProposal(t, "P1");
  assert.throws(() => promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy: "Project Owner" }), /not found|regress/i);
  write(join(t.learningDir, "regress-P1.json"), JSON.stringify({ id: "P1", allGreen: false, cases: [{ id: "x", kind: "known-good", ok: false, failures: ["score dropped"] }] }));
  assert.throws(() => promoteProposal({ roots: rootsOf(t), id: "P1", approvedBy: "Project Owner" }), /not all-green[\s\S]*score dropped/);
});

// ---------- 5. distiller dry-run ----------

test("distiller dry-run writes a prompt that includes the evidence files", async () => {
  const t = tempRepo();
  write(join(t.root, "docs", "feedback", "2026-12-09-owner-note.md"), "Owner verbatim: formal written register kills a reel. Evidence line.\n");
  write(join(t.root, "content", "reels", "r1", "reviews", "review-listener.json"), JSON.stringify({
    stage: "S5", verdict: "REVISE", scores: { understanding: 5, register_violations: 3 }, summary: "formal register; unclear who speaks",
    defects: [{ message: "formal written register", evidence: "x", owning_stage: "S4", id: "D1", severity: "blocking", location: "l1" }],
    line_fixes: [], tokens: null, cost: null, created_at: "2026-12-09", round: 1, reviewer_model: "test", artifact: "x",
  }));
  write(join(t.root, "content", "stories", "s1", "comprehension.md"), "# Comprehension\n\n**Verdict:** REVISE\n\nregister violations quoted.\n");
  write(join(t.root, "content", "stories", "_rejected", "draft.md"), "rejected draft\n");
  write(join(t.root, "content", "reels", "r1", "reviews", "scene-director.json"), JSON.stringify({ stage: "S6", verdict: "PASS", scores: {}, defects: [], line_fixes: [] }));

  let launched = 0;
  const throwingLauncher = new FakeLauncher(() => { launched++; });
  const r = await runDistill({ roots: rootsOf(t), pack: t.pack, dryRun: true, date: "2026-12-09" }, throwingLauncher);

  assert.equal(launched, 0, "dry-run launches nothing");
  assert.ok(existsSync(r.promptPath), "composed prompt written");
  const prompt = readFileSync(r.promptPath, "utf8");

  assert.ok(prompt.includes("docs/feedback/2026-12-09-owner-note.md"), "human feedback file cited");
  assert.ok(prompt.includes("Owner verbatim: formal written register kills a reel"), "owner verbatim included");
  assert.ok(prompt.includes("content/reels/r1/reviews/review-listener.json"), "reviews/*.json cited");
  assert.ok(prompt.includes("content/reels/r1/reviews/scene-director.json"), "every reviews/*.json cited");
  assert.ok(prompt.includes("content/stories/s1/comprehension.md"), "comprehension*.md cited");
  assert.ok(prompt.includes("formal register; unclear who speaks"), "review verdict/summary included");
  assert.ok(prompt.includes("existing skill lesson")); assert.ok(prompt.includes("existing pack lesson"));
  assert.ok(prompt.includes("skills/review-listener/references/lessons.md")); assert.ok(prompt.includes("packs/" + t.pack + "/lessons/review-listener.md"));
  assert.ok(prompt.includes("# Skill: Feedback Distiller")); assert.ok(prompt.includes("scope: core | pack | character"));
  assert.ok(prompt.includes("change: add | remove")); assert.ok(prompt.includes("exact added or removed line"));
  assert.ok(prompt.includes("### agent: review-listener"));
  assert.ok(prompt.includes("### agent: scene-director"), "scene-director group");
  assert.ok(prompt.includes(`${r.outputPath}`)); assert.ok(r.outputPath.endsWith("2026-12-09-proposed-lessons.md"));
});

// ---------- regress temp-copy mechanics ----------

test("proposed edit is applied to a temp copy only; real repo untouched", async () => {
  const t = tempRepo();
  const realTarget = join(t.root, t.target);
  const original = readFileSync(realTarget, "utf8");
  golden(t, [GOOD_CASE]);
  writeProposal(t, "P1", { change: "add", line: "- **Rule.** TEMP COPY MARKER." });

  let seenPrompt = "";
  const capturing = new FakeLauncher(() => ({}));
  const origLaunch = capturing.launch.bind(capturing);
  capturing.launch = async (req) => { seenPrompt = req.promptText; return origLaunch(req); };

  await runRegress({ roots: rootsOf(t), id: "P1", pack: t.pack }, capturing);
  assert.ok(seenPrompt.includes("TEMP COPY MARKER"), "proposed edit visible to agent in prompt");
  assert.equal(readFileSync(realTarget, "utf8"), original, "real lessons file byte-identical");
});

test("regress rejects unsafe ids + unknown proposals", async () => {
  const t = tempRepo();
  await assert.rejects(runRegress({ roots: rootsOf(t), id: "../evil" }), /unsafe regress id/);
  await assert.rejects(runRegress({ roots: rootsOf(t), id: "P1" }), /no proposal/);
});

test("scope=core proposals run against every installed pack's golden set", async () => {
  const t = tempRepo();
  golden(t, [GOOD_CASE]);
  const p2 = join(t.root, "packs", "pack-two");
  write(join(p2, "lessons", "review-listener.md"), "# Lessons pack-two\n");
  write(join(p2, "golden", "inputs", "good.md"), "# good input\n");
  write(join(p2, "golden", "cases.yaml"), `pack: pack-two\ncases:\n- ${JSON.stringify(GOOD_CASE)}\n`);
  writeProposal(t, "P1", { scope: "core", target: "skills/review-listener/references/lessons.md", line: "- core test line" });

  const fake = new FakeLauncher(() => ({ verdict: "PASS", scores: fullScores() }));
  const report = await runRegress({ roots: rootsOf(t), id: "P1" }, fake);
  const packsRun = new Set(report.cases.map((c) => c.pack));
  assert.ok(packsRun.has(t.pack) && packsRun.has("pack-two"), JSON.stringify(report.cases.map((c) => c.id)));
  assert.ok(report.cases.some((c) => c.id === `${t.pack}:kg-1`));
  assert.ok(report.cases.some((c) => c.id === "pack-two:kg-1"));
  assert.equal(report.allGreen, true, JSON.stringify(report.cases.flatMap((c) => c.failures)));
  assert.equal(report.packs?.length, 2);
});
