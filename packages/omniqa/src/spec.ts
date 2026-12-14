// The entry of a test process: omniqa test starts one for each spec file (runner.ts), on that file's path. The file is
// loaded, which declares its tests; the copy of omniqa/test it imported then runs them, and the process ends, whatever
// a test left open (a server, a timer). A file that does not load says why on stderr and exits 1: the runner reports
// that as the file's own failure.
import { pathToFileURL } from "node:url";

/** The end of the process, once what it wrote is with the runner: a pipe takes its last pieces after the write returns. */
const end = (code: number): void => {
  process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
};

try {
  await import(pathToFileURL(process.argv[2] as string).href);
  await (globalThis as { [key: symbol]: (() => Promise<void>) | undefined })[Symbol.for("omniqa.run")]?.();
  end(0);
} catch (err) {
  console.error(err instanceof Error ? err.stack ?? `${err.name}: ${err.message}` : String(err));
  end(1);
}
