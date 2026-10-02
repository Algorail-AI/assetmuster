import {
  CreateUserPoolClientCommand,
  DeleteUserPoolClientCommand,
  type CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { describe, expect, it } from 'vitest';
import { CognitoCollectorIdentity } from '../src/store/cognito.js';

type Command = CreateUserPoolClientCommand | DeleteUserPoolClientCommand;

/** A stand-in for the Cognito client: returns `reply` or throws what `fail` builds. */
function stubCognito(reply: unknown = {}, fail?: () => unknown) {
  const sent: Command[] = [];
  const cognito = {
    async send(cmd: Command) {
      sent.push(cmd);
      if (fail) throw fail();
      return reply;
    },
  };
  return { cognito: cognito as unknown as CognitoIdentityProviderClient, sent };
}

const SCOPE = 'muster-ingest/observations:write';

describe('CognitoCollectorIdentity', () => {
  it('creates a client-credentials-only app client with a secret, the ingest scope, and 15-minute tokens', async () => {
    const { cognito, sent } = stubCognito({
      UserPoolClient: { ClientId: 'client-1', ClientSecret: 'secret-1' },
    });
    const creds = await new CognitoCollectorIdentity(cognito, 'pool-1', SCOPE).createClient(
      'cmdb-sync',
    );
    expect(creds).toEqual({ clientId: 'client-1', clientSecret: 'secret-1' });
    expect(sent[0]).toBeInstanceOf(CreateUserPoolClientCommand);
    expect(sent[0]!.input).toMatchObject({
      UserPoolId: 'pool-1',
      ClientName: 'collector-cmdb-sync',
      GenerateSecret: true,
      AllowedOAuthFlows: ['client_credentials'],
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthScopes: [SCOPE],
      ExplicitAuthFlows: [],
      EnableTokenRevocation: true,
      AccessTokenValidity: 15,
      TokenValidityUnits: { AccessToken: 'minutes' },
    });
  });

  it('refuses a reply without a secret rather than registering a collector that cannot authenticate', async () => {
    const { cognito } = stubCognito({ UserPoolClient: { ClientId: 'client-1' } });
    await expect(
      new CognitoCollectorIdentity(cognito, 'pool-1', SCOPE).createClient('c'),
    ).rejects.toThrow('did not return client credentials');
  });

  it('deletes the app client, and treats an already-deleted client as done so revocation can be retried', async () => {
    const ok = stubCognito();
    await new CognitoCollectorIdentity(ok.cognito, 'pool-1', SCOPE).deleteClient('client-1');
    expect(ok.sent[0]).toBeInstanceOf(DeleteUserPoolClientCommand);
    expect(ok.sent[0]!.input).toEqual({ UserPoolId: 'pool-1', ClientId: 'client-1' });

    const gone = stubCognito({}, () =>
      Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' }),
    );
    await expect(
      new CognitoCollectorIdentity(gone.cognito, 'pool-1', SCOPE).deleteClient('client-1'),
    ).resolves.toBeUndefined();
  });

  it('surfaces any other delete failure', async () => {
    const throttled = stubCognito({}, () =>
      Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }),
    );
    await expect(
      new CognitoCollectorIdentity(throttled.cognito, 'pool-1', SCOPE).deleteClient('client-1'),
    ).rejects.toThrow('Rate exceeded');
  });
});
