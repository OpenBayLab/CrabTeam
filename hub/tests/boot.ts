import { startHub, writeLayout, type LayoutOptions } from "../src/bootstrap.js";
import { createStore } from "../src/store/index.js";

export const edgeLayout: LayoutOptions = {
  publicUrl: "http://127.0.0.1:18101",
  mode: "edge",
  port: 18101,
  host: "127.0.0.1",
  name: "crabteam-default-hub",
  access_token_ttl_seconds: 3600,
  long_poll_wait_seconds: 25,
  presence_timeout_seconds: 60,
  max_upload_mb: 200,
  event_ring_size: 1000,
};

export async function bootEdgeHub(dir: string, opts: {
  listenPort?: number;
  now?: () => number;
  access_token_ttl_seconds?: number;
  max_upload_mb?: number;
  publicUrl?: string;
} = {}) {
  await writeLayout(createStore(dir), {
    ...edgeLayout,
    ...(opts.publicUrl ? { publicUrl: opts.publicUrl } : {}),
    ...(opts.access_token_ttl_seconds ? { access_token_ttl_seconds: opts.access_token_ttl_seconds } : {}),
    ...(opts.max_upload_mb ? { max_upload_mb: opts.max_upload_mb } : {}),
  });
  return startHub({ dataRoot: dir, listenPort: opts.listenPort ?? 0, now: opts.now });
}
