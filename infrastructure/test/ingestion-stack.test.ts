import { readFileSync } from 'node:fs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';
import { CHANGE_ITEM_ATTRIBUTES, READ_ROUTES } from '../lib/ingestion-stack.js';
import type { AwsSolutionsChecks } from 'cdk-nag';
import type { Stack } from 'aws-cdk-lib';

function nagFindings(nag: AwsSolutionsChecks, stack: Stack): string[] {
  return nag
    .validateScope(stack)
    .violations.map(
      (v) =>
        `${v.ruleName}: ${v.violatingResources.map((r) => r.resourceLogicalId ?? r.locations.join('/')).join(', ')}`,
    );
}

const base = {
  environment: 'test',
  namePrefix: 'muster',
  removalPolicy: 'destroy',
  encryption: { customerManagedKey: false },
  retention: {
    observationHotDays: 400,
    rawArchiveAfterDays: 90,
    auditHotDays: 400,
    exportExpiryDays: 7,
  },
  backups: { pointInTimeRecovery: true },
  logging: { retentionDays: 90 },
};

describe('ingestion stack', () => {
  let template: Template;
  let findings: string[];
  let json: string;

  beforeAll(() => {
    const { ingestion, nag } = buildApp(parseConfig(base));
    template = Template.fromStack(ingestion);
    findings = nagFindings(nag, ingestion);
    json = JSON.stringify(template.toJSON());
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('creates a collector user pool with no self-service sign-up and a client-credentials scope', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'muster-test-collectors',
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
    });
    template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
      Identifier: 'muster-ingest',
      Scopes: [{ ScopeName: 'observations:write', ScopeDescription: Match.anyValue() }],
    });
    // Collector clients are created per collector at registration; the only client the stack
    // creates belongs to the people pool.
    const clients = Object.values(template.findResources('AWS::Cognito::UserPoolClient'));
    expect(clients).toHaveLength(1);
    expect(JSON.stringify(clients[0]!.Properties.UserPoolId)).toContain('PeoplePool');
  });

  it('protects observation routes with the token authorizer and admin routes with people tokens or IAM (INV-S5)', () => {
    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route')).map(
      (r) =>
        r.Properties as {
          RouteKey: string;
          AuthorizationType: string;
          AuthorizerId?: { Ref: string };
        },
    );
    const byKey = Object.fromEntries(routes.map((r) => [r.RouteKey, r]));
    expect(byKey['POST /v1/observations']!.AuthorizationType).toBe('CUSTOM');
    expect(byKey['POST /v1/observations/batch']!.AuthorizationType).toBe('CUSTOM');
    // No result cache: every request's token is verified, so an allow never outlives its token.
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'REQUEST',
      AuthorizerPayloadFormatVersion: '2.0',
      EnableSimpleResponses: true,
      AuthorizerResultTtlInSeconds: 0,
      IdentitySource: ['$request.header.Authorization'],
    });
    const adminKeys = [
      'GET /v1/sources',
      'GET /v1/sources/{sourceId}',
      'PUT /v1/sources/{sourceId}',
      'GET /v1/collectors',
      'POST /v1/collectors',
      'PUT /v1/collectors/{collectorId}',
      'DELETE /v1/collectors/{collectorId}',
      'GET /v1/schema',
      'PUT /v1/schema',
      // ADR-0015 read routes, served by the read function behind the same authorizers.
      'GET /v1/assets',
      'GET /v1/assets/{assetId}',
      'GET /v1/assets/{assetId}/changes',
      'GET /v1/assets.csv',
      // The read-only review queue, on the read function too.
      'GET /v1/review',
      'GET /v1/review/{itemId}',
    ];
    const jwtAuthorizers = template.findResources('AWS::ApiGatewayV2::Authorizer', {
      Properties: { AuthorizerType: 'JWT' },
    });
    expect(Object.keys(jwtAuthorizers)).toHaveLength(1);
    const [jwtId, jwtAuth] = Object.entries(jwtAuthorizers)[0]!;
    // The people pool's issuer, built per partition, and only the people pool's own clients.
    expect(jwtAuth.Properties.JwtConfiguration).toEqual({
      Issuer: {
        'Fn::Join': [
          '',
          [
            'https://cognito-idp.',
            { Ref: 'AWS::Region' },
            '.',
            { Ref: 'AWS::URLSuffix' },
            '/',
            { Ref: expect.stringMatching(/^PeoplePool/) },
          ],
        ],
      },
      Audience: [{ Ref: expect.stringMatching(/^PeoplePoolWebClient/) }],
    });
    for (const key of adminKeys) {
      expect(byKey[key]?.AuthorizationType, key).toBe('JWT');
      expect(byKey[key]?.AuthorizerId, key).toEqual({ Ref: jwtId });
      const iamKey = key.replace(' /v1/', ' /iam/v1/');
      expect(byKey[iamKey]?.AuthorizationType, iamKey).toBe('AWS_IAM');
    }
    // Nothing else: every route is one of these, and none is open. The types are named, so a
    // route with no authorization type at all fails too.
    expect(routes).toHaveLength(2 + adminKeys.length * 2);
    for (const r of routes)
      expect(['CUSTOM', 'JWT', 'AWS_IAM'], r.RouteKey).toContain(r.AuthorizationType);
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      DefaultRouteSettings: { ThrottlingRateLimit: 100, ThrottlingBurstLimit: 200 },
      AccessLogSettings: Match.objectLike({ DestinationArn: Match.anyValue() }),
    });
  });

  it("logs each request's route, Lambda's own status and who made it, and no query string", () => {
    const [stage] = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'));
    const format = JSON.parse(
      (stage!.Properties as { AccessLogSettings: { Format: string } }).AccessLogSettings.Format,
    ) as Record<string, string>;
    // Exactly these fields: resourcePath is always "-" on an HTTP API; a person is their Cognito
    // id and no other claim; an IAM caller is the principal id, never the ARN, whose path may hold
    // a quote; the query string and error text stay out.
    expect(format).toEqual({
      requestId: '$context.requestId',
      ip: '$context.identity.sourceIp',
      personId: '$context.authorizer.claims.sub',
      iamCaller: '$context.identity.caller',
      requestTime: '$context.requestTime',
      httpMethod: '$context.httpMethod',
      routeKey: '$context.routeKey',
      status: '$context.status',
      integrationStatus: '$context.integrationStatus',
      protocol: '$context.protocol',
      responseLength: '$context.responseLength',
      prefix: 'muster',
      environment: 'test',
    });
  });

  it('counts the read requests the gateway itself refused, from the access log', () => {
    const [filter] = Object.values(template.findResources('AWS::Logs::MetricFilter'));
    const props = filter!.Properties as {
      LogGroupName: { Ref: string };
      FilterPattern: string;
      MetricTransformations: unknown[];
    };
    expect(props.LogGroupName.Ref).toMatch(/^ApiAccessLogs/);
    expect(props.MetricTransformations).toEqual([
      {
        MetricNamespace: 'Muster/Read',
        MetricName: 'GatewayRefusals',
        MetricValue: '1',
        Dimensions: [
          { Key: 'Prefix', Value: '$.prefix' },
          { Key: 'Environment', Value: '$.environment' },
        ],
      },
    ]);
    // A 429 the gateway gave without calling Lambda, on exactly the read function's routes.
    const pattern = /^\{ \$\.status = "429" && \$\.integrationStatus = "-" && \((.*)\) \}$/.exec(
      props.FilterPattern,
    );
    expect(pattern, props.FilterPattern).not.toBeNull();
    // CloudWatch refuses a filter pattern longer than 1,024 characters (PutMetricFilter).
    expect(props.FilterPattern.length).toBeLessThanOrEqual(1024);
    const routes = pattern![1]!
      .split(' || ')
      .map((term) => /^\$\.routeKey = "([^"]+)"$/.exec(term)?.[1]);
    expect(routes.sort()).toEqual(
      READ_ROUTES.flatMap(([path, methods]) =>
        methods.flatMap((m) => [`${m} ${path}`, `${m} /iam${path}`]),
      ).sort(),
    );
    template.resourceCountIs('AWS::Logs::MetricFilter', 1);
  });

  it('alarms on a refused read request, and on heavy reading of the live inventory table', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-read-throttles',
      Namespace: 'AWS/Lambda',
      MetricName: 'Throttles',
      Dimensions: [
        { Name: 'FunctionName', Value: { Ref: Match.stringLikeRegexp('^Read[0-9A-F]{8}$') } },
      ],
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-read-inventory-units',
      Namespace: 'AWS/DynamoDB',
      MetricName: 'ConsumedReadCapacityUnits',
      Dimensions: [{ Name: 'TableName', Value: 'muster-test-inventory-g1' }],
      Statistic: 'Sum',
      Period: 3600,
      Threshold: 500_000,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-test-read-gateway-refusals',
      Namespace: 'Muster/Read',
      MetricName: 'GatewayRefusals',
      Dimensions: [
        { Name: 'Environment', Value: 'test' },
        { Name: 'Prefix', Value: 'muster' },
      ],
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
    template.resourceCountIs('AWS::CloudWatch::Alarm', 3);
  });

  it('gives the admin function the people issuer and accepted clients, matching the gateway', () => {
    const fn = Object.values(template.findResources('AWS::Lambda::Function')).find(
      (f) => f.Properties.FunctionName === 'muster-test-admin',
    )!;
    const vars = fn.Properties.Environment.Variables;
    const jwt = Object.values(
      template.findResources('AWS::ApiGatewayV2::Authorizer', {
        Properties: { AuthorizerType: 'JWT' },
      }),
    )[0]!.Properties.JwtConfiguration;
    expect(vars.MUSTER_PEOPLE_ISSUER).toEqual(jwt.Issuer);
    // Fn.join of a single value collapses to the value itself.
    const ids = vars.MUSTER_PEOPLE_CLIENT_IDS;
    expect(ids['Fn::Join'] ? ids['Fn::Join'][1] : [ids]).toEqual(jwt.Audience);
  });

  it('gives the clearance map to the admin, read and export functions only (ADR-0012)', () => {
    const fns = Object.values(template.findResources('AWS::Lambda::Function'));
    const withIt = fns
      .filter((f) => f.Properties.Environment?.Variables?.MUSTER_CLEARANCE !== undefined)
      .map((f) => f.Properties.FunctionName)
      .sort();
    expect(withIt).toEqual(['muster-test-admin', 'muster-test-export', 'muster-test-read']);
    for (const f of fns.filter((x) => x.Properties.Environment?.Variables?.MUSTER_CLEARANCE))
      expect(JSON.parse(f.Properties.Environment.Variables.MUSTER_CLEARANCE)).toEqual({
        administrator: 'restricted',
        steward: 'confidential',
        operator: 'internal',
        auditor: 'restricted',
        reader: 'internal',
      });
  });

  it('carries a deployment’s own ceilings, and no other stack’s functions get them', () => {
    const stacks = buildApp(
      parseConfig({
        ...base,
        environment: 'dev',
        processing: { enabled: true },
        clearance: { reader: 'confidential', administrator: 'internal' },
      }),
    );
    const read = Object.values(
      Template.fromStack(stacks.ingestion).findResources('AWS::Lambda::Function'),
    ).find((f) => f.Properties.FunctionName === 'muster-dev-read')!;
    expect(JSON.parse(read.Properties.Environment.Variables.MUSTER_CLEARANCE)).toMatchObject({
      reader: 'confidential',
      administrator: 'internal',
      steward: 'confidential',
    });
    for (const stack of [stacks.storage, stacks.archive, stacks.processing!]) {
      const fns = Object.values(Template.fromStack(stack).findResources('AWS::Lambda::Function'));
      for (const f of fns)
        expect(
          f.Properties.Environment?.Variables?.MUSTER_CLEARANCE,
          stack.stackName,
        ).toBeUndefined();
    }
  }, 120_000);

  it('allows no browser origin unless configured', () => {
    const api = Object.values(template.findResources('AWS::ApiGatewayV2::Api'))[0]!;
    expect(api.Properties.CorsConfiguration).toBeUndefined();
  });

  it('creates a people pool with required TOTP, threat protection, the role groups and no self sign-up', () => {
    template.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolName: 'muster-test-people',
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      UserPoolTier: 'PLUS',
      UserPoolAddOns: { AdvancedSecurityMode: 'ENFORCED' },
      AccountRecoverySetting: { RecoveryMechanisms: [{ Name: 'admin_only', Priority: 1 }] },
      Policies: {
        PasswordPolicy: Match.objectLike({
          MinimumLength: 16,
          RequireLowercase: true,
          RequireUppercase: true,
          RequireNumbers: true,
          RequireSymbols: true,
        }),
      },
    });
    const groups = Object.values(template.findResources('AWS::Cognito::UserPoolGroup')).map(
      (g) => g.Properties.GroupName as string,
    );
    expect(groups.sort()).toEqual([
      'muster-administrator',
      'muster-auditor',
      'muster-operator',
      'muster-reader',
      'muster-steward',
    ]);
    template.hasResourceProperties('AWS::Cognito::UserPoolRiskConfigurationAttachment', {
      ClientId: 'ALL',
      CompromisedCredentialsRiskConfiguration: {
        EventFilter: ['SIGN_IN', 'PASSWORD_CHANGE', 'SIGN_UP'],
        Actions: { EventAction: 'BLOCK' },
      },
    });
    template.hasResourceProperties('AWS::Cognito::LogDeliveryConfiguration', {
      LogConfigurations: [Match.objectLike({ EventSource: 'userAuthEvents', LogLevel: 'INFO' })],
    });
    // Cognito refuses a log group ARN that ends in ":*".
    const delivery = Object.values(
      template.findResources('AWS::Cognito::LogDeliveryConfiguration'),
    )[0]!;
    const arn = JSON.stringify(
      delivery.Properties.LogConfigurations[0].CloudWatchLogsConfiguration.LogGroupArn,
    );
    expect(arn).toContain(':log-group:');
    expect(arn).not.toContain(':*');
    template.hasResourceProperties('AWS::Cognito::UserPoolDomain', {
      Domain: 'muster-test-signin',
      ManagedLoginVersion: 2,
    });
  });

  it('gives the web client short tokens, rotation, revocation and no direct sign-in flows', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'muster-test-web',
      GenerateSecret: false,
      // Never empty: Cognito treats [] as unset and enables SRP sign-in on the public API.
      ExplicitAuthFlows: ['ALLOW_ADMIN_USER_PASSWORD_AUTH'],
      AccessTokenValidity: 15,
      IdTokenValidity: 15,
      RefreshTokenValidity: 720,
      TokenValidityUnits: { AccessToken: 'minutes', IdToken: 'minutes', RefreshToken: 'minutes' },
      EnableTokenRevocation: true,
      RefreshTokenRotation: { Feature: 'ENABLED', RetryGracePeriodSeconds: 10 },
      PreventUserExistenceErrors: 'ENABLED',
      // No callback URLs configured, so no OAuth flow at all.
      AllowedOAuthFlowsUserPoolClient: false,
    });
    template.resourceCountIs('AWS::Cognito::ManagedLoginBranding', 0);
  });

  it('gives the ingest function create-only access to observations (INV-D1) and key-scoped control access', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy')).map(
      (p) =>
        p.Properties as {
          PolicyName: string;
          PolicyDocument: {
            Statement: {
              Sid?: string;
              Action: string | string[];
              Resource: unknown;
              Condition?: unknown;
            }[];
          };
        },
    );
    const ingestPolicy = policies.find((p) => p.PolicyName.startsWith('IngestRoleDefaultPolicy'))!;
    const statements = ingestPolicy.PolicyDocument.Statement;
    const acts = (st: { Action: string | string[] }) =>
      Array.isArray(st.Action) ? st.Action : [st.Action];
    // INV-D1, ADR-0017 section 11: observations and to-dos are written only inside a
    // transaction; receipts standalone; reads of observations only. Nothing updates or deletes.
    const onObservations = statements.filter((st) =>
      JSON.stringify(st.Resource).includes('table/muster-test-observations'),
    ) as { Sid?: string; Action: string | string[]; Condition?: unknown }[];
    expect(onObservations.map((st) => st.Sid).sort()).toEqual([
      'BatchReceipts',
      'ObservationAndTodoInTransaction',
      'ReadObservations',
    ]);
    const bySid = (sid: string) => onObservations.find((st) => st.Sid === sid)!;
    expect(acts(bySid('ObservationAndTodoInTransaction'))).toEqual(['dynamodb:PutItem']);
    expect(bySid('ObservationAndTodoInTransaction').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*', 'TODO#*'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
      StringEquals: { 'dynamodb:EnclosingOperation': 'TransactWriteItems' },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
    expect(acts(bySid('BatchReceipts'))).toEqual(['dynamodb:PutItem']);
    expect(bySid('BatchReceipts').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['BATCH#*'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    expect(acts(bySid('ReadObservations'))).toEqual(['dynamodb:GetItem']);
    expect(bySid('ReadObservations').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    // Control table: reads limited to registration keys, writes limited to HEALTH#.
    const onControl = statements.filter((st) =>
      JSON.stringify(st.Resource).includes('table/muster-test-control'),
    );
    const update = onControl.find((st) => acts(st).includes('dynamodb:UpdateItem'))!;
    expect(acts(update)).toEqual(['dynamodb:UpdateItem']);
    expect(update.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['HEALTH#*'] },
    });
    const get = onControl.find((st) => acts(st).includes('dynamodb:GetItem'))!;
    expect(acts(get)).toEqual(['dynamodb:GetItem']);
    expect(JSON.stringify(get.Condition)).toContain('SOURCE#*');
    // Evidence: PutObject only, only under raw/ and observations/.
    const s3 = statements.find((st) => acts(st).includes('s3:PutObject'))!;
    expect(acts(s3)).toEqual(['s3:PutObject']);
    expect(JSON.stringify(s3.Resource)).toContain('/raw/*');
    expect(JSON.stringify(s3.Resource)).toContain('/observations/*');
    // Write-once is enforced by IAM, not only by the code (ADR-0011).
    expect(s3.Condition).toEqual({
      StringEquals: { 's3:if-none-match': '*', 'aws:ResourceAccount': { Ref: 'AWS::AccountId' } },
    });
    const all = statements.flatMap(acts);
    expect(
      all.some(
        (a) =>
          a === 'dynamodb:DeleteItem' ||
          a === 'dynamodb:BatchWriteItem' ||
          a === 'dynamodb:*' ||
          a.startsWith('cognito-idp:'),
      ),
    ).toBe(false);
  });

  it('gives the read function read-only access to asset records, type listings, the field index, the schema, reviews and reports', () => {
    const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith('ReadRoleDefaultPolicy'),
    )!;
    const st = policy.Properties.PolicyDocument.Statement as {
      Sid?: string;
      Action: string | string[];
      Condition?: unknown;
    }[];
    const acts = (s: { Action: string | string[] }) =>
      Array.isArray(s.Action) ? s.Action : [s.Action];
    const all = st.flatMap(acts);
    for (const write of [
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
      'dynamodb:DeleteItem',
      'dynamodb:Scan',
    ])
      expect(all).not.toContain(write);
    // Type listings: asset ids only. Current records: only their own attributes, never the
    // source views or ledger entries that hold unmasked values; a projection is mandatory.
    expect(st.find((s) => s.Sid === 'ListTypes')!).toMatchObject({
      Action: 'dynamodb:Query',
      Condition: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['TYPE#*'] },
        Null: { 'dynamodb:LeadingKeys': 'false' },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'assetId'] },
        StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      },
    });
    // Search: the field index's keys and asset ids only, with a mandatory projection.
    expect(st.find((s) => s.Sid === 'SearchFieldIndex')!).toMatchObject({
      Action: 'dynamodb:Query',
      Condition: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['IDX#*'] },
        Null: { 'dynamodb:LeadingKeys': 'false' },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'sk', 'assetId'] },
        StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      },
    });
    const onInventory = st.filter(
      (s) => acts(s).includes('dynamodb:Query') && JSON.stringify(s.Condition).includes('IDX#'),
    );
    expect(onInventory.map((s) => s.Sid)).toEqual(['SearchFieldIndex']);
    // History: one asset's change-log partition, with a mandatory projection of its own
    // attributes. Never the asset's own partition, which holds source views and ledger entries.
    expect(st.find((s) => s.Sid === 'ReadChangeLog')!).toMatchObject({
      Action: 'dynamodb:Query',
      Condition: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['CHANGE#*'] },
        Null: { 'dynamodb:LeadingKeys': 'false' },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': CHANGE_ITEM_ATTRIBUTES },
        StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      },
    });
    const queries = st.filter((s) => acts(s).includes('dynamodb:Query'));
    for (const q of queries) expect(JSON.stringify(q.Condition), q.Sid).not.toContain('ASSET#');
    const current = st.find((s) => s.Sid === 'ReadCurrentRecords')!;
    expect(current.Action).toBe('dynamodb:BatchGetItem');
    const attrs = (current.Condition as Record<string, Record<string, string[]>>)[
      'ForAllValues:StringEquals'
    ]!['dynamodb:Attributes']!;
    expect(attrs).toContain('attributes');
    for (const hidden of ['values', 'origins', 'occurrence', 'decision'])
      expect(attrs).not.toContain(hidden);
    expect(st.find((s) => s.Sid === 'ReadSchema')!.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SCHEMA'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    // One review item by key, in the control table, with a projection of its own attributes.
    const reviews = st.find((s) => s.Sid === 'ReadReviews') as unknown as {
      Action: string;
      Resource: unknown;
      Condition: Record<string, Record<string, unknown>>;
    };
    expect(reviews.Action).toBe('dynamodb:GetItem');
    expect(JSON.stringify(reviews.Resource)).toContain('-control');
    expect(JSON.stringify(reviews.Resource)).not.toContain('index');
    expect(reviews.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['REVIEW#*'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': expect.any(Array) },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    });
    const reviewAttributes = reviews.Condition['ForAllValues:StringEquals']![
      'dynamodb:Attributes'
    ] as string[];
    // Both key pairs, the table's and the index's, as DynamoDB requires, and the review's body.
    for (const a of ['pk', 'sk', 'status', 'updatedAt', 'kind', 'parked'])
      expect(reviewAttributes).toContain(a);
    // The queue: only the byStatus index's open partition, never enabled or disabled (sources and
    // collectors), with the same attributes and a mandatory projection.
    const queue = st.find((s) => s.Sid === 'ListOpenReviews') as unknown as {
      Action: string;
      Resource: unknown;
      Condition: Record<string, Record<string, unknown>>;
    };
    expect(queue.Action).toBe('dynamodb:Query');
    expect(JSON.stringify(queue.Resource)).toMatch(/-control\/index\/byStatus/);
    expect(queue.Condition).toEqual({
      'ForAllValues:StringEquals': {
        'dynamodb:LeadingKeys': ['open'],
        'dynamodb:Attributes': reviewAttributes,
      },
      Null: { 'dynamodb:LeadingKeys': 'false' },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    });
    // Reports one at a time at their observation keys: no query, and never the decisions,
    // to-dos, assignments or receipts that share the table, nor the archive housekeeping.
    const reports = st.find((s) => s.Sid === 'ReadReports') as unknown as {
      Action: string;
      Resource: unknown;
      Condition: Record<string, Record<string, unknown>>;
    };
    expect(reports.Action).toBe('dynamodb:GetItem');
    expect(JSON.stringify(reports.Resource)).toContain('-observations');
    expect(reports.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['SRC#*'] },
      Null: { 'dynamodb:LeadingKeys': 'false' },
      'ForAllValues:StringEquals': {
        'dynamodb:Attributes': ['pk', 'sk', 'instance', 'receivedAt', 'observation'],
      },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
    });
    // Nothing else reaches the observations table.
    const onObservations = st.filter((s) =>
      JSON.stringify((s as { Resource?: unknown }).Resource ?? '').includes('-observations'),
    );
    expect(onObservations.map((s) => s.Sid)).toEqual(['ReadReports']);
  });

  it('denies the admin function writes to merge-engine, sweep and rebuild bookkeeping (ADR-0017 section 11)', () => {
    const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith('AdminRoleDefaultPolicy'),
    )!;
    const deny = (
      policy.Properties.PolicyDocument.Statement as {
        Sid?: string;
        Effect: string;
        Action: string[];
        Condition: unknown;
      }[]
    ).find((st) => st.Sid === 'DenyPipelineBookkeeping')!;
    expect(deny.Effect).toBe('Deny');
    expect(deny.Action).toEqual(
      expect.arrayContaining(['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem']),
    );
    // ForAnyValue: one denied key anywhere in a transaction denies the whole request.
    expect(deny.Condition).toEqual({
      'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['MERGEENGINE', 'SWEEP#*', 'REBUILD#*'] },
    });
  });

  it('isolates administration routes in their own throttle bucket and exposes collector revocation routes', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      RouteSettings: Match.objectLike({
        'PUT /v1/schema': { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
        'PUT /iam/v1/schema': { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
        'DELETE /v1/collectors/{collectorId}': Match.anyValue(),
        // Exports hold a read slot for seconds, so they get a lower limit than the other routes.
        'GET /v1/assets.csv': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 3 },
        'GET /iam/v1/assets.csv': { ThrottlingRateLimit: 1, ThrottlingBurstLimit: 3 },
        'GET /v1/assets': { ThrottlingRateLimit: 10, ThrottlingBurstLimit: 20 },
      }),
    });
    const keys = Object.values(template.findResources('AWS::ApiGatewayV2::Route')).map(
      (r) => (r.Properties as { RouteKey: string }).RouteKey,
    );
    expect(keys).toEqual(
      expect.arrayContaining([
        'PUT /v1/collectors/{collectorId}',
        'DELETE /v1/collectors/{collectorId}',
      ]),
    );
  });

  it('serves the CSV export from its own function, with its own capacity and the inventory grants only', () => {
    const targets = Object.fromEntries(
      Object.values(template.findResources('AWS::ApiGatewayV2::Route')).map((r) => {
        const p = r.Properties as { RouteKey: string; Target: unknown };
        return [p.RouteKey, JSON.stringify(p.Target)];
      }),
    );
    expect(targets['GET /v1/assets.csv']).toBe(targets['GET /iam/v1/assets.csv']);
    for (const other of ['GET /v1/assets', 'GET /v1/review', 'GET /v1/sources'])
      expect(targets['GET /v1/assets.csv'], other).not.toBe(targets[other]);
    // Exports never take the read function's slots: each function has its own reservation.
    const reserved = Object.entries(template.findResources('AWS::Lambda::Function')).map(
      ([id, f]) => [
        id,
        (f.Properties as { ReservedConcurrentExecutions?: number }).ReservedConcurrentExecutions,
      ],
    );
    expect(reserved.find(([id]) => String(id).startsWith('Export'))?.[1]).toBe(2);
    const exportFn = Object.entries(template.findResources('AWS::Lambda::Function')).find(([id]) =>
      id.startsWith('Export'),
    )![1];
    expect((exportFn.Properties as { MemorySize: number }).MemorySize).toBe(2048);
    expect(reserved.find(([id]) => String(id).startsWith('Read'))?.[1]).toBe(5);
    // The export role can list types, read current records' own attributes and the schema, and
    // nothing else: no review items, no reports, no writes.
    const policy = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith('ExportRoleDefaultPolicy'),
    )!;
    const st = policy.Properties.PolicyDocument.Statement as { Sid?: string; Action: unknown }[];
    expect(st.map((x) => x.Sid).sort()).toEqual(['ListTypes', 'ReadCurrentRecords', 'ReadSchema']);
    const read = Object.values(template.findResources('AWS::IAM::Policy')).find((p) =>
      String(p.Properties.PolicyName).startsWith('ReadRoleDefaultPolicy'),
    )!;
    const readSt = read.Properties.PolicyDocument.Statement as { Sid?: string }[];
    for (const sid of ['ListTypes', 'ReadCurrentRecords', 'ReadSchema'])
      expect(st.find((x) => x.Sid === sid)).toEqual(readSt.find((x) => x.Sid === sid));
  });

  it('creates the admin routes before the stage that names them in its route settings', () => {
    const stage = Object.entries(template.findResources('AWS::ApiGatewayV2::Stage'))[0]![1] as {
      DependsOn?: string[];
    };
    const routes = template.findResources('AWS::ApiGatewayV2::Route');
    const adminRouteIds = Object.entries(routes)
      .filter(([, r]) =>
        /^(GET|PUT|POST|DELETE) \/v1\/(sources|collectors|schema|assets|review)/.test(
          String((r as { Properties: { RouteKey: string } }).Properties.RouteKey),
        ),
      )
      .map(([id]) => id);
    expect(adminRouteIds).toHaveLength(15);
    const iamRouteIds = Object.entries(routes)
      .filter(([, r]) =>
        String((r as { Properties: { RouteKey: string } }).Properties.RouteKey).includes(
          ' /iam/v1/',
        ),
      )
      .map(([id]) => id);
    expect(iamRouteIds).toHaveLength(15);
    for (const id of iamRouteIds) expect(stage.DependsOn).toContain(id);
    for (const id of adminRouteIds) expect(stage.DependsOn).toContain(id);
  });

  it('does not set FIPS endpoints unless configured', () => {
    expect(json).not.toContain('AWS_USE_FIPS_ENDPOINT');
  });

  it('gives the authorizer function no data-store access', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy')).map(
      (p) => p.Properties as { PolicyName: string },
    );
    expect(policies.some((p) => p.PolicyName.startsWith('AuthorizerRole'))).toBe(false);
  });

  it('gives the admin function no access to the observations table', () => {
    const policies = Object.values(template.findResources('AWS::IAM::Policy')).map(
      (p) =>
        p.Properties as {
          PolicyName: string;
          PolicyDocument: { Statement: { Resource: unknown }[] };
        },
    );
    const adminPolicy = policies.find((p) => p.PolicyName.startsWith('AdminRoleDefaultPolicy'))!;
    expect(JSON.stringify(adminPolicy.PolicyDocument)).not.toMatch(/observations/i);
    expect(JSON.stringify(adminPolicy.PolicyDocument)).toMatch(/table\/muster-test-control/);
  });

  it('has no queue: processing is driven by the observations table stream', () => {
    template.resourceCountIs('AWS::SQS::Queue', 0);
    expect(json).not.toContain('MUSTER_PROCESSING_QUEUE_URL');
  });

  it('reserves concurrency for administration and bounds ingestion', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-test-admin',
      ReservedConcurrentExecutions: 5,
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'muster-test-ingest',
      ReservedConcurrentExecutions: 20,
    });
  });

  it('contains no partition, region, or account literals', () => {
    // Bundled-code asset hashes are 64 hex characters and can contain runs of digits by chance.
    const withoutAssetHashes = json.replace(/[0-9a-f]{64}/g, 'ASSET');
    expect(withoutAssetHashes).not.toMatch(/arn:aws[-a-z]*:/);
    expect(withoutAssetHashes).not.toMatch(/us-east-1|us-gov-west-1/);
    expect(withoutAssetHashes).not.toMatch(/(^|[^0-9])[0-9]{12}([^0-9]|$)/);
  });
});

