"use strict";
// EdgeJS 0.1.4 requests process exit but returns to the current JS stack.
// Unwind that stack as well, so a failed precondition cannot continue execution.
const originalExit = process.exit.bind(process);
const exits = new WeakSet();
const isExit = (error) =>
  error !== null && typeof error === "object" && exits.has(error);
globalThis.__wasmdboxCliIsExit = isExit;
process.exit = (code) => {
  const exitCode = code === undefined ? (process.exitCode ?? 0) : code;
  const error = new Error("Packaged CLI exited");
  exits.add(error);
  originalExit(exitCode);
  throw error;
};
function configureCommand(command) {
  command.exitOverride((error) => process.exit(error.exitCode));
  for (const child of command.commands) configureCommand(child);
}
function finish(error) {
  if (isExit(error)) return;
  console.error(error instanceof Error ? error.message : String(error));
  originalExit(1);
}
process.on("uncaughtException", finish);
process.on("unhandledRejection", finish);
module.exports = { configureCommand, finish };
