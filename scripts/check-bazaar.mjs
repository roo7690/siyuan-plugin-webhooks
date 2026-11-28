// Checks the SiYuan bazaar requirements before a release or a listing PR.
// https://github.com/siyuan-note/plugin-sample — https://github.com/siyuan-note/bazaar
import {existsSync, readFileSync, statSync} from "node:fs";
import {execFileSync} from "node:child_process";

const repo = process.argv[2] || "";
const errors = [];
const plugin = JSON.parse(readFileSync("plugin.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));

if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(plugin.version || "")) errors.push(`plugin.json version "${plugin.version}" is not semver`);
if (pkg.version !== plugin.version) errors.push(`package.json version ${pkg.version} differs from plugin.json ${plugin.version}`);
if (repo && repo.split("/")[1] !== plugin.name) errors.push(`repository name ${repo} must equal plugin.json name "${plugin.name}"`);
if (repo && plugin.url !== `https://github.com/${repo}`) errors.push(`plugin.json url must be https://github.com/${repo} (is ${plugin.url})`);
if (!plugin.readme?.default || !existsSync(plugin.readme.default)) errors.push("the default README is missing");
for (const [field, limit] of [["icon", 64 * 1024], ["preview", 512 * 1024]]) {
    if (!plugin[field]) continue;
    if (!existsSync(plugin[field])) errors.push(`${field} ${plugin[field]} is missing`);
    else if (statSync(plugin[field]).size > limit) errors.push(`${field} is ${statSync(plugin[field]).size} bytes (limit ${limit})`);
}
if (!existsSync("package.zip")) {
    errors.push("package.zip is missing: run the build");
} else {
    const listing = execFileSync("unzip", ["-Z1", "package.zip"], {encoding: "utf8"}).split("\n");
    // kernel.js: this plugin works from the kernel (plugin.json "kernels").
    for (const file of ["index.js", "index.css", "kernel.js", "plugin.json", plugin.readme?.default, plugin.icon, plugin.preview]) {
        if (file && !listing.includes(file)) errors.push(`package.zip lacks ${file}`);
    }
    if (!listing.some(file => file.startsWith("i18n/"))) errors.push("package.zip lacks i18n/");
    const packed = JSON.parse(execFileSync("unzip", ["-p", "package.zip", "plugin.json"], {encoding: "utf8"}));
    if (packed.version !== plugin.version) errors.push(`package.zip is stale (version ${packed.version}): rebuild`);
}
if (errors.length) {
    console.error(`Bazaar check failed:\n  - ${errors.join("\n  - ")}`);
    process.exit(1);
}
console.log(`Bazaar check passed: ${plugin.name} ${plugin.version}`);