describe('ingestion stack (customer-managed key, FIPS, generation 3, own alarm threshold)', () => {
  it('lets the ingest function encrypt under the key, sets FIPS endpoints, and alarms on the live table', () => {
    const { ingestion, nag } = buildApp(
      parseConfig({
        ...base,
        environment: 'prod',
        removalPolicy: 'retain',
        encryption: { customerManagedKey: true },
        fipsEndpoints: true,
        inventory: { tableGeneration: 3, retainedGenerations: [] },
        alarms: { inventoryReadUnitsPerHour: 20_000 },
      }),
    );
    const template = Template.fromStack(ingestion);
    // The read-use alarm follows the live generation and the deployment's own threshold.
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'muster-prod-read-inventory-units',
      Dimensions: [{ Name: 'TableName', Value: 'muster-prod-inventory-g3' }],
      Threshold: 20_000,
    });
    const policies = Object.values(template.findResources('AWS::IAM::Policy')).map(
      (p) =>
        p.Properties as {
          PolicyName: string;
          PolicyDocument: { Statement: { Action: string | string[] }[] };
        },
    );
    const ingestPolicy = policies.find((p) => p.PolicyName.startsWith('IngestRoleDefaultPolicy'))!;
    const actions = ingestPolicy.PolicyDocument.Statement.flatMap((st) =>
      Array.isArray(st.Action) ? st.Action : [st.Action],
    );
    expect(actions).toContain('kms:GenerateDataKey');
    expect(actions).toContain('kms:Encrypt');
    expect(actions).toContain('kms:Decrypt'); // DynamoDB decrypts the table key as the caller
    expect(actions.some((a) => a.startsWith('kms:') && a.endsWith('*'))).toBe(false);
    const adminPolicy = policies.find((p) => p.PolicyName.startsWith('AdminRoleDefaultPolicy'))!;
    const adminActions = adminPolicy.PolicyDocument.Statement.flatMap((st) =>
      Array.isArray(st.Action) ? st.Action : [st.Action],
    );
    expect(adminActions).toContain('kms:Decrypt');
    expect(JSON.stringify(template.toJSON())).toContain('auth-fips');
    expect(JSON.stringify(template.toJSON())).toContain('"AWS_USE_FIPS_ENDPOINT":"true"');
    expect(nagFindings(nag, ingestion)).toEqual([]);
  }, 120_000);
});

