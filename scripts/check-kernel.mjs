// The SiYuan kernel runs kernel.js as a classic script (goja RunScript), not an ES module:
// "export"/"import" there is a SyntaxError that only shows in the kernel log. Fail the build instead.
import {readFileSync} from "node:fs";
import {Script} from "node:vm";

const file = process.argv[2] || "dist/kernel.js";
try {
    new Script(readFileSync(file, "utf8"), {filename: file});
} catch (error) {
    console.error(`${file} is not a valid classic script for the SiYuan kernel: ${error.message}`);
    process.exit(1);
}
console.log(`${file}: valid kernel script`);
