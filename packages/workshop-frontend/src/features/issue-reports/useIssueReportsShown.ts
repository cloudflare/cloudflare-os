import { useUiFeatureFlag } from '../../FeatureFlagsContext'
import { useServerConfig } from '../../ServerConfigContext'

/**
 * Whether the issue report UI shows (Report issue, Issues and the admins' Reports tab): only while
 * the deployment takes reports (`ServerConfig.issueReports`, so not while the config loads) and
 * the user's `issue-reports` flag is on, which it is by default.
 */
export const useIssueReportsShown = (): boolean => {
  const config = useServerConfig()
  const flag = useUiFeatureFlag('issue-reports')
  return config?.issueReports === true && flag.enabled
}