describe('ingestion stack (web interface configured, test sign-in, IAM routes off)', () => {
  let template: Template;
  let findings: string[];
  beforeAll(() => {
    const { ingestion, nag } = buildApp(
      parseConfig({
        ...base,
        environment: 'dev',
        web: {
          allowedOrigins: ['https://muster.example.com', 'http://localhost:5173'],
          callbackUrls: ['https://muster.example.com/auth/callback'],
          logoutUrls: ['https://muster.example.com/'],
        },
        adminApi: { iamRoutes: false, testSignIn: true },
      }),
    );
    template = Template.fromStack(ingestion);
    findings = nagFindings(nag, ingestion);
  }, 120_000);

  it('passes every cdk-nag AwsSolutions rule', () => {
    expect(findings).toEqual([]);
  });

  it('serves no /iam routes when they are turned off', () => {
    const keys = Object.values(template.findResources('AWS::ApiGatewayV2::Route')).map(
      (r) => r.Properties.RouteKey as string,
    );
    expect(keys.filter((k) => k.includes('/iam/'))).toEqual([]);
    expect(keys.filter((k) => / \/v1\/(sources|collectors|schema)/.test(k))).toHaveLength(9);
  });

  it('limits browser access to the configured origins, without cookies', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: {
        AllowOrigins: ['https://muster.example.com', 'http://localhost:5173'],
        AllowHeaders: ['authorization', 'content-type', 'x-request-id'],
        AllowMethods: ['GET', 'PUT', 'POST', 'DELETE'],
        AllowCredentials: false,
        ExposeHeaders: ['x-request-id', 'content-disposition'],
        MaxAge: 3600,
      },
    });
  });

  it('turns on managed login for the web client with the code flow and exact URLs', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'muster-dev-web',
      AllowedOAuthFlowsUserPoolClient: true,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: ['openid'],
      CallbackURLs: ['https://muster.example.com/auth/callback'],
      LogoutURLs: ['https://muster.example.com/'],
      SupportedIdentityProviders: ['COGNITO'],
      ExplicitAuthFlows: ['ALLOW_ADMIN_USER_PASSWORD_AUTH'],
    });
    template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      UseCognitoProvidedValues: true,
      ClientId: { Ref: Match.stringLikeRegexp('^PeoplePoolWebClient') },
    });
  });

  it('creates the test sign-in client with admin password sign-in only, and accepts its tokens', () => {
    template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      ClientName: 'muster-dev-test-signin',
      GenerateSecret: false,
      ExplicitAuthFlows: ['ALLOW_ADMIN_USER_PASSWORD_AUTH'],
      AllowedOAuthFlowsUserPoolClient: false,
      AccessTokenValidity: 15,
      RefreshTokenRotation: { Feature: 'ENABLED', RetryGracePeriodSeconds: 10 },
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Authorizer', {
      AuthorizerType: 'JWT',
      JwtConfiguration: Match.objectLike({
        Audience: [
          { Ref: Match.stringLikeRegexp('^PeoplePoolWebClient') },
          { Ref: Match.stringLikeRegexp('^PeoplePoolTestClient') },
        ],
      }),
    });
    template.hasOutput('PeopleTestClientId', Match.anyValue());
  });
});

