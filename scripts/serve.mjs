import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

export async function serve(port = 4173) {
  const html = await readFile(new URL("../dist/index.html", import.meta.url));
  const server = createServer((request, response) => {
    if (!["GET", "HEAD"].includes(request.method) || !["/", "/index.html"].includes(request.url.split("?")[0])) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    response.end(request.method === "HEAD" ? undefined : html);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await serve(Number(process.env.PORT ?? 4173));
  console.log("GLASS · http://127.0.0.1:" + server.address().port + "/");
}
