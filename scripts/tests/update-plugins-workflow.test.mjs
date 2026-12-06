import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = readFileSync(join(root, ".github", "workflows", "update-plugins.yml"), "utf8").replace(/\r\n/g, "\n");

const stepNamed = (name) => {
    const start = workflow.indexOf(`            - name: ${name}\n`);
    assert.notEqual(start, -1, `a step named ${name}`);
    const next = workflow.indexOf("\n            - name: ", start + 1);
    return workflow.slice(start, next === -1 ? undefined : next);
};

describe("the update plugins workflow", () => {
    test("it runs daily at 05:23 UTC and by hand, where it's a dry run unless you untick it", () => {
        assert.match(workflow, /^on:\n {4}schedule:\n {8}- cron: "23 5 \* \* \*"\n {4}workflow_dispatch:\n/m);
        assert.match(
            workflow,
            /^ {4}workflow_dispatch:\n {8}inputs:\n {12}dry_run:\n {16}description: [^\n]+\n {16}required: true\n {16}type: boolean\n {16}default: true\n/m,
        );
    });

    test("only a hand run can be a dry run, and a dry run never commits", () => {
        const script = stepNamed("Read mod.io and rewrite the tables");
        assert.match(script, /DRY_RUN: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.dry_run \}\}/);
        assert.match(script, /if \[ "\$DRY_RUN" = "true" \]; then\n {20}node scripts\/update-plugins\.mjs --dry-run\n {18}else\n {20}node scripts\/update-plugins\.mjs\n {18}fi/);
        assert.match(stepNamed("Commit the README if it changed"), /^ {14}if: github\.event_name != 'workflow_dispatch' \|\| !inputs\.dry_run$/m);
    });

    test("it may only write the repository's contents", () => {
        assert.match(workflow, /^permissions:\n {4}contents: write\n\n/m);
        assert.equal(workflow.match(/^\s+[a-z-]+: (read|write)$/gm).length, 1);
    });

    test("the two read tokens and the repository name reach the script step and nothing else, and are the only secrets", () => {
        const script = readFileSync(join(root, "scripts", "update-plugins.mjs"), "utf8");
        for (const name of ["MODIO_ACCESS_TOKEN", "RS3_PLUGINS_READ_TOKEN"]) {
            assert.equal(workflow.match(new RegExp(name, "g")).length, 2, name);
            assert.match(stepNamed("Read mod.io and rewrite the tables"), new RegExp(`^ {18}${name}: \\$\\{\\{ secrets\\.${name} \\}\\}$`, "m"));
        }
        assert.match(
            stepNamed("Read mod.io and rewrite the tables"),
            / {18}MODIO_ACCESS_TOKEN: [^\n]+\n {18}RS3_PLUGINS_READ_TOKEN: [^\n]+\n/,
            "next to each other",
        );
        const secrets = [...workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((each) => each[1]);
        assert.deepEqual([...new Set(secrets)].sort(), ["MODIO_ACCESS_TOKEN", "RS3_PLUGINS_READ_TOKEN", "RS3_PLUGINS_REPO"]);
        const read = [...script.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((each) => each[1]);
        assert.deepEqual([...new Set(read)].sort(), ["GITHUB_STEP_SUMMARY", "MODIO_ACCESS_TOKEN", "RS3_PLUGINS_READ_TOKEN", "RS3_PLUGINS_REPO"]);
        for (const text of [workflow, script]) {
            assert.doesNotMatch(text, /api_key/);
        }
    });

    test("the private repository's name comes from the RS3_PLUGINS_REPO secret, on the script step only, and the workflow has no variables", () => {
        assert.equal(workflow.match(/RS3_PLUGINS_REPO/g).length, 2);
        assert.match(
            stepNamed("Read mod.io and rewrite the tables"),
            / {18}RS3_PLUGINS_READ_TOKEN: [^\n]+\n {18}RS3_PLUGINS_REPO: \$\{\{ secrets\.RS3_PLUGINS_REPO \}\}\n/,
        );
        assert.doesNotMatch(workflow, /\bvars\./);
    });

    test("it uses the Node 24 versions of the actions, and Node 24", () => {
        assert.match(workflow, /uses: actions\/checkout@v7\n/);
        assert.match(workflow, /uses: actions\/setup-node@v7\n {14}with:\n {18}node-version: 24\n/);
    });

    test("it commits as github-actions, and only when the README changed", () => {
        const commit = stepNamed("Commit the README if it changed");
        assert.match(commit, /if git diff --quiet -- profile\/README\.md; then\n[^\n]*\n {20}exit 0\n {18}fi/);
        assert.match(commit, /git config user\.name "github-actions\[bot\]"/);
        assert.match(commit, /git commit -m "chore\(profile\): update plugin versions"/);
        assert.match(commit, /git add profile\/README\.md\n/);
    });

    test("the tests run before mod.io is read, and a failed read stops the run before the commit", () => {
        const order = ["Run the tests", "Read mod.io and rewrite the tables", "Commit the README if it changed"].map((name) =>
            workflow.indexOf(`- name: ${name}`),
        );
        assert.deepEqual(order, [...order].sort((a, b) => a - b));
        assert.doesNotMatch(workflow, /continue-on-error|if: always\(\)/);
    });
});
