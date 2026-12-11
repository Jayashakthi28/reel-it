// Tests: pack-declared contracts (script defaults, needs_asset, prompt sections).
// Pure filesystem fixtures in a temp dir; no launcher, no network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  checkScriptDefaults, packAcceptance, packAlwaysInclude, packInlineCap, packGoldenReels, packScriptDefaults,
  readNeedsAsset,
} from "../contracts.ts";
import { coerceRoots } from "../paths.ts";
import { composePrompt } from "../prompt.ts";

function write(p: string, content: string): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

function packDir(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-contract-"));
  write(join(dir, "pack.yaml"), yaml);
  return dir;
}

test("script_defaults: parsed from pack.yaml, null when incomplete", () => {
  const ok = packDir("name: p\nscript_defaults:\n  format: serial-narrated\n  pace_profile: reel-natural\n");
  assert.deepEqual(packScriptDefaults(ok), { format: "serial-narrated", pace_profile: "reel-natural" });
  const none = packDir("name: p\n");
  assert.equal(packScriptDefaults(none), null);
  const half = packDir("name: p\nscript_defaults:\n  format: serial-narrated\n");
  assert.equal(packScriptDefaults(half), null, "a half-declared default is not a contract");
});

test("checkScriptDefaults: exact match passes, any difference fails with the field named", () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-script-"));
  const script = join(dir, "script.json");
  const defaults = { format: "serial-narrated", pace_profile: "reel-natural" };

  write(script, JSON.stringify({ meta: { format: "serial-narrated", pace_profile: "reel-natural" } }));
  assert.equal(checkScriptDefaults(script, defaults, "p").ok, true);

  write(script, JSON.stringify({ meta: { format: "comic", pace_profile: "reel-natural" } }));
  const wrongFormat = checkScriptDefaults(script, defaults, "p");
  assert.equal(wrongFormat.ok, false);
  assert.match(wrongFormat.message, /meta\.format is "comic" but pack p requires "serial-narrated"/);

  write(script, JSON.stringify({ meta: { format: "serial-narrated" } }));
  const missing = checkScriptDefaults(script, defaults, "p");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /meta\.pace_profile is missing/);

  write(script, "{not json");
  assert.match(checkScriptDefaults(script, defaults, "p").message, /not valid JSON/);
  assert.match(checkScriptDefaults(join(dir, "absent.json"), defaults, "p").message, /is missing/);
  assert.equal(checkScriptDefaults(join(dir, "absent.json"), null, "p").ok, true, "no declared defaults = no contract");
});

test("readNeedsAsset: parses needs_asset[] objects and strings, not a marker string", () => {
  const reel = mkdtempSync(join(tmpdir(), "reel-it-assets-"));
  write(join(reel, "script.json"), JSON.stringify({
    meta: { format: "serial-narrated" },
    scenes: [{ id: "s1" }],
    needs_asset: [{ id: "clay-pot", reason: "not in inventory" }, "wooden-spoon"],
  }));
  const result = readNeedsAsset(reel);
  assert.equal(result.needsAsset, true);
  assert.deepEqual(result.items, ["clay-pot", "wooden-spoon"]);
  assert.deepEqual(result.sources, ["needs_asset[]"]);

  write(join(reel, "script.json"), JSON.stringify({ meta: {}, scenes: [], needs_asset: [] }));
  assert.equal(readNeedsAsset(reel).needsAsset, false);
});

test("readNeedsAsset: a scene-director defect owned by the prop artist also triggers S7", () => {
  const reel = mkdtempSync(join(tmpdir(), "reel-it-assets2-"));
  write(join(reel, "script.json"), JSON.stringify({ meta: {}, scenes: [], needs_asset: [] }));
  write(join(reel, "reviews", "scene-director.json"), JSON.stringify({
    verdict: "PASS",
    defects: [
      { id: "D1", severity: "blocking", owning_stage: "prop-artist", message: "the scale is not drawn anywhere" },
      { id: "D2", severity: "non_blocking", owning_stage: "script-writer", message: "wording" },
    ],
  }));
  const result = readNeedsAsset(reel);
  assert.equal(result.needsAsset, true);
  assert.deepEqual(result.items, ["the scale is not drawn anywhere"]);
  assert.ok(result.sources.includes("scene-director defect owned by prop-artist"));
  assert.ok(!result.items.some((i) => i === "wording"), "defects owned by other stages never trigger the prop artist");
});

