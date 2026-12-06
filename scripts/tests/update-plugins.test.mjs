import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
    DATA_PATH,
    MODIO_HOST,
    MOST_PAGES,
    MOST_RELEASE_PAGES,
    PAGE_LIMIT,
    README_PATH,
    RELEASES_PER_PAGE,
    ReadmeError,
    UpdateStopped,
    githubCellOf,
    isRepoName,
    lineDiff,
    liveFilesOf,
    liveNamesOnPage,
    nextFor,
    parseRows,
    readReleases,
    readStatuses,
    releaseStateOf,
    renderReadme,
    updatePlugins,
} from "../update-plugins.mjs";

const TOKEN = "test-read-token-0123456789abcdef";
const GITHUB_TOKEN = "github_pat_test_0123456789abcdefghij";
// A made up private repository, as the RS3_PLUGINS_REPO variable would name it.
const RELEASES_REPO = "example-owner/example-plugins";
const RELEASES_URL = "https://api.github.com/repos/example-owner/example-plugins/releases";
const IDS = { mes: 6402302, farming: 6481301, rsprite: 6486459, fashion: 6486430, skills: 6486413, runic: 6517669 };

const ROWS = parseRows(readFileSync(DATA_PATH, "utf8"));
const MES_ROW = ROWS[0];

const pageOf = (nameId) => `https://mod.io/g/runescape/m/${nameId}`;

const liveMod = ({ id, nameId, file = { id: id * 10, version: "1.0.1" }, platforms = null }) => ({
    id,
    game_id: 13295,
    status: 1,
    visible: 1,
    name_id: nameId,
    profile_url: pageOf(nameId),
    modfile: file,
    platforms: platforms ?? ["windows", "mac", "linux"].map((platform) => ({ platform, modfile_live: file.id })),
});

const unacceptedMod = (id) => ({ id, game_id: 13295, status: 0, visible: 1, profile_url: pageOf("x"), modfile: null, platforms: [] });

const json = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const modioError = (status, errorRef, message) => json({ error: { code: status, error_ref: errorRef, message } }, status);

// A fake mod.io for one user. mods is the /me/mods list, or a function giving
// the answer to every /me/mods request; files maps a mod id to its /me/files
// list, or such a function. Lists are cut into pages by _offset and _limit,
// as mod.io does. Anything else fails the test.
const fakeModio = ({ mods, files = {} }, { token = TOKEN } = {}) => {
    const requests = [];
    const page = (list, parsed) => {
        const offset = Number(parsed.searchParams.get("_offset"));
        const limit = Number(parsed.searchParams.get("_limit"));
        const data = list.slice(offset, offset + limit);
        return json({ data, result_count: data.length, result_offset: offset, result_limit: limit, result_total: list.length });
    };
    const fetchFunction = async (url, init) => {
        requests.push({ url, init });
        const parsed = new URL(url);
        assert.equal(`${parsed.origin}/v1`, MODIO_HOST);
        assert.deepEqual(init.headers, { Authorization: `Bearer ${token}`, Accept: "application/json" });
        assert.equal(parsed.searchParams.get("_limit"), String(PAGE_LIMIT));
        assert.ok(!parsed.search.includes("api_key"), "no api_key in the address");
        if (parsed.pathname === "/v1/me/mods") {
            return typeof mods === "function" ? mods(init, parsed) : page(mods, parsed);
        }
        if (parsed.pathname === "/v1/me/files") {
            const answer = files[parsed.searchParams.get("mod_id")];
            assert.ok(answer !== undefined, `an answer for the files of mod ${parsed.searchParams.get("mod_id")}`);
            return typeof answer === "function" ? answer(init, parsed) : page(answer, parsed);
        }
        return assert.fail(`an expected path, not ${parsed.pathname}`);
    };
    return { fetchFunction, requests };
};

// A release on the private repository as GitHub lists it. Its body carries
// text and a link that must never reach the page or the summary.
const statusBody = (state) =>
    `<!-- modio-status:start ${state} -->\n**mod.io: ${state}.** Upload \`x.zip\` on [its page](https://mod.io/g/runescape/m/x), PRIVATE-BODY-TEXT\n` +
    "<!-- modio-status:end -->\n\nRelease notes from the private repository.";

const release = (tag, state, { prerelease = true, draft = false } = {}) => ({
    tag_name: tag,
    name: tag,
    draft,
    prerelease,
    html_url: `https://github.com/${RELEASES_REPO}/releases/tag/${encodeURIComponent(tag)}`,
    body: state === null ? "PRIVATE-BODY-TEXT with no status block." : statusBody(state),
});

// GitHub's release list, cut into pages by per_page and page, or a function
// giving every answer. Anything not to the releases address fails the test.
const fakeGitHub = (releases, { token = GITHUB_TOKEN } = {}) => {
    const requests = [];
    const fetchFunction = async (url, init) => {
        requests.push({ url, init });
        const parsed = new URL(url);
        assert.equal(`${parsed.origin}${parsed.pathname}`, RELEASES_URL);
        assert.equal(init.headers.Authorization, `Bearer ${token}`);
        assert.equal(parsed.searchParams.get("per_page"), String(RELEASES_PER_PAGE));
        if (typeof releases === "function") {
            return releases(init, parsed);
        }
        const page = Number(parsed.searchParams.get("page"));
        return json(releases.slice((page - 1) * RELEASES_PER_PAGE, page * RELEASES_PER_PAGE));
    };
    return { fetchFunction, requests };
};

// mod.io and GitHub together, each request sent to its own fake.
const fakeServices = (answers, { modioToken = TOKEN, githubToken = GITHUB_TOKEN } = {}) => {
    const modio = fakeModio(answers, { token: modioToken });
    const github = fakeGitHub(answers.releases ?? [], { token: githubToken });
    const fetchFunction = (url, init) => (url.startsWith(RELEASES_URL) ? github : modio).fetchFunction(url, init);
    return { fetchFunction, modioRequests: modio.requests, githubRequests: github.requests };
};

