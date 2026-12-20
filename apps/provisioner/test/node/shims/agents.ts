import { DurableObject } from "./cloudflare-workers.js";

// The server's AssistantAgent extends Agent from the Cloudflare `agents` SDK,
// which imports `cloudflare:workers` from node_modules (bypassing Vite's
// alias in Node). Node sign-in tests import server modules without running it.
export class Agent<E = unknown, _S = unknown> extends DurableObject<E> {}
