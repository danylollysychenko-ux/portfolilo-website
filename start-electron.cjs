// Some development tools set this flag to run Electron as plain Node.js.
// Clear it before Electron starts so the main process receives Electron APIs.
delete process.env.ELECTRON_RUN_AS_NODE;

process.argv = [
  process.execPath,
  require.resolve("electron/cli.js"),
  ".",
];

require("electron/cli.js");
