import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import ts from "typescript";

export function loadModule(name, dependencies = {}, globals = {}) {
    const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
    const code = ts.transpileModule(source, {
        compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019},
    }).outputText;
    const exports = {};
    runInNewContext(code, {exports, require: name => {
        if (!(name in dependencies)) throw new Error(`Unexpected dependency ${name}`);
        return dependencies[name];
    }, ...globals});
    return exports;
}

export const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
