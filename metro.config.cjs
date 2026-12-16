// The shared engine imports its own files with explicit ".ts" extensions (needed by Node's test runner).
// Strip the extension for Metro so resolution never depends on Metro's handling of explicit .ts imports.
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const name = moduleName.startsWith('.') && /\.tsx?$/.test(moduleName) ? moduleName.replace(/\.tsx?$/, '') : moduleName;
  return context.resolveRequest(context, name, platform);
};
module.exports = config;
