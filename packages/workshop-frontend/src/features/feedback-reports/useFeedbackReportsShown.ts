import { useUiFeatureFlag } from '../../FeatureFlagsContext'
import { useServerConfig } from '../../ServerConfigContext'

/**
 * Whether the feedback report UI shows (Report feedback, Feedback and the admins' Reports tab): only while
 * the deployment takes reports (`ServerConfig.feedbackReports`, so not while the config loads) and
 * the user's `feedback-reports` flag is on, which it is by default.
 */
export const useFeedbackReportsShown = (): boolean => {
  const config = useServerConfig()
  const flag = useUiFeatureFlag('feedback-reports')
  return config?.feedbackReports === true && flag.enabled
}
