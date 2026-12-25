/**
 * Regenerates the console captures in docs/screenshots from the browser-only demo.
 *
 * Usage: node apps/operator/dist/scripts/screenshots.js <chrome-binary> [chrome-arg ...]
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDemo } from "./build-demo.js";

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const CAPTURES = [
  { name: "run-decision-desktop.png", width: 1440, height: 900 },
  { name: "run-decision-mobile.png", width: 390, height: 844 },
];
const output = resolve(import.meta.dirname, "../../docs/screenshots");

function serve(root: string): Promise<http.Server> {
  const server = http.createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const file = join(root, path === "/" ? "index.html" : path);
    try {
      const body = readFileSync(file);
      const type = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
      response.writeHead(200, { "content-type": type }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done(server)));
}

function capture(chrome: string, args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(chrome, args, {
      stdio: ["ignore", "ignore", "inherit"],
      timeout: 30_000,
    });
    child.once("error", fail);
    child.once("close", (code, signal) =>
      code === 0 ? done() : fail(new Error(`browser ended with ${signal ?? code}`)),
    );
  });
}

async function main(): Promise<void> {
  const [chrome, ...extra] = process.argv.slice(2);
  if (!chrome) throw new Error("usage: screenshots <chrome-binary> [chrome-arg ...]");
  // The demo build copies this directory, so it must exist before the first capture.
  mkdirSync(output, { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), "rae-screenshots-"));
  const server = await serve(await buildDemo(join(scratch, "demo")));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the demo server has no port");
  try {
    for (const { name, width, height } of CAPTURES) {
      await capture(chrome, [
        "--headless",
        "--hide-scrollbars",
        "--disable-gpu",
        "--no-first-run",
        "--force-color-profile=srgb",
        `--user-data-dir=${join(scratch, name)}`,
        `--window-size=${width},${height}`,
        // Real time: the page polls, so a virtual clock would never run out.
        "--timeout=3000",
        `--screenshot=${join(output, name)}`,
        ...extra,
        `http://127.0.0.1:${address.port}/`,
      ]);
      process.stdout.write(`${name}\n`);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
