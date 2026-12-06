import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
    DATA_PATH,
    MODIO_GAME_ID,
    MODIO_HOST,
    ModioFailure,
    README_PATH,
    ReadmeError,
    liveFileIdsOf,
    parseRows,
    readModStatus,
    renderReadme,
    updatePlugins,
} from "../update-plugins.mjs";

const API_KEY = "test-api-key";
const IDS = { mes: 6402302, farming: 6481301, rsprite: 6486459, fashion: 6486430, skills: 6486413, runic: 6517669 };

const ROWS = parseRows(readFileSync(DATA_PATH, "utf8"));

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

// Answers by mod id; anything else is a mod with no answer set, which fails loudly.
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
            return typeof answer === "function" ? answer() : json(answer);
        }
        const mod = /^\/v1\/games\/13295\/mods\/(\d+)$/.exec(parsed.pathname);
        assert.ok(mod !== null, `an expected path, not ${parsed.pathname}`);
        const answer = answers[Number(mod[1])];
        assert.ok(answer !== undefined, `an answer for mod ${mod[1]}`);
        return typeof answer === "function" ? answer(init) : json(answer);
    };
    return { fetchFunction, requests };
};

// Menu Entry Swapper live, everything else not yet.
const firstRunAnswers = () => ({
    [IDS.mes]: liveMod({ id: IDS.mes, nameId: "menu-entry-swapper", file: { id: 8399120, version: "1.0.1" } }),
    [IDS.farming]: unacceptedMod(IDS.farming),
    [IDS.runic]: () => modioError(404, 15022, "The requested mod could not be found."),
    [IDS.fashion]: unacceptedMod(IDS.fashion),
    [IDS.skills]: { ...unacceptedMod(IDS.skills), status: 1, visible: 0 },
    [IDS.rsprite]: () => modioError(403, 15024, "You do not have the required permissions to access this resource."),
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

const run = (readmePath, answers, extra = {}) =>
    updatePlugins({ readmePath, apiKey: API_KEY, fetchFunction: fakeModio(answers).fetchFunction, timeoutMs: 200, ...extra });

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
        await withTempReadme(MARKED, async (readmePath) => {
            const outcome = await run(readmePath, firstRunAnswers());
            assert.equal(outcome.changed, true);
            assert.equal(readFileSync(readmePath, "utf8"), FIRST_RUN);
        });
    });

    test("the README in this repository has its markers, and a run changes nothing outside them", async () => {
        // Only the text outside the markers is compared, so this still
        // passes once the daily run has rewritten the tables.
        const outside = (text) =>
            text
                .replace(/\r\n/g, "\n")
                .replace(/(<!-- (plugins|libraries):start -->)[\s\S]*?(<!-- \2:end -->)/g, "$1$3");
        const committed = readFileSync(README_PATH, "utf8");
        await withTempReadme(committed, async (readmePath) => {
            await run(readmePath, firstRunAnswers());
            const after = readFileSync(readmePath, "utf8");
            assert.equal(outside(after), outside(committed));
            assert.equal(after.includes("\r\n"), committed.includes("\r\n"), "line endings kept");
        });
    });

    test("a second run with nothing new on mod.io writes nothing", async () => {
        await withTempReadme(FIRST_RUN, async (readmePath) => {
            const writes = [];
            const outcome = await run(readmePath, firstRunAnswers(), { writeFile: (...args) => writes.push(args) });
            assert.deepEqual([outcome.changed, writes.length], [false, 0]);
            assert.equal(outcome.summary.at(-1), "profile/README.md is already up to date.");
        });
    });
});

