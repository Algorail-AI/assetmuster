# infrastructure

The AWS CDK application that deploys Muster.

- `bin/muster.ts`: entry point. Reads deployment configuration from `MUSTER_CONFIG` or
  `-c config=<path>`.
- `lib/config.ts`: the configuration shape and validator. Nothing in the stacks assumes an
  account, region, partition, or organization; it all comes from here.
- `lib/storage-stack.ts`: the three DynamoDB tables and the evidence bucket
  (see `docs/design/data-model.md`).
- `test/`: synthesizes the stacks with cdk-nag's AWS Solutions rules and asserts the properties
  the design promises.

```bash
cp config/dev.example.json config/dev.json   # edit: account, region (gitignored)
MUSTER_CONFIG=config/dev.json pnpm synth
MUSTER_CONFIG=config/dev.json pnpm cdk diff
```

Deployment steps, including CDK bootstrap, will be documented in `docs/operations/deployment.md`
once the first deployable stack is complete.
