/** Realtime remains an Alpha-only server capability, never a member CLI override. */
export function isNativeRealtimeCompanionDeployment(deploymentId: string | undefined): boolean {
  return deploymentId === 'alpha';
}
