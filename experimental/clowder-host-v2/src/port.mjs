// The management listener uses the next loopback port, so the last port cannot be the web port.
export function webPort(value = process.env.SPIKE_WEB_PORT) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65534) {
    throw Error('Set SPIKE_WEB_PORT to an unprivileged port with its successor free');
  }
  return port;
}
