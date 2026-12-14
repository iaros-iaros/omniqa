/**
 * Node prints an ExperimentalWarning the first time node:sqlite loads. A static import cannot be filtered: the warning is
 * queued while the module graph links, before any module body runs. So the module is fetched after a listener wrapper
 * that drops just that warning and hands every other one to the listeners Node installed. `process.getBuiltinModule`
 * loads it, no `createRequire` needed.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const forward = process.listeners("warning");
  process.removeAllListeners("warning");
  process.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && warning.message.startsWith("SQLite")) return;
    for (const listener of forward) listener.call(process, warning);
  });
  return process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
}
export const { DatabaseSync } = loadSqlite();
