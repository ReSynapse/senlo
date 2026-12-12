// Metro config for using the boilerplate's shared src/core without a workspace.
//
// src/core lives two directories up and has no node_modules of its own. Metro
// only indexes this project and its watchFolders, so bare imports from src/core
// (`zod`, `@preact/signals-core`) are resolved as if they were imported from
// this app. That also guarantees one copy of each: if models and
// @preact/signals-react used different signals-core modules, models would
// update one reactive graph while components subscribe to another, and the UI
// would silently stop re-rendering.
//
// app.json sets experiments.tsconfigPaths to false. tsconfig.json maps
// `zod` and `@preact/signals-core` to this app's copies for `tsc`; if Metro
// applied those paths too, it would load each package through its CommonJS
// `main` instead of `exports`, bundling signals-core twice (.js and .mjs).
//
// `npm run check` bundles the app and fails if either invariant breaks.
const path = require("node:path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const coreRoot = path.resolve(projectRoot, "../../src/core");
const appEntry = path.join(projectRoot, "index.ts");

const config = getDefaultConfig(projectRoot);
const nativeMime = require("./scripts/prepare-native-mime.cjs").prepareNativeMime();

config.watchFolders = [coreRoot];
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "postal-mime" && (platform === "ios" || platform === "android")) {
    return { type: "sourceFile", filePath: nativeMime.entry };
  }
  const fromCore = context.originModulePath.startsWith(coreRoot + path.sep);
  const bare = !moduleName.startsWith(".") && !path.isAbsolute(moduleName);
  if (fromCore && bare) {
    return context.resolveRequest({ ...context, originModulePath: appEntry }, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
