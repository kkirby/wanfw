import { afterEach, describe, expect, it } from "vitest";
import { ensureContainer, ensureNetwork } from "../execute/ensure.js";
import { makeHarness, type Harness } from "./test-harness.js";

describe("image pins: a service only changes version when its pin moves", () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    await Promise.all(harnesses.splice(0).map((h) => h.cleanup()));
  });
  async function harness(): Promise<Harness> {
    const h = await makeHarness();
    harnesses.push(h);
    return h;
  }

  it("first deploy pulls the tag, pins the exact image, and creates the container from its digest", async () => {
    const h = await harness();
    const v1 = h.docker.publish("linuxserver/jellyfin:latest", "v1");
    h.services.set("jellyfin", { image: "linuxserver/jellyfin:latest" });
    await h.reconcile();

    const pin = h.store.getImagePin("jellyfin")!;
    expect(pin).toMatchObject({ ref: "linuxserver/jellyfin:latest", image_id: v1.id, digest: `linuxserver/jellyfin@${v1.digest}`, source: "resolved" });
    expect(h.docker.containers.get("wanfw_jellyfin")!.imageId).toBe(v1.id);
    expect(h.docker.createdContainers.at(-1)!.image).toBe(`linuxserver/jellyfin@${v1.digest}`);

    await h.reconcile();
    expect(h.docker.createdContainers).toHaveLength(1); // second run: nothing to do
  });

  it("upgrading from a wanfw without pins adopts the running image -- nothing restarts", async () => {
    const h = await harness();
    const v1 = h.docker.publish("linuxserver/kavita", "v1");
    // What an older wanfw left behind: the same container, created straight from the tag.
    await ensureNetwork(h.docker, "wanfw_svc_kavita", { service: "kavita", plan: "old" });
    await ensureContainer(h.docker, "wanfw_kavita", { image: "linuxserver/kavita", networks: ["wanfw_svc_kavita"] }, { service: "kavita", plan: "old" });
    const before = h.docker.containers.get("wanfw_kavita")!.id;
    // Since then the tag moved locally (someone pulled a newer image).
    h.docker.publish("linuxserver/kavita", "v2");
    await h.docker.pullImage("linuxserver/kavita");

    h.services.set("kavita", { image: "linuxserver/kavita" });
    await h.reconcile();

    expect(h.store.getImagePin("kavita")).toMatchObject({ image_id: v1.id, source: "adopted" });
    expect(h.docker.containers.get("wanfw_kavita")!.id).toBe(before);
  });

  it("a rebuilt or re-pulled tag doesn't change a running service; moving the pin does", async () => {
    const h = await harness();
    const v1 = h.docker.buildLocal("puppy-points:latest", "v1");
    h.services.set("puppy", { image: "puppy-points:latest" });
    await h.reconcile();
    expect(h.store.getImagePin("puppy")).toMatchObject({ image_id: v1, digest: null });
    expect(h.docker.createdContainers.at(-1)!.image).toBe(v1); // no registry digest: created by id

    const v2 = h.docker.buildLocal("puppy-points:latest", "v2");
    await h.reconcile();
    expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v1);

    h.store.setImagePin({ ...h.store.getImagePin("puppy")!, image_id: v2, source: "update" });
    await h.reconcile();
    expect(h.docker.containers.get("wanfw_puppy")!.imageId).toBe(v2);
  });

  it("changing the service's image name re-pins to the new image", async () => {
    const h = await harness();
    h.docker.publish("jellyfin/jellyfin:10.9", "a");
    const b = h.docker.publish("jellyfin/jellyfin:10.10", "b");
    h.services.set("jellyfin", { image: "jellyfin/jellyfin:10.9" });
    await h.reconcile();
    h.services.set("jellyfin", { image: "jellyfin/jellyfin:10.10" });
    await h.reconcile();
    expect(h.store.getImagePin("jellyfin")).toMatchObject({ ref: "jellyfin/jellyfin:10.10", image_id: b.id, previous_image_id: null });
    expect(h.docker.containers.get("wanfw_jellyfin")!.imageId).toBe(b.id);
  });

  it("a pinned image removed outside wanfw is downloaded again by digest, not swapped for whatever the tag is now", async () => {
    const h = await harness();
    const v1 = h.docker.publish("nginx:1.27", "v1");
    h.services.set("web", { image: "nginx:1.27" });
    await h.reconcile();
    h.docker.publish("nginx:1.27", "v2"); // the registry moved on
    // Someone pruned the image (the fake keeps the registry's history of v1 by digest).
    h.docker.images.delete(v1.id);
    h.docker.registry.set("nginx:1.27-old", v1);
    await h.reconcile();
    expect(h.store.getImagePin("web")!.image_id).toBe(v1.id);
    expect(h.docker.pullCalls).toContain(`nginx@${v1.digest}`);
  });
});
