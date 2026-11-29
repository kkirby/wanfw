import type { DockerClient } from "../execute/docker-client.js";
import type { ImagePinRow, StateStore } from "../state-store/store.js";
import { digestFor } from "./image-ref.js";

/** What EXECUTE creates a service container from: a name Docker resolves to exactly `id`. */
export interface ResolvedImage {
  /** `repo@sha256:...` when the image came from a registry (readable in `docker ps`), else the image id. */
  createRef: string;
  id: string;
}

export function resolvedFromPin(pin: Pick<ImagePinRow, "image_id" | "digest">): ResolvedImage {
  return { createRef: pin.digest ?? pin.image_id, id: pin.image_id };
}

export interface ResolveImageDeps {
  store: StateStore;
  docker: DockerClient;
  now?: () => Date;
}

export interface ResolveImageResult {
  image: ResolvedImage;
  pin: ImagePinRow;
  /** Set when this call created or replaced the pin (adopted from the running container, first deploy, image name changed, pinned image vanished). */
  pinned?: ImagePinRow["source"];
}

/**
 * The exact image a service's container is created from. A service only
 * changes version when its pin changes -- the updater moves it, or the
 * service asks for a different image -- never because its tag happens to
 * point somewhere new locally (someone ran `docker pull`, or a rebuild).
 *
 * No pin yet (first deploy, or the first run after upgrading to a wanfw
 * with pins): if a container already runs this exact image name, adopt
 * the image it's actually running, so nothing restarts; otherwise use the
 * local image for the tag, pulling it if Docker doesn't have it.
 */
export async function resolveServiceImage(
  deps: ResolveImageDeps,
  serviceId: string,
  ref: string,
  containerName: string,
): Promise<ResolveImageResult> {
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  const pin = deps.store.getImagePin(serviceId);

  if (pin && pin.ref === ref) {
    if (await deps.docker.inspectImage(pin.image_id)) return { image: resolvedFromPin(pin), pin };
    // The pinned image was removed outside wanfw (e.g. `docker image prune -a`).
    // A registry image can be fetched again by its digest.
    if (pin.digest) {
      try {
        await deps.docker.pullImage(pin.digest);
        if (await deps.docker.inspectImage(pin.image_id)) return { image: resolvedFromPin(pin), pin };
      } catch {
        // fall through: re-resolve from the tag
      }
    }
  }

  if (!pin) {
    const running = await deps.docker.inspectContainer(containerName);
    if (running?.imageId && running.image === ref) {
      const image = await deps.docker.inspectImage(running.imageId);
      if (image) {
        const adopted: ImagePinRow = {
          service_id: serviceId,
          ref,
          image_id: image.id,
          digest: digestFor(image, ref),
          pinned_at: now(),
          source: "adopted",
          previous_image_id: null,
          previous_digest: null,
        };
        deps.store.setImagePin(adopted);
        return { image: resolvedFromPin(adopted), pin: adopted, pinned: "adopted" };
      }
    }
  }

  let image = await deps.docker.inspectImage(ref);
  if (!image) {
    await deps.docker.pullImage(ref);
    image = await deps.docker.inspectImage(ref);
    if (!image) throw new Error(`pulled ${ref}, but Docker doesn't have it afterwards`);
  }
  const resolved: ImagePinRow = {
    service_id: serviceId,
    ref,
    image_id: image.id,
    digest: digestFor(image, ref),
    pinned_at: now(),
    source: "resolved",
    previous_image_id: null,
    previous_digest: null,
  };
  deps.store.setImagePin(resolved);
  return { image: resolvedFromPin(resolved), pin: resolved, pinned: "resolved" };
}