// Menu Entry Swapper live, the rest saying why not, and a mod of the same
// user's from another game, which is never shown. On GitHub, one prerelease
// in each state, a full release, a draft, and a plugin with no row.
const firstRunAnswers = () => ({
    mods: [
        liveMod({
            id: IDS.mes,
            nameId: "menu-entry-swapper",
            file: { id: 8399120, version: "1.0.1" },
            platforms: [
                ...["windows", "mac", "linux"].map((platform) => ({ platform, status: 1, modfile_live: 8399120 })),
                { platform: "source", status: 1, modfile_live: 8268258 },
            ],
        }),
        unacceptedMod(IDS.farming),
        unacceptedMod(IDS.runic),
        unacceptedMod(IDS.fashion),
        { ...unacceptedMod(IDS.skills), status: 1, visible: 0 },
        { ...liveMod({ id: IDS.rsprite, nameId: "rsprite" }), modfile: null, platforms: [] },
        { ...liveMod({ id: 9000001, nameId: "elsewhere" }), game_id: 1 },
    ],
    files: {},
    releases: [
        release("menu-entry-swapper/v1.2.0", "in-review", { draft: true }),
        release("menu-entry-swapper/v1.1.0", "awaiting-upload"),
        release("menu-entry-swapper/v1.0.1", "live"),
        release("menu-entry-swapper/v1.0.0", null, { prerelease: false }),
        release("farming-timer/v1.0.0", "in-review"),
        release("runic-attunement-helper/v1.0.0", "rejected"),
        release("fashionscape/v1.0.0", null),
        release("fashionscape/v0.9.0", "replaced"),
        release("skills-calculator/v1.0.0", "blocked"),
        release("rsprite/v0.3.0", "awaiting-upload"),
        release("entity-level-indicator/v0.1.0", "in-review"),
    ],
});

const replacing = (answers, id, mod) => ({ ...answers, mods: answers.mods.map((each) => (each.id === id ? mod : each)) });
const without = (answers, id) => ({ ...answers, mods: answers.mods.filter((each) => each.id !== id) });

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