describe('the read alarms runbook', () => {
  const doc = readFileSync(new URL('../../docs/operations/deployment.md', import.meta.url), 'utf8');
  const start = doc.indexOf('## Read alarms');
  const section = doc.slice(start, doc.indexOf('\n## ', start));
  // The section's Logs Insights queries: refusals, then the busiest callers of list and search.
  const queries = [...section.matchAll(/^ *```[a-z]*\n([\s\S]*?)^ *```$/gm)]
    .map((m) => m[1]!.replace(/^ {3}/gm, ''))
    .filter((q) => q.startsWith('filter'));

  it('finds refused requests on every read route, and its /iam twin', () => {
    const query = queries[0] ?? '';
    const found =
      /^filter \(status = "429" or integrationStatus = "429"\)\n\s+and routeKey in \[([^\]]*)\]\n/.exec(
        query,
      );
    expect(found, query).not.toBeNull();
    const named = [...found![1]!.matchAll(/"(GET [^"]+)"/g)].map((m) => m[1]).sort();
    const expected = READ_ROUTES.flatMap(([path, methods]) =>
      methods.flatMap((m) => [`${m} ${path}`, `${m} /iam${path}`]),
    ).sort();
    expect(named).toEqual(expected);
  });

  it('finds the busiest callers of list and search', () => {
    const found = /^filter routeKey in \[([^\]]*)\]\n/.exec(queries[1] ?? '');
    expect(found, queries[1]).not.toBeNull();
    const named = [...found![1]!.matchAll(/"(GET [^"]+)"/g)].map((m) => m[1]).sort();
    expect(named).toEqual(['GET /iam/v1/assets', 'GET /v1/assets']);
  });

  it('counts by who made each request, not by address alone (#94)', () => {
    expect(queries).toHaveLength(2);
    for (const query of queries)
      expect(query).toMatch(/^\| stats count\(\*\) as \w+ by personId, iamCaller, ip(,|$)/m);
  });
});

describe('route authorization check', () => {
  // cdk-nag's AwsSolutions-APIG4 is not acknowledged anywhere: a route added without an
  // authorizer must fail synth. Without this test, an acknowledgment brought back later would
  // pass unnoticed, since every route today has one.
  it('reports a route that has no authorizer', () => {
    const { ingestion, nag } = buildApp(parseConfig(base));
    expect(nagFindings(nag, ingestion)).toEqual([]);
    ingestion.api.addRoutes({
      path: '/v1/open',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('OpenIntegration', ingestion.readFunction),
    });
    // Exactly one report: the route just added.
    expect(nagFindings(nag, ingestion)).toEqual([expect.stringMatching(/^AwsSolutions-APIG4: /)]);
  }, 120_000);
});
