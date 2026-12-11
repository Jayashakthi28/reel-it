// Tests: the shipped rule text itself. A rule that only lives in a review
// transcript is a rule the stages never read, so the writing rules are asserted
// here as files.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

test("one mechanism per reel: the old multi-fact density rule is gone everywhere", () => {
  const files = [
    "skills/script-writer/SKILL.md",
    "skills/review-engagement/SKILL.md",
    "skills/review-engagement/references/rubric.md",
    "skills/concept-lead/SKILL.md",
    "skills/concept-judge/references/rubric.md",
    "skills/make-reel/references/gates-summary.md",
    "docs/gates.md",
    "README.md",
    "packs/example/formats.yaml",
    "packs/example/pack.yaml",
  ];
  const banned = [/3\s*[–-]\s*5\s*fact units? per 60/i, /3\s*[–-]\s*5\s*facts\s*\/\s*60/i, /fact_budget:\s*"?2-4/i];
  for (const file of files) {
    const text = read(file);
    for (const re of banned) {
      assert.ok(!re.test(text), `${file} still carries the old multi-fact density rule (${re})`);
    }
  }
});

test("the writers and reviewers state the one-turn rule and keep the line-length rule", () => {
  const oneTurn = /one (non-obvious )?mechanism per reel/i;
  const lineLength = /≤ 25 words|<= 25 words/i;
  for (const file of [
    "skills/script-writer/SKILL.md",
    "skills/review-engagement/SKILL.md",
    "skills/review-engagement/references/rubric.md",
  ]) {
    const text = read(file);
    assert.match(text, oneTurn, `${file} must state the one-turn rule`);
    assert.match(text, lineLength, `${file} must keep the ≤ 25 words per fact line rule`);
  }
  // The concept contract: one short, single-fact learn-new sentence.
  const concept = read("skills/concept-lead/SKILL.md") + read("skills/concept-lead/references/contract-concept.md");
  assert.match(concept, /15 words/i, "the learn-new sentence is capped at 15 words");
  assert.match(concept, /one (fact|non-obvious)/i);
  // The judge scores the turn as its own axis.
  const judge = read("skills/concept-judge/references/rubric.md");
  assert.match(judge, /one turn/i, "concept judge has a one-turn axis");
});

test("the story and comprehension skills exist with the accepted section shape", () => {
  for (const skill of ["story-writer", "comprehension-check", "deeper-fact"]) {
    const path = join(ROOT, "skills", skill, "SKILL.md");
    assert.ok(existsSync(path), `skills/${skill}/SKILL.md exists`);
    const text = readFileSync(path, "utf8");
    assert.match(text, /^---\nname: /, `${skill} carries Agent Skills frontmatter`);
  }
  const story = read("skills/story-writer/SKILL.md") + read("skills/story-writer/references/contract-story.md");
  for (const section of ["What the viewer learns", "Intended understanding", "Translation", "On-screen objects", "Beat timing", "Joke ledger"]) {
    assert.ok(story.includes(section), `the story contract defines "${section}"`);
  }
  const check = read("skills/comprehension-check/SKILL.md");
  for (const q of ["who is talking", "where", "already happened", "learns and why"]) {
    assert.ok(check.toLowerCase().includes(q.toLowerCase()), `the comprehension check asks "${q}"`);
  }
  const deep = read("skills/deeper-fact/SKILL.md");
  assert.match(deep, /two independent sources|≥ ?2 (independent )?sources|at least 2 (independent )?sources/i);
});

test("the generic two-hander story-turn format is in the library and a pack can enable it", () => {
  const format = join(ROOT, "skills", "script-writer", "references", "format-story-turn-two-hander.md");
  assert.ok(existsSync(format), "format-story-turn-two-hander.md exists");
  const text = readFileSync(format, "utf8");
  for (const beat of ["situation", "wrong belief", "test", "turn", "consequences", "close"]) {
    assert.ok(text.toLowerCase().includes(beat), `the format names the "${beat}" beat`);
  }
  assert.ok(!/target_sec|0–8|%\s*\|/.test(text), "the format carries no time slots");
  const overview = read("skills/script-writer/references/format-overview.md");
  assert.match(overview, /format-story-turn-two-hander\.md/);
  const packFormats = read("packs/example/formats.yaml");
  assert.match(packFormats, /F7:/, "the example pack declares the new format");
});

test("the reel reviewer reads its numbers from the pack, not from fixed reference-reel numbers", () => {
  const text = read("skills/reel-reviewer/SKILL.md");
  assert.match(text, /acceptance/i, "the reviewer is told to read the pack acceptance block");
  assert.ok(!/4 distinct setups|>= ?4 distinct setups/i.test(text), "no hard-coded reference-reel setup count");
  assert.ok(!/speech_fill_pct >= 85/.test(text), "no hard-coded speech-fill number");
  const renderer = read("skills/scene-director/SKILL.md");
  assert.match(renderer, /script_defaults/, "the scene director writes the pack's declared meta");
  assert.match(renderer, /meta\.format/, "meta.format is a required output field");
  assert.match(renderer, /meta\.pace_profile/);
});
