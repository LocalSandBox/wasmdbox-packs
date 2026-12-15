"use strict";
const { configureCommand, finish } = require("./pack-runtime.cjs");
(async () => {
  const { program } = require("./bin/confluence.js");
  configureCommand(program);
  if (process.argv.length <= 2) {
    program.outputHelp();
    return;
  }
  await program.parseAsync(process.argv);
})().catch(finish);
