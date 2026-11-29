import { installOAuthTokens } from '../../cli/handlers/auth.js'
import type { OAuthService } from '../../services/oauth/index.js'
import type { OAuthTokens } from '../../services/oauth/types.js'
import {
  getForceLoginOrgPreselection,
  validateForceLoginOrg,
} from '../../utils/auth.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'

type StartOAuthFlow = OAuthService['startOAuthFlow']

/** Start the SDK control-channel OAuth flow with settings-derived preselection. */
export function startSDKOAuthFlow(
  service: Pick<OAuthService, 'startOAuthFlow'>,
  loginWithClaudeAi: boolean | undefined,
  authUrlHandler: Parameters<StartOAuthFlow>[0],
): ReturnType<StartOAuthFlow> {
  const settings = getSettings_DEPRECATED() || {}
  return service.startOAuthFlow(authUrlHandler, {
    loginWithClaudeAi: loginWithClaudeAi ?? true,
    skipBrowserOpen: true,
    orgUUID: getForceLoginOrgPreselection(settings),
  })
}

/** Validate the returned token before crossing the credential persistence boundary. */
export async function installSDKOAuthTokens(tokens: OAuthTokens): Promise<void> {
  const result = await validateForceLoginOrg(tokens.accessToken)
  if (!result.valid) {
    throw new Error(result.message)
  }
  await installOAuthTokens(tokens)
}
