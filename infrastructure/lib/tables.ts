import { Names, Stack, Token, Validations } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import {
  DynamoEventSource,
  type DynamoEventSourceProps,
} from 'aws-cdk-lib/aws-lambda-event-sources';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { IConstruct } from 'constructs';
import {
  controlTableName,
  inventoryTableName,
  observationsStreamParameter,
  observationsTableName,
  type DeploymentConfig,
} from './config.js';

/** A table another stack uses, known by name only. */
export interface TableRef {
  tableName: string;
  tableArn: string;
}

/**
 * The live tables, by name and ARN derived from configuration (ADR-0018 section 2). No stack
 * imports another's table through a CloudFormation export: an export cannot change while it is
 * imported, which would block every switch to a fresh generation.
 */
export function liveTables(
  stack: Stack,
  config: DeploymentConfig,
): Record<'observations' | 'control' | 'inventory', TableRef> {
  const ref = (tableName: string): TableRef => ({
    tableName,
    tableArn: stack.formatArn({ service: 'dynamodb', resource: 'table', resourceName: tableName }),
  });
  return {
    observations: ref(observationsTableName(config, config.observations.tableGeneration)),
    control: ref(controlTableName(config, config.control.tableGeneration)),
    inventory: ref(inventoryTableName(config, config.inventory.tableGeneration)),
  };
}

/**
 * The live observations table's stream as a Lambda event source. The stream ARN, which cannot be
 * derived from the table's name, comes from the storage stack's SSM parameter as a deploy-time
 * dynamic reference, which does not lock the value the way an export does. The role's stream
 * reads are granted on the table's own streams (`<table ARN>/stream/*`), not on the parameter's
 * value, so a tampered parameter cannot widen what the role may read. A switch to another
 * generation creates a new event source mapping for the new stream and removes the old one.
 */
export function liveObservationsStream(
  stack: Stack,
  config: DeploymentConfig,
  props: DynamoEventSourceProps,
): DynamoEventSource {
  const generation = config.observations.tableGeneration;
  const { tableArn, tableName } = liveTables(stack, config).observations;
  const streamArn = ssm.StringParameter.fromStringParameterAttributes(
    stack,
    `ObservationsStreamArnG${generation}`,
    {
      parameterName: observationsStreamParameter(config, generation),
      forceDynamicReference: true,
    },
  ).stringValue;
  const table = dynamodb.Table.fromTableAttributes(stack, `ObservationsG${generation}`, {
    tableArn,
    tableStreamArn: `${tableArn}/stream/*`,
  });
  return new LiveStreamSource(table, tableName, streamArn, props);
}

/** DynamoEventSource reading `streamArn`, with its grants on `table`'s streams. */
class LiveStreamSource extends DynamoEventSource {
  constructor(
    private readonly grantTable: dynamodb.ITable,
    private readonly tableName: string,
    private readonly streamArn: string,
    props: DynamoEventSourceProps,
  ) {
    super(grantTable, props);
  }

  /** DynamoEventSource's own bind, with the mapping pointed at `streamArn`. */
  override bind(target: lambda.IFunction): void {
    target.addEventSourceMapping(
      `DynamoDBEventSource:${Names.nodeUniqueId(this.grantTable.node)}`,
      this.enrichMappingOptions({
        eventSourceArn: this.streamArn,
        ...(this.props.metricsConfig ? { metricsConfig: this.props.metricsConfig } : {}),
        supportS3OnFailureDestination: true,
      }),
    );
    this.grantTable.grantStreamRead(target);
    // cdk-nag names a pseudo parameter by its name and a configured region or account by value.
    const stack = Stack.of(target);
    const shown = (value: string, name: string) =>
      Token.isUnresolved(value) ? `<AWS::${name}>` : value;
    if (target.role)
      Validations.of(target.role as unknown as IConstruct).acknowledge({
        id: `AwsSolutions-IAM5[Resource::arn:${shown(stack.partition, 'Partition')}:dynamodb:${shown(stack.region, 'Region')}:${shown(stack.account, 'AccountId')}:table/${this.tableName}/stream/*]`,
        reason:
          "Stream reads cover only this table's own streams; the stream's label is not known until the table exists.",
      });
  }
}
