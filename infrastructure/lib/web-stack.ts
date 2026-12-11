import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  CfnOutput,
  Duration,
  RemovalPolicies,
  RemovalPolicy,
  Stack,
  Validations,
  Token,
  type StackProps,
} from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import type { DeploymentConfig } from './config.js';
import { INGEST_SCOPE, type IngestionStack } from './ingestion-stack.js';
import { WEB_LOG_PREFIX, webAccessLogs } from './web-logs.js';

export interface WebStackProps extends StackProps {
  config: DeploymentConfig;
  ingestion: IngestionStack;
  /** The built interface: frontend/dist, produced by `pnpm --filter @muster/frontend build`. */
  assetsPath: string;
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
    const deployment = new s3deploy.BucketDeployment(this, 'Files', {
      destinationBucket: this.bucket,
      sources: [
        s3deploy.Source.asset(assetsPath, { exclude: ['config.json'] }),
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
    });
    // The deployment's helper function and role come from CDK and act only while CloudFormation
    // deploys. Each wildcard is acknowledged separately, so a new one fails synth.
    const helper = Validations.of(deployment.handlerRole);
    helper.acknowledge({
      id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
      reason:
        "CDK's BucketDeployment helper writes its own logs through the basic execution policy.",
    });
    for (const action of ['s3:GetBucket*', 's3:GetObject*', 's3:List*'])
      helper.acknowledge({
        id: `AwsSolutions-IAM5[Action::${action}]`,
        reason:
          "CDK's BucketDeployment helper reads the build from the CDK asset bucket and lists the site bucket to prune old files.",
      });
    for (const action of ['s3:Abort*', 's3:DeleteObject*'])
      helper.acknowledge({
        id: `AwsSolutions-IAM5[Action::${action}]`,
        reason: "CDK's BucketDeployment helper replaces and prunes files in this site bucket only.",
      });
    helper.acknowledge({
      id: 'AwsSolutions-IAM5[Resource::<SiteE53D7754.Arn>/*]',
      reason: 'Object-level access to this site bucket, which holds only the public static files.',
    });
    // cdk-nag prints the asset bucket with the real account and region when the stack has them.
    const account = Token.isUnresolved(this.account) ? '<AWS::AccountId>' : this.account;
    const region = Token.isUnresolved(this.region) ? '<AWS::Region>' : this.region;
    helper.acknowledge({
      id: `AwsSolutions-IAM5[Resource::arn:<AWS::Partition>:s3:::cdk-hnb659fds-assets-${account}-${region}/*]`,
      reason:
        'Reads the uploaded build from the CDK bootstrap asset bucket; the grant covers the whole bucket (every CDK asset in this account and region). Only CloudFormation invokes the helper.',
    });
    helper.acknowledge({
      id: 'AwsSolutions-IAM5[Resource::*]',
      reason:
        "CDK's BucketDeployment helper grants cloudfront:CreateInvalidation and GetInvalidation on all resources; it invalidates only this distribution.",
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
