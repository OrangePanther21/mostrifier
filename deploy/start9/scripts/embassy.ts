// StartOS script procedures (Deno) for config & migrations
import {
  compat,
  types as T,
  YAML
} from "https://deno.land/x/embassyd_sdk@v0.3.4.3.0-alpha1/mod.ts";

export const getConfig: T.ExpectedExports.getConfig = compat.getConfig({
  "web-auth-token": {
    type: "string",
    name: "Web UI Authentication Token",
    description: "Required token for the Web UI. StartOS generates a unique token; keep it private.",
    nullable: false,
    default: {
      charset: "a-z,A-Z,0-9",
      len: 32
    },
    pattern: "^[A-Za-z0-9]{32,128}$",
    "pattern-description": "Use 32-128 ASCII letters or digits.",
    masked: true,
    copyable: true
  },
  "web-allowed-hosts": {
    type: "string",
    name: "Web UI Allowed Hosts",
    description: "Required comma-separated exact Host header values used to reach Mostrifier. Include every StartOS LAN/Tor hostname and any non-default port; do not include a URL scheme or path.",
    nullable: false,
    placeholder: "127.0.0.1:12598,your-server.local,your-interface.onion",
    pattern: "^[^\\s/,*@]+(?:,[^\\s/,*@]+)*$",
    "pattern-description": "Use comma-separated Host values without spaces, URL schemes, paths, @, or wildcards.",
    copyable: true
  }
});

export const setConfig: T.ExpectedExports.setConfig = async (effects, newConfig) => {
  const token = newConfig["web-auth-token"];
  const allowedHosts = newConfig["web-allowed-hosts"];

  if (typeof token !== "string" || !/^[A-Za-z0-9]{32,128}$/.test(token)) {
    return { error: "Web UI Authentication Token must contain 32-128 ASCII letters or digits." };
  }
  if (
    typeof allowedHosts !== "string" ||
    allowedHosts.split(",").some((host) => !host || /[\s/@]/.test(host) || host.includes("*"))
  ) {
    return { error: "Web UI Allowed Hosts must be a comma-separated list of exact Host values." };
  }

  await effects.createDir({
    path: "start9",
    volumeId: "main"
  });
  await effects.writeFile({
    path: "start9/config.yaml",
    toWrite: YAML.stringify(newConfig),
    volumeId: "main"
  });
  await effects.writeJsonFile({
    path: "start9/config.json",
    toWrite: newConfig,
    volumeId: "main"
  });
  await effects.chown({
    path: "start9/config.json",
    volumeId: "main",
    uid: 1000
  });
  await effects.chmod({
    path: "start9/config.json",
    volumeId: "main",
    mode: 0o600
  });
  await effects.chown({
    path: "start9/config.yaml",
    volumeId: "main",
    uid: 1000
  });
  await effects.chmod({
    path: "start9/config.yaml",
    volumeId: "main",
    mode: 0o600
  });

  return {
    result: {
      signal: "SIGTERM",
      "depends-on": {}
    }
  };
};

export const migration = async () => {
  return {
    result: {
      configured: true
    }
  };
};
