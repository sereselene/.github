// Rewrites the Plugins and For plugin developers tables in profile/README.md
// from mod.io, between their start and end markers. Everything else in the
// README is left exactly as it is.
//
// mod.io is read with a read only personal access token, from
// MODIO_ACCESS_TOKEN, sent as a bearer token: one paged GET /me/mods, and
// GET /me/files for a mod only when its live file isn't its modfile.
//
// The Next column comes from the prereleases of a private repository, named
// by the repository variable RS3_PLUGINS_REPO and read with
// RS3_PLUGINS_READ_TOKEN: only the state in each prerelease's status block is
// used. Nothing from that repository is linked or copied to the page, only
// "coming soon" and "in review" are ever shown, and no other state is ever put
// in a message or the run summary.
//
// It stops, and writes nothing, when mod.io or GitHub can't be read, when a
// mod isn't in /me/mods, or when a plugin shown as on the Plugin Hub would
// come off the page. Taking a plugin off the page is a hand edit only. With
// --dry-run it shows what it would write and writes nothing.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The API host for the mod.io user who owns the plugins. A personal access
// token is read on its own user's host.
export const MODIO_HOST = "https://u-62392260.modapi.io/v1";
export const PAGE_LIMIT = 100;
export const MOST_PAGES = 10;
export const PLATFORMS = Object.freeze(["windows", "mac", "linux"]);
export const TIMEOUT_MS = 15000;

// The releases are read from GITHUB_API/repos/<owner>/<name>/releases, with
// owner/name from RS3_PLUGINS_REPO. Neither is ever put in a message.
export const GITHUB_API = "https://api.github.com";
const REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
export const isRepoName = (value) => typeof value === "string" && REPO_PATTERN.test(value);
export const RELEASES_PER_PAGE = 100;
export const MOST_RELEASE_PAGES = 10;

// The only states the page ever shows, and their wording after the version.
const NEXT_WORDING = Object.freeze({ "awaiting-upload": "coming soon", "in-review": "in review" });
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const TABLES = Object.freeze({
    plugins: { marker: "plugins", heading: "Plugin" },
    libraries: { marker: "libraries", heading: "Library" },
});

const ACCEPTED = 1;
const PUBLIC = 1;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const README_PATH = join(root, "profile", "README.md");
export const DATA_PATH = join(root, "data", "plugins.json");

export class ReadmeError extends Error {}
export class UpdateStopped extends Error {
    constructor(message, summary) {
        super(message);
        this.summary = summary;
    }
}

export const parseRows = (text) => {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows) || rows.length === 0) {
        throw new ReadmeError("data/plugins.json should be a list of rows.");
    }
    for (const [index, row] of rows.entries()) {
        const where = `Row ${index + 1} of data/plugins.json`;
        if (!Object.hasOwn(TABLES, row?.table)) {
            throw new ReadmeError(`${where} needs a table of ${Object.keys(TABLES).join(" or ")}.`);
        }
        for (const field of ["name", "description", "notLive"]) {
            if (typeof row[field] !== "string" || row[field].trim() === "") {
                throw new ReadmeError(`${where} needs some text for ${field}.`);
            }
        }
        if (!Number.isInteger(row.modId) || row.modId <= 0) {
            throw new ReadmeError(`${where} needs a mod.io mod id.`);
        }
        if (row.link !== undefined && !/^https:\/\/\S+$/.test(row.link)) {
            throw new ReadmeError(`${where} has a link that isn't an https address.`);
        }
        if (row.slug !== undefined && (typeof row.slug !== "string" || !SLUG_PATTERN.test(row.slug))) {
            throw new ReadmeError(`${where} has a slug that isn't a folder name of lower case words joined by single dashes.`);
        }
    }
    const slugs = rows.filter((row) => row.slug !== undefined).map((row) => row.slug);
    if (new Set(slugs).size !== slugs.length) {
        throw new ReadmeError("Two rows of data/plugins.json share a slug.");
    }
    return rows;
};

const sentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const errorRefOf = (body) => body?.error?.error_ref ?? null;
const errorMessageOf = (body) => (typeof body?.error?.message === "string" ? body.error.message : null);

