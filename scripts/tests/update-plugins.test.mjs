import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
    DATA_PATH,
    MODIO_GAME_ID,
    MODIO_HOST,
    README_PATH,
    ReadmeError,
    UpdateStopped,
    lineDiff,
    liveFilesOf,
    liveNamesOnPage,
    parseRows,
    readModStatus,
    renderReadme,
    updatePlugins,
} from "../update-plugins.mjs";

const API_KEY = "test-api-key";
const IDS = { mes: 6402302, farming: 6481301, rsprite: 6486459, fashion: 6486430, skills: 6486413, runic: 6517669 };

const ROWS = parseRows(readFileSync(DATA_PATH, "utf8"));
const MES_ROW = ROWS[0];

const pageOf = (nameId) => `https://mod.io/g/runescape/m/${nameId}`;

const liveMod = ({ id, nameId, file = { id: id * 10, version: "1.0.1" }, platforms = null }) => ({
    id,
    game_id: MODIO_GAME_ID,
    status: 1,
    visible: 1,
    name_id: nameId,
    profile_url: pageOf(nameId),
    modfile: file,
    platforms: platforms ?? ["windows", "mac", "linux"].map((platform) => ({ platform, modfile_live: file.id })),
});

const unacceptedMod = (id) => ({ id, game_id: MODIO_GAME_ID, status: 0, visible: 1, profile_url: pageOf("x"), modfile: null, platforms: [] });

const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const modioError = (status, errorRef, message) => json({ error: { code: status, error_ref: errorRef, message } }, status);

// Answers by mod id, or "file <id>" for a modfile. A request nobody set an
// answer for fails the test.
const fakeModio = (answers) => {
    const requests = [];
    const fetchFunction = async (url, init) => {
        requests.push({ url, init });
        const parsed = new URL(url);
        assert.equal(`${parsed.origin}/v1`, MODIO_HOST);
        assert.equal(parsed.searchParams.get("api_key"), API_KEY);
        const file = /^\/v1\/games\/13295\/mods\/(\d+)\/files\/(\d+)$/.exec(parsed.pathname);
        if (file !== null) {
            const answer = answers[`file ${file[2]}`];
            assert.ok(answer !== undefined, `an answer for file ${file[2]}`);
            return typeof answer === "function" ? answer(init) : json(answer);
        }
        const mod = /^\/v1\/games\/13295\/mods\/(\d+)$/.exec(parsed.pathname);
        assert.ok(mod !== null, `an expected path, not ${parsed.pathname}`);
        const answer = answers[Number(mod[1])];
        assert.ok(answer !== undefined, `an answer for mod ${mod[1]}`);
        return typeof answer === "function" ? answer(init) : json(answer);
    };
    return { fetchFunction, requests };
};

// Menu Entry Swapper live, the rest answering 200 and saying why not.
const firstRunAnswers = () => ({
    [IDS.mes]: liveMod({
        id: IDS.mes,
        nameId: "menu-entry-swapper",
        file: { id: 8399120, version: "1.0.1" },
        platforms: [
            ...["windows", "mac", "linux"].map((platform) => ({ platform, status: 1, modfile_live: 8399120 })),
            { platform: "source", status: 1, modfile_live: 8268258 },
        ],
    }),
    [IDS.farming]: unacceptedMod(IDS.farming),
    [IDS.runic]: unacceptedMod(IDS.runic),
    [IDS.fashion]: unacceptedMod(IDS.fashion),
    [IDS.skills]: { ...unacceptedMod(IDS.skills), status: 1, visible: 0 },
    [IDS.rsprite]: { ...liveMod({ id: IDS.rsprite, nameId: "rsprite" }), modfile: null, platforms: [] },
});

