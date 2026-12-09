/** Cognito-backed CollectorIdentity: one app client per collector, client-credentials grant only. */
import {
  CognitoIdentityProviderClient,
  CreateUserPoolClientCommand,
  DeleteUserPoolClientCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import type { CollectorCredentials, CollectorIdentity } from './types.js';

export class CognitoCollectorIdentity implements CollectorIdentity {
  constructor(
    private readonly cognito: CognitoIdentityProviderClient,
    private readonly userPoolId: string,
    /** Resource-server scope granting observation submission, e.g. `muster-ingest/observations:write`. */
    private readonly scope: string,
  ) {}

  async createClient(collectorId: string): Promise<CollectorCredentials> {
    const r = await this.cognito.send(
      new CreateUserPoolClientCommand({
        UserPoolId: this.userPoolId,
        ClientName: `collector-${collectorId}`,
        GenerateSecret: true,
        AllowedOAuthFlows: ['client_credentials'],
        AllowedOAuthFlowsUserPoolClient: true,
        AllowedOAuthScopes: [this.scope],
        ExplicitAuthFlows: [],
        PreventUserExistenceErrors: 'ENABLED',
        EnableTokenRevocation: true,
        // Short-lived. A token's life is not permission to submit: a disabled or deleted
        // collector's next request is refused whatever its token's age (ADR-0010).
        AccessTokenValidity: 15,
        TokenValidityUnits: { AccessToken: 'minutes' },
      }),
    );
    const c = r.UserPoolClient;
    if (!c?.ClientId || !c.ClientSecret)
      throw new Error('Cognito did not return client credentials');
    return { clientId: c.ClientId, clientSecret: c.ClientSecret };
  }

  /** Idempotent: a client that is already gone counts as deleted, so a revocation can be retried. */
  async deleteClient(clientId: string): Promise<void> {
    try {
      await this.cognito.send(
        new DeleteUserPoolClientCommand({ UserPoolId: this.userPoolId, ClientId: clientId }),
      );
    } catch (err) {
      if ((err as { name?: string }).name === 'ResourceNotFoundException') return;
      throw err;
    }
  }
}
