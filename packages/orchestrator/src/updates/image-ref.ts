import type { ImageInfo } from "../execute/docker-client.js";

/**
 * Image names the way Docker prints them ("familiar" form): Docker Hub
 * images without `docker.io/` or `library/`, e.g. `nginx`,
 * `linuxserver/jellyfin`, `ghcr.io/foo/bar`, `localhost:5000/app`.
 */
function familiar(repo: string): string {
  let r = repo;
  if (r.startsWith("docker.io/")) r = r.slice("docker.io/".length);
  else if (r.startsWith("index.docker.io/")) r = r.slice("index.docker.io/".length);
  if (r.startsWith("library/") && !r.slice("library/".length).includes("/")) r = r.slice("library/".length);
  return r;
}

/** The repository part of an image reference: `localhost:5000/app:1.2@sha256:...` -> `localhost:5000/app`. */
export function repoOf(ref: string): string {
  const at = ref.indexOf("@");
  const withoutDigest = at === -1 ? ref : ref.slice(0, at);
  const lastSlash = withoutDigest.lastIndexOf("/");
  const colon = withoutDigest.indexOf(":", lastSlash + 1);
  return familiar(colon === -1 ? withoutDigest : withoutDigest.slice(0, colon));
}

/**
 * True when a `repo@sha256:...` digest doesn't prove the image came from a
 * registry. On Docker's containerd image store an image's id is its
 * manifest digest and every tagged image gets a matching digest, local
 * builds included. On the classic store a registry digest (of the
 * manifest) never equals the image id (of the config).
 */
export function digestMayBeLocal(digest: string, imageId: string): boolean {
  return digestHash(digest) === imageId;
}

/** The `sha256:...` part of `repo@sha256:...` (or the input, if it's already bare). */
export function digestHash(digestRef: string): string {
  const at = digestRef.indexOf("@");
  return at === -1 ? digestRef : digestRef.slice(at + 1);
}

/** The image's registry digest for `ref`'s repository (`repo@sha256:...`), or null if it wasn't pulled from there (e.g. built locally). */
export function digestFor(image: ImageInfo, ref: string): string | null {
  const repo = repoOf(ref);
  return image.repoDigests.find((d) => repoOf(d) === repo) ?? null;
}

/** True if `registryDigest` (a bare `sha256:...`) is one this image was pulled as, under `ref`'s repository. */
export function imageHasDigest(image: ImageInfo, ref: string, registryDigest: string): boolean {
  const repo = repoOf(ref);
  return image.repoDigests.some((d) => repoOf(d) === repo && digestHash(d) === registryDigest);
}

/** `sha256:3f4e9a...` -> `3f4e9a1b2c3d` (Docker's own short form). */
export function shortId(idOrDigest: string | null | undefined): string {
  if (!idOrDigest) return "";
  const hash = digestHash(idOrDigest);
  return (hash.startsWith("sha256:") ? hash.slice(7) : hash).slice(0, 12);
}
