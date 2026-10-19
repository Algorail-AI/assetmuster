import { type Stack } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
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
 * The live observations table with its stream, for a stream consumer. The stream ARN comes from
 * the storage stack's SSM parameter as a deploy-time dynamic reference, which does not lock the
 * value the way an export does. A switch to another generation creates a new event source
 * mapping for the new stream and removes the old one.
 */
export function liveObservationsWithStream(stack: Stack, config: DeploymentConfig) {
  const generation = config.observations.tableGeneration;
  const { tableArn } = liveTables(stack, config).observations;
  const streamArn = ssm.StringParameter.fromStringParameterAttributes(
    stack,
    `ObservationsStreamArnG${generation}`,
    {
      parameterName: observationsStreamParameter(config, generation),
      forceDynamicReference: true,
    },
  ).stringValue;
  return dynamodb.Table.fromTableAttributes(stack, `ObservationsG${generation}`, {
    tableArn,
    tableStreamArn: streamArn,
  });
}
