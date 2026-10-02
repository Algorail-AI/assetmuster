/**
 * Lambda entry point for the one-time legacy conversion (ADR-0011 decision 5). Deployed only
 * while `archive.legacyConversion` is on, under its own temporary role. Invoked by an operator
 * with scripts/convert-legacy-observations.sh, which passes the cursor and totals back in until
 * the scan is done. See docs/operations/archive-legacy-conversion.md.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createLogger } from '../logging.js';
import { documentClient, DynamoLegacyConversionStore } from '../store/dynamo.js';
import { convertLegacy, type ConversionRequest } from './convert.js';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
}

let store: DynamoLegacyConversionStore | undefined;
export const handler = async (event: ConversionRequest | null) => {
  store ??= new DynamoLegacyConversionStore(
    documentClient(new DynamoDBClient({})),
    required('MUSTER_OBSERVATIONS_TABLE'),
  );
  return convertLegacy(
    {
      store,
      log: createLogger({ service: 'archive-convert' }),
      now: () => new Date(),
      timeBudgetMs: 12 * 60_000,
    },
    event ?? {},
  );
};