describe("live and not live rows", () => {
    const statusOf = (mod) =>
        readModStatus({ row: ROWS[0], apiKey: API_KEY, fetchFunction: fakeModio({ [IDS.mes]: mod, ...mod.files }).fetchFunction });

    test("live means accepted, public and with a live file, and shows its version and Plugin Hub page", async () => {
        assert.deepEqual(await statusOf(liveMod({ id: IDS.mes, nameId: "menu-entry-swapper", file: { id: 9, version: "1.1.0" } })), {
            live: true,
            version: "1.1.0",
            url: pageOf("menu-entry-swapper"),
        });
    });

    test("an unaccepted mod, a hidden one, or one with no live file isn't live", async () => {
        assert.deepEqual(await statusOf(unacceptedMod(IDS.mes)), { live: false });
        assert.deepEqual(await statusOf({ ...liveMod({ id: IDS.mes, nameId: "m" }), visible: 0 }), { live: false });
        assert.deepEqual(await statusOf({ ...liveMod({ id: IDS.mes, nameId: "m" }), modfile: null, platforms: [] }), { live: false });
        for (const [status, ref] of [[404, 15022], [403, 15011], [403, 15024], [404, 15023]]) {
            assert.deepEqual(await statusOf(() => modioError(status, ref, "Not for you.")), { live: false }, `${status} ${ref}`);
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
        assert.deepEqual(liveFileIdsOf(mod), [10]);
        const fake = fakeModio({ [IDS.mes]: mod, "file 10": { id: 10, version: "1.1.0" } });
        const status = await readModStatus({ row: ROWS[0], apiKey: API_KEY, fetchFunction: fake.fetchFunction });
        assert.equal(status.version, "1.1.0", "the uploaded but unapproved 1.2.0 isn't shown");
        assert.equal(fake.requests.length, 2);
    });

    test("with no Windows, Mac or Linux entry it falls back to the mod's modfile", async () => {
        const mod = liveMod({ id: IDS.mes, nameId: "m", file: { id: 40, version: "1.0.4" }, platforms: [{ platform: "source", modfile_live: 7 }] });
        assert.deepEqual(liveFileIdsOf(mod), [40]);
        assert.equal((await statusOf(mod)).version, "1.0.4");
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
        const fake = fakeModio({ [IDS.mes]: mod, "file 12": { id: 12, version: "1.9.0" } });
        assert.equal((await readModStatus({ row: ROWS[0], apiKey: API_KEY, fetchFunction: fake.fetchFunction })).version, "1.9.0");
    });

    test("a live row on the libraries table keeps its GitHub link on the name", () => {
        const statuses = new Map(ROWS.map((row) => [row.modId, { live: false }]));
        statuses.set(IDS.rsprite, { live: true, version: "0.3.0", url: pageOf("rsprite") });
        const out = renderReadme({ readme: FIRST_RUN, rows: ROWS, statuses });
        assert.ok(
            out.includes(
                "| [rsprite](https://github.com/sereselene/rsprite) | Find and draw game sprites by name in your own plugins | 0.3.0 | [Plugin Hub](https://mod.io/g/runescape/m/rsprite) |",
            ),
        );
    });
});

describe("when mod.io fails", () => {
    const failures = {
        "a server error": () => new Response("", { status: 503 }),
        "a refused key": () => modioError(401, 11000, "Invalid api key."),
        "a rate limit": () => new Response("", { status: 429, headers: { "retry-after": "60" } }),
        "a 404 that isn't about the mod": () => modioError(404, 14001, "The requested game could not be found."),
        "a network failure": () => Promise.reject(new TypeError("fetch failed")),
        "a timeout": hangsUntilAborted,
        "an answer that isn't JSON": () => new Response("<html>maintenance</html>", { status: 200 }),
        "an answer with no status": () => json({ id: IDS.skills }),
    };

    for (const [name, answer] of Object.entries(failures)) {
        test(`${name} for any one mod fails the run and leaves the README as it was`, async () => {
            await withTempReadme(FIRST_RUN.replace(/\n/g, "\r\n"), async (readmePath) => {
                const before = readFileSync(readmePath);
                await assert.rejects(run(readmePath, { ...firstRunAnswers(), [IDS.skills]: answer }), (error) => {
                    assert.ok(error instanceof ModioFailure, String(error));
                    assert.match(error.message, /Skills Calculator \(mod 6486413\)/);
                    assert.doesNotMatch(error.message, new RegExp(API_KEY));
                    return true;
                });
                assert.deepEqual(readFileSync(readmePath), before);
            });
        });
    }

    test("no API key fails before mod.io is asked", async () => {
        await withTempReadme(FIRST_RUN, async (readmePath) => {
            const fake = fakeModio(firstRunAnswers());
            await assert.rejects(updatePlugins({ readmePath, apiKey: "", fetchFunction: fake.fetchFunction }), /MODIO_API_KEY isn't set/);
            assert.equal(fake.requests.length, 0);
        });
    });

    test("a live mod with no profile_url fails rather than linking nowhere", async () => {
        const mod = { ...liveMod({ id: IDS.mes, nameId: "m" }), profile_url: undefined };
        await assert.rejects(
            readModStatus({ row: ROWS[0], apiKey: API_KEY, fetchFunction: fakeModio({ [IDS.mes]: mod }).fetchFunction }),
            /has no profile_url/,
        );
    });
});

describe("text outside the markers", () => {
    const statuses = new Map(ROWS.map((row) => [row.modId, { live: false }]));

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
        }
    });
});
