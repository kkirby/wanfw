export interface RouteEntry {
  serviceId: string;
  hostname: string;
  backendPort: number;
  backendProtocol: string;
  /** This route's own cert (the orchestrator picks one per route); absent -> `cert`, else `tls internal`. */
  tls?: CertPaths;
}

export interface CertPaths {
  certPath: string;
  keyPath: string;
}

export interface RenderInput {
  routes: RouteEntry[];
  /** Default cert: the :443 catch-all's, and any route without its own `tls`. Undefined -> `tls internal`. */
  cert?: CertPaths;
}

export interface RenderOutput {
  filename: string;
  content: string;
  reloadCmd: string[];
}