const TODAY = `# Sereselene

Hi, I'm Sereselene. This is where my RS3 plugins and plugin libraries live.

Install guides and docs are on **[sereselene.dev](https://sereselene.dev)**.

## Plugins

| Plugin | What it does | Get it |
| --- | --- | --- |
| Menu Entry Swapper | Reorder, hide and recolour your right click menus, and pick your left click and shift click | Plugin Hub |
| Farming Timer | Tracks your farming patches and Player Owned Farm animals, with teleports for your farm run | Coming soon |
| Runic Attunement Helper | Shows which runecrafting trips and consumables earn you the most | Coming soon |
| Fashionscape | Pick a colour and find every wearable item that matches it | Coming soon |
| Skills Calculator | Plans your route to a target level and tracks your XP as you train | In development |

## For plugin developers

| Library | What it does | Get it |
| --- | --- | --- |
| [rsprite](https://github.com/sereselene/rsprite) | Find and draw game sprites by name in your own plugins | Coming soon to the Plugin Hub |

## Bugs and ideas

| You want to | Go here |
| --- | --- |
| Report a bug or suggest something | [Issues](https://github.com/sereselene/rs3-plugins-feedback/issues/new/choose) |
| Ask a question or talk an idea through | [Discussions](https://github.com/sereselene/rs3-plugins-feedback/discussions) |
| Report something that could put accounts at risk | Email **hi@sereselene.dev** |
`;

const FIRST_RUN = `# Sereselene

Hi, I'm Sereselene. This is where my RS3 plugins and plugin libraries live.

Install guides and docs are on **[sereselene.dev](https://sereselene.dev)**.

## Plugins

<!-- plugins:start -->

| Plugin | What it does | Version | Get it |
| --- | --- | --- | --- |
| Menu Entry Swapper | Reorder, hide and recolour your right click menus, and pick your left click and shift click | 1.0.1 | [Plugin Hub](https://mod.io/g/runescape/m/menu-entry-swapper) |
| Farming Timer | Tracks your farming patches and Player Owned Farm animals, with teleports for your farm run |  | Coming soon |
| Runic Attunement Helper | Shows which runecrafting trips and consumables earn you the most |  | Coming soon |
| Fashionscape | Pick a colour and find every wearable item that matches it |  | Coming soon |
| Skills Calculator | Plans your route to a target level and tracks your XP as you train |  | In development |

<!-- plugins:end -->

## For plugin developers

<!-- libraries:start -->

| Library | What it does | Version | Get it |
| --- | --- | --- | --- |
| [rsprite](https://github.com/sereselene/rsprite) | Find and draw game sprites by name in your own plugins |  | Coming soon to the Plugin Hub |

<!-- libraries:end -->

## Bugs and ideas

| You want to | Go here |
| --- | --- |
| Report a bug or suggest something | [Issues](https://github.com/sereselene/rs3-plugins-feedback/issues/new/choose) |
| Ask a question or talk an idea through | [Discussions](https://github.com/sereselene/rs3-plugins-feedback/discussions) |
| Report something that could put accounts at risk | Email **hi@sereselene.dev** |
`;

// Today's README with only the four markers added, as committed.
const MARKED = TODAY.replace("## Plugins\n\n", "## Plugins\n\n<!-- plugins:start -->\n\n")
    .replace("\n\n## For plugin developers\n\n", "\n\n<!-- plugins:end -->\n\n## For plugin developers\n\n<!-- libraries:start -->\n\n")
    .replace("\n\n## Bugs and ideas", "\n\n<!-- libraries:end -->\n\n## Bugs and ideas");

// Never answers, and only gives up when the request is aborted.
const hangsUntilAborted = (init) =>
    new Promise((_, reject) => {
        const keepAlive = setTimeout(() => {}, 5000);
        init.signal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(init.signal.reason);
        });
    });


