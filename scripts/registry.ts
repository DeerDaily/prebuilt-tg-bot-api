import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { command } from "./command.ts";
import type { PackedPackage } from "./manifests.ts";
import { PACKAGES_DIR } from "./release.ts";
import { PACKAGE_SCOPE } from "./targets.ts";
import { closeServer } from "./test-helpers.ts";

export interface TestRegistry {
  readonly port: number;
  shutdown(): Promise<void>;
}

/** Loopback-only registry for testing real npm tarballs before public publication. */
export async function testRegistry(
  packages: PackedPackage[],
  tarballDirectory = PACKAGES_DIR,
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
      return closeServer(server);
    },
  };
}

export interface InstalledFromTestRegistry {
  npmrc: string;
  registryUrl: string;
  env: Record<string, string>;
}

/**
 * Configures a consumer directory against a loopback test registry and runs an
 * isolated `npm install --ignore-scripts --no-audit --no-fund`.
 */
export async function installFromTestRegistry(
  registry: TestRegistry,
  options: {
    directory: string;
    packageSpec: string;
    cacheDir: string;
  },
): Promise<InstalledFromTestRegistry> {
  await mkdir(options.directory, { recursive: true });
  const registryUrl = `http://127.0.0.1:${registry.port}/`;
  const npmrc = join(options.directory, ".npmrc");
  await writeFile(
    npmrc,
    `registry=${registryUrl}\n${PACKAGE_SCOPE}:registry=${registryUrl}\n`,
  );
  await writeFile(
    join(options.directory, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  const env = {
    NPM_CONFIG_REGISTRY: registryUrl,
    NPM_CONFIG_USERCONFIG: npmrc,
    NPM_CONFIG_CACHE: options.cacheDir,
  };
  await command(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      options.packageSpec,
    ],
    { cwd: options.directory, env },
  );
  return { npmrc, registryUrl, env };
}

/**
 * Configures a Deno workspace directory with a scoped `.npmrc` pointing at the
 * loopback test registry.
 */
export async function configureDenoTestRegistry(
  registry: TestRegistry,
  directory: string,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  // Deno discovers local .npmrc files relative to a workspace manifest.
  await writeFile(join(directory, "deno.json"), "{}\n");
  await writeFile(
    join(directory, ".npmrc"),
    `${PACKAGE_SCOPE}:registry=http://127.0.0.1:${registry.port}/\n`,
  );
}
