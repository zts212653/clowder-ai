import { DeploymentChat, deploymentWebShell } from '../deployment-shell';

export default function ChatLayout({ children }: { children: React.ReactNode }) {
  return <DeploymentChat shell={deploymentWebShell()}>{children}</DeploymentChat>;
}
