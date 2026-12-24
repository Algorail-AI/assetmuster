import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  Aws,
  CfnOutput,
  type CfnResource,
  CustomResource,
  DefaultStackSynthesizer,
  Duration,
  RemovalPolicies,
  RemovalPolicy,
  Stack,
  Validations,
  Token,
  type StackProps,
} from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as awslogs from 'aws-cdk-lib/aws-logs';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import { logGroupName, type DeploymentConfig } from './config.js';
import { retentionFor } from './function.js';
import { INGEST_SCOPE, type IngestionStack } from './ingestion-stack.js';
import { WEB_LOG_PREFIX, webAccessLogs } from './web-logs.js';

/**
 * Where the web stack's assets go in CDK's asset bucket: the site build, the generated
 * config.json and the stack's own function code. The deployment helper may read `.zip` objects
 * under this prefix and nothing else in that bucket.
 */
export function webAssetPrefix(config: DeploymentConfig): string {
  return `${config.namePrefix}-${config.environment}-web/`;
}

export interface WebStackProps extends StackProps {
  config: DeploymentConfig;
  ingestion: IngestionStack;
  /** The built interface: frontend/dist, produced by `pnpm --filter @muster/frontend build`. */
  assetsPath: string;
  /**
   * scripts/deploy.sh --refresh-site's marker. The web deployment carries it as one extra property,
   * which its helper ignores, so CloudFormation updates the deployment and the helper copies the
   * build to the site again even when nothing else changed.
   */
  refreshSite?: string;
}

/**
 * The web interface's hosting (web-ui.md §3): a private bucket that only CloudFront can read,
 * a distribution with strict security headers, and the built files plus a generated
 * config.json. The page holds no secrets and no business logic; everything it shows comes from
 * the API, which authorizes every call (ADR-0016).
 *
 * Sign-in and the API accept a browser only from the addresses in deployment configuration, so
 * this distribution's address must be added to web.allowedOrigins, web.callbackUrls and
 * web.logoutUrls after it first exists (see docs/operations/web-interface.md).
 */
export class WebStack extends Stack {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const { config, ingestion, assetsPath } = props;
    if (!existsSync(join(assetsPath, 'index.html'))) {
      throw new Error(
        `web.hosting is on but ${assetsPath} has no index.html. Build the interface first: pnpm --filter @muster/frontend build`,
      );
    }
    const removalPolicy =
      config.removalPolicy === 'retain' ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;
    // CDK makes each bucket policy a resource of its own, deleted by default. Under retain, a
    // deleted stack or a changed policy ID would leave the kept buckets without their policies
    // (TLS only, the encryption rules, the copy's limits): every bucket policy here takes the
    // deployment's removal policy, for deletion and replacement alike.
    RemovalPolicies.of(this).apply(removalPolicy, {
      applyToResourceTypes: ['AWS::S3::BucketPolicy'],
    });
    const destroy = config.removalPolicy === 'destroy';

