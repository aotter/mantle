#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

if (process.argv[2] === "--channels") {
  console.log(releaseChannels(process.argv[3]).join(" "));
  process.exit(0);
}

if (process.argv[2] === "--self-test") {
  assert.deepEqual(releaseChannels("0.0.11-alpha.63"), ["alpha"]);
  assert.deepEqual(releaseChannels("0.1.0-alpha.17"), ["alpha"]);
  assert.deepEqual(releaseChannels("0.1.2-alpha.1"), ["alpha"]);
  assert.deepEqual(releaseChannels("0.1.2-beta.1"), ["beta"]);
  assert.deepEqual(releaseChannels("0.1.2-rc.1"), ["rc"]);
  assert.deepEqual(releaseChannels("0.1.2"), ["latest"]);
  assert.throws(() => releaseChannels("0.1.2-preview.1"), /Unsupported/);
  const ancestor = (left, right) => left === "old" && right === "new";
  assert.equal(decide("same", "same", ancestor), "same");
  assert.equal(decide("new", "old", ancestor), "advance");
  assert.equal(decide("old", "new", ancestor), "preserve");
  assert.throws(() => decide("left", "right", ancestor), /not comparable/);

  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const steps = [...workflow.matchAll(/^      - name: (.+)$/gm)].map(match => match[1]);
  const ordered = [
    "Check Core source",
    "Check native hosts",
    "Record published packages",
    "Pack release tarballs",
    "Verify release credentials",
    "Create immutable Core tag",
    "Publish to npmjs",
    "Verify immutable npm artifacts",
    "Mirror to GitHub Packages",
    "Verify public-registry Core in the reference Worker",
    "Promote npmjs channel tags",
    "Promote GitHub Packages channel tags",
    "Create GitHub release",
  ];
  let previous = -1;
  for (const name of ordered) {
    const index = steps.indexOf(name);
    assert(index > previous, `${name} must occur once in release order`);
    assert.equal(steps.lastIndexOf(name), index);
    previous = index;
  }
  const directories = workflow.match(/PKG_DIRS: >-\n((?: {8}packages\/[^\n]+\n)+)/)?.[1];
  assert.deepEqual(
    directories?.trim().split(/\s+/),
    ["packages/mantle-ui", "packages/mantle", "packages/mantle-admin"],
    "the same three-package set must drive every candidate and promotion loop",
  );
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert(pkg.scripts.check.includes("pnpm check:worker-consumer"));
  assert.match(
    workflow,
    /- name: Check Core source\n        if: steps\.ver\.outputs\.tag_exists != 'true'\n        run: pnpm check\n        env:\n          MANTLE_PG_URL: postgres:\/\/\S+\n/,
  );
  const sourceGate = workflow.slice(
    workflow.indexOf("- name: Check Core source"),
    workflow.indexOf("- name: Check native hosts"),
  );
  assert.match(sourceGate, /^ {10}MANTLE_NEXT_BUN_PG_URL: postgres:\/\/\S+$/m);
  assert.match(sourceGate, /^ {10}MANTLE_NEXT_WORKER_PG_URL: postgres:\/\/\S+$/m);
  // the release gates PostgreSQL and all native hosts as CI does: a PR must not be checked more than the release that ships it
  assert.match(workflow, /services:\n      postgres:\n        image: postgres:/);
  assert.match(
    workflow,
    /- name: Check native hosts\n        if: steps\.ver\.outputs\.tag_exists != 'true'\n        run: pnpm --filter @aotter\/mantle test:native\n        env:\n          MANTLE_PG_URL: postgres:\/\/\S+\n/,
  );
  assert.match(workflow, /CORE_SHA=\$TAG_SHA/);
  assert.doesNotMatch(workflow, /mantle-starters|RELEASE_FANOUT_TOKEN|deploy_landing/);
  assert.match(workflow, /node scripts\/check-worker-consumer\.mjs --registry "\$VERSION"/);
  assert.match(
    workflow,
    /- name: Record published packages\n        id: pkgs\n[\s\S]*if \[ "\$TAG_EXISTS" = true \]; then\n\s+missing=0\n\s+for pkg in \$PKG_NAMES; do\n\s+npm view "\$pkg@\$VERSION" version --registry https:\/\/registry\.npmjs\.org/,
  );
  assert.match(workflow, /- name: Pack release tarballs\n        if: steps\.pkgs\.outputs\.published != 'true'/);
  assert.match(
    workflow,
    /- name: Verify immutable npm artifacts\n        if: needs\.prepare\.outputs\.published != 'true'/,
  );
  assert.match(
    workflow,
    /if \[ "\$PACKAGES_PUBLISHED" = true \]; then\n\s+echo "Tagged recovery: all packages already exist on npmjs at \$VERSION; skipping the public-registry Worker gate\."/,
  );
  assert.match(workflow, /tagged recovery will not pack a replacement from the controller tip/);
  assert.doesNotMatch(workflow, /git checkout "\$CORE_SHA"/);
  // Only the trailing `issues` job (issue bookkeeping after the release exists, needed by nothing) may be non-fatal.
  assert.equal(workflow.match(/continue-on-error:/g)?.length, 1);

  const gate = workflow.indexOf("Verify public-registry Core in the reference Worker");
  const npmPromote = workflow.indexOf("- name: Promote npmjs channel tags");
  const gprPromote = workflow.indexOf("- name: Promote GitHub Packages channel tags");
  const githubRelease = workflow.indexOf("- name: Create GitHub release");
  assert.ok(gate < npmPromote && npmPromote < gprPromote && gprPromote < githubRelease);
  const publishTags = [...workflow.matchAll(/--tag mantle-release/g)];
  assert.equal(publishTags.length, 2);
  assert.ok(publishTags[0].index < gate && publishTags[1].index < gate);
  const promoteOnly = [
    ...workflow.matchAll(
      /for pkg in \$PKG_NAMES; do\n {12}for channel in \$\(node scripts\/release-tag-order\.mjs --channels "\$VERSION"\); do\n {14}promote "\$pkg" "\$channel"\n {12}done\n {10}done/g,
    ),
  ];
  assert.equal(promoteOnly.length, 2);
  assert.ok(promoteOnly[0].index > npmPromote && promoteOnly[0].index < gprPromote);
  assert.ok(promoteOnly[1].index > gprPromote && promoteOnly[1].index < githubRelease);
  const npmStep = workflow.slice(npmPromote, gprPromote);
  const gprStep = workflow.slice(gprPromote, githubRelease);
  assert.match(npmStep, /dist-tag add/);
  assert.match(gprStep, /dist-tag add/);
  assert.doesNotMatch(workflow, /drop_temp_tag|dist-tag rm|npm unpublish/);
  assert.doesNotMatch(workflow, /remove-mantle-release|workflow_call/);

  // npmjs is reached by trusted publishing only: no npm token, and a job that can mint the OIDC identity
  // installs no dependencies and runs no package code
  assert.doesNotMatch(workflow, /NPM_TOKEN|npm whoami --|npm access list/);
  assert.match(workflow, /^permissions: \{\}$/m);
  const jobs = workflow
    .slice(workflow.indexOf("\njobs:\n"))
    .split(/\n(?=  [a-z-]+:\n)/)
    .slice(1);
  const jobNames = jobs.map(job => job.match(/^  ([a-z-]+):/)[1]);
  const jobByName = Object.fromEntries(jobs.map((job, index) => [jobNames[index], job]));
  assert.deepEqual(jobNames, [
    "prepare",
    "pack-checks",
    "publish",
    "mirror",
    "consumer",
    "promote",
    "release",
    "issues",
  ]);
  const needsByName = Object.fromEntries(
    jobs.map((job, index) => [jobNames[index], job.match(/^    needs: \[(.+)\]$/m)?.[1].split(", ") ?? []]),
  );
  assert.deepEqual(
    needsByName,
    {
      prepare: [],
      "pack-checks": [],
      publish: ["prepare", "pack-checks"],
      mirror: ["prepare", "publish"],
      consumer: ["prepare", "publish"],
      promote: ["prepare", "mirror", "consumer"],
      release: ["prepare", "promote"],
      issues: ["prepare", "release"],
    },
    "release DAG preserves pre-publish gates, parallel mirror/consumer verification, and promotion order",
  );
  assert.match(jobByName.issues, /^    continue-on-error: true$/m);
  assert.doesNotMatch(
    jobNames
      .filter(name => name !== "issues")
      .map(name => jobByName[name])
      .join("\n"),
    /continue-on-error:/,
  );
  assert.doesNotMatch(jobByName.issues, /id-token: write|packages: write|contents: write|npm |NODE_AUTH_TOKEN/);
  const oidcJobs = jobs.filter(job => /^      id-token: write/m.test(job));
  assert.deepEqual(
    oidcJobs.map(job => job.match(/^  ([a-z-]+):/)[1]),
    ["publish", "promote"],
  );
  for (const job of oidcJobs) {
    assert.match(job, /^    environment: npm-publish$/m);
    assert.match(job, /npm install --global --ignore-scripts "npm@\$OIDC_NPM_VERSION"/);
    const commands = job
      .split("\n")
      .filter(line => !/^\s*#/.test(line))
      .join("\n");
    assert.doesNotMatch(
      commands,
      /pnpm|\bbun\b|npx|playwright|check-worker-consumer|npm (ci|install(?! --global --ignore-scripts "npm@)|run|test|exec)/,
    );
  }
  assert.match(jobByName.publish, /Create immutable Core tag[\s\S]*npm publish "\$tgz"/);
  assert.match(
    jobByName.promote,
    /npm dist-tag add "\$pkg@\$VERSION" "\$tag" \\\n\s+--registry https:\/\/registry\.npmjs\.org/,
  );
  assert.doesNotMatch(
    jobByName.mirror + jobByName.consumer + jobByName.release,
    /registry\.npmjs\.org\/:_authToken|npm publish "\$tgz"/,
  );
  assert.equal(existsSync(new URL("../.github/workflows/remove-mantle-release-dist-tag.yml", import.meta.url)), false);

  console.log("release self-test passed");
  process.exit(0);
}

const [candidateSha, currentVersion] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(candidateSha ?? "") || !currentVersion) {
  throw new Error("usage: release-tag-order.mjs <candidate-sha> <current-version>");
}
const currentSha = git("rev-parse", `refs/tags/v${currentVersion}^{commit}`);
console.log(decide(candidateSha, currentSha, isAncestor));

function decide(candidate, current, ancestor) {
  if (candidate === current) return "same";
  if (ancestor(current, candidate)) return "advance";
  if (ancestor(candidate, current)) return "preserve";
  throw new Error(`release commits ${candidate} and ${current} are not comparable`);
}

function isAncestor(left, right) {
  return spawnSync("git", ["merge-base", "--is-ancestor", left, right]).status === 0;
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function releaseChannels(version) {
  const prerelease = version.match(/-(alpha|beta|rc)(?:\.|$)/)?.[1];
  if (version.includes("-") && !prerelease) throw new Error(`Unsupported prerelease channel: ${version}`);
  const channel = prerelease ?? "latest";
  return [channel];
}
