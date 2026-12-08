import {
  captureProviderMcpConfig,
  materializeProviderMcpConfig,
} from '../../dist/config/capabilities/native-mcp-plan.js';

export async function resolveProviderMcpConfigResolution(input) {
  return materializeProviderMcpConfig(await captureProviderMcpConfig(input), input);
}

export async function resolveProviderMcpConfig(input) {
  return (await resolveProviderMcpConfigResolution(input)).servers;
}
