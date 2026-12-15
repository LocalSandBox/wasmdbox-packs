"use strict";
const { configureCommand, finish } = require("./pack-runtime.cjs");
(async () => {
  const Factory = require("./lib/factory");
  const { createRootCommand } = require("./bin/root");
  const program = await createRootCommand(
    new Factory(),
    require("./package.json").version,
  );
  configureCommand(program);
  if (process.argv.length <= 2) {
    program.outputHelp();
    return;
  }
  await program.parseAsync(process.argv);
})().catch(finish);