| Plugin | What it does | Version | Next | Get it |
| --- | --- | --- | --- | --- |
| Menu Entry Swapper | Reorder, hide and recolour your right click menus, and pick your left click and shift click | 1.0.1 | 1.1.0 coming soon | [Plugin Hub](https://mod.io/g/runescape/m/menu-entry-swapper) |
| Farming Timer | Tracks your farming patches and Player Owned Farm animals, with teleports for your farm run |  | 1.0.0 in review | Coming soon |
| Runic Attunement Helper | Shows which runecrafting trips and consumables earn you the most |  |  | Coming soon |
| Fashionscape | Pick a colour and find every wearable item that matches it |  |  | Coming soon |
| Skills Calculator | Plans your route to a target level and tracks your XP as you train |  |  | In development |

<!-- plugins:end -->

## For plugin developers

<!-- libraries:start -->

| Library | What it does | Version | Next | Get it |
| --- | --- | --- | --- | --- |
| [rsprite](https://github.com/sereselene/rsprite) | Find and draw game sprites by name in your own plugins |  |  | Coming soon to the Plugin Hub |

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

// Runs the update against a temporary README, recording every write and
// every request.
const run = async (readme, answers, extra = {}, tokens = {}) =>
    withTempReadme(readme, async (readmePath) => {
        const writes = [];
        const fake = fakeServices(answers, tokens);
        const options = {
            readmePath,
            modioToken: TOKEN,
            githubToken: GITHUB_TOKEN,
            releasesRepo: RELEASES_REPO,
            fetchFunction: fake.fetchFunction,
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
        return {
            outcome,
            error,
            writes,
            requests: fake.modioRequests,
            githubRequests: fake.githubRequests,
            after: readFileSync(readmePath, "utf8"),
        };
    });

const reasonRowOf = (summary, name) => summary.find((line) => line.startsWith(`| ${name} (`));

// mod.io answers that agree with a README's tables: each row whose Get it cell
// is on the Plugin Hub is live, at the version in its Version cell, linked to
// the same page; every other row is not live. Columns are found by heading.
const answersMatching = (readme) => {
    const shown = new Map();
    const cellsOf = (line) =>
        line
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((each) => each.trim());
    const text = readme.replace(/\r\n/g, "\n");
    for (const marker of ["plugins", "libraries"]) {
        const region = text.slice(text.indexOf(`<!-- ${marker}:start -->`), text.indexOf(`<!-- ${marker}:end -->`));
        const [heading, , ...lines] = region.split("\n").filter((line) => line.trim().startsWith("|"));
        const columns = cellsOf(heading);
        const versionAt = columns.indexOf("Version");
        const getItAt = columns.indexOf("Get it");
        for (const line of lines) {
            const cells = cellsOf(line);
            const name = cells[0].replace(/^\[(.*)\]\([^)]*\)$/, "$1");
            const link = /^\[Plugin Hub\]\((https:\/\/[^)\s]+)\)$/.exec(cells[getItAt])?.[1] ?? null;
            if (link !== null || cells[getItAt] === "Plugin Hub") {
                shown.set(name, { version: (versionAt === -1 ? "" : cells[versionAt]) || "1.0.0", link });
            }
        }
    }
    const answers = firstRunAnswers();
    return {
        ...answers,
        releases: [],
        mods: answers.mods.map((mod) => {
            const row = ROWS.find((each) => each.modId === mod.id);
            if (row === undefined) {
                return mod;
            }
            const onPage = shown.get(row.name);
            if (onPage === undefined) {
                return unacceptedMod(mod.id);
            }
            const nameId = onPage.link === null ? row.slug ?? row.name.toLowerCase() : onPage.link.split("/").at(-1);
            const live = liveMod({ id: mod.id, nameId, file: { id: mod.id * 10, version: onPage.version } });
            return onPage.link === null ? live : { ...live, profile_url: onPage.link };
        }),
    };
};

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
        assert.deepEqual(
            ROWS.map((row) => row.slug),
            ["menu-entry-swapper", "farming-timer", "runic-attunement-helper", "fashionscape", "skills-calculator", undefined],
        );
        assert.equal(ROWS.find((row) => row.name === "rsprite").link, "https://github.com/sereselene/rsprite");
        assert.ok(!ROWS.some((row) => row.modId === 6486464), "Menu Entry Swapper Extensions isn't listed");
    });

    test("a row missing its text, table or mod id is refused", () => {
        const good = { table: "plugins", name: "A", modId: 1, description: "B", notLive: "Coming soon" };
        assert.equal(parseRows(JSON.stringify([good])).length, 1);
        for (const bad of [
            { table: "other" },
            { name: "" },
            { modId: "1" },
            { notLive: undefined },
            { link: "http://x" },
            { slug: "Menu Entry" },
            { slug: "menu--entry" },
            { slug: 7 },
        ]) {
            assert.throws(() => parseRows(JSON.stringify([{ ...good, ...bad }])), ReadmeError, JSON.stringify(bad));
        }
        assert.throws(() => parseRows("[]"), ReadmeError);
        const twice = [{ ...good, slug: "a" }, { ...good, modId: 2, slug: "a" }];
        assert.throws(() => parseRows(JSON.stringify(twice)), ReadmeError);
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
        // The fake mod.io is built from the README's own tables, so this
        // holds whatever versions the daily run has written there since.
        const committed = readFileSync(README_PATH, "utf8");
        for (const marker of ["plugins", "libraries"]) {
            assert.equal(committed.split(`<!-- ${marker}:start -->`).length, 2, `one ${marker} start marker`);
            assert.equal(committed.split(`<!-- ${marker}:end -->`).length, 2, `one ${marker} end marker`);
        }
        const outside = (text) =>
            text
                .replace(/\r\n/g, "\n")
                .replace(/(<!-- (plugins|libraries):start -->)[\s\S]*?(<!-- \2:end -->)/g, "$1$3");
        const { error, after } = await run(committed, answersMatching(committed));
        assert.equal(error, null);
        assert.equal(outside(after), outside(committed));
        assert.equal(after.includes("\r\n"), committed.includes("\r\n"), "line endings kept");
    });

    test("the fake mod.io built from a README matches what that README shows", () => {
        const live = (answers) =>
            answers.mods
                .filter((mod) => ROWS.some((row) => row.modId === mod.id))
                .filter((mod) => mod.status === 1 && mod.visible === 1 && mod.modfile !== null)
                .map((mod) => [mod.id, mod.modfile.version, mod.profile_url]);
        // The first run's page, four and five column tables, and the hand
        // written Plugin Hub with no version all read as expected.
        assert.deepEqual(live(answersMatching(FIRST_RUN)), [[IDS.mes, "1.0.1", pageOf("menu-entry-swapper")]]);
        assert.deepEqual(live(answersMatching(MARKED)), [[IDS.mes, "1.0.0", pageOf("menu-entry-swapper")]]);
        const later = FIRST_RUN.replace(
            "|  | 1.0.0 in review | Coming soon |",
            "| 1.0.1 |  | [Plugin Hub](https://mod.io/g/runescape/m/farming-timer) |",
        ).replace("|  |  | Coming soon to the Plugin Hub |", "| 0.1.3 |  | [Plugin Hub](https://mod.io/g/runescape/m/rsprite) |");
        assert.deepEqual(live(answersMatching(later)), [
            [IDS.mes, "1.0.1", pageOf("menu-entry-swapper")],
            [IDS.farming, "1.0.1", pageOf("farming-timer")],
            [IDS.rsprite, "0.1.3", pageOf("rsprite")],
        ]);
        // The same page as written before the Next column, as the README is today.
        const fourColumns = later
            .split("\n")
            .map((line) => {
                const cells = line.split(" | ");
                return line.startsWith("| ") && cells.length === 5 ? [...cells.slice(0, 3), cells[4]].join(" | ") : line;
            })
            .join("\n");
        assert.match(fourColumns, /^\| Plugin \| What it does \| Version \| Get it \|$/m);
        assert.deepEqual(live(answersMatching(fourColumns)), live(answersMatching(later)));
    });

    test("a second run with nothing new on mod.io writes nothing", async () => {
        const { outcome, writes } = await run(FIRST_RUN, firstRunAnswers());
        assert.deepEqual([outcome.changed, writes.length], [false, 0]);
        assert.equal(outcome.summary.at(-1), "profile/README.md is already up to date.");
    });
});

describe("reading mod.io with the access token", () => {
    test("one GET of /me/mods on the user's host, with the token as a bearer and never in the address", async () => {
        const { error, requests } = await run(MARKED, firstRunAnswers());
        assert.equal(error, null);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, `https://u-62392260.modapi.io/v1/me/mods?_limit=${PAGE_LIMIT}&_offset=0`);
        assert.equal(requests[0].init.method, "GET");
        assert.equal(requests[0].init.headers.Authorization, `Bearer ${TOKEN}`);
    });

    test("it pages through /me/mods when there's more than one page, finding the six wherever they are", async () => {
        const others = Array.from({ length: 230 }, (_, index) => unacceptedMod(9100000 + index));
        const answers = firstRunAnswers();
        const [mes, ...rest] = answers.mods;
        const spread = { ...answers, mods: [...others.slice(0, 150), mes, ...others.slice(150), ...rest] };
        const { error, after, requests } = await run(MARKED, spread);
        assert.equal(error, null);
        assert.deepEqual(
            requests.map((each) => new URL(each.url).searchParams.get("_offset")),
            ["0", "100", "200"],
        );
        assert.equal(after, FIRST_RUN);
    });

    test("it stops paging at an empty page, and refuses to page forever", async () => {
        const shortTotal = { mods: (_, parsed) => json({ data: parsed.searchParams.get("_offset") === "0" ? firstRunAnswers().mods : [], result_total: 999 }) };
        const { error, requests } = await run(MARKED, shortTotal);
        assert.equal(error, null);
        assert.equal(requests.length, 2);

        const endless = { mods: () => json({ data: [unacceptedMod(1)], result_total: 1e6 }) };
        const stopped = await run(MARKED, endless);
        assert.ok(stopped.error instanceof UpdateStopped);
        assert.equal(stopped.error.message, `/me/mods couldn't be read: GET /me/mods: more than ${MOST_PAGES} pages of ${PAGE_LIMIT}.`);
        assert.deepEqual([stopped.requests.length, stopped.writes.length, stopped.after], [MOST_PAGES, 0, MARKED]);
    });

    test("a mod missing from /me/mods fails the run, naming it, and writes nothing", async () => {
        const { error, writes, after } = await run(MARKED, without(firstRunAnswers(), IDS.runic));
        assert.ok(error instanceof UpdateStopped);
        assert.equal(error.message, "Runic Attunement Helper: mod 6517669 isn't in /me/mods, which listed 6 mods.");
        assert.deepEqual([writes.length, after], [0, MARKED]);
        assert.match(reasonRowOf(error.summary, "Runic Attunement Helper"), /\| 200 \| none \| none \| none \| none \| none \| \*\*failed\*\*: mod 6517669 isn't in \/me\/mods/);
    });
});

