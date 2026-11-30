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

/** wanfw's own names for each service's images, so they stay findable whatever happens to the service's tag. */
export const PIN_REPO = "wanfw-pin";
export function pinTagRef(serviceId: string, which: "current" | "previous" | "pinning"): string {
  return `${PIN_REPO}/${serviceId}:${which}`;
}

/**
 * Saves a service's pin and names its images `wanfw-pin/<service>:current`
 * (and `:previous`, the rollback target). Without a name of its own, a
 * pinned image disappears on Docker's containerd image store as soon as a
 * rebuild or pull takes its tag -- even while the service runs it -- and
 * the next reconcile would fall back to whatever the tag points at.
 */
export async function savePin(store: StateStore, docker: DockerClient, pin: ImagePinRow): Promise<void> {
  store.setImagePin(pin);
  // An image whose last name moves elsewhere is gone on the containerd store, so
  // no image may be left nameless in between: on an update the old image takes
  // `:previous` before giving up `:current`, and on a rollback (the two swap) a
  // short-lived `:pinning` name holds the new current image meanwhile.
  await nameImage(docker, pin.image_id, pin.service_id, "pinning");
  if (pin.previous_image_id) await nameImage(docker, pin.previous_image_id, pin.service_id, "previous");
  await nameImage(docker, pin.image_id, pin.service_id, "current");
  await dropPinName(docker, pin.service_id, "pinning");
  if (!pin.previous_image_id) await dropPinName(docker, pin.service_id, "previous");
}

/** Drops one of wanfw's names for a service's image (the image itself goes too if nothing else names or uses it). */
export async function dropPinName(docker: DockerClient, serviceId: string, which: "current" | "previous" | "pinning"): Promise<void> {
  try {
    await docker.untagImage(pinTagRef(serviceId, which));
  } catch {
    // not there, or still in use under its last name: either way nothing to do
  }
}

async function nameImage(docker: DockerClient, imageId: string, serviceId: string, which: "current" | "previous" | "pinning"): Promise<void> {
  try {
    await docker.tagImage(imageId, `${PIN_REPO}/${serviceId}`, which);
  } catch {
    // The image is already gone (e.g. a previous image that was cleaned up): a rollback re-downloads it if it can.
  }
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
    if (await deps.docker.inspectImage(pin.image_id)) {
      // Pins saved before wanfw named its images get their names here, once.
      if (!(await deps.docker.inspectImage(pinTagRef(serviceId, "current")))) await savePin(deps.store, deps.docker, pin);
      return { image: resolvedFromPin(pin), pin };
    }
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
        await savePin(deps.store, deps.docker, adopted);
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
  await savePin(deps.store, deps.docker, resolved);
  return { image: resolvedFromPin(resolved), pin: resolved, pinned: "resolved" };
}