test("prompt sections: golden references inline the file and name a missing one", () => {
  const dir = packDir([
    "name: p",
    "golden_reels:",
    "  - id: ref-1",
    "    story: golden/ref-1/story.md",
    "    script: golden/ref-1/missing.json",
    "",
  ].join("\n"));
  write(join(dir, "golden", "ref-1", "story.md"), "# reference story\nwho / wants / problem / turn\n");
  const text = packGoldenReels(dir);
  assert.match(text, /Golden references \(shape, never content\)/);
  assert.match(text, /ref-1/);
  assert.match(text, /reference story/, "the accepted example is inlined, not just named");
  assert.match(text, /missing — do not invent it/);
  assert.equal(packGoldenReels(packDir("name: p\n")), "", "no declaration, no section");
});

test("prompt sections: acceptance is read from a file or inline, and always_include is verbatim", () => {
  const dir = packDir("name: p\nacceptance: acceptance.yaml\nalways_include: [rules.md]\n");
  write(join(dir, "acceptance.yaml"), "words_per_second: [1.85, 2.10]\n");
  write(join(dir, "rules.md"), "# Rules\n\nSay the mechanism once.\n");
  const acceptance = packAcceptance(dir, "p");
  assert.match(acceptance, /Acceptance numbers \(binding, from the pack\)/);
  assert.match(acceptance, /1\.85/);
  const always = packAlwaysInclude(dir, dir);
  assert.match(always, /Always include \(binding pack rules\)/);
  assert.match(always, /Say the mechanism once/);

  const inline = packDir("name: p\nacceptance:\n  turns_per_minute: [12, 15]\n");
  assert.match(packAcceptance(inline, "p"), /turns_per_minute:\n  - 12/);
});

test("always_include: a 20 KB file reaches the prompt complete and an over-limit prompt throws", () => {
  const dir = packDir("name: p\nalways_include: [rules.md]\n");
  const tail = "LAST-BINDING-RULE-MARKER-9f\n";
  // Large enough that the old 8000-character cap cut it in half.
  const body = `# Standing rules\n\n${"A binding rule line that must reach the writer.\n".repeat(420)}`;
  write(join(dir, "rules.md"), body + tail);
  assert.ok(body.length > 20000, "fixture is over 20 KB");

  const always = packAlwaysInclude(dir, dir);
  assert.ok(always.includes(tail), "packAlwaysInclude inlines the file whole, not clipped at 8000 chars");
  assert.ok(!/truncated/.test(always), "no truncation marker on a binding file");
  assert.ok(always.length > 20000, `inlined length ${always.length} carries the whole file`);

  const ctx = {
    roots: coerceRoots({ pluginRoot: dir, projectRoot: dir }), packDir: dir,
    pack: "p", reelId: "r", stageId: "S4", agent: "script-writer", round: 1, model: "m",
    inputs: [], outputs: [], feedback: null,
  };
  const prompt = composePrompt(ctx);
  assert.ok(prompt.includes(tail), "the built stage prompt carries the end of the 20 KB file");
  assert.ok(!/truncated/.test(prompt), "the built prompt has no truncation marker");

  assert.throws(
    () => composePrompt({ ...ctx, maxPromptChars: 5000 }),
    /rules\.md/,
    "an over-limit prompt fails loudly, naming the file",
  );
});

test("inline_cap: pack.yaml caps non-binding includes (acceptance), never always_include", () => {
  const dir = packDir("name: p\nacceptance: acceptance.yaml\ninline_cap: 40\n");
  write(join(dir, "acceptance.yaml"), "words_per_second: [1.8, 2.1]\n".repeat(20));
  assert.equal(packInlineCap(dir), 40);
  assert.match(packAcceptance(dir, "p"), /truncated at 40 characters/, "acceptance is clipped at the pack's cap");
  const plain = packDir("name: p\n");
  assert.equal(packInlineCap(plain), 8000, "no declaration = the engine default");
});