describe("why each mod is live or not", () => {
    const statusOf = async (mod, files = {}) => {
        const fake = fakeModio({ mods: [mod], files });
        const { results } = await readStatuses({ rows: [MES_ROW], token: TOKEN, fetchFunction: fake.fetchFunction, timeoutMs: 200 });
        return { ...results[0], requests: fake.requests };
    };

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
        assert.equal(status.requests.length, 1, "no /me/files read when the live file is the modfile");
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
        for (const [mod, rule] of cases) {
            const status = await statusOf(mod);
            assert.deepEqual([status.state, status.rule, status.details.httpStatus], ["not live", rule, 200]);
        }
    });

    test("the version comes from the file live on Windows, Mac and Linux, read from /me/files, never source", async () => {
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
        const older = Array.from({ length: 120 }, (_, index) => ({ id: 1000 + index, mod_id: IDS.mes, version: "0.0.1" }));
        const files = { [IDS.mes]: [...older, { id: 10, mod_id: IDS.mes, version: "1.1.0" }, { id: 20, mod_id: IDS.mes, version: "1.2.0" }] };
        const status = await statusOf(mod, files);
        assert.equal(status.version, "1.1.0", "the uploaded but unapproved 1.2.0 isn't shown");
        assert.deepEqual(
            status.requests.slice(1).map((each) => each.url),
            [0, 100].map((offset) => `${MODIO_HOST}/me/files?mod_id=${IDS.mes}&_limit=${PAGE_LIMIT}&_offset=${offset}`),
        );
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
        const status = await statusOf(mod, { [IDS.mes]: [{ id: 12, mod_id: IDS.mes, version: "1.9.0" }] });
        assert.equal(status.version, "1.9.0");
    });

    test("a live file that isn't in /me/files, or /me/files failing, or no profile_url, fails", async () => {
        const mod = liveMod({ id: IDS.mes, nameId: "m", file: { id: 11, version: "1.0.0" }, platforms: [{ platform: "windows", modfile_live: 12 }] });
        const missing = await statusOf(mod, { [IDS.mes]: [{ id: 11, mod_id: IDS.mes, version: "1.0.0" }] });
        assert.deepEqual([missing.state, missing.rule], ["failed", "the live file 12 isn't in /me/files for mod 6402302"]);
        const refused = await statusOf(mod, { [IDS.mes]: () => modioError(403, 15024, "No.") });
        assert.deepEqual(
            [refused.state, refused.rule],
            ["failed", "the live file 12 couldn't be read: GET /me/files: mod.io answered 403, error_ref 15024: No."],
        );
        const noPage = await statusOf({ ...liveMod({ id: IDS.mes, nameId: "m" }), profile_url: undefined });
        assert.deepEqual([noPage.state, noPage.rule], ["failed", "accepted, public and with a live file, but its entry in /me/mods has no profile_url to link"]);
    });

    test("a live row on the libraries table keeps its GitHub link on the name", () => {
        const statuses = new Map(ROWS.map((row) => [row.modId, { state: "not live" }]));
        statuses.set(IDS.rsprite, { state: "live", version: "0.3.0", url: pageOf("rsprite") });
        const out = renderReadme({ readme: FIRST_RUN, rows: ROWS, statuses });
        assert.ok(
            out.includes(
                "| [rsprite](https://github.com/sereselene/rsprite) | Find and draw game sprites by name in your own plugins | 0.3.0 |  | [Plugin Hub](https://mod.io/g/runescape/m/rsprite) |",
            ),
        );
    });
});

