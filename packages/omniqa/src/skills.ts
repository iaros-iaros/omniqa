import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** The markdown skills shipped with the package (read-only); the kernel loads one as the start of a role's system prompt. */
export const SKILLS_DIR = fileURLToPath(new URL("../skills/", import.meta.url));

export async function listSkills(): Promise<string[]> {
  return (await readdir(SKILLS_DIR)).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).toSorted();
}

/** The text of a shipped skill by name, e.g. `qa-agent`. */
export async function loadSkill(name: string): Promise<string> {
  const names = await listSkills();
  if (!names.includes(name)) throw new Error(`unknown skill ${JSON.stringify(name)}; shipped: ${names.join(", ")}`);
  return readFile(`${SKILLS_DIR}${name}.md`, "utf8");
}
