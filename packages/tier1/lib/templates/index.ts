/**
 * Starting points for common self-hosted services. A template only
 * pre-fills the form -- everything stays editable before saving. Bind
 * mounts and devices point at placeholder host paths; they need a
 * one-time approval on the host (`wanfwctl approve <id>`).
 */
export interface ServiceTemplate {
  key: string;
  label: string;
  description: string;
  serviceId: string;
  displayName: string;
  /** Builds the spec for the framework's base domain. */
  spec: (domain: string) => Record<string, unknown>;
}

export const SERVICE_TEMPLATES: ServiceTemplate[] = [
  {
    key: "jellyfin",
    label: "Jellyfin",
    description: "Media server. Edit the media path; add /dev/dri under Devices for hardware transcoding.",
    serviceId: "jellyfin",
    displayName: "Jellyfin",
    spec: (domain) => ({
      deploy: {
        image: "jellyfin/jellyfin:latest",
        env: { TZ: "UTC" },
        mounts: [
          { type: "volume", name: "config", target: "/config" },
          { type: "volume", name: "cache", target: "/cache" },
          { type: "bind", source: "/srv/media", target: "/media", readOnly: true },
        ],
        restart: "unless-stopped",
      },
      expose: { hostname: `jellyfin.${domain}`, backendPort: 8096, backendProtocol: "http" },
    }),
  },
  {
    key: "kavita",
    label: "Kavita",
    description: "Comics/books/manga reader. Edit the library path.",
    serviceId: "kavita",
    displayName: "Kavita",
    spec: (domain) => ({
      deploy: {
        image: "jvmilazz0/kavita:latest",
        env: { TZ: "UTC" },
        mounts: [
          { type: "volume", name: "config", target: "/kavita/config" },
          { type: "bind", source: "/srv/books", target: "/books", readOnly: true },
        ],
        restart: "unless-stopped",
      },
      expose: { hostname: `kavita.${domain}`, backendPort: 5000, backendProtocol: "http" },
    }),
  },
  {
    key: "plex",
    label: "Plex",
    description: "Media server. Set PLEX_CLAIM (from plex.tv/claim) for first-time setup and edit the media path.",
    serviceId: "plex",
    displayName: "Plex",
    spec: (domain) => ({
      deploy: {
        image: "plexinc/pms-docker:latest",
        env: { TZ: "UTC", PLEX_CLAIM: "" },
        mounts: [
          { type: "volume", name: "config", target: "/config" },
          { type: "volume", name: "transcode", target: "/transcode" },
          { type: "bind", source: "/srv/media", target: "/data", readOnly: true },
        ],
        restart: "unless-stopped",
      },
      expose: { hostname: `plex.${domain}`, backendPort: 32400, backendProtocol: "http" },
    }),
  },
  {
    key: "web",
    label: "Any web app",
    description: "Start from scratch: an image and the port it listens on.",
    serviceId: "",
    displayName: "",
    spec: (domain) => ({
      deploy: { image: "", restart: "unless-stopped" },
      expose: { hostname: `app.${domain}`, backendPort: 80, backendProtocol: "http" },
    }),
  },
];