// One GET. Never throws for anything mod.io or the network does: the answer,
// or why there wasn't one, goes back to be explained.
const getJson = async ({ path, query, token, fetchFunction, timeoutMs }) => {
    let response;
    try {
        response = await fetchFunction(`${MODIO_HOST}${path}?${new URLSearchParams(query)}`, {
            method: "GET",
            headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        const reason = error?.name === "TimeoutError" ? `no answer within ${timeoutMs / 1000} seconds` : "the request failed";
        return { httpStatus: null, body: null, problem: reason };
    }
    let body = null;
    try {
        body = await response.json();
    } catch {
        body = null;
    }
    return { httpStatus: response.status, body, problem: null };
};

const describeAnswer = (answer) => {
    if (answer.httpStatus === null) {
        return `mod.io couldn't be reached: ${answer.problem}`;
    }
    const ref = errorRefOf(answer.body);
    const message = errorMessageOf(answer.body);
    return `mod.io answered ${answer.httpStatus}${ref === null ? "" : `, error_ref ${ref}`}${message === null ? "" : `: ${message}`}`;
};

// Every page of a /me listing, PAGE_LIMIT at a time. Never throws: items is
// the whole list, or null with why it stopped and the answer that stopped it.
export const listAll = async ({ path, query = {}, token, fetchFunction = fetch, timeoutMs = TIMEOUT_MS }) => {
    const items = [];
    let answer = null;
    for (let page = 0; page < MOST_PAGES; page += 1) {
        answer = await getJson({
            path,
            query: { ...query, _limit: String(PAGE_LIMIT), _offset: String(items.length) },
            token,
            fetchFunction,
            timeoutMs,
        });
        if (answer.httpStatus !== 200) {
            return { items: null, answer, why: `GET ${path}: ${describeAnswer(answer)}` };
        }
        if (!isObject(answer.body) || !Array.isArray(answer.body.data) || !Number.isInteger(answer.body.result_total)) {
            return { items: null, answer, why: `GET ${path}: mod.io answered 200 without a data list and result_total` };
        }
        items.push(...answer.body.data);
        if (answer.body.data.length === 0 || items.length >= answer.body.result_total) {
            return { items, answer, why: null };
        }
    }
    return { items: null, answer, why: `GET ${path}: more than ${MOST_PAGES} pages of ${PAGE_LIMIT}` };
};

export const platformsOf = (mod) =>
    (Array.isArray(mod?.platforms) ? mod.platforms : []).map((entry) => ({
        platform: entry?.platform ?? null,
        status: entry?.status ?? null,
        modfile_live: entry?.modfile_live ?? null,
    }));

// The files live on Windows, Mac and Linux, ignoring source and every other
// platform. With none of the three listed, the mod's own modfile is live.
export const liveFilesOf = (mod) => {
    const platforms = Array.isArray(mod.platforms) ? mod.platforms : [];
    const onPlatforms = PLATFORMS.map((name) => ({
        name,
        id: platforms.find((entry) => entry?.platform === name)?.modfile_live,
    })).filter((entry) => Number.isInteger(entry.id) && entry.id > 0);
    if (onPlatforms.length > 0) {
        return {
            ids: [...new Set(onPlatforms.map((entry) => entry.id))],
            from: onPlatforms.map((entry) => `${entry.name} ${entry.id}`).join(", "),
        };
    }
    if (Number.isInteger(mod.modfile?.id) && mod.modfile.id > 0) {
        return { ids: [mod.modfile.id], from: `the modfile ${mod.modfile.id}, as no windows, mac or linux entry has a live file` };
    }
    return { ids: [], from: null };
};

const compareVersions = (first, second) => {
    const a = first.replace(/^v/i, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
    const b = second.replace(/^v/i, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
    for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) {
            return difference;
        }
    }
    return 0;
};

// Says why one mod is live, not live, or couldn't be told, from the /me/mods
// listing. state is "live", "not live" or "failed"; rule is the reason in words.
const decideMod = async ({ row, listing, token, fetchFunction, timeoutMs }) => {
    const mod = listing.items?.find((each) => isObject(each) && each.id === row.modId) ?? null;
    const details = {
        httpStatus: listing.answer?.httpStatus ?? null,
        errorRef: errorRefOf(listing.answer?.body),
        status: mod?.status ?? null,
        visible: mod?.visible ?? null,
        platforms: platformsOf(mod),
        modfile: isObject(mod?.modfile) ? { id: mod.modfile.id ?? null, version: mod.modfile.version ?? null } : null,
    };
    const result = (state, rule, extra = {}) => ({ name: row.name, modId: row.modId, state, rule, details, ...extra });

    if (listing.items === null) {
        return result("failed", listing.why);
    }
    if (mod === null) {
        return result("failed", `mod ${row.modId} isn't in /me/mods, which listed ${listing.items.length} mods`);
    }
    if (typeof mod.status !== "number" || typeof mod.visible !== "number") {
        return result("failed", "its entry in /me/mods has no status or visible");
    }
    if (mod.status !== ACCEPTED) {
        return result("not live", `status is ${mod.status}, and only 1 (accepted) can be live`);
    }
    if (mod.visible !== PUBLIC) {
        return result("not live", `visible is ${mod.visible}, and only 1 (public) can be live`);
    }
    const files = liveFilesOf(mod);
    if (files.ids.length === 0) {
        return result("not live", "accepted and public, but no live file on windows, mac or linux, and no modfile");
    }
    if (typeof mod.profile_url !== "string" || !mod.profile_url.startsWith("https://")) {
        return result("failed", "accepted, public and with a live file, but its entry in /me/mods has no profile_url to link");
    }
    let fileList = null;
    const versions = [];
    for (const fileId of files.ids) {
        if (fileId === mod.modfile?.id && typeof mod.modfile?.version === "string") {
            versions.push(mod.modfile.version);
            continue;
        }
        if (fileList === null) {
            fileList = await listAll({ path: "/me/files", query: { mod_id: String(row.modId) }, token, fetchFunction, timeoutMs });
            if (fileList.items === null) {
                return result("failed", `the live file ${fileId} couldn't be read: ${fileList.why}`);
            }
        }
        const file = fileList.items.find((each) => isObject(each) && each.id === fileId);
        if (file === undefined) {
            return result("failed", `the live file ${fileId} isn't in /me/files for mod ${row.modId}`);
        }
        if (typeof file.version !== "string") {
            return result("failed", `the live file ${fileId} has no version in /me/files`);
        }
        versions.push(file.version);
    }
    // If the platforms differ, show the oldest, which every player has.
    const version = versions.sort(compareVersions)[0].trim();
    if (version === "") {
        return result("failed", "the live file has no version");
    }
    return result("live", `accepted and public, with the live file from ${files.from}`, { version, url: mod.profile_url });
};

// Reads /me/mods once, then decides every row. listingProblem is set when
// /me/mods itself couldn't be read, so the run reports that once.
export const readStatuses = async ({ rows, token, fetchFunction = fetch, timeoutMs = TIMEOUT_MS }) => {
    const listing = await listAll({ path: "/me/mods", token, fetchFunction, timeoutMs });
    const results = [];
    for (const row of rows) {
        results.push(await decideMod({ row, listing, token, fetchFunction, timeoutMs }));
    }
    return { results, listingProblem: listing.items === null ? sentence(`/me/mods couldn't be read: ${listing.why}`) : null };
};

const TAG_PATTERN = /^(?<slug>[^/]+)\/v(?<version>(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const STATUS_BLOCK = /<!-- modio-status:start ([a-z]+(?:-[a-z]+)*) -->\r?\n[\s\S]*?\r?\n<!-- modio-status:end -->/;

// The state named in a release body's status block, and nothing else from it.
export const releaseStateOf = (body) => (typeof body === "string" ? (STATUS_BLOCK.exec(body)?.[1] ?? null) : null);

// Every page of the repository's releases. Never throws: releases is the
// whole list, or null with why it stopped. The address is never put in a
// message.
export const readReleases = async ({ repo, token, fetchFunction = fetch, timeoutMs = TIMEOUT_MS }) => {
    const releases = [];
    for (let page = 1; page <= MOST_RELEASE_PAGES; page += 1) {
        let response;
        try {
            response = await fetchFunction(
                `${GITHUB_API}/repos/${repo}/releases?${new URLSearchParams({ per_page: String(RELEASES_PER_PAGE), page: String(page) })}`,
                {
                    method: "GET",
                    headers: {
                        Authorization: `Bearer ${token}`,
                        Accept: "application/vnd.github+json",
                        "X-GitHub-Api-Version": "2022-11-28",
                        "User-Agent": "sereselene-profile",
                    },
                    signal: AbortSignal.timeout(timeoutMs),
                },
            );
        } catch (error) {
            const why = error?.name === "TimeoutError" ? `GitHub didn't answer within ${timeoutMs / 1000} seconds` : "the request to GitHub failed";
            return { releases: null, httpStatus: null, why };
        }
        let body = null;
        try {
            body = await response.json();
        } catch {
            body = null;
        }
        if (response.status !== 200) {
            const message = typeof body?.message === "string" ? `: ${body.message}` : "";
            return { releases: null, httpStatus: response.status, why: `GitHub answered ${response.status}${message}` };
        }
        if (!Array.isArray(body)) {
            return { releases: null, httpStatus: 200, why: "GitHub answered 200 without a list of releases" };
        }
        releases.push(...body);
        if (body.length < RELEASES_PER_PAGE) {
            return { releases, httpStatus: 200, why: null };
        }
    }
    return { releases: null, httpStatus: 200, why: `more than ${MOST_RELEASE_PAGES} pages of ${RELEASES_PER_PAGE} releases` };
};

// What's coming next for one row: the highest prerelease above the version
// live on mod.io. Next only says "coming soon" or "in review"; every other
// state, or none, leaves it blank. The state itself never leaves here.
export const nextFor = ({ row, status, releases }) => {
    if (row.slug === undefined) {
        return { next: null };
    }
    const liveVersion = status.state === "live" ? status.version : null;
    const pending = releases
        .filter((release) => isObject(release) && release.prerelease === true && release.draft !== true)
        .map((release) => ({ match: TAG_PATTERN.exec(typeof release.tag_name === "string" ? release.tag_name : ""), release }))
        .filter(({ match }) => match !== null && match.groups.slug === row.slug)
        .map(({ match, release }) => ({ version: match.groups.version, state: releaseStateOf(release.body) }))
        .filter((each) => liveVersion === null || compareVersions(each.version, liveVersion) > 0)
        .sort((a, b) => compareVersions(b.version, a.version));
    if (pending.length === 0) {
        return { next: null };
    }
    const [highest] = pending;
    const shown = highest.state !== null && Object.hasOwn(NEXT_WORDING, highest.state);
    return { next: shown ? `${highest.version} ${NEXT_WORDING[highest.state]}` : null };
};

// The reasons table's GitHub cell: what the page shows, and never why not.
export const githubCellOf = (next) => (next === null ? "hidden" : `shown: ${next}`);

const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export const renderTable = (table, rows, statuses) => {
    const lines = [`| ${TABLES[table].heading} | What it does | Version | Next | Get it |`, "| --- | --- | --- | --- | --- |"];
    for (const row of rows.filter((each) => each.table === table)) {
        const status = statuses.get(row.modId);
        if (status === undefined) {
            throw new ReadmeError(`There's no mod.io status for ${row.name}.`);
        }
        const live = status.state === "live";
        const name = row.link ? `[${cell(row.name)}](${row.link})` : cell(row.name);
        const version = live ? cell(status.version) : "";
        const next = typeof status.next === "string" ? cell(status.next) : "";
        const getIt = live ? `[Plugin Hub](${status.url})` : cell(row.notLive);
        lines.push(`| ${name} | ${cell(row.description)} | ${version} | ${next} | ${getIt} |`);
    }
    return lines;
};

const markerRegion = (text, marker) => {
    const start = `<!-- ${marker}:start -->`;
    const end = `<!-- ${marker}:end -->`;
    if (text.split(start).length !== 2 || text.split(end).length !== 2) {
        throw new ReadmeError(`profile/README.md needs exactly one ${start} and one ${end}.`);
    }
    const from = text.indexOf(start) + start.length;
    const to = text.indexOf(end);
    if (to < from) {
        throw new ReadmeError(`${end} comes before ${start} in profile/README.md.`);
    }
    return { from, to };
};

export const replaceBetweenMarkers = (text, marker, lines) => {
    const { from, to } = markerRegion(text, marker);
    return `${text.slice(0, from)}\n\n${lines.join("\n")}\n\n${text.slice(to)}`;
};

const cellsOf = (line) =>
    line
        .trim()
        .replace(/^\|/, "")
        .replace(/(?<!\\)\|$/, "")
        .split(/(?<!\\)\|/)
        .map((each) => each.trim());

// The names of the rows the README shows as on the Plugin Hub: those whose
// Get it cell is a Plugin Hub link, or the hand written "Plugin Hub".
export const liveNamesOnPage = (readme) => {
    const text = readme.replace(/\r\n/g, "\n");
    const names = new Set();
    for (const { marker } of Object.values(TABLES)) {
        const { from, to } = markerRegion(text, marker);
        const rows = text
            .slice(from, to)
            .split("\n")
            .filter((line) => line.trim().startsWith("|"))
            .slice(2);
        for (const line of rows) {
            const cells = cellsOf(line);
            const getIt = cells.at(-1);
            if (getIt === "Plugin Hub" || /^\[Plugin Hub\]\(https:\/\/[^)\s]+\)$/.test(getIt)) {
                names.add(cells[0].replace(/^\[(.*)\]\([^)]*\)$/, "$1"));
            }
        }
    }
    return names;
};

// Pure: today's README, the rows and each mod's status in, the new README out,
// with the README's own line endings kept.
export const renderReadme = ({ readme, rows, statuses }) => {
    const lineEnding = readme.includes("\r\n") ? "\r\n" : "\n";
    let text = readme.replace(/\r\n/g, "\n");
    for (const table of Object.keys(TABLES)) {
        text = replaceBetweenMarkers(text, TABLES[table].marker, renderTable(table, rows, statuses));
    }
    return lineEnding === "\n" ? text : text.replace(/\n/g, "\r\n");
};

// A plain line diff: unchanged lines start with two spaces, removed ones
// with "- " and added ones with "+ ". Only changes and two lines either side
// are kept, with "..." between separate changes.
export const lineDiff = (before, after, context = 2) => {
    const a = before.replace(/\r\n/g, "\n").split("\n");
    const b = after.replace(/\r\n/g, "\n").split("\n");
    const lengths = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i -= 1) {
        for (let j = b.length - 1; j >= 0; j -= 1) {
            lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
        }
    }
    const lines = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
            lines.push({ kind: " ", text: a[i] });
            i += 1;
            j += 1;
        } else if (j < b.length && (i === a.length || lengths[i][j + 1] > lengths[i + 1][j])) {
            lines.push({ kind: "+", text: b[j] });
            j += 1;
        } else {
            lines.push({ kind: "-", text: a[i] });
            i += 1;
        }
    }
    const keep = lines.map(() => false);
    lines.forEach((line, index) => {
        if (line.kind !== " ") {
            for (let near = Math.max(0, index - context); near <= Math.min(lines.length - 1, index + context); near += 1) {
                keep[near] = true;
            }
        }
    });
    const out = [];
    lines.forEach((line, index) => {
        if (!keep[index]) {
            return;
        }
        if (out.length > 0 && !keep[index - 1]) {
            out.push("...");
        }
        out.push(`${line.kind} ${line.text}`.trimEnd());
    });
    return out;
};

