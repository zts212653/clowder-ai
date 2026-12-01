import { DeploymentChat } from '../../deployment-shell';

/** The screenshot API renders the same read-only PDL frame on either deployment. */
export default function ThreadImageExportPage() {
  return <DeploymentChat shell="pdl">{null}</DeploymentChat>;
}