    // ----- Logs: CloudFront access logs and the site bucket's access logs --------------------
    // The distribution's access logs arrive under cloudfront-v2/ (web-logs.ts), without the query
    // string. CloudFront's legacy logging, which wrote every query string under cloudfront/ with an
    // ACL, is off; its log-delivery grant stays on the bucket's ACL, and ACLs stay enabled, until
    // no rollback to it is possible (#163). Its old files expire with the lifecycle rule.
    const logs = new s3.Bucket(this, 'Logs', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
      removalPolicy,
      autoDeleteObjects: destroy,
      lifecycleRules: [{ expiration: Duration.days(config.logging.retentionDays) }],
    });
    Validations.of(logs).acknowledge({
      id: 'AwsSolutions-S1',
      reason: 'This is the access-log bucket itself; logging it to itself would loop.',
    });

    // ----- Site bucket: private, readable only by this distribution -------------------------
    // S3-managed encryption even with a customer-managed key elsewhere: these are public static
    // files, and CloudFront would need decrypt rights on the key for no gain.
    this.bucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      serverAccessLogsBucket: logs,
      serverAccessLogsPrefix: 'site-bucket/',
      removalPolicy,
      autoDeleteObjects: destroy,
    });

    // ----- Security headers on every response -----------------------------------------------
    // The page may run only its own script and style, and talk only to the API and the sign-in
    // service. No inline script, no eval, no third-party fonts, never framed.
    const signInUrl = ingestion.people.domain.baseUrl({ fips: config.fipsEndpoints });
    const csp = [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "font-src 'self'",
      `connect-src 'self' ${ingestion.api.apiEndpoint} ${signInUrl}`,
      "manifest-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ].join('; ');
    const securityHeaders = (
      id: string,
      suffix: string,
      extra: cloudfront.ResponseCustomHeader[],
    ) =>
      new cloudfront.ResponseHeadersPolicy(this, id, {
        responseHeadersPolicyName: `${config.namePrefix}-${config.environment}-web-${suffix}`,
        comment: 'Muster web interface security headers',
        securityHeadersBehavior: {
          contentSecurityPolicy: { contentSecurityPolicy: csp, override: true },
          strictTransportSecurity: {
            accessControlMaxAge: Duration.days(730),
            includeSubdomains: true,
            override: true,
          },
          contentTypeOptions: { override: true },
          frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
          referrerPolicy: {
            referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            {
              header: 'Permissions-Policy',
              value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
              override: true,
            },
            { header: 'Cross-Origin-Opener-Policy', value: 'same-origin', override: true },
            ...extra,
          ],
        },
        removeHeaders: ['Server'],
      });
    // index.html and config.json: browsers must check for a new copy every time, or an old page
    // could ask for script files the last deployment removed.
    const headers = securityHeaders('SecurityHeaders', 'security', [
      { header: 'Cache-Control', value: 'no-cache', override: true },
    ]);
    // Hashed script and style files never change under the same name.
    const assetHeaders = securityHeaders('AssetSecurityHeaders', 'assets', [
      { header: 'Cache-Control', value: 'public, max-age=31536000, immutable', override: true },
    ]);

    // ----- Distribution ------------------------------------------------------------------
    const origin = origins.S3BucketOrigin.withOriginAccessControl(this.bucket);
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: `Muster web interface (${config.environment})`,
      defaultRootObject: 'index.html',
      // index.html and config.json change on every deployment: never cached.
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        responseHeadersPolicy: headers,
        compress: true,
      },
      // Script and style files carry a content hash in their names, so they can be cached.
      additionalBehaviors: {
        '/assets/*': {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: assetHeaders,
          compress: true,
        },
      },
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });
    webAccessLogs(this, config, this.distribution, logs);
    Validations.of(this.distribution).acknowledge({
      id: 'AwsSolutions-CFR3',
      reason:
        'Access logs are delivered by CloudFront standard logging (version 2), which this rule does not see: a custom resource in this stack makes the delivery, with a field list that leaves out the query string, referrer and cookies.',
    });
    Validations.of(this.distribution).acknowledge({
      id: 'AwsSolutions-CFR1',
      reason:
        'No geographic restriction: who may use Muster is decided by sign-in, and the site serves only public static files.',
    });
    Validations.of(this.distribution).acknowledge({
      id: 'AwsSolutions-CFR2',
      reason:
        'No WAF in front of static files that hold no data (a web ACL costs at least $5 a month); the API behind them authorizes every request.',
    });
    Validations.of(this.distribution).acknowledge({
      id: 'AwsSolutions-CFR4',
      reason:
        'The default cloudfront.net certificate fixes the minimum TLS version; a custom domain with its own certificate (a later option) can raise it.',
    });

    // ----- Files: the build, plus config.json generated from this deployment ----------------
    // CDK's helper copies the files. It gets a role of its own that CDK cannot add to, so the
    // grants CDK would make (every object in the asset bucket, invalidations on every
    // distribution, the basic execution policy) are not made, and the policy below is all it has.
    const prefix = webAssetPrefix(config);
    const helperLogs = new awslogs.LogGroup(this, 'FilesHelperLogs', {
      logGroupName: logGroupName(config, 'websitefiles'),
      retention: retentionFor(config.logging.retentionDays),
      // Under retain, kept on delete and replacement, but removed when the update that creates it
      // rolls back (RetainExceptOnCreate): a group left behind would stop the next try, which
      // creates it by name again.
      removalPolicy: destroy ? removalPolicy : RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });
    const helperRole = new iam.Role(this, 'FilesHelperRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Muster web interface file deployment (CDK BucketDeployment helper)',
    });
    const site = new s3assets.Asset(this, 'SiteBuild', {
      path: assetsPath,
      exclude: ['config.json'],
    });
    const helperPolicy = new iam.Policy(this, 'FilesHelperPolicy', {
      roles: [helperRole],
      statements: [
        // The site build, config.json and this stack's function code: .zip objects under the
        // stack's own prefix. The stack's template there is .json and stays out of reach.
        new iam.PolicyStatement({
          actions: ['s3:GetObject'],
          resources: [site.bucket.arnForObjects(`${prefix}*.zip`)],
        }),
        // List the site bucket to prune it. A delete leaves the files (RetainOnDelete, CDK's
        // default), so the helper never reads the bucket's tags; the bucket's own removal clears it.
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: [this.bucket.bucketArn],
        }),
        new iam.PolicyStatement({
          actions: ['s3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
          resources: [this.bucket.arnForObjects('*')],
        }),
        new iam.PolicyStatement({
          actions: ['cloudfront:CreateInvalidation', 'cloudfront:GetInvalidation'],
          resources: [
            `arn:${Aws.PARTITION}:cloudfront::${Aws.ACCOUNT_ID}:distribution/${this.distribution.distributionId}`,
          ],
        }),
        new iam.PolicyStatement({
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: [helperLogs.logGroupArn],
        }),
      ],
    });
    const deployment = new s3deploy.BucketDeployment(this, 'Files', {
      destinationBucket: this.bucket,
      sources: [
        s3deploy.Source.bucket(site.bucket, site.s3ObjectKey),
        s3deploy.Source.jsonData('config.json', {
          apiUrl: ingestion.api.apiEndpoint,
          signInUrl,
          clientId: ingestion.people.webClient.userPoolClientId,
          collectorTokenUrl: ingestion.collectorTokenUrl,
          ingestScope: INGEST_SCOPE,
        }),
      ],
      prune: true,
      distribution: this.distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
      role: helperRole.withoutPolicyUpdates(),
      logGroup: helperLogs,
    });
    // The helper runs only once its policy is in place.
    deployment.node.addDependency(helperPolicy);
    if (props.refreshSite !== undefined) {
      if (!/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{4}$/.test(props.refreshSite))
        throw new Error(
          `MUSTER_REFRESH_SITE is not a refresh marker (scripts/deploy.sh --refresh-site sets it): ${JSON.stringify(props.refreshSite)}`,
        );
      const copies = deployment.node.children.filter((c) => c instanceof CustomResource);
      if (copies.length !== 1) throw new Error('BucketDeployment custom resource not found');
      (copies[0]!.node.defaultChild as CfnResource).addPropertyOverride(
        'MusterRefreshSite',
        props.refreshSite,
      );
    }
    const helper = Validations.of(helperPolicy);
    // cdk-nag prints the asset bucket with the real account and region when the stack has them.
    const account = Token.isUnresolved(this.account) ? '<AWS::AccountId>' : this.account;
    const region = Token.isUnresolved(this.region) ? '<AWS::Region>' : this.region;
    const qualifier =
      this.synthesizer.bootstrapQualifier ?? DefaultStackSynthesizer.DEFAULT_QUALIFIER;
    helper.acknowledge({
      id: 'AwsSolutions-IAM5[Resource::<SiteE53D7754.Arn>/*]',
      reason:
        'Write and prune the files of this site bucket only, which holds only the public static files.',
    });
    helper.acknowledge({
      id: `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:s3:::cdk-${qualifier}-assets-${account}-${region}/${prefix}*.zip]`,
      reason:
        "Read this stack's .zip uploads under its own prefix in CDK's asset bucket: the site build, config.json and the stack's function code, which is open-source code (CDK's helper and Muster's own). Reading by prefix lets a rollback reach the previous build.",
    });
    // The helper function is a stack-level singleton named Custom::CDKBucketDeployment<uuid>.
    // Acknowledge L1 on it alone, so any other function in this stack is still checked.
    const helperFn = this.node.children.find((c) =>
      c.node.id.startsWith('Custom::CDKBucketDeployment'),
    );
    if (!helperFn) throw new Error('BucketDeployment helper function not found');
    Validations.of(helperFn).acknowledge({
      id: 'AwsSolutions-L1',
      reason: "CDK's BucketDeployment helper pins its own runtime; it runs only during deployment.",
    });

    new CfnOutput(this, 'WebUrl', {
      value: `https://${this.distribution.distributionDomainName}`,
      description:
        'Add this to web.allowedOrigins, and with a trailing slash to web.callbackUrls and web.logoutUrls, then deploy again.',
    });
    new CfnOutput(this, 'WebBucket', { value: this.bucket.bucketName });
    // scripts/check-web-logs.sh reads these to find the distribution and its access logs.
    new CfnOutput(this, 'WebDistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'WebLogBucket', { value: logs.bucketName });
    new CfnOutput(this, 'WebLogPrefix', { value: `${WEB_LOG_PREFIX}/` });
  }
}