describe("the reasons in the run summary", () => {
    test("every mod gets its HTTP status, error_ref, status, visible, platforms, modfile and the rule that decided it", async () => {
        const { outcome } = await run(MARKED, firstRunAnswers());
        const table = outcome.summary.filter((line) => line.startsWith("| "));
        assert.equal(table[0], "| Mod | HTTP | error_ref | status | visible | platforms | modfile | Decision | GitHub |");
        assert.equal(table.length, 2 + ROWS.length, "a row for each of the six and nothing else");
        for (const row of ROWS) {
            assert.ok(reasonRowOf(outcome.summary, row.name), `a reason for ${row.name}`);
        }
        assert.equal(
            reasonRowOf(outcome.summary, "Menu Entry Swapper"),
            "| Menu Entry Swapper (6402302) | 200 | none | 1 | 1 | windows: status 1, modfile_live 8399120; mac: status 1, modfile_live 8399120; " +
                "linux: status 1, modfile_live 8399120; source: status 1, modfile_live 8268258 | 8399120, version 1.0.1 | " +
                "**live**: accepted and public, with the live file from windows 8399120, mac 8399120, linux 8399120 | shown: 1.1.0 coming soon |",
        );
        assert.equal(
            reasonRowOf(outcome.summary, "Farming Timer"),
            "| Farming Timer (6481301) | 200 | none | 0 | 1 | none | none | **not live**: status is 0, and only 1 (accepted) can be live | shown: 1.0.0 in review |",
        );
        for (const name of ["Runic Attunement Helper", "Fashionscape", "Skills Calculator", "rsprite"]) {
            assert.match(reasonRowOf(outcome.summary, name), /\*\* [^|]+ \| hidden \|$|\*\*: [^|]+ \| hidden \|$/, name);
        }
        assert.match(reasonRowOf(outcome.summary, "Skills Calculator"), /\| 1 \| 0 \|.*\*\*not live\*\*: visible is 0/);
        assert.match(reasonRowOf(outcome.summary, "rsprite"), /\*\*not live\*\*: accepted and public, but no live file/);
    });

    test("when /me/mods is refused, every mod still gets a row with the status and error_ref, and the run says it once", async () => {
        const refused = { mods: () => modioError(403, 15024, "The plugin ID you have included in your request could not be found.") };
        const { error, writes } = await run(MARKED, refused);
        assert.ok(error instanceof UpdateStopped);
        assert.equal(
            error.message,
            "/me/mods couldn't be read: GET /me/mods: mod.io answered 403, error_ref 15024: The plugin ID you have included in your request could not be found.",
        );
        for (const row of ROWS) {
            assert.match(reasonRowOf(error.summary, row.name), /\| 403 \| 15024 \| none \| none \| none \| none \| \*\*failed\*\*: GET \/me\/mods: mod\.io answered 403/);
        }
        assert.equal(error.summary.filter((line) => line.startsWith("- ")).length, 1);
        assert.equal(writes.length, 0);
    });

    test("the token, and a bearer header echoed back, never appear", async () => {
        const echo = () => modioError(401, 11000, `Invalid token ${TOKEN}, sent as Authorization: Bearer ${TOKEN}`);
        const { error } = await run(MARKED, { mods: echo });
        const everything = `${error.message}\n${error.summary.join("\n")}`;
        assert.doesNotMatch(everything, new RegExp(TOKEN));
        assert.match(everything, /Bearer \*\*\*/);
        const { outcome } = await run(MARKED, firstRunAnswers());
        assert.doesNotMatch(outcome.summary.join("\n"), new RegExp(`${TOKEN}|Bearer`));
    });

    test("hiding the tokens never mangles ordinary words, even with very short tokens", async () => {
        const answers = firstRunAnswers();
        const tokens = { modioToken: "k", githubToken: "g" };
        const { outcome } = await run(MARKED, answers, { ...tokens, dryRun: true }, tokens);
        const summary = outcome.summary.join("\n");
        assert.match(summary, /\| Skills Calculator \(6486413\) \|/);
        assert.match(summary, /pick your left click and shift click/);
    });
});

