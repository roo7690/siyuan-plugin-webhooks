// Kernel part: a classic script run by the SiYuan kernel (goja).
const path = require("path");
const {EsbuildPlugin} = require("esbuild-loader");

module.exports = (env, argv) => {
    const production = argv.mode === "production";
    return {
        mode: argv.mode || "development",
        watch: !production,
        devtool: production ? false : "inline-source-map",
        entry: {[production ? "dist/kernel" : "kernel"]: "./src/kernel.ts"},
        // The kernel runs kernel.js as a classic script: a plain bundle, no ES module syntax.
        output: {filename: "[name].js", path: path.resolve(__dirname), iife: true},
        externals: {siyuan: "siyuan"},
        optimization: {minimize: production, minimizer: [new EsbuildPlugin()]},
        resolve: {extensions: [".ts", ".js", ".json"]},
        module: {
            rules: [{
                test: /\.ts$/,
                include: [path.resolve(__dirname, "src")],
                use: [{loader: "esbuild-loader", options: {target: "esnext"}}],
            }],
        },
        performance: {hints: false},
    };
};