const describePlatforms = (platforms) =>
    platforms.length === 0
        ? "none"
        : platforms
              .map((entry) => `${entry.platform ?? "?"}: status ${entry.status ?? "none"}, modfile_live ${entry.modfile_live ?? "none"}`)
              .join("; ");

export const reasonLines = (results) => [
    "| Mod | HTTP | error_ref | status | visible | platforms | modfile | Decision | GitHub |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(({ name, modId, state, rule, details, github }) =>
        [
            `${name} (${modId})`,
            details.httpStatus ?? "no answer",
            details.errorRef ?? "none",
            details.status ?? "none",
            details.visible ?? "none",
            describePlatforms(details.platforms),
            details.modfile === null ? "none" : `${details.modfile.id ?? "no id"}, version ${details.modfile.version ?? "none"}`,
            `**${state}**: ${rule}`,
            github ?? "not read",
        ]
            .map(cell)
            .reduce((line, each) => `${line} ${each} |`, "|"),
    ),
];

export const updatePlugins = async ({
    readmePath = README_PATH,
    dataPath = DATA_PATH,
    modioToken,
    githubToken,
    releasesRepo,
    fetchFunction = fetch,
    timeoutMs = TIMEOUT_MS,
    writeFile = writeFileSync,
    dryRun = false,
}) => {
    const title = dryRun ? "### Plugin versions, dry run" : "### Plugin versions";
    for (const [token, message] of [
        [modioToken, "MODIO_ACCESS_TOKEN isn't set, so mod.io can't be read."],
        [githubToken, "RS3_PLUGINS_READ_TOKEN isn't set, so the releases on GitHub can't be read."],
    ]) {
        if (typeof token !== "string" || token.trim() === "") {
            throw new UpdateStopped(message, [title, "", `**Stopped.** ${message} profile/README.md was left as it was.`]);
        }
    }
    // The value itself is never repeated, set or not.
    if (!isRepoName(releasesRepo)) {
        const message =
            typeof releasesRepo === "string" && releasesRepo.trim() !== ""
                ? "RS3_PLUGINS_REPO isn't in the form owner/name, so the releases on GitHub can't be read."
                : "RS3_PLUGINS_REPO isn't set, so the releases on GitHub can't be read.";
        throw new UpdateStopped(message, [title, "", `**Stopped.** ${message} profile/README.md was left as it was.`]);
    }
    // Any bearer value is hidden, and so is each token, and the private
    // repository's owner/name, wherever else it appears. Real tokens are long,
    // so one can't match ordinary words; a very short one is only hidden after
    // "Bearer".
    const secrets = [modioToken, githubToken].filter((each) => each.length >= 8).concat(releasesRepo);
    const hideToken = (line) =>
        secrets.reduce((text, secret) => text.split(secret).join("***"), line.replace(/Bearer\s+[^\s|"'`)]+/gi, "Bearer ***"));
    const rows = parseRows(readFileSync(dataPath, "utf8"));
    const readme = readFileSync(readmePath, "utf8");
    const liveOnPage = liveNamesOnPage(readme);

    const read = await readStatuses({ rows, token: modioToken, fetchFunction, timeoutMs });
    const listingProblem = read.listingProblem;
    const releaseRead = await readReleases({ repo: releasesRepo, token: githubToken, fetchFunction, timeoutMs });
    const rowOf = new Map(rows.map((row) => [row.modId, row]));
    const results = read.results.map((each) => {
        if (releaseRead.releases === null) {
            return { ...each, next: null, github: "not read" };
        }
        const { next } = nextFor({ row: rowOf.get(each.modId), status: each, releases: releaseRead.releases });
        return { ...each, next, github: githubCellOf(next) };
    });

    const problems = [
        ...(listingProblem === null
            ? results.filter((each) => each.state === "failed").map((each) => sentence(`${each.name}: ${each.rule}`))
            : [listingProblem]),
        ...(releaseRead.releases === null ? [sentence(`The releases on GitHub couldn't be read: ${releaseRead.why}`)] : []),
        ...results
            .filter((each) => each.state === "not live" && liveOnPage.has(each.name))
            .map(
                (each) =>
                    `${each.name} is on the Plugin Hub on the page, but this read says not live: ${each.rule}. ` +
                    "Taking a plugin off the page is a hand edit only.",
            ),
    ];

    const summary = [title, "", ...reasonLines(results), ""];
    const canRender = results.every((each) => each.state !== "failed") && releaseRead.releases !== null;
    const updated = canRender
        ? renderReadme({ readme, rows, statuses: new Map(results.map((each) => [each.modId, each])) })
        : null;
    const changed = updated !== null && updated !== readme;

    if (dryRun) {
        if (updated === null) {
            summary.push("mod.io or GitHub couldn't be read, so there's no README to show.", "");
        } else if (!changed) {
            summary.push("The README would stay as it is.", "");
        } else {
            summary.push("The README it would write, as a diff:", "", "```diff", ...lineDiff(readme, updated), "```", "");
        }
    }

    if (problems.length > 0) {
        summary.push("**Stopped.** profile/README.md was left as it was:", "", ...problems.map((each) => `- ${each}`));
        throw new UpdateStopped(problems.map(hideToken).join(" "), summary.map(hideToken));
    }

    if (dryRun) {
        summary.push("This was a dry run, so profile/README.md wasn't changed.");
    } else if (changed) {
        writeFile(readmePath, updated);
        summary.push("profile/README.md was updated.");
    } else {
        summary.push("profile/README.md is already up to date.");
    }
    return { changed, written: changed && !dryRun, results, summary: summary.map(hideToken) };
};

const isRunDirectly = () => process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const writeSummary = (lines) => {
    console.log(lines.join("\n"));
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
    }
};

if (isRunDirectly()) {
    const dryRun = process.argv.slice(2).includes("--dry-run");
    updatePlugins({
        modioToken: process.env.MODIO_ACCESS_TOKEN,
        githubToken: process.env.RS3_PLUGINS_READ_TOKEN,
        releasesRepo: process.env.RS3_PLUGINS_REPO,
        dryRun,
    })
        .then(({ summary }) => writeSummary(summary))
        .catch((error) => {
            process.exitCode = 1;
            if (error instanceof UpdateStopped) {
                writeSummary(error.summary);
            }
            const known = error instanceof UpdateStopped || error instanceof ReadmeError;
            const message = known ? error.message : String(error?.stack ?? error);
            console.log(`::error title=Plugin versions not updated::${message.split("\n")[0]} profile/README.md was left as it was.`);
            if (!known) {
                console.error(message);
            }
        });
}
