import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import type { PackedPackage } from "./assemble.ts";

export interface TestRegistry {
  readonly port: number;
  shutdown(): Promise<void>;
}

/** Loopback-only registry for testing real npm tarballs before public publication. */
export async function testRegistry(
  packages: PackedPackage[],
  tarballDirectory = "dist/packages",
  onTarball?: (name: string) => void,
): Promise<TestRegistry> {
  let port = 0;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
      const path = decodeURIComponent(url.pathname).slice(1);
      const tarball = packages.find((pkg) => path === pkg.filename);
      if (tarball) {
        onTarball?.(tarball.name);
        const bytes = await readFile(join(tarballDirectory, tarball.filename));
        response.writeHead(200, { "content-type": "application/octet-stream" });
        response.end(bytes);
        return;
      }
      const pkg = packages.find((pkg) => path === pkg.name);
      if (!pkg) {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("Not found");
        return;
      }
      const body = JSON.stringify({
        name: pkg.name,
        "dist-tags": { latest: pkg.version },
        versions: {
          [pkg.version]: {
            ...pkg.manifest,
            dist: {
              tarball: `http://127.0.0.1:${port}/${pkg.filename}`,
              integrity: pkg.integrity,
            },
          },
        },
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(error instanceof Error ? error.message : String(error));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address for loopback registry");
  }
  port = address.port;
  return {
    get port() {
      return port;
    },
    shutdown() {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      server.closeAllConnections();
      return closed;
    },
  };
}