const withTempReadme = async (readme, action) => {
    const folder = mkdtempSync(join(tmpdir(), "update-plugins-"));
    try {
        const readmePath = join(folder, "README.md");
        writeFileSync(readmePath, readme);
        return await action(readmePath);
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
};

// Runs the update against a temporary README, recording every write.
const run = async (readme, answers, extra = {}) =>
    withTempReadme(readme, async (readmePath) => {
        const writes = [];
        const options = {
            readmePath,
            apiKey: API_KEY,
            fetchFunction: fakeModio(answers).fetchFunction,
            timeoutMs: 200,
            writeFile: (path, text) => {
                writes.push(text);
                writeFileSync(path, text);
            },
            ...extra,
        };
        let outcome = null;
        let error = null;
        try {
            outcome = await updatePlugins(options);
        } catch (caught) {
            error = caught;
        }
        return { outcome, error, writes, after: readFileSync(readmePath, "utf8") };
    });

const reasonRowOf = (summary, name) => summary.find((line) => line.startsWith(`| ${name} (`));

describe("the data file", () => {
    test("it holds today's rows, in today's order, in their tables", () => {
        assert.deepEqual(
            ROWS.map((row) => [row.table, row.name, row.modId]),
            [
                ["plugins", "Menu Entry Swapper", IDS.mes],
                ["plugins", "Farming Timer", IDS.farming],
                ["plugins", "Runic Attunement Helper", IDS.runic],
                ["plugins", "Fashionscape", IDS.fashion],
                ["plugins", "Skills Calculator", IDS.skills],
                ["libraries", "rsprite", IDS.rsprite],
            ],
        );
        assert.equal(ROWS.find((row) => row.name === "rsprite").link, "https://github.com/sereselene/rsprite");
        assert.ok(!ROWS.some((row) => row.modId === 6486464), "Menu Entry Swapper Extensions isn't listed");
    });

    test("a row missing its text, table or mod id is refused", () => {
        const good = { table: "plugins", name: "A", modId: 1, description: "B", notLive: "Coming soon" };
        assert.equal(parseRows(JSON.stringify([good])).length, 1);
        for (const bad of [{ table: "other" }, { name: "" }, { modId: "1" }, { notLive: undefined }, { link: "http://x" }]) {
            assert.throws(() => parseRows(JSON.stringify([{ ...good, ...bad }])), ReadmeError, JSON.stringify(bad));
        }
        assert.throws(() => parseRows("[]"), ReadmeError);
    });
});

describe("the first run", () => {
    test("today's README, with markers, comes out the same apart from the Version column and the live row", async () => {
        const { outcome, error, writes, after } = await run(MARKED, firstRunAnswers());
        assert.equal(error, null);
        assert.deepEqual([outcome.changed, outcome.written, writes.length], [true, true, 1]);
        assert.equal(after, FIRST_RUN);
    });

    test("the README in this repository has its markers, and a run changes nothing outside them", async () => {
        // Only the text outside the markers is compared, so this still
        // passes once the daily run has rewritten the tables.
        const outside = (text) =>
            text
                .replace(/\r\n/g, "\n")
                .replace(/(<!-- (plugins|libraries):start -->)[\s\S]*?(<!-- \2:end -->)/g, "$1$3");
        const committed = readFileSync(README_PATH, "utf8");
        const { error, after } = await run(committed, firstRunAnswers());
        assert.equal(error, null);
        assert.equal(outside(after), outside(committed));
        assert.equal(after.includes("\r\n"), committed.includes("\r\n"), "line endings kept");
    });

    test("a second run with nothing new on mod.io writes nothing", async () => {
        const { outcome, writes } = await run(FIRST_RUN, firstRunAnswers());
        assert.deepEqual([outcome.changed, writes.length], [false, 0]);
        assert.equal(outcome.summary.at(-1), "profile/README.md is already up to date.");
    });
});

describe("why each mod is live or not", () => {
    const statusOf = (answer, extra = {}) =>
        readModStatus({ row: MES_ROW, apiKey: API_KEY, fetchFunction: fakeModio({ [IDS.mes]: answer, ...extra }).fetchFunction, timeoutMs: 200 });

    test("live means accepted, public and with a live file, and says which file", async () => {
        const status = await statusOf(liveMod({ id: IDS.mes, nameId: "menu-entry-swapper", file: { id: 9, version: "1.1.0" } }));
        assert.deepEqual([status.state, status.version, status.url], ["live", "1.1.0", pageOf("menu-entry-swapper")]);
        assert.equal(status.rule, "accepted and public, with the live file from windows 9, mac 9, linux 9");
        assert.deepEqual(status.details, {
            httpStatus: 200,
            errorRef: null,
            status: 1,
            visible: 1,
            platforms: ["windows", "mac", "linux"].map((platform) => ({ platform, status: null, modfile_live: 9 })),
            modfile: { id: 9, version: "1.1.0" },
        });
    });

    test("not live only comes from a 200 that says so, with the rule that decided it", async () => {
        const cases = [
            [unacceptedMod(IDS.mes), "status is 0, and only 1 (accepted) can be live"],
            [{ ...liveMod({ id: IDS.mes, nameId: "m" }), visible: 0 }, "visible is 0, and only 1 (public) can be live"],
            [
                { ...liveMod({ id: IDS.mes, nameId: "m" }), modfile: null, platforms: [{ platform: "source", modfile_live: 7 }] },
                "accepted and public, but no live file on windows, mac or linux, and no modfile",
            ],
        ];
        for (const [answer, rule] of cases) {
            const status = await statusOf(answer);
            assert.deepEqual([status.state, status.rule, status.details.httpStatus], ["not live", rule, 200]);
        }
    });

    test("a 403 or 404 fails, whatever its error_ref, and never counts as not live", async () => {
        for (const [code, ref] of [[404, 15022], [403, 15011], [403, 15024], [404, 15023], [404, 14001], [403, null]]) {
            const answer = () => (ref === null ? new Response("", { status: code }) : modioError(code, ref, "No."));
            const status = await statusOf(answer);
            assert.equal(status.state, "failed", `${code} ${ref}`);
            assert.equal(status.details.httpStatus, code);
            assert.equal(status.details.errorRef, ref);
            assert.equal(status.rule, ref === null ? `mod.io answered ${code}` : `mod.io answered ${code}, error_ref ${ref}: No.`);
        }
    });

    test("the version comes from the file live on Windows, Mac and Linux, never source", async () => {
        const mod = liveMod({
            id: IDS.mes,
            nameId: "menu-entry-swapper",
            file: { id: 20, version: "1.2.0" },
            platforms: [
                ...["windows", "mac", "linux"].map((platform) => ({ platform, modfile_live: 10 })),
                { platform: "source", modfile_live: 30 },
            ],
        });
        assert.deepEqual(liveFilesOf(mod).ids, [10]);
        const status = await statusOf(mod, { "file 10": { id: 10, version: "1.1.0" } });
        assert.equal(status.version, "1.1.0", "the uploaded but unapproved 1.2.0 isn't shown");
    });

    test("with no Windows, Mac or Linux entry it falls back to the mod's modfile, and says so", async () => {
        const mod = liveMod({ id: IDS.mes, nameId: "m", file: { id: 40, version: "1.0.4" }, platforms: [{ platform: "source", modfile_live: 7 }] });
        const status = await statusOf(mod);
        assert.deepEqual([status.state, status.version], ["live", "1.0.4"]);
        assert.match(status.rule, /the modfile 40, as no windows, mac or linux entry has a live file/);
    });

    test("when the three platforms differ, the oldest version shows, since every player has it", async () => {
        const mod = liveMod({
            id: IDS.mes,
            nameId: "m",
            file: { id: 11, version: "1.10.0" },
            platforms: [
                { platform: "windows", modfile_live: 11 },
                { platform: "mac", modfile_live: 12 },
                { platform: "linux", modfile_live: 11 },
            ],
        });
        assert.equal((await statusOf(mod, { "file 12": { id: 12, version: "1.9.0" } })).version, "1.9.0");
    });

    test("a live file that can't be read, or no profile_url, fails", async () => {
        const mod = liveMod({ id: IDS.mes, nameId: "m", file: { id: 11, version: "1.0.0" }, platforms: [{ platform: "windows", modfile_live: 12 }] });
        const unreadable = await statusOf(mod, { "file 12": () => modioError(404, 15010, "Gone.") });
        assert.deepEqual([unreadable.state, unreadable.rule], ["failed", "the live file 12 couldn't be read: mod.io answered 404, error_ref 15010: Gone."]);
        const noPage = await statusOf({ ...liveMod({ id: IDS.mes, nameId: "m" }), profile_url: undefined });
        assert.deepEqual([noPage.state, noPage.rule], ["failed", "accepted, public and with a live file, but mod.io's answer has no profile_url to link"]);
    });

    test("a live row on the libraries table keeps its GitHub link on the name", () => {
        const statuses = new Map(ROWS.map((row) => [row.modId, { state: "not live" }]));
        statuses.set(IDS.rsprite, { state: "live", version: "0.3.0", url: pageOf("rsprite") });
        const out = renderReadme({ readme: FIRST_RUN, rows: ROWS, statuses });
        assert.ok(
            out.includes(
                "| [rsprite](https://github.com/sereselene/rsprite) | Find and draw game sprites by name in your own plugins | 0.3.0 | [Plugin Hub](https://mod.io/g/runescape/m/rsprite) |",
            ),
        );
    });
});

describe("the reasons in the run summary", () => {
    test("every mod gets its HTTP status, error_ref, status, visible, platforms, modfile and the rule that decided it", async () => {
        const { outcome } = await run(MARKED, firstRunAnswers());
        const table = outcome.summary.filter((line) => line.startsWith("| "));
        assert.equal(table[0], "| Mod | HTTP | error_ref | status | visible | platforms | modfile | Decision |");
        for (const row of ROWS) {
            assert.ok(reasonRowOf(outcome.summary, row.name), `a reason for ${row.name}`);
        }
        assert.equal(
            reasonRowOf(outcome.summary, "Menu Entry Swapper"),
            "| Menu Entry Swapper (6402302) | 200 | none | 1 | 1 | windows: status 1, modfile_live 8399120; mac: status 1, modfile_live 8399120; " +
                "linux: status 1, modfile_live 8399120; source: status 1, modfile_live 8268258 | 8399120, version 1.0.1 | " +
                "**live**: accepted and public, with the live file from windows 8399120, mac 8399120, linux 8399120 |",
        );
        assert.equal(
            reasonRowOf(outcome.summary, "Farming Timer"),
            "| Farming Timer (6481301) | 200 | none | 0 | 1 | none | none | **not live**: status is 0, and only 1 (accepted) can be live |",
        );
        assert.match(reasonRowOf(outcome.summary, "Skills Calculator"), /\| 1 \| 0 \|.*\*\*not live\*\*: visible is 0/);
        assert.match(reasonRowOf(outcome.summary, "rsprite"), /\*\*not live\*\*: accepted and public, but no live file/);
    });

    test("a failed read still explains every mod, the failed one included", async () => {
        const { error } = await run(MARKED, { ...firstRunAnswers(), [IDS.skills]: () => modioError(403, 15024, "No permission.") });
        assert.ok(error instanceof UpdateStopped);
        for (const row of ROWS) {
            assert.ok(reasonRowOf(error.summary, row.name), `a reason for ${row.name}`);
        }
        assert.match(reasonRowOf(error.summary, "Skills Calculator"), /\| 403 \| 15024 \| none \| none \| none \| none \| \*\*failed\*\*: mod\.io answered 403, error_ref 15024: No permission\. \|$/);
    });

    test("the key, and the address with the key, never appear", async () => {
        const echo = () => modioError(401, 11000, `Invalid api key ${API_KEY} for ${MODIO_HOST}/games/13295/mods/1?api_key=${API_KEY}`);
        const { error } = await run(MARKED, { ...firstRunAnswers(), [IDS.farming]: echo });
        const everything = `${error.message}\n${error.summary.join("\n")}`;
        assert.doesNotMatch(everything, new RegExp(API_KEY));
        assert.match(everything, /api_key=\*\*\*/);
        const { outcome } = await run(MARKED, firstRunAnswers());
        assert.doesNotMatch(outcome.summary.join("\n"), /api_key|test-api-key/);
    });

    test("hiding the key never mangles ordinary words, even with a very short key", async () => {
        const answers = firstRunAnswers();
        const fetchFunction = async (url) => {
            const id = Number(/\/mods\/(\d+)$/.exec(new URL(url).pathname)[1]);
            return json(answers[id]);
        };
        const { outcome } = await run(MARKED, answers, { apiKey: "k", fetchFunction, dryRun: true });
        const summary = outcome.summary.join("\n");
        assert.match(summary, /\| Skills Calculator \(6486413\) \|/);
        assert.match(summary, /pick your left click and shift click/);
    });
});

describe("never taking a live plugin off the page", () => {
    const mesNotLive = (answer) => ({ ...firstRunAnswers(), [IDS.mes]: answer });

    test("which rows the page shows as live: a Plugin Hub link, or the hand written Plugin Hub", () => {
        assert.deepEqual([...liveNamesOnPage(MARKED)], ["Menu Entry Swapper"]);
        assert.deepEqual([...liveNamesOnPage(FIRST_RUN)], ["Menu Entry Swapper"]);
        const rspriteLive = FIRST_RUN.replace("|  | Coming soon to the Plugin Hub |", "| 0.3.0 | [Plugin Hub](https://mod.io/g/runescape/m/rsprite) |");
        assert.deepEqual([...liveNamesOnPage(rspriteLive)], ["Menu Entry Swapper", "rsprite"]);
        assert.deepEqual([...liveNamesOnPage(MARKED.replace("| Plugin Hub |", "| Coming soon |"))], []);
    });

    test("Menu Entry Swapper live on the page and a read that says not live fails, names it and the reason, and writes nothing", async () => {
        for (const readme of [MARKED, FIRST_RUN, FIRST_RUN.replace(/\n/g, "\r\n")]) {
            for (const [answer, reason] of [
                [unacceptedMod(IDS.mes), "status is 0, and only 1 (accepted) can be live"],
                [{ ...liveMod({ id: IDS.mes, nameId: "m" }), visible: 0 }, "visible is 0, and only 1 (public) can be live"],
            ]) {
                const { error, writes, after } = await run(readme, mesNotLive(answer));
                assert.ok(error instanceof UpdateStopped);
                assert.equal(
                    error.message,
                    `Menu Entry Swapper is on the Plugin Hub on the page, but this read says not live: ${reason}. ` +
                        "Taking a plugin off the page is a hand edit only.",
                );
                assert.deepEqual([writes.length, after], [0, readme]);
                assert.ok(error.summary.includes("**Stopped.** profile/README.md was left as it was:"));
            }
        }
    });

    test("once it's been taken off by hand, the same read goes through", async () => {
        const byHand = MARKED.replace("| Plugin Hub |", "| Coming soon |");
        const { error, outcome } = await run(byHand, mesNotLive(unacceptedMod(IDS.mes)));
        assert.equal(error, null);
        assert.equal(outcome.written, true);
    });
});

describe("a dry run", () => {
    test("writes nothing, and shows the README it would write as a diff", async () => {
        const { outcome, writes, after } = await run(MARKED, firstRunAnswers(), { dryRun: true });
        assert.deepEqual([outcome.changed, outcome.written, writes.length, after], [true, false, 0, MARKED]);
        const summary = outcome.summary.join("\n");
        assert.ok(outcome.summary[0].endsWith("dry run"));
        assert.match(summary, /The README it would write, as a diff:\n\n```diff\n/);
        assert.match(summary, /^- \| Plugin \| What it does \| Get it \|$/m);
        assert.match(summary, /^\+ \| Plugin \| What it does \| Version \| Get it \|$/m);
        assert.match(summary, /^\+ \| Menu Entry Swapper \| .* \| 1\.0\.1 \| \[Plugin Hub\]\(https:\/\/mod\.io\/g\/runescape\/m\/menu-entry-swapper\) \|$/m);
        assert.equal(outcome.summary.at(-1), "This was a dry run, so profile/README.md wasn't changed.");
        for (const row of ROWS) {
            assert.ok(reasonRowOf(outcome.summary, row.name), `a reason for ${row.name}`);
        }
    });

    test("with nothing to change it says so", async () => {
        const { outcome, writes } = await run(FIRST_RUN, firstRunAnswers(), { dryRun: true });
        assert.equal(writes.length, 0);
        assert.ok(outcome.summary.includes("The README would stay as it is."));
    });

    test("a downgrade still fails it, with the diff it refused, and writes nothing", async () => {
        const { error, writes, after } = await run(FIRST_RUN, { ...firstRunAnswers(), [IDS.mes]: unacceptedMod(IDS.mes) }, { dryRun: true });
        assert.ok(error instanceof UpdateStopped);
        assert.match(error.summary.join("\n"), /^- \| Menu Entry Swapper .*\[Plugin Hub\]/m);
        assert.deepEqual([writes.length, after], [0, FIRST_RUN]);
    });
});

describe("when mod.io fails", () => {
    const failures = {
        "a server error": () => new Response("", { status: 503 }),
        "a refused key": () => modioError(401, 11000, "Invalid api key."),
        "a rate limit": () => new Response("", { status: 429, headers: { "retry-after": "60" } }),
        "a 403 about the mod": () => modioError(403, 15024, "You do not have the required permissions to access this resource."),
        "a 404 about the mod": () => modioError(404, 15022, "The requested mod could not be found."),
        "a 404 about the game": () => modioError(404, 14001, "The requested game could not be found."),
        "a network failure": () => Promise.reject(new TypeError("fetch failed")),
        "a timeout": hangsUntilAborted,
        "an answer that isn't JSON": () => new Response("<html>maintenance</html>", { status: 200 }),
        "an answer with no status": () => json({ id: IDS.skills }),
    };

    for (const [name, answer] of Object.entries(failures)) {
        test(`${name} for any one mod fails the run and leaves the README as it was`, async () => {
            const readme = FIRST_RUN.replace(/\n/g, "\r\n");
            const { error, writes, after } = await run(readme, { ...firstRunAnswers(), [IDS.skills]: answer });
            assert.ok(error instanceof UpdateStopped, String(error));
            assert.match(error.message, /^Skills Calculator: /);
            assert.deepEqual([writes.length, after], [0, readme]);
        });
    }

    test("no API key fails before mod.io is asked", async () => {
        const fake = fakeModio(firstRunAnswers());
        const { error, writes } = await run(FIRST_RUN, firstRunAnswers(), { apiKey: "", fetchFunction: fake.fetchFunction });
        assert.ok(error instanceof UpdateStopped);
        assert.match(error.message, /MODIO_API_KEY isn't set/);
        assert.deepEqual([fake.requests.length, writes.length], [0, 0]);
    });
});

describe("text outside the markers", () => {
    const statuses = new Map(ROWS.map((row) => [row.modId, { state: "not live" }]));

    test("is never changed, and the README's line endings are kept", () => {
        const readme = "Intro | with a pipe\r\n<!-- plugins:start -->\r\nold\r\n<!-- plugins:end -->\r\nMiddle\r\n<!-- libraries:start --><!-- libraries:end -->\r\nEnd\r\n";
        const out = renderReadme({ readme, rows: ROWS, statuses });
        assert.ok(out.startsWith("Intro | with a pipe\r\n<!-- plugins:start -->\r\n\r\n| Plugin |"));
        assert.ok(out.includes("<!-- plugins:end -->\r\nMiddle\r\n<!-- libraries:start -->"));
        assert.ok(out.endsWith("<!-- libraries:end -->\r\nEnd\r\n"));
        assert.doesNotMatch(out.replace(/\r\n/g, ""), /\n/);
        assert.doesNotMatch(out, /old/);
    });

    test("a missing, doubled or backwards marker is refused", () => {
        const both = "<!-- libraries:start --><!-- libraries:end -->";
        for (const readme of [
            both,
            `<!-- plugins:start --><!-- plugins:start --><!-- plugins:end -->${both}`,
            `<!-- plugins:end --><!-- plugins:start -->${both}`,
        ]) {
            assert.throws(() => renderReadme({ readme, rows: ROWS, statuses }), ReadmeError, readme);
            assert.throws(() => liveNamesOnPage(readme), ReadmeError, readme);
        }
    });
});

describe("the diff", () => {
    test("shows changed lines with two lines either side, and ... between separate changes", () => {
        const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
        const after = ["a", "B", "c", "d", "e", "f", "g", "h", "i", "J"].join("\n");
        assert.deepEqual(lineDiff(before, after), ["  a", "- b", "+ B", "  c", "  d", "...", "  h", "  i", "- j", "+ J"]);
        assert.deepEqual(lineDiff("same\r\n", "same\n"), []);
    });
});
