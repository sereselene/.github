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
    test("it runs daily at 05:23 UTC and by hand", () => {
        assert.match(workflow, /^on:\n {4}schedule:\n {8}- cron: "23 5 \* \* \*"\n {4}workflow_dispatch:\n/m);
    });

    test("it may only write the repository's contents", () => {
        assert.match(workflow, /^permissions:\n {4}contents: write\n\n/m);
        assert.equal(workflow.match(/^\s+[a-z-]+: (read|write)$/gm).length, 1);
    });

    test("the API key reaches the script step and nothing else", () => {
        assert.equal(workflow.match(/MODIO_API_KEY/g).length, 2);
        assert.match(stepNamed("Read mod.io and rewrite the tables"), /MODIO_API_KEY: \$\{\{ secrets\.MODIO_API_KEY \}\}\n {14}run: node scripts\/update-plugins\.mjs/);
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
