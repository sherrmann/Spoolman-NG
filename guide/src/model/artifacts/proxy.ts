import type { WizardConfig } from "../config";
import { renderFragment } from "../fragments";
import { CADDY_UPSTREAM_PLACEHOLDER, HOSTNAME_PLACEHOLDER, NGINX_UPSTREAM_PLACEHOLDER } from "../placeholders";
import type { Artifact } from "../types";

/**
 * Caddy and nginx use standalone snippets. Traefik uses Compose labels.
 */
export function proxyArtifact(cfg: WizardConfig): Artifact | null {
  if (cfg.proxy === "caddy") {
    return {
      id: "proxy-caddy",
      filename: "Caddyfile",
      language: "caddy",
      title: "Caddyfile",
      content: cfg.subPath
        ? renderFragment("caddy-subpath.Caddyfile", {
            HOSTNAME: "example.com",
            SUB_PATH: cfg.subPath,
            UPSTREAM: CADDY_UPSTREAM_PLACEHOLDER,
          })
        : renderFragment("caddy.Caddyfile", {
            HOSTNAME: HOSTNAME_PLACEHOLDER,
            UPSTREAM: CADDY_UPSTREAM_PLACEHOLDER,
          }),
    };
  }
  if (cfg.proxy === "nginx") {
    return {
      id: "proxy-nginx",
      filename: "spoolman-nginx.conf",
      language: "nginx",
      title: "nginx — inside your server { } block",
      content: cfg.subPath
        ? renderFragment("nginx-subpath-location.conf", {
            SUB_PATH: cfg.subPath,
            UPSTREAM: NGINX_UPSTREAM_PLACEHOLDER,
          })
        : renderFragment("nginx-location.conf", { UPSTREAM: NGINX_UPSTREAM_PLACEHOLDER }),
    };
  }
  return null;
}
