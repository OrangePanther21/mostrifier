export APP_MOSTRIFIER_PORT="12598"

# Umbrel's deterministic APP_PASSWORD supplies WEB_AUTH_TOKEN. Hostnames are not
# secrets, but every external Host value must be explicitly allowed. Preserve a
# pre-start override for Tor, reverse proxies, custom domains, or renamed devices.
default_allowed_hosts="127.0.0.1:${APP_MOSTRIFIER_PORT},localhost:${APP_MOSTRIFIER_PORT}"
for host in "${DEVICE_DOMAIN_NAME:-}" "${DEVICE_HOSTNAME:-}"; do
  if [ -n "$host" ]; then
    default_allowed_hosts="${default_allowed_hosts},${host},${host}:${APP_MOSTRIFIER_PORT}"
  fi
done
export APP_MOSTRIFIER_WEB_ALLOWED_HOSTS="${APP_MOSTRIFIER_WEB_ALLOWED_HOSTS:-$default_allowed_hosts}"
unset default_allowed_hosts host
