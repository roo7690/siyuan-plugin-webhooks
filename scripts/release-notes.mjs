// Prints the CHANGELOG section of a version (release notes).
import {readFileSync} from "node:fs";

const version = process.argv[2];
const lines = readFileSync("CHANGELOG.md", "utf8").split("\n");
const start = lines.findIndex(line => new RegExp(`^##\\s+v?${version.replace(/\./g, "\\.")}\\b`).test(line));
if (start < 0) {
    console.error(`CHANGELOG.md has no "## ${version}" section`);
    process.exit(1);
}
const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
console.log(lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim());