describe("never taking a live plugin off the page", () => {
    const mesNotLive = (mod) => replacing(firstRunAnswers(), IDS.mes, mod);

    test("which rows the page shows as live: a Plugin Hub link, or the hand written Plugin Hub", () => {
        assert.deepEqual([...liveNamesOnPage(MARKED)], ["Menu Entry Swapper"]);
        assert.deepEqual([...liveNamesOnPage(FIRST_RUN)], ["Menu Entry Swapper"]);
        const rspriteLive = FIRST_RUN.replace("|  |  | Coming soon to the Plugin Hub |", "| 0.3.0 |  | [Plugin Hub](https://mod.io/g/runescape/m/rsprite) |");
        assert.deepEqual([...liveNamesOnPage(rspriteLive)], ["Menu Entry Swapper", "rsprite"]);
        assert.deepEqual([...liveNamesOnPage(MARKED.replace("| Plugin Hub |", "| Coming soon |"))], []);
    });

    test("Menu Entry Swapper live on the page and a read that says not live fails, names it and the reason, and writes nothing", async () => {
        for (const readme of [MARKED, FIRST_RUN, FIRST_RUN.replace(/\n/g, "\r\n")]) {
            for (const [mod, reason] of [
                [unacceptedMod(IDS.mes), "status is 0, and only 1 (accepted) can be live"],
                [{ ...liveMod({ id: IDS.mes, nameId: "m" }), visible: 0 }, "visible is 0, and only 1 (public) can be live"],
            ]) {
                const { error, writes, after } = await run(readme, mesNotLive(mod));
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

    test("Menu Entry Swapper missing from /me/mods fails too, and writes nothing", async () => {
        const { error, writes, after } = await run(FIRST_RUN, without(firstRunAnswers(), IDS.mes));
        assert.ok(error instanceof UpdateStopped);
        assert.match(error.message, /^Menu Entry Swapper: mod 6402302 isn't in \/me\/mods/);
        assert.deepEqual([writes.length, after], [0, FIRST_RUN]);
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
        assert.match(summary, /^\+ \| Plugin \| What it does \| Version \| Next \| Get it \|$/m);
        assert.match(
            summary,
            /^\+ \| Menu Entry Swapper \| .* \| 1\.0\.1 \| 1\.1\.0 coming soon \| \[Plugin Hub\]\(https:\/\/mod\.io\/g\/runescape\/m\/menu-entry-swapper\) \|$/m,
        );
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
        const { error, writes, after } = await run(FIRST_RUN, replacing(firstRunAnswers(), IDS.mes, unacceptedMod(IDS.mes)), { dryRun: true });
        assert.ok(error instanceof UpdateStopped);
        assert.match(error.summary.join("\n"), /^- \| Menu Entry Swapper .*\[Plugin Hub\]/m);
        assert.deepEqual([writes.length, after], [0, FIRST_RUN]);
    });
});

describe("when mod.io fails", () => {
    const failures = {
        "a 403, as the dry run saw": () => modioError(403, 15024, "The plugin ID you have included in your request could not be found."),
        "a 403 with another error_ref": () => modioError(403, 15011, "No."),
        "a 404": () => modioError(404, 15022, "The requested mod could not be found."),
        "a bare 403": () => new Response("", { status: 403 }),
        "a refused token": () => modioError(401, 11000, "Invalid token."),
        "a server error": () => new Response("", { status: 503 }),
        "a rate limit": () => new Response("", { status: 429, headers: { "retry-after": "60" } }),
        "a network failure": () => Promise.reject(new TypeError("fetch failed")),
        "a timeout": hangsUntilAborted,
        "an answer that isn't JSON": () => new Response("<html>maintenance</html>", { status: 200 }),
        "an answer with no data list": () => json({ result_total: 6 }),
        "an answer with no result_total": () => json({ data: [] }),
    };

    for (const [name, answer] of Object.entries(failures)) {
        test(`${name} on /me/mods fails the run and leaves the README as it was`, async () => {
            const readme = FIRST_RUN.replace(/\n/g, "\r\n");
            const { error, writes, after } = await run(readme, { mods: answer });
            assert.ok(error instanceof UpdateStopped, String(error));
            assert.match(error.message, /^\/me\/mods couldn't be read: GET \/me\/mods: /);
            assert.deepEqual([writes.length, after], [0, readme]);
        });
    }

    test("one mod's entry with no status fails the run, naming it", async () => {
        const answers = replacing(firstRunAnswers(), IDS.skills, { id: IDS.skills });
        const { error, writes } = await run(FIRST_RUN, answers);
        assert.equal(error.message, "Skills Calculator: its entry in /me/mods has no status or visible.");
        assert.equal(writes.length, 0);
    });

    test("no access token fails before mod.io is asked", async () => {
        const { error, writes, requests, githubRequests } = await run(FIRST_RUN, firstRunAnswers(), { modioToken: "" });
        assert.ok(error instanceof UpdateStopped);
        assert.equal(error.message, "MODIO_ACCESS_TOKEN isn't set, so mod.io can't be read.");
        assert.deepEqual([requests.length, githubRequests.length, writes.length], [0, 0, 0]);
    });

    test("no releases token fails before anything is asked", async () => {
        const { error, writes, requests, githubRequests } = await run(FIRST_RUN, firstRunAnswers(), { githubToken: " " });
        assert.ok(error instanceof UpdateStopped);
        assert.equal(error.message, "RS3_PLUGINS_READ_TOKEN isn't set, so the releases on GitHub can't be read.");
        assert.deepEqual([requests.length, githubRequests.length, writes.length], [0, 0, 0]);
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

describe("what's coming next", () => {
    const MES_LIVE = { state: "live", version: "1.0.1" };
    const NOT_LIVE = { state: "not live" };
    const RSPRITE_ROW = ROWS.find((row) => row.name === "rsprite");
    const mesNext = (releases, status = MES_LIVE) => nextFor({ row: MES_ROW, status, releases });

    test("awaiting upload reads coming soon, and in review reads in review", () => {
        assert.deepEqual(mesNext([release("menu-entry-swapper/v1.1.0", "awaiting-upload")]), { next: "1.1.0 coming soon" });
        assert.deepEqual(mesNext([release("menu-entry-swapper/v1.1.0", "in-review")]), { next: "1.1.0 in review" });
    });

    test("rejected, replaced, live, any other state and no status block all leave Next blank", () => {
        for (const state of ["rejected", "replaced", "live", "blocked", "constructor", null]) {
            assert.deepEqual(mesNext([release("menu-entry-swapper/v1.1.0", state)]), { next: null }, String(state));
        }
    });

    test("the reasons table's GitHub cell says only shown or hidden, never why", () => {
        assert.equal(githubCellOf("1.1.0 coming soon"), "shown: 1.1.0 coming soon");
        assert.equal(githubCellOf("1.1.0 in review"), "shown: 1.1.0 in review");
        assert.equal(githubCellOf(null), "hidden");
    });

    test("a prerelease at or below the live version is ignored, so a version that goes live clears Next", () => {
        const releases = [release("menu-entry-swapper/v1.0.1", "awaiting-upload"), release("menu-entry-swapper/v1.0.0", "in-review")];
        assert.deepEqual(mesNext(releases), { next: null });
        const nowLive = { state: "live", version: "1.1.0" };
        assert.equal(mesNext([release("menu-entry-swapper/v1.1.0", "awaiting-upload")], nowLive).next, null);
    });

    test("the highest pending version is the one shown, compared as numbers", () => {
        const releases = [
            release("menu-entry-swapper/v1.2.0", "awaiting-upload"),
            release("menu-entry-swapper/v1.10.0", "in-review"),
            release("menu-entry-swapper/v1.9.0", "awaiting-upload"),
        ];
        assert.equal(mesNext(releases).next, "1.10.0 in review");
        // Only the highest counts: a rejected one above a pending one blanks Next.
        const rejectedOnTop = [release("menu-entry-swapper/v1.1.0", "in-review"), release("menu-entry-swapper/v1.2.0", "rejected")];
        assert.equal(mesNext(rejectedOnTop).next, null);
    });

    test("with nothing live on mod.io, every prerelease counts", () => {
        assert.equal(mesNext([release("menu-entry-swapper/v1.0.0", "in-review")], NOT_LIVE).next, "1.0.0 in review");
        assert.deepEqual(mesNext([], NOT_LIVE), { next: null });
    });

    test("drafts, full releases, other plugins and tags that aren't <slug>/v<x.y.z> are ignored", () => {
        const releases = [
            release("menu-entry-swapper/v2.0.0", "in-review", { draft: true }),
            release("menu-entry-swapper/v3.0.0", "awaiting-upload", { prerelease: false }),
            release("menu-entry-swapper-extensions/v4.0.0", "awaiting-upload"),
            release("menu-entry-swapper/v5.0.0-beta.1", "awaiting-upload"),
            release("menu-entry-swapper/5.0.0", "awaiting-upload"),
            release("v6.0.0", "awaiting-upload"),
            { tag_name: 7, prerelease: true, body: statusBody("in-review") },
            null,
        ];
        assert.deepEqual(mesNext(releases), { next: null });
    });

    test("rsprite never shows Next, whatever its releases say", async () => {
        const releases = [release("rsprite/v0.3.0", "awaiting-upload"), release("rsprite/v0.4.0", "in-review")];
        assert.deepEqual(nextFor({ row: RSPRITE_ROW, status: NOT_LIVE, releases }), { next: null });
        const { after } = await run(MARKED, { ...firstRunAnswers(), releases });
        assert.match(after, /\| \[rsprite\]\([^)]+\) \| [^|]+ \|  \|  \| Coming soon to the Plugin Hub \|/);
    });

    test("only the state is taken from a release body, CRLF or not", () => {
        assert.equal(releaseStateOf(statusBody("in-review")), "in-review");
        assert.equal(releaseStateOf(statusBody("awaiting-upload").replace(/\n/g, "\r\n")), "awaiting-upload");
        for (const body of ["no block", "<!-- modio-status:start in-review -->", "<!-- modio-status:start In Review -->\nx\n<!-- modio-status:end -->", null, 3]) {
            assert.equal(releaseStateOf(body), null, String(body));
        }
    });

    test("the page never shows a rejected, replaced, blocked or raw state, nor anything from a release body", async () => {
        const { after } = await run(MARKED, firstRunAnswers());
        assert.doesNotMatch(after, /rejected|replaced|blocked|awaiting-upload|in-review|PRIVATE-BODY-TEXT|Release notes from|x\.zip/);
        assert.match(after, /\| 1\.1\.0 coming soon \|/);
        assert.match(after, /\| 1\.0\.0 in review \|/);
    });

    // Every message and summary line from a written run, a dry run, a
    // downgrade, a mod.io failure and a GitHub failure, plus the README.
    const everyOutput = async () => {
        const outputs = [];
        const written = await run(MARKED, firstRunAnswers());
        outputs.push(written.after, ...written.outcome.summary);
        const dry = await run(MARKED, firstRunAnswers(), { dryRun: true });
        outputs.push(...dry.outcome.summary);
        for (const answers of [
            replacing(firstRunAnswers(), IDS.mes, unacceptedMod(IDS.mes)),
            replacing(firstRunAnswers(), IDS.skills, { id: IDS.skills }),
            { ...firstRunAnswers(), releases: () => json({ message: "Not Found" }, 404) },
        ]) {
            for (const dryRun of [false, true]) {
                const { error } = await run(FIRST_RUN, answers, { dryRun });
                assert.ok(error instanceof UpdateStopped);
                outputs.push(error.message, ...error.summary);
            }
        }
        return outputs;
    };

    test("no address or text of the private repository appears in any output, on success, in a dry run or on failure", async () => {
        const privateRepository = /example-owner|example-plugins|api\.github\.com|PRIVATE-BODY-TEXT|Release notes from/;
        for (const text of await everyOutput()) {
            assert.doesNotMatch(text, privateRepository);
        }
    });

    test("no raw state from a release ever appears in any summary or message", async () => {
        const rawState = /awaiting-upload|in-review|rejected|replaced|blocked|status block|prerelease|stays blank|no slug/i;
        for (const text of await everyOutput()) {
            assert.doesNotMatch(text, rawState);
        }
    });
});

describe("reading the releases on GitHub", () => {
    test("one GET of the releases, with the token as a bearer and never in the address", async () => {
        const { error, githubRequests } = await run(MARKED, firstRunAnswers());
        assert.equal(error, null);
        assert.equal(githubRequests.length, 1);
        assert.equal(githubRequests[0].url, `${RELEASES_URL}?per_page=${RELEASES_PER_PAGE}&page=1`);
        assert.equal(githubRequests[0].init.method, "GET");
        assert.deepEqual(githubRequests[0].init.headers, {
            Authorization: `Bearer ${GITHUB_TOKEN}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "sereselene-profile",
        });
        assert.ok(!githubRequests[0].url.includes(GITHUB_TOKEN));
    });

    test("it pages through the releases, finding a pending one on a later page", async () => {
        const others = Array.from({ length: 230 }, (_, index) => release(`entity-level-indicator/v0.0.${index}`, "replaced"));
        const answers = firstRunAnswers();
        const spread = { ...answers, releases: [...others.slice(0, 150), ...answers.releases, ...others.slice(150)] };
        const { error, after, githubRequests } = await run(MARKED, spread);
        assert.equal(error, null);
        assert.deepEqual(
            githubRequests.map((each) => new URL(each.url).searchParams.get("page")),
            ["1", "2", "3"],
        );
        assert.equal(after, FIRST_RUN);
    });

    test("it refuses to page forever", async () => {
        const full = Array.from({ length: RELEASES_PER_PAGE }, () => release("x/v1.0.0", "live"));
        const fake = fakeGitHub(() => json(full));
        const read = await readReleases({ repo: RELEASES_REPO, token: GITHUB_TOKEN, fetchFunction: fake.fetchFunction, timeoutMs: 200 });
        assert.deepEqual(read, { releases: null, httpStatus: 200, why: `more than ${MOST_RELEASE_PAGES} pages of ${RELEASES_PER_PAGE} releases` });
        assert.equal(fake.requests.length, MOST_RELEASE_PAGES);
    });

    const failures = {
        "a 401": () => json({ message: "Bad credentials" }, 401),
        "a 403": () => json({ message: "Resource not accessible by personal access token" }, 403),
        "a 404": () => json({ message: "Not Found" }, 404),
        "a server error": () => new Response("", { status: 502 }),
        "a rate limit": () => json({ message: "API rate limit exceeded" }, 429),
        "a network failure": () => Promise.reject(new TypeError("fetch failed")),
        "a timeout": hangsUntilAborted,
        "an answer that isn't JSON": () => new Response("<html>unicorn</html>", { status: 200 }),
        "an answer that isn't a list": () => json({ releases: [] }),
    };

    for (const [name, answer] of Object.entries(failures)) {
        test(`${name} from GitHub fails the run and writes nothing, dry run or not`, async () => {
            for (const dryRun of [false, true]) {
                const readme = FIRST_RUN.replace(/\n/g, "\r\n");
                const { error, writes, after } = await run(readme, { ...firstRunAnswers(), releases: answer }, { dryRun });
                assert.ok(error instanceof UpdateStopped, String(error));
                assert.match(error.message, /^The releases on GitHub couldn't be read: /);
                assert.deepEqual([writes.length, after], [0, readme]);
                for (const row of ROWS) {
                    assert.match(reasonRowOf(error.summary, row.name), /\| not read \|$/);
                }
            }
        });
    }

    test("a 404 says what GitHub said, and nothing about where", async () => {
        const { error } = await run(MARKED, { ...firstRunAnswers(), releases: () => json({ message: "Not Found", documentation_url: "https://docs.github.com/rest" }, 404) });
        assert.equal(error.message, "The releases on GitHub couldn't be read: GitHub answered 404: Not Found.");
    });

    test("the releases token, and a bearer header echoed back, never appear in any message", async () => {
        const echo = () => json({ message: `Bad credentials ${GITHUB_TOKEN}, sent as Authorization: Bearer ${GITHUB_TOKEN}` }, 401);
        const { error } = await run(MARKED, { ...firstRunAnswers(), releases: echo });
        const everything = `${error.message}\n${error.summary.join("\n")}`;
        assert.doesNotMatch(everything, new RegExp(`${GITHUB_TOKEN}|${TOKEN}`));
        assert.match(everything, /Bearer \*\*\*/);
        for (const dryRun of [false, true]) {
            const { outcome } = await run(MARKED, firstRunAnswers(), { dryRun });
            assert.doesNotMatch(outcome.summary.join("\n"), new RegExp(`${GITHUB_TOKEN}|${TOKEN}|Bearer`));
        }
    });

    test("a downgrade still stops the run when GitHub has something pending", async () => {
        const answers = replacing(firstRunAnswers(), IDS.mes, unacceptedMod(IDS.mes));
        const { error, writes, after } = await run(FIRST_RUN, answers);
        assert.ok(error instanceof UpdateStopped);
        assert.match(error.message, /^Menu Entry Swapper is on the Plugin Hub on the page, but this read says not live/);
        assert.deepEqual([writes.length, after], [0, FIRST_RUN]);
    });
});

describe("the private repository's name", () => {
    const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const scriptPath = join(repositoryRoot, "scripts", "update-plugins.mjs");
    // Made up values, each wrong in its own way, all easy to spot if repeated.
    const MALFORMED = [
        "example-owner",
        "example-owner/",
        "/example-plugins",
        "example-owner/example-plugins/extra",
        "example-owner/example plugins",
        "-example-owner/example-plugins",
        "example-owner/..",
        "https://github.com/example-owner/example-plugins",
        "example-owner/example-plugins\n",
    ];

    test("owner/name is all RS3_PLUGINS_REPO accepts", () => {
        for (const good of [RELEASES_REPO, "a/b", "Some-Owner/some.name_2"]) {
            assert.ok(isRepoName(good), good);
        }
        for (const bad of [...MALFORMED, "", undefined, 7]) {
            assert.ok(!isRepoName(bad), String(bad));
        }
    });

    test("missing or malformed fails before anything is asked, and never repeats the value", async () => {
        for (const [releasesRepo, message] of [
            [undefined, "RS3_PLUGINS_REPO isn't set, so the releases on GitHub can't be read."],
            ["  ", "RS3_PLUGINS_REPO isn't set, so the releases on GitHub can't be read."],
            ...MALFORMED.map((value) => [value, "RS3_PLUGINS_REPO isn't in the form owner/name, so the releases on GitHub can't be read."]),
        ]) {
            const { error, writes, requests, githubRequests } = await run(FIRST_RUN, firstRunAnswers(), { releasesRepo });
            assert.ok(error instanceof UpdateStopped, String(releasesRepo));
            assert.equal(error.message, message);
            assert.deepEqual([requests.length, githubRequests.length, writes.length], [0, 0, 0]);
            assert.doesNotMatch(`${error.message}\n${error.summary.join("\n")}`, /example/, String(releasesRepo));
        }
    });

    test("if GitHub echoes the owner/name back, it's hidden", async () => {
        const echo = () => json({ message: `Not Found: ${RELEASES_REPO} for ${RELEASES_URL}` }, 404);
        const { error } = await run(MARKED, { ...firstRunAnswers(), releases: echo });
        const everything = `${error.message}\n${error.summary.join("\n")}`;
        assert.doesNotMatch(everything, /example-owner|example-plugins/);
        assert.match(everything, /Not Found: \*\*\*/);
    });

    test("the ::error line from the command line follows the same rules", () => {
        const environment = Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !/^(NODE_TEST_CONTEXT|GITHUB_STEP_SUMMARY|MODIO_|RS3_PLUGINS_)/.test(name)),
        );
        const result = spawnSync(process.execPath, [scriptPath], {
            env: { ...environment, MODIO_ACCESS_TOKEN: TOKEN, RS3_PLUGINS_READ_TOKEN: GITHUB_TOKEN, RS3_PLUGINS_REPO: "example-owner/example-plugins/extra" },
            encoding: "utf8",
            timeout: 20000,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.ok(
            result.stdout.includes(
                "::error title=Plugin versions not updated::RS3_PLUGINS_REPO isn't in the form owner/name, so the releases on GitHub can't be read. " +
                    "profile/README.md was left as it was.",
            ),
            result.stdout,
        );
        assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(`example-owner|example-plugins|${TOKEN}|${GITHUB_TOKEN}`));
    });

    test("nothing in this repository names the private repository, apart from the public feedback links", () => {
        // Built from pieces, so this file doesn't name it either.
        const owner = ["Code", "Name", "Ashley"].join("");
        const name = ["rs3", "plugins"].join("-");
        const named = new RegExp(`${owner}|${name}(?!-feedback)`, "i");
        const files = readdirSync(repositoryRoot, { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
            .filter((path) => !relative(repositoryRoot, path).split(/[\\/]/).some((part) => part === ".git" || part === "node_modules"));
        assert.ok(files.some((path) => path.endsWith("update-plugins.mjs")), "the scan reaches the script");
        assert.ok(files.some((path) => path.endsWith("update-plugins.yml")), "the scan reaches the workflow");
        for (const path of files) {
            const lines = readFileSync(path, "utf8").split(/\r?\n/);
            lines.forEach((line, index) => {
                assert.doesNotMatch(line, named, `${relative(repositoryRoot, path)}:${index + 1}`);
            });
        }
    });
});
