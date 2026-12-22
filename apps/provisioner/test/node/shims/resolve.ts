import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../../", import.meta.url));
const SHIMS: Readonly<Record<string, string>> = {
  "cloudflare:workers": "cloudflare-workers.ts",
  "cloudflare:workflows": "cloudflare-workflows.ts",
};

/**
 * cloudflare:* for the provisioner's own files, and for nobody else. A global
 * alias also answered public code, so a server module that started to need
 * workerd kept passing here until one of its packages crashed Node. Any other
 * importer is refused by name: move that test to workerd (vitest.config.ts,
 * vitest.gmail.config.ts) instead of widening this.
 */
export function cloudflareShims() {
  return {
    name: "oa-cloudflare-shims",
    enforce: "pre" as const,
    resolveId(source: string, importer: string | undefined) {
      if (!source.startsWith("cloudflare:")) return null;
      const from = importer?.replace(/[?#].*$/, "") ?? "(no importer)";
      const file = SHIMS[source];
      if (!file || !from.startsWith(APP) || from.includes("/node_modules/"))
        throw new Error(
          `${from} imports ${source}: a Worker module cannot load in the Node suites; test it in workerd`,
        );
      return fileURLToPath(new URL(file, import.meta.url));
    },
  };
}
