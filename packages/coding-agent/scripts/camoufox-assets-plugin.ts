import * as path from "node:path";
import type { BunPlugin } from "bun";

/** The generators Camoufox loads use __dirname/data_files, which no longer exists in either bundle. */
export const camoufoxAssetsPlugin: BunPlugin = {
	name: "oms-camoufox-assets",
	setup(build) {
		const prefix = "oms-camoufox-asset:";
		const wrapperSuffix = ".oms-camoufox-wrapper.js";
		build.onLoad(
			{
				filter:
					/[/\\](?:fingerprint-generator[/\\]fingerprint-generator|header-generator[/\\]header-generator)\.js$/,
			},
			async ({ path: modulePath }) => {
				const source = await Bun.file(modulePath).text();
				// Leave the CommonJS modules and their data readers intact; change only their file path inputs.
				const contents = source.replace(/`\$\{__dirname\}\/data_files\/([\w.-]+)`/g, (_, name: string) => {
					const file = path.join(path.dirname(modulePath), "data_files", name);
					return `require(${JSON.stringify(prefix + file)}).default`;
				});
				return { contents, loader: "js" };
			},
		);
		// Bun --compile aliases a wrapper to the asset when both have the same path, even across namespaces.
		build.onResolve({ filter: /^oms-camoufox-asset:/ }, args => ({
			path: args.path.slice(prefix.length) + wrapperSuffix,
			namespace: "oms-camoufox-asset",
		}));
		build.onLoad({ filter: /.*/, namespace: "oms-camoufox-asset" }, args => ({
			contents: `import * as path from "node:path";\nimport asset from ${JSON.stringify(args.path.slice(0, -wrapperSuffix.length))} with { type: "file" };\nexport default path.resolve(import.meta.dir, asset);`,
			loader: "js",
		}));
	},
};
