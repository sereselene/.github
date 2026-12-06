// Rewrites the Plugins and For plugin developers tables in profile/README.md
// from mod.io, between their start and end markers. Everything else in the
// README is left exactly as it is. If mod.io can't be read for any mod, it
// stops before writing anything.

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

// mod.io answers these when a mod exists but the public can't see it yet:
// not accepted, not found, deleted, or no permission to view it.
const HIDDEN_MOD_ERRORS = new Set([15011, 15022, 15023, 15024]);
const ACCEPTED = 1;
const PUBLIC = 1;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const README_PATH = join(root, "profile", "README.md");
export const DATA_PATH = join(root, "data", "plugins.json");

export class ModioFailure extends Error {}
export class ReadmeError extends Error {}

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

const describeError = (body) =>
    body?.error ? ` (error ${body.error.error_ref ?? "?"}: ${body.error.message ?? "no message"})` : "";

const getJson = async ({ path, apiKey, fetchFunction, timeoutMs, what }) => {
    let response;
    try {
        response = await fetchFunction(`${MODIO_HOST}${path}?api_key=${encodeURIComponent(apiKey)}`, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        const reason = error?.name === "TimeoutError" ? `no answer within ${timeoutMs / 1000} seconds` : "the request failed";
        throw new ModioFailure(`mod.io couldn't be read for ${what}: ${reason}.`);
    }
    let body = null;
    try {
        body = await response.json();
    } catch {
        body = null;
    }
    return { status: response.status, body };
};

const fetchMod = async ({ modId, apiKey, fetchFunction, timeoutMs, what }) => {
    const { status, body } = await getJson({ path: `/games/${MODIO_GAME_ID}/mods/${modId}`, apiKey, fetchFunction, timeoutMs, what });
    if (status === 200 && body !== null && typeof body === "object") {
        return { hidden: false, mod: body };
    }
    if ((status === 403 || status === 404) && HIDDEN_MOD_ERRORS.has(body?.error?.error_ref)) {
        return { hidden: true, mod: null };
    }
    if (status === 200) {
        throw new ModioFailure(`mod.io sent something other than JSON for ${what}.`);
    }
    throw new ModioFailure(`mod.io answered ${status} for ${what}${describeError(body)}.`);
};

const fetchFileVersion = async ({ modId, fileId, apiKey, fetchFunction, timeoutMs, what }) => {
    const { status, body } = await getJson({
        path: `/games/${MODIO_GAME_ID}/mods/${modId}/files/${fileId}`,
        apiKey,
        fetchFunction,
        timeoutMs,
        what: `${what}, file ${fileId}`,
    });
    if (status !== 200 || typeof body?.version !== "string") {
        throw new ModioFailure(`mod.io answered ${status} for ${what}, file ${fileId}${describeError(body)}.`);
    }
    return body.version;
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

// The file live on Windows, Mac and Linux, ignoring source and other
// platforms. With none of the three listed, the mod's own modfile is live.
export const liveFileIdsOf = (mod) => {
    const platforms = Array.isArray(mod.platforms) ? mod.platforms : [];
    const ids = PLATFORMS.map((name) => platforms.find((entry) => entry?.platform === name)?.modfile_live).filter(
        (id) => Number.isInteger(id) && id > 0,
    );
    if (ids.length > 0) {
        return [...new Set(ids)];
    }
    return Number.isInteger(mod.modfile?.id) && mod.modfile.id > 0 ? [mod.modfile.id] : [];
};

export const readModStatus = async ({ row, apiKey, fetchFunction = fetch, timeoutMs = TIMEOUT_MS }) => {
    const what = `${row.name} (mod ${row.modId})`;
    const { hidden, mod } = await fetchMod({ modId: row.modId, apiKey, fetchFunction, timeoutMs, what });
    if (hidden) {
        return { live: false };
    }
    if (typeof mod.status !== "number" || typeof mod.visible !== "number") {
        throw new ModioFailure(`mod.io's answer for ${what} has no status or visibility.`);
    }
    if (mod.status !== ACCEPTED || mod.visible !== PUBLIC) {
        return { live: false };
    }
    const fileIds = liveFileIdsOf(mod);
    if (fileIds.length === 0) {
        return { live: false };
    }
    if (typeof mod.profile_url !== "string" || !mod.profile_url.startsWith("https://")) {
        throw new ModioFailure(`mod.io's answer for ${what} has no profile_url.`);
    }
    const versions = [];
    for (const fileId of fileIds) {
        versions.push(
            fileId === mod.modfile?.id && typeof mod.modfile?.version === "string"
                ? mod.modfile.version
                : await fetchFileVersion({ modId: row.modId, fileId, apiKey, fetchFunction, timeoutMs, what }),
        );
    }
    // If the platforms differ, show the oldest, which every player has.
    const version = versions.sort(compareVersions)[0].trim();
    if (version === "") {
        throw new ModioFailure(`mod.io's live file for ${what} has no version.`);
    }
    return { live: true, version, url: mod.profile_url };
};

const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export const renderTable = (table, rows, statuses) => {
    const lines = [`| ${TABLES[table].heading} | What it does | Version | Get it |`, "| --- | --- | --- | --- |"];
    for (const row of rows.filter((each) => each.table === table)) {
        const status = statuses.get(row.modId);
        if (status === undefined) {
            throw new ReadmeError(`There's no mod.io status for ${row.name}.`);
        }
        const name = row.link ? `[${cell(row.name)}](${row.link})` : cell(row.name);
        const version = status.live ? cell(status.version) : "";
        const getIt = status.live ? `[Plugin Hub](${status.url})` : cell(row.notLive);
        lines.push(`| ${name} | ${cell(row.description)} | ${version} | ${getIt} |`);
    }
    return lines;
};

export const replaceBetweenMarkers = (text, marker, lines) => {
    const start = `<!-- ${marker}:start -->`;
    const end = `<!-- ${marker}:end -->`;
    const startCount = text.split(start).length - 1;
    const endCount = text.split(end).length - 1;
    if (startCount !== 1 || endCount !== 1) {
        throw new ReadmeError(`profile/README.md needs exactly one ${start} and one ${end}.`);
    }
    const from = text.indexOf(start) + start.length;
    const to = text.indexOf(end);
    if (to < from) {
        throw new ReadmeError(`${end} comes before ${start} in profile/README.md.`);
    }
    return `${text.slice(0, from)}\n\n${lines.join("\n")}\n\n${text.slice(to)}`;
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

export const updatePlugins = async ({
    readmePath = README_PATH,
    dataPath = DATA_PATH,
    apiKey,
    fetchFunction = fetch,
    timeoutMs = TIMEOUT_MS,
    writeFile = writeFileSync,
}) => {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
        throw new ModioFailure("MODIO_API_KEY isn't set, so mod.io can't be read.");
    }
    const rows = parseRows(readFileSync(dataPath, "utf8"));
    const readme = readFileSync(readmePath, "utf8");
    const statuses = new Map();
    for (const row of rows) {
        statuses.set(row.modId, await readModStatus({ row, apiKey, fetchFunction, timeoutMs }));
    }
    const updated = renderReadme({ readme, rows, statuses });
    const changed = updated !== readme;
    if (changed) {
        writeFile(readmePath, updated);
    }
    const summary = [
        "### Plugin versions",
        "",
        "| Plugin | Live version |",
        "| --- | --- |",
        ...rows.map((row) => {
            const status = statuses.get(row.modId);
            return `| ${cell(row.name)} | ${status.live ? cell(status.version) : "not live"} |`;
        }),
        "",
        changed ? "profile/README.md was updated." : "profile/README.md is already up to date.",
    ];
    return { changed, summary };
};

const isRunDirectly = () => process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isRunDirectly()) {
    updatePlugins({ apiKey: process.env.MODIO_API_KEY })
        .then(({ summary }) => {
            console.log(summary.join("\n"));
            if (process.env.GITHUB_STEP_SUMMARY) {
                appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n`);
            }
        })
        .catch((error) => {
            process.exitCode = 1;
            const message = error instanceof ModioFailure || error instanceof ReadmeError ? error.message : String(error?.stack ?? error);
            console.log(`::error title=Plugin versions not updated::${message.split("\n")[0]} profile/README.md was left as it was.`);
            if (!(error instanceof ModioFailure || error instanceof ReadmeError)) {
                console.error(message);
            }
        });
}
