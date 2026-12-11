import { ArnFormat, Duration, type RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import type { DeploymentConfig } from './config.js';
import { auditRetention } from './function.js';

/** The application roles' group names (ADR-0016 decision 2). Fixed, not configurable. */
export const PEOPLE_GROUPS = [
  'muster-administrator',
  'muster-steward',
  'muster-operator',
  'muster-auditor',
  'muster-reader',
] as const;

export interface PeopleProps {
  config: DeploymentConfig;
  removalPolicy: RemovalPolicy;
  name: (suffix: string) => string;
}

/**
 * Sign-in for people (ADR-0016): a user pool separate from the collector pool, with required
 * TOTP MFA, compromised-credential blocking, the five role groups, a public web client for
 * managed login, and, in dev and test only, a client for the smoke test's admin sign-in.
 */
export class People extends Construct {
  readonly userPool: cognito.UserPool;
  readonly webClient: cognito.UserPoolClient;
  readonly testClient?: cognito.UserPoolClient;
  readonly domain: cognito.UserPoolDomain;
  readonly authEvents: logs.LogGroup;

  constructor(scope: Construct, id: string, props: PeopleProps) {
    super(scope, id);
    const { config, removalPolicy, name } = props;

    this.userPool = new cognito.UserPool(this, 'Pool', {
      userPoolName: name('people'),
      // Administrators create accounts. No self sign-up, no email or phone sign-in.
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      signInCaseSensitive: false,
      passwordPolicy: {
        minLength: 16,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(3),
      },
      mfa: cognito.Mfa.REQUIRED,
      mfaSecondFactor: { sms: false, otp: true },
      // An administrator resets a lost password or authenticator; no email or SMS recovery.
      accountRecovery: cognito.AccountRecovery.NONE,
      featurePlan: cognito.FeaturePlan.PLUS,
      standardThreatProtectionMode: cognito.StandardThreatProtectionMode.FULL_FUNCTION,
      deletionProtection: config.removalPolicy === 'retain',
      removalPolicy,
    });
    // Block sign-in with a known-leaked password. Adaptive authentication's automatic responses
    // are not relied on (AWS documents them as needing optional MFA, and MFA here is required),
    // so every risk level only records the event.
    new cognito.CfnUserPoolRiskConfigurationAttachment(this, 'Risk', {
      userPoolId: this.userPool.userPoolId,
      clientId: 'ALL',
      compromisedCredentialsRiskConfiguration: {
        eventFilter: ['SIGN_IN', 'PASSWORD_CHANGE', 'SIGN_UP'],
        actions: { eventAction: 'BLOCK' },
      },
      accountTakeoverRiskConfiguration: {
        actions: {
          lowAction: { eventAction: 'NO_ACTION', notify: false },
          mediumAction: { eventAction: 'NO_ACTION', notify: false },
          highAction: { eventAction: 'NO_ACTION', notify: false },
        },
      },
    });
    // Sign-in and risk events, for investigation and alerting. The vendedlogs prefix lets
    // Cognito deliver without adding a CloudWatch Logs resource policy per log group.
    this.authEvents = new logs.LogGroup(this, 'AuthEvents', {
      logGroupName: `/aws/vendedlogs/${config.namePrefix}/${config.environment}/people-auth-events`,
      // Kept as an audit record.
      retention: auditRetention(config),
      removalPolicy,
    });
    new cognito.CfnLogDeliveryConfiguration(this, 'AuthEventDelivery', {
      userPoolId: this.userPool.userPoolId,
      logConfigurations: [
        {
          eventSource: 'userAuthEvents',
          logLevel: 'INFO',
          // Cognito wants the log group's ARN without the trailing ":*" that CDK's logGroupArn has.
          cloudWatchLogsConfiguration: {
            logGroupArn: Stack.of(this).formatArn({
              service: 'logs',
              resource: 'log-group',
              resourceName: this.authEvents.logGroupName,
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
            }),
          },
        },
      ],
    });

    for (const group of PEOPLE_GROUPS) {
      new cognito.CfnUserPoolGroup(this, `Group-${group}`, {
        userPoolId: this.userPool.userPoolId,
        groupName: group,
        description: `Muster role: ${group.slice('muster-'.length)}`,
      });
    }

    // Managed login needs a domain. GovCloud has no custom domains for user pools, so this is
    // always the Cognito-hosted domain, as for the collector pool.
    this.domain = this.userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: config.peopleAuthDomainPrefix ?? name('signin') },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    const tokens = {
      accessTokenValidity: Duration.minutes(15),
      // ID tokens are refused by the API; keep them as short-lived as access tokens anyway.
      idTokenValidity: Duration.minutes(15),
      refreshTokenValidity: Duration.hours(12),
      enableTokenRevocation: true,
      preventUserExistenceErrors: true,
      // Every refresh issues a new refresh token and retires the old one (after a 10-second
      // grace for a retried request). Rotation rules out the REFRESH_TOKEN_AUTH API flow, so
      // browsers refresh through the token endpoint.
      refreshTokenRotationGracePeriod: Duration.seconds(10),
    };

    const web = config.web;
    const signInReady = web.callbackUrls.length > 0;
    this.webClient = this.userPool.addClient('WebClient', {
      userPoolClientName: name('web'),
      generateSecret: false, // a browser cannot keep a secret
      // People sign in through managed login. Cognito treats an empty flow list as unset and
      // falls back to its defaults, which include SRP sign-in on the public API, bypassing
      // compromised-credential checks. So the list names one flow that is reachable only with
      // IAM credentials (cognito-idp:AdminInitiateAuth) and is covered by those checks. Refresh
      // goes through the token endpoint, since rotation rules out REFRESH_TOKEN_AUTH.
      authFlows: { adminUserPassword: true },
      ...(signInReady
        ? {
            oAuth: {
              flows: { authorizationCodeGrant: true },
              scopes: [cognito.OAuthScope.OPENID],
              callbackUrls: web.callbackUrls,
              logoutUrls: web.logoutUrls,
            },
          }
        : { disableOAuth: true }),
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      ...tokens,
    });
    if (signInReady) {
      // Managed login shows nothing for a client without a branding style; use Cognito's.
      new cognito.CfnManagedLoginBranding(this, 'WebBranding', {
        userPoolId: this.userPool.userPoolId,
        clientId: this.webClient.userPoolClientId,
        useCognitoProvidedValues: true,
      });
    }

    if (config.adminApi.testSignIn) {
      // Dev and test only (validated in config). ADMIN_USER_PASSWORD_AUTH is reachable only
      // through Cognito's IAM-signed admin API, so this adds no unauthenticated sign-in flow.
      this.testClient = this.userPool.addClient('TestClient', {
        userPoolClientName: name('test-signin'),
        generateSecret: false,
        authFlows: { adminUserPassword: true },
        disableOAuth: true,
        ...tokens,
      });
    }
  }

  /**
   * The `iss` claim of this pool's tokens. Built from parts, with the partition's URL suffix, so
   * it is right in every partition. The gateway and the admin function both compare against it.
   */
  get issuer(): string {
    const stack = Stack.of(this);
    return `https://cognito-idp.${stack.region}.${stack.urlSuffix}/${this.userPool.userPoolId}`;
  }

  get clients(): cognito.UserPoolClient[] {
    return this.testClient ? [this.webClient, this.testClient] : [this.webClient];
  }
}
