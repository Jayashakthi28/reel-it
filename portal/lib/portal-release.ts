// Server-side release readiness for the reel detail contract.
//
// The publish CLI remains the enforcing gate. This read-only projection uses
// the same config and credential readers so the UI can explain a refusal before
// starting a run. Secret values never enter the returned object.
import { loadPublishConfig, normalizePublishConfig } from "../../engine/publish/config.ts";
import { readSecret } from "../../engine/publish/env.ts";
import { missingRequired, resolveReelInputs } from "../../engine/publish/reel.ts";
import { youtubeCredentials } from "../../engine/publish/youtube.ts";
import { resolveRoots } from "../../engine/pipeline/paths.ts";
import type {
  PortalRoots,
  ReleaseState,
  ReleaseTarget,
  ReleaseTargetOrAll,
} from "./portal-types.ts";

const TARGETS: readonly ReleaseTarget[] = ["instagram", "youtube"];
const TARGET_LABELS: Record<ReleaseTarget, string> = {
  instagram: "Instagram",
  youtube: "YouTube",
};
const INSTAGRAM_CREDENTIAL_KEYS = ["IG_ACCESS_TOKEN", "IG_USER_ID"];

export interface ReleaseFacts {
  approved: boolean;
  pipeline: string | null;
  render: boolean;
  /** When set, the reel's title/caption/cover are checked against publish.require. */
  reelId?: string;
  /** Targets whose publish.json status is "published" with a remote id. */
  published?: Partial<Record<ReleaseTarget, boolean>>;
}

function loadConfig(roots: PortalRoots): { config: ReturnType<typeof normalizePublishConfig>; unreadable: boolean } {
  try {
    return {
      config: loadPublishConfig(resolveRoots({
        pluginRoot: roots.repoRoot,
        projectRoot: roots.projectRoot,
        contentRoot: roots.contentRoot,
      })),
      unreadable: false,
    };
  } catch {
    // Match the engine's safe defaults while making the unreadable config an
    // explicit blocker instead of turning the detail endpoint into a 500.
    return { config: normalizePublishConfig(), unreadable: true };
  }
}

/** Required items (title, caption, cover) the reel lacks, per publish.require. */
export function readMissingRequired(roots: PortalRoots, reelId: string): string[] {
  const { config } = loadConfig(roots);
  try {
    return missingRequired(resolveReelInputs(roots.contentRoot, reelId), config.require);
  } catch {
    return [];
  }
}

function emptyAllowed(): Record<ReleaseTargetOrAll, boolean> {
  return { instagram: false, youtube: false, all: false };
}

/** Compute only presence booleans, key names and human-readable blockers. */
export function readReleaseState(roots: PortalRoots, facts: ReleaseFacts): ReleaseState {
  const { config, unreadable: configUnreadable } = loadConfig(roots);
  const published = facts.published ?? {};
  const missingItems = facts.reelId
    ? missingRequired(resolveReelInputs(roots.contentRoot, facts.reelId), config.require)
    : [];

  const missing: Record<ReleaseTarget, string[]> = {
    instagram: INSTAGRAM_CREDENTIAL_KEYS.filter(
      (name) => readSecret(name, roots.projectRoot) === null,
    ),
    youtube: youtubeCredentials(roots.projectRoot).missing,
  };
  const credentials = {
    instagram: missing.instagram.length === 0,
    youtube: missing.youtube.length === 0,
  };

  const shared: string[] = [];
  if (configUnreadable) shared.push("publish config is unreadable");
  if (!facts.approved) shared.push("reel is not approved");
  if (facts.pipeline !== "passed") {
    shared.push(`pipeline overall is ${facts.pipeline ?? "missing"} (must be passed)`);
  }
  if (!facts.render) shared.push("render mp4 is missing");
  if (config.kill_switch) shared.push("publish.kill_switch is on");
  if (missingItems.length > 0) shared.push(`missing required: ${missingItems.join(", ")}`);

  const targetBlockers: Record<ReleaseTarget, string[]> = {
    instagram: [...shared],
    youtube: [...shared],
  };
  for (const target of TARGETS) {
    const label = TARGET_LABELS[target];
    if (!config.enabled.includes(target)) {
      targetBlockers[target].push(`${label} is not in publish.enabled`);
    }
    if (published[target]) {
      targetBlockers[target].push(
        target === "youtube"
          ? `${label} is already published (use Re-upload to replace it)`
          : `${label} is already published`,
      );
    }
    if (missing[target].length > 0) {
      targetBlockers[target].push(
        `${label} credentials are missing: ${missing[target].join(", ")}`,
      );
    }
  }

  const allowed = emptyAllowed();
  for (const target of TARGETS) allowed[target] = targetBlockers[target].length === 0;
  // The UI's combined action means both targets, so a disabled target blocks
  // it even though the CLI's "all" can also iterate only an enabled subset.
  allowed.all = TARGETS.every(
    (target) => config.enabled.includes(target) && allowed[target],
  );

  const blockers: Record<ReleaseTargetOrAll, string[]> = {
    instagram: targetBlockers.instagram,
    youtube: targetBlockers.youtube,
    all: TARGETS.flatMap((target) =>
      targetBlockers[target].map((reason) => `${TARGET_LABELS[target]}: ${reason}`)),
  };

  // Update edits the live video, so it needs the video, credentials and the
  // required items, but not approval or the render. Replace is a publish that
  // also needs an existing video to replace.
  const updateBlockers: string[] = [];
  if (configUnreadable) updateBlockers.push("publish config is unreadable");
  if (config.kill_switch) updateBlockers.push("publish.kill_switch is on");
  if (!published.youtube) updateBlockers.push("YouTube video is not published yet");
  if (missingItems.length > 0) updateBlockers.push(`missing required: ${missingItems.join(", ")}`);
  if (missing.youtube.length > 0) {
    updateBlockers.push(`YouTube credentials are missing: ${missing.youtube.join(", ")}`);
  }
  const replaceBlockers = targetBlockers.youtube.filter((reason) => !reason.includes("already published"));
  if (!published.youtube) replaceBlockers.push("YouTube video is not published yet");

  return {
    missing: missingItems,
    update: { allowed: updateBlockers.length === 0, blockers: updateBlockers },
    replace: { allowed: replaceBlockers.length === 0, blockers: replaceBlockers },
    approved: facts.approved,
    pipeline: facts.pipeline,
    render: facts.render,
    dryRun: config.dry_run,
    killSwitch: config.kill_switch,
    enabled: [...config.enabled],
    credentials,
    blockers,
    allowed,
  };
}
