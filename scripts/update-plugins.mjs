// Rewrites the Plugins and For plugin developers tables in profile/README.md
// from mod.io, between their start and end markers. Everything else in the
// README is left exactly as it is.
//
// It stops, and writes nothing, when mod.io can't be read for any mod, or when
// a plugin shown as on the Plugin Hub would come off the page. Taking a plugin
// off the page is a hand edit only. With --dry-run it shows what it would
// write and writes nothing.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// RuneScape's game id on mod.io, from the address of its logo on
// https://mod.io/g/runescape (thumb.modcdn.io/games/327e/13295/...).
export const MODIO_GAME_ID = 13295;
export const MODIO_HOST = `https://g-${MODIO_GAME_ID}.modapi.io/v1`;
export const PLATFORMS = Object.freeze(["windows", "mac", "linux"]);
export const TIMEOUT_MS = 15000;

export const TABLES = Object.freeze({
    plugins: { marker: "plugins", heading: "Plugin" },
    libraries: { marker: "libraries", heading: "Library" },
});

const ACCEPTED = 1;
const PUBLIC = 1;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const README_PATH = join(root, "profile", "README.md");
export const DATA_PATH = join(root, "data", "plugins.json");

export class ModioFailure extends Error {}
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
    }
    return rows;
};

// One GET. Never throws for anything mod.io or the network does: the answer,
// or why there wasn't one, goes back to be explained.
const getJson = async ({ path, apiKey, fetchFunction, timeoutMs }) => {
    let response;
    try {
        response = await fetchFunction(`${MODIO_HOST}${path}?api_key=${encodeURIComponent(apiKey)}`, {
            headers: { accept: "application/json" },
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

const errorRefOf = (body) => body?.error?.error_ref ?? null;
const errorMessageOf = (body) => (typeof body?.error?.message === "string" ? body.error.message : null);

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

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

const describeAnswer = (answer) => {
    if (answer.httpStatus === null) {
        return `mod.io couldn't be reached: ${answer.problem}`;
    }
    const ref = errorRefOf(answer.body);
    const message = errorMessageOf(answer.body);
    return `mod.io answered ${answer.httpStatus}${ref === null ? "" : `, error_ref ${ref}`}${message === null ? "" : `: ${message}`}`;
};

// Reads one mod and says why it's live, not live, or couldn't be told.
// state is "live", "not live" or "failed"; rule is the reason in words.
export const readModStatus = async ({ row, apiKey, fetchFunction = fetch, timeoutMs = TIMEOUT_MS }) => {
    const answer = await getJson({ path: `/games/${MODIO_GAME_ID}/mods/${row.modId}`, apiKey, fetchFunction, timeoutMs });
    const mod = answer.httpStatus === 200 && isObject(answer.body) ? answer.body : null;
    const details = {
        httpStatus: answer.httpStatus,
        errorRef: errorRefOf(answer.body),
        status: mod?.status ?? null,
        visible: mod?.visible ?? null,
        platforms: platformsOf(mod),
        modfile: isObject(mod?.modfile) ? { id: mod.modfile.id ?? null, version: mod.modfile.version ?? null } : null,
    };
    const result = (state, rule, extra = {}) => ({ name: row.name, modId: row.modId, state, rule, details, ...extra });

    if (answer.httpStatus !== 200) {
        return result("failed", describeAnswer(answer));
    }
    if (mod === null) {
        return result("failed", "mod.io answered 200 with something other than a JSON object");
    }
    if (typeof mod.status !== "number" || typeof mod.visible !== "number") {
        return result("failed", "mod.io's answer has no status or visible");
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
        return result("failed", "accepted, public and with a live file, but mod.io's answer has no profile_url to link");
    }
    const versions = [];
    for (const fileId of files.ids) {
        if (fileId === mod.modfile?.id && typeof mod.modfile?.version === "string") {
            versions.push(mod.modfile.version);
            continue;
        }
        const fileAnswer = await getJson({
            path: `/games/${MODIO_GAME_ID}/mods/${row.modId}/files/${fileId}`,
            apiKey,
            fetchFunction,
            timeoutMs,
        });
        if (fileAnswer.httpStatus !== 200 || typeof fileAnswer.body?.version !== "string") {
            return result("failed", `the live file ${fileId} couldn't be read: ${describeAnswer(fileAnswer)}`);
        }
        versions.push(fileAnswer.body.version);
    }
    // If the platforms differ, show the oldest, which every player has.
    const version = versions.sort(compareVersions)[0].trim();
    if (version === "") {
        return result("failed", "the live file has no version");
    }
    return result("live", `accepted and public, with the live file from ${files.from}`, { version, url: mod.profile_url });
};

const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export const renderTable = (table, rows, statuses) => {
    const lines = [`| ${TABLES[table].heading} | What it does | Version | Get it |`, "| --- | --- | --- | --- |"];
    for (const row of rows.filter((each) => each.table === table)) {
        const status = statuses.get(row.modId);
        if (status === undefined) {
            throw new ReadmeError(`There's no mod.io status for ${row.name}.`);
        }
        const live = status.state === "live";
        const name = row.link ? `[${cell(row.name)}](${row.link})` : cell(row.name);
        const version = live ? cell(status.version) : "";
        const getIt = live ? `[Plugin Hub](${status.url})` : cell(row.notLive);
        lines.push(`| ${name} | ${cell(row.description)} | ${version} | ${getIt} |`);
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
    "| Mod | HTTP | error_ref | status | visible | platforms | modfile | Decision |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(({ name, modId, state, rule, details }) =>
        [
            `${name} (${modId})`,
            details.httpStatus ?? "no answer",
            details.errorRef ?? "none",
            details.status ?? "none",
            details.visible ?? "none",
            describePlatforms(details.platforms),
            details.modfile === null ? "none" : `${details.modfile.id ?? "no id"}, version ${details.modfile.version ?? "none"}`,
            `**${state}**: ${rule}`,
        ]
            .map(cell)
            .reduce((line, each) => `${line} ${each} |`, "|"),
    ),
];

export const updatePlugins = async ({
    readmePath = README_PATH,
    dataPath = DATA_PATH,
    apiKey,
    fetchFunction = fetch,
    timeoutMs = TIMEOUT_MS,
    writeFile = writeFileSync,
    dryRun = false,
}) => {
    const title = dryRun ? "### Plugin versions, dry run" : "### Plugin versions";
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
        const message = "MODIO_API_KEY isn't set, so mod.io can't be read.";
        throw new UpdateStopped(message, [title, "", `**Stopped.** ${message} profile/README.md was left as it was.`]);
    }
    // Any api_key value in an address is hidden, and so is the key itself
    // wherever else it appears. mod.io keys are 32 characters, so a key this
    // long can't match ordinary words.
    const hideKey = (line) => {
        const withoutAddresses = line.replace(/api_key=[^&\s)"'`]*/g, "api_key=***");
        return apiKey.length >= 8 ? withoutAddresses.split(apiKey).join("***") : withoutAddresses;
    };
    const rows = parseRows(readFileSync(dataPath, "utf8"));
    const readme = readFileSync(readmePath, "utf8");
    const liveOnPage = liveNamesOnPage(readme);

    const results = [];
    for (const row of rows) {
        results.push(await readModStatus({ row, apiKey, fetchFunction, timeoutMs }));
    }

    const problems = [
        ...results.filter((each) => each.state === "failed").map((each) => `${each.name}: ${each.rule}.`),
        ...results
            .filter((each) => each.state === "not live" && liveOnPage.has(each.name))
            .map(
                (each) =>
                    `${each.name} is on the Plugin Hub on the page, but this read says not live: ${each.rule}. ` +
                    "Taking a plugin off the page is a hand edit only.",
            ),
    ];

    const summary = [title, "", ...reasonLines(results), ""];
    const canRender = results.every((each) => each.state !== "failed");
    const updated = canRender
        ? renderReadme({ readme, rows, statuses: new Map(results.map((each) => [each.modId, each])) })
        : null;
    const changed = updated !== null && updated !== readme;

    if (dryRun) {
        if (updated === null) {
            summary.push("A mod couldn't be read, so there's no README to show.", "");
        } else if (!changed) {
            summary.push("The README would stay as it is.", "");
        } else {
            summary.push("The README it would write, as a diff:", "", "```diff", ...lineDiff(readme, updated), "```", "");
        }
    }

    if (problems.length > 0) {
        summary.push("**Stopped.** profile/README.md was left as it was:", "", ...problems.map((each) => `- ${each}`));
        throw new UpdateStopped(problems.map(hideKey).join(" "), summary.map(hideKey));
    }

    if (dryRun) {
        summary.push("This was a dry run, so profile/README.md wasn't changed.");
    } else if (changed) {
        writeFile(readmePath, updated);
        summary.push("profile/README.md was updated.");
    } else {
        summary.push("profile/README.md is already up to date.");
    }
    return { changed, written: changed && !dryRun, results, summary: summary.map(hideKey) };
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
    updatePlugins({ apiKey: process.env.MODIO_API_KEY, dryRun })
        .then(({ summary }) => writeSummary(summary))
        .catch((error) => {
            process.exitCode = 1;
            if (error instanceof UpdateStopped) {
                writeSummary(error.summary);
            }
            const known = error instanceof UpdateStopped || error instanceof ReadmeError || error instanceof ModioFailure;
            const message = known ? error.message : String(error?.stack ?? error);
            console.log(`::error title=Plugin versions not updated::${message.split("\n")[0]} profile/README.md was left as it was.`);
            if (!known) {
                console.error(message);
            }
        });
}
