import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const git = (cwd, ...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
}).trim();

// Keep the source checkout intact and start each publication from the actual
// remote branch. A competing push is rejected by the regular fast-forward check.
git(root, "fetch", "origin", "refs/heads/gh-pages:refs/remotes/origin/gh-pages");
const base = git(root, "rev-parse", "refs/remotes/origin/gh-pages");
const site = await mkdtemp(join(tmpdir(), "glass-deploy-"));
let attached = false;
try {
  git(root, "worktree", "add", "--detach", site, base);
  attached = true;
  await copyFile(join(root, "dist", "index.html"), join(site, "index.html"));
  await writeFile(join(site, ".nojekyll"), "");
  git(site, "add", "--", "index.html", ".nojekyll");
  if (git(site, "diff", "--cached", "--name-only")) {
    git(site, "commit", "-m", "Publish GLASS to GitHub Pages");
    git(site, "push", "origin", "HEAD:refs/heads/gh-pages");
    console.log("Сборка отправлена в gh-pages.");
  } else {
    console.log("Эта сборка уже опубликована в gh-pages.");
  }
} finally {
  if (attached) git(root, "worktree", "remove", "--force", site);
  await rm(site, { recursive: true, force: true });
}
