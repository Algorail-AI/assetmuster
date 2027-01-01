# Deployment

> **Pre-release.** Until the first usable release, deploy Muster with synthetic test data only. The
> [README](../../README.md)'s status says why.

Muster deploys into your AWS account with the AWS CDK. Everything account-specific lives in one
configuration file that is never committed.

## Prerequisites

- An AWS account and credentials with permission to create the resources (the deploying
  principal needs CloudFormation, IAM, DynamoDB, S3, SQS, Lambda, API Gateway, Cognito, and
  CloudWatch Logs rights; a dedicated deployment role is recommended). An administrator role
  from IAM Identity Center works. The [deployed-state check](#the-deployed-state-check) also
  reads `cloudformation:DescribeStacks` and `cloudformation:GetTemplate`, and for an inventory
  switch `dynamodb:GetItem` and `dynamodb:DescribeTable`.
- Node.js 22.13 or later, pnpm 11 (`corepack enable`), `make`, the AWS CLI version 2, `curl` 7.75
  or later (it signs the administration calls itself, with `--aws-sigv4`), and `jq`.
- **Enough Lambda concurrency.** Muster reserves some of the account's concurrent executions for
  its own functions, and AWS keeps at least 100 unreserved. With the defaults
  (`ingestConcurrency` 20, processing on) Muster reserves 38, and one more with web hosting. While
  a [rebuild](#rebuilding-the-inventory) is deployed it reserves 27 more, with the default 32
  runners. `make smoke` runs a rebuild, so the account's limit in the deployment's region must be
  at least 165, or 166 with web hosting.
  New accounts can start lower. Read the limit, and ask for more if it is short:

  ```bash
  aws service-quotas get-service-quota --region REGION --service-code lambda \
    --quota-code L-B99A9384 --query Quota.Value
  aws service-quotas request-service-quota-increase --region REGION --service-code lambda \
    --quota-code L-B99A9384 --desired-value 1000
  ```

Run every command in this guide from the top of the repository, unless it says to change
directory. Install the dependencies once, after cloning:

```bash
make install
```

## Configure

Copy the example and name the copy after the environment, such as `prod.json`:

```bash
cp infrastructure/config/dev.example.json infrastructure/config/prod.json
```

Edit `account`, `region`, `namePrefix`, and `environment`. For anything beyond development set
`removalPolicy` to `retain` and consider `encryption.customerManagedKey: true`. Set
`fipsEndpoints: true` where FIPS-validated service endpoints are required (GovCloud); it sets
the endpoints Muster's own functions use. Your own commands, `deploy.sh` and its check among
them, use FIPS endpoints when you set `AWS_USE_FIPS_ENDPOINT=true` in your environment. The `web`
and `adminApi` settings are described under [People sign-in](#people-sign-in), `clearance` under
[Field clearance](#field-clearance), and `evidenceCopy` under [Evidence copy](#evidence-copy).
The file is gitignored; the reference for every setting is `infrastructure/lib/config.ts`.

The example is written for a developer's machine. For any environment other than `dev` or
`test`, change these too, or the configuration is refused:

- `adminApi.testSignIn`: `false`. It creates the smoke test's sign-in client, which only `dev`
  and `test` may have.
- `web.allowedOrigins`, `web.callbackUrls` and `web.logoutUrls`: remove the `localhost`
  addresses. With `web.hosting` on, leave the three lists empty for the first deploy (see
  [web-interface.md](web-interface.md), "First deployment: two passes").

And these, which the configuration accepts but you will want to change:

- `collectorAuthDomainPrefix` and `peopleAuthDomainPrefix` are placeholders. Delete both to use
  the defaults, `<namePrefix>-<environment>-auth` and `-signin`, or choose your own. A prefix
  must be unused in the region across every AWS account, and there is no way to check that
  beforehand: a taken one fails the deploy, and you then choose another.
- `evidenceCopy` in the example copies the evidence to another region of the same account. For
  production, put it in another account, as [Evidence copy](#evidence-copy) describes, or leave it
  out for the first deploy and add it afterwards.
- `alarms.topicArn`: create the topic first, as [Alarm notifications](#alarm-notifications)
  describes, so the alarms reach someone from the start.
- `adminApi.iamRoutes`, the IAM-signed administration routes, is on by default. `make smoke` and
  the curl steps in [First-time setup](#first-time-setup-after-deploy) need it. Production
  advice is to turn it off (see [People sign-in](#people-sign-in)). Either keep it on until the
  first smoke run has passed, then turn it off and deploy again, or turn it off from the start
  and do the first-time setup in the browser as an administrator.

Then check the file, exactly as the deployment will read it, without deploying anything:

```bash
pnpm --dir infrastructure -s exec tsx bin/check-config.ts config/prod.json
```

It prints `valid` or the reason it is not, then a line for each warning: advice that does not
stop a deploy, such as a production deployment with no evidence copy or no alarm topic. The path
is relative to `infrastructure/`.

A setting Muster does not know, at any level, is refused with its path, so a misspelling cannot
quietly fall back to a default: `inventory.tableGenration is not a setting`. So is a section that
is not an object, a key written twice in one object, and a malformed setting of a section that is
turned off. `$comment` is allowed at the top level only. `adminApi`, when present, is an
object, such as `{"iamRoutes": false}`; `"adminApi": false` is refused. `namePrefix` may not
begin with `aws` or `ssm`: SSM reserves both for parameter names, and Muster's parameters are
named `/<namePrefix>/...`.

## What it costs

Muster has no servers. With nothing reporting it costs about $6 a month (CloudWatch metrics and
alarms, the three [read alarms](#read-alarms) among them at $0.30 to $0.60, the hourly archive sweep and re-merge pass, and, with processing on, about $2.80 for the [to-do, decision-archive and projection sweeps](#the-processing-pipeline)), plus $0.02 for each person who signs in that month, and $1 to $3 for the [alarm topic's](#alarm-notifications) key if you create one. The
rest scales with **how many reports arrive**, because every report is stored and processed in
full, even when nothing in it changed. Estimates at us-east-1 list prices, for a deployment 400
days old (ADR-0019 section 2):

| Deployment | Every asset reported daily | Every asset reported hourly |
|---|---|---|
| 2,000 assets, 2 sources each | about $20 a month | about $410 a month |
| 10,000 assets, 3 sources each | about $130 a month | about $3,050 a month |

These assume 5 KB reports sent in batches of 100, and one collector per source, each requesting one
token per run; smaller reports cost less. Point-in-time recovery of the tables is included. The
[evidence copy](#evidence-copy) is not: about $3 a month at 2,000 assets and $12 at 10,000.

Collector tokens cost about $0.00225 each: collectors × runs a day × tokens per run × 30 ×
$0.00225 a month. A token lasts fifteen minutes, so a collector should reuse it until it expires
and only then request another (see the collector guide). Requesting one per request, or running
a collector on every server, adds up: 2,000 collectors requesting one token a day cost about $135
a month.

What moves the bill:

- **How often collectors report.** Schedule them daily, which meets the default 24-hour freshness
  requirement, and record the schedule as the source's `expectedUpdateFrequencyHours`. Report
  hourly only for the sources that need it. Muster does not schedule collectors; their owners do.
- **`retention.observationHotDays`** (default 400): how long each report also stays in DynamoDB.
  Storage there costs about $4.10 a month per million reports held. Every report stays in S3
  regardless.
- **`encryption.customerManagedKey`**: about $1 a month per key, plus its request charges.
- **A restore from the evidence** (below): about $11.40 per million archived reports, once, plus
  about $94 if you ask it to pre-warm the fresh tables (`--prewarm`). At 2,000 assets daily, a
  year's evidence is about 1.5 million reports: about $17, and too small for pre-warming to save
  an hour.

## Deploy

```bash
make ci                                                           # everything must be green first
scripts/deploy.sh infrastructure/config/prod.json bootstrap       # once per account and region
scripts/deploy.sh infrastructure/config/prod.json diff --all      # read-only preview
scripts/deploy.sh infrastructure/config/prod.json deploy --all    # storage first, then ingestion
```

`scripts/deploy.sh` runs every CDK step in this guide (INV-DEP1). It reads the configuration file
once, at the start, and uses that copy throughout, so editing or replacing the file during a run
changes nothing. Every configuration must name its `account` and `region`. Before any `deploy`
or `destroy` reaches CloudFormation, the [deployed-state check](#the-deployed-state-check)
compares it with what is deployed. How it runs depends on the configuration:

- **Disposable** (environment `dev` or `test` with `removalPolicy` `destroy`): from your working
  folder as it is, building the web interface first when `web.hosting` is on. It synthesizes the
  app into a temporary folder, checks that, and deploys exactly that result.
- **Any other** must also name `deployRepository`: the address of the
  repository whose `main` branch may deploy it, spelled as `git remote -v` shows it (a user name
  or password may be left out; the short ssh form and the `ssh://` form are different addresses,
  and no `?` or `#` part is accepted). `deploy.sh` fetches
  that `main` and refuses a commit not on it; an older commit on it is fine, for a rollback. It
  copies the commit into a temporary folder, checks that the copy holds exactly the commit's
  files, installs packages and builds there, and deploys exactly what it built, so nothing
  uncommitted or unmerged in your working folder reaches the deployment. The install, build and
  synthesis run with an empty environment, a temporary home folder and a temporary CDK cache, so
  no Node, npm or CDK setting of yours changes what is built. Only the steps that reach AWS see
  your AWS settings, handed over in their environment, never on a command line: the final
  deploy, and an operator script started with `deploy.sh <config> run` (a restore or a smoke
  cycle). Such a script synthesizes its own stage configurations in the copy, and the check of
  the staged web files is not repeated for those: the copy holds only its own fresh build. The
  fresh install adds a few minutes.

`diff` works from any commit, so a change can be previewed before it merges. It compares
templates only (CDK's `--method=template`), so a preview writes nothing in AWS. Preview only
commits from maintainers: a preview installs and runs the commit's own code on your machine, as
you. A contribution from outside is checked first in CI or a container without credentials, as
[CONTRIBUTING.md](../../CONTRIBUTING.md) describes under "For maintainers".

To roll back to a commit from before `deploy.sh` existed, run today's `deploy.sh` and name the
commit before the configuration: `scripts/deploy.sh --commit <commit> <config> deploy --all`. The
commit must be on `main`, and it is copied and built the same way.

Because the install uses a temporary home folder, it does not read an `.npmrc` in yours. A private
package registry works if you set `npm_config_registry` (and, behind a proxy, `HTTPS_PROXY` and
`NODE_EXTRA_CA_CERTS`); one that needs a password from `.npmrc` does not.

Options reaching CDK are limited to stack names, `--all`, `--exclusively`, `--require-approval`,
`--profile` and, for `destroy`, `--force`. `--allow`, `--adopt`, `--switch` and `--rebuild-run`
go to the deployed-state check only. `--refresh-site`, for a deploy that includes the web
stack, copies the web build to the site again and checks what the site serves (see
[the web interface guide](web-interface.md#when-a-web-stack-update-fails)). Running CDK yourself skips these checks: they guard against
mistakes, and AWS permissions remain what limits who can deploy.

Bootstrapping creates the staging bucket and roles CDK deploys through, in the account and region
the configuration names. It is always checked, even for a disposable configuration, because it
changes a setup stack the whole account and region share. Like a deploy, it builds the web
interface and synthesizes the app in a fresh copy first, because CDK runs the app even to
bootstrap. `deploy` stops to ask before it creates
IAM permissions; answer `y`, or add `--require-approval never` to an unattended deploy you have
already previewed with `diff`. A first deploy takes about fifteen minutes, most of it the
CloudFront distribution.

Stacks: `<prefix>-<env>-storage` (tables, evidence bucket), `<prefix>-<env>-ingestion`
(collector and people user pools, API, functions), `<prefix>-<env>-archive`, with
`processing.enabled` on, `<prefix>-<env>-processing` (see [The processing pipeline](#the-processing-pipeline)),
and with `web.hosting` on, `<prefix>-<env>-web` (the web interface; see
[web-interface.md](web-interface.md), including the two-pass first deployment). The ingestion
stack prints the outputs you need: `ApiUrl`, `TokenUrl`, `UserPoolId`, `IngestScope`,
`PeopleUserPoolId`, `PeopleWebClientId`, `PeopleSignInUrl`, `IamRoutes`, and, where test sign-in is
on, `PeopleTestClientId`. Every stack carries two tags, `muster:prefix` and `muster:environment`,
which say which installation it belongs to.

With `web.hosting` on, the web stack also sets up the distribution's access-log delivery in the
partition's global region, and removes it when the stack is deleted. After the deploy that moves
a deployment to it (standard logging, version 2, which leaves sign-in codes out of the logs), run
`scripts/check-web-logs.sh`, and again with `--legacy` a day later, within
`logging.retentionDays` ([web-interface.md](web-interface.md), "Checking the access logs").

### The deployed-state check

Before CloudFormation sees a `deploy` or `destroy`, `deploy.sh` compares what it is about to do
with what is deployed, and refuses a change that could lose data or widen access unless you name
that change (INV-DEP3, `scripts/check-deployed.sh`). It runs on both paths, disposable and
checked, and only reads. A disposable deploy runs your working folder's copy of it; any other runs
the copy in `main`'s latest commit, whatever commit it deploys. `diff` and `bootstrap` do not run
it.

**What it needs.** The AWS CLI version 2 and `jq`, and read permissions for whoever deploys:
`cloudformation:DescribeStacks` and `cloudformation:GetTemplate` on the deployment's stacks, and
for an inventory switch `dynamodb:GetItem` on the control table and `dynamodb:DescribeTable` on
the new inventory table. It uses the deploy's own profile and AWS settings,
`AWS_USE_FIPS_ENDPOINT` included, from the folder CDK runs in. A CDK settings file that names a
profile of its own (`"profile"` in `cdk.json` or `~/.cdk.json`) is refused, because the check
would not read with it: pass `--profile` instead. A disposable deploy also needs `HOME` set, as
a full path: it is the folder CDK reads `~/.cdk.json` from. It reads every stack of the deployment, whichever ones the
command names, in a few seconds, and stops on any it does not know: only Muster's six stacks,
the main app holding its storage stack and the copy's app its copy stack alone, each named as its
ID, with no nested stack synthesized or deployed. A stack that cannot be read stops it too: only
CloudFormation's own "does not exist" makes a stack new, and a deployed template must hold
resources.

**What it refuses.** Each refusal is printed with its reason and, where there is one, the exact
option that allows it. After a refusal nothing is deployed. Every change an override allows is
printed too, so you see what you allowed.

- **Another installation's stacks.** A deployed stack whose tags name another prefix or
  environment is never touched. (Prefix `muster` with environment `qa-dev`, and prefix
  `muster-qa` with environment `dev`, give the same stack names; the tags tell them apart.) The
  web stack had no tags before this check. It is accepted, and tagged by the deploy, when its
  CloudFront distribution's description names this environment and the storage stack's tag does
  too. Otherwise name its exact stack ID with `--adopt <stack ID>` (`aws cloudformation
  describe-stacks --stack-name <name> --query 'Stacks[0].StackId'` prints it).
- **The wrong account.** The credentials must be for the account each stack is in.
- **A stack that is not settled.** Each deployed stack must be `CREATE_COMPLETE`,
  `UPDATE_COMPLETE`, `UPDATE_ROLLBACK_COMPLETE`, `IMPORT_COMPLETE` or
  `IMPORT_ROLLBACK_COMPLETE`. Wait out a stack that is in progress. Read the events of any other
  (`aws cloudformation describe-stack-events --stack-name <name>`) before you clear it:
  `ROLLBACK_COMPLETE`, a first deploy that failed, can only be deleted
  (`aws cloudformation delete-stack`); `UPDATE_ROLLBACK_FAILED` needs
  `aws cloudformation continue-update-rollback`; `DELETE_FAILED` needs the resource it names
  dealt with and the delete retried; `REVIEW_IN_PROGRESS` is a stack made by a change set that
  was never run, deleted with `delete-stack`.
- **The live tables moving.** The live observations, control and inventory tables must stay
  live, and every retained generation must stay. A stale configuration file is the usual cause.
  Adding a generation, as a rebuild does, is fine, but a rebuild's target must be a fresh one:
  never the live table, a retained generation or the one a switch leaves. (Retrying a rebuild
  setup whose processing deploy rolled back is fine: the storage stack tags the rebuild target it
  creates with that table's own generation, and never tags a table it already holds without that
  tag.) This is judged from the storage template even
  when the deploy names another stack alone, so a deploy of the ingestion stack cannot quietly
  point it at other tables. The deployed storage stack's table outputs must also match its
  template. Making a rebuilt inventory generation live needs `--switch` (see
  [Rebuilding the inventory](#rebuilding-the-inventory)); only `scripts/restore.sh` switches the
  observations or control table.
- **Removing a table, bucket, KMS key or user pool** from a stack:
  `--allow <stack>/<logical ID>:remove`. A KMS key is never removed.
- **Making a kept resource deletable**, of any kind, log groups and bucket policies included: a
  deletion or replacement policy going from `Retain` to `Delete` (none, and `Snapshot`, which
  deletes the resource after the snapshot, count as `Delete`) needs
  `--allow <stack>/<logical ID>:deletable`. A copy bucket is never made deletable.
- **Renaming a bucket**, which replaces it with an empty one: `--allow <stack>/<logical ID>:rename`.
  A copy bucket is never renamed: the new copy would start without the old one's versions.
- **Renaming log groups that would not be kept**, which deletes the old ones and every line in them:
  `--allow <stack>/LogGroups:rename`, one for all of a stack's. See
  [Log group names](#log-group-names-and-sharing-an-account) for keeping them.
- **Deleting an earlier rebuild runner's log group.** Before the rebuilds had one log group of their
  own, each runner brought one and took it along. Upgrading while such a runner is deployed would
  delete it, with every line in it, unless it is kept (`retain`): export what you want to keep, then
  `--allow processing/<logical ID>:remove`.
- **Going back to a version without the rebuilds' own log group.** That version's processing stack
  has no `/muster/<env>/rebuildruns`, so deploying it removes the group from the stack: deleted with
  every line in it under `destroy`, left behind under `retain`, where its name then blocks the next
  upgrade until you delete it. Export its lines first, then `--allow processing/<logical ID>:remove`.
- **Replacing the rebuild runner with one of another version**, newer or older:
  `--allow processing/RebuildRunner:replace`. A runner goes on only with runs of its own version, so
  a repair or a restore under way would be stranded. Finish it first with the version that started
  it, or give it up. Removing the runner needs no override, and neither does deploying a first one.
- **Replicating evidence elsewhere**, or no longer replicating it:
  `--allow storage/EvidenceCopy:redirect` (see [Moving the copy](#moving-the-copy)). "Where" is
  the copy's bucket, its region and its account, read from the replication rule and the
  replication role's permissions as well as the stack's outputs, so moving the copy to another
  account under the same bucket name counts.
- **Serving the IAM administration routes** where the deployed API does not:
  `--allow ingestion/IamRoutes:enable`. Both sides are read from the templates, so an older
  commit, whose administration routes were themselves IAM-signed, is judged by what it would
  deploy.
- **Unpausing processing**, or creating it running, while a stack that uses the tables still uses others than the live
  ones, as after a switch that stopped part way, or while a setting naming its tables cannot be
  read. A processing stack from an older commit, which has no pause setting, counts as running,
  and the deployed processing stack's `Paused` output must match its template.

`<stack>` is the stack's last part (`storage`, `ingestion`, `archive`, `processing`, `web`,
`evidence-copy`) or its full name, and `<logical ID>` is the resource's ID in the template, which
the refusal prints. An override applies only to the stacks the command deploys: a change in a
stack it leaves alone is not judged, and an override for one matches nothing. Name an override
only for the change you mean: one that matches nothing refuses the deploy, so an override left in
a command cannot allow something later.

**`destroy`** is checked for the account, the stacks' states and their tags. It lists every table,
bucket and log group it deletes before CDK asks. With `removalPolicy: retain` it refuses when a
stack it destroys holds something the configuration keeps but the deployed stack would delete
(one deployed earlier under `destroy`, say), or a resource that empties buckets. Destroying a
stack destroys the stacks that depend on it too, unless you add `--exclusively`.

**An older commit** (`--commit`) is checked against the stacks as they are, by `main`'s latest
check, and its configuration is first read with the rules of `main`'s latest commit, for a
`deploy`, a `destroy` or a `run`, so an older, looser reader cannot accept a file that today's
refuses. A `run`, disposable or not, also reads the file as you wrote it with the rules of the
version it runs (an older commit without a reader of its own is read by `main`'s alone), before
the script starts, since the script's own rewrites of it would hide a key written twice. The
script then gets the copy that was read and checked, never your file itself; `restore.sh` still
offers to update your file at the end, if nobody has changed it. A `run` from an older commit
starts only if that commit's recovery scripts are the same as `main`'s, or are listed there as being
as safe (`scripts/recovery-accepted.txt`); otherwise run it from `main`'s latest commit.

**Limits.** This is a guard in Muster's script, not a lock in AWS. It does not see CloudFormation
or CDK run by hand, a second deploy that starts after its check (CDK's approval prompt included),
or the scripts that run CDK themselves: `restore.sh`, `smoke-rebuild.sh` and `smoke-restore.sh`.
Those three make checks of their own: that every stack carries this installation's tags and is
settled, and that the tables, the rebuild runner and every pause are what the configuration, or the
run's last step, left. They read that again right before each deploy, but two of them, or one and a
deploy, can still pass their checks at the same moment.
**Run one deploy at a time** for an installation. A CloudFormation stack policy would be enforced
by AWS, but CDK cannot lift one for a single deliberate change, so Muster does not use one yet.

### Log group names, and sharing an account

Several installations can share an account and region if you choose their names with care.
Resource names begin with `<prefix>-<env>`, so compare that joined form, not the two settings:

- **No two may be the same.** Prefix `muster-qa` with environment `dev`, and prefix `muster` with
  environment `qa-dev`, are both `muster-qa-dev`. `deploy.sh` refuses to deploy one over the other.
- **None may be another's with more added after a hyphen**, such as `muster-dev` and
  `muster-dev-lab`. Nothing checks this. The key and topic policies under
  [Alarm notifications](#alarm-notifications) allow every alarm whose name begins with
  `<prefix>-<env>-`, so they would admit the other's; and a few such pairs give two alarms one name.

`muster-dev`, `muster-prod` and `lab-dev` can share an account.

**Log groups.** With the default prefix, `muster`, they are `/muster/<env>/…`. With any other
prefix they are `/muster/<prefix>/<env>/…`. **This guide writes the default form; with another
prefix, put yours in**, in commands too. The sign-in events' group always holds the prefix:
`/aws/vendedlogs/<prefix>/<env>/people-auth-events`.

**Metrics.** Everything Muster publishes (`Muster/Archive`, `Muster/EvidenceCopy`,
`Muster/Processing`, `Muster/Read`) has two dimensions, `Prefix` and `Environment`. A query reads
the one series whose dimensions match exactly. With the wrong prefix it reads another
installation's, or nothing; with no `Prefix` it reads what versions before this one published, or
nothing. Neither is an error.

**Upgrading from a version whose metrics had only `Environment`**

Before you deploy, look at any Muster alarm already in ALARM and deal with its cause. Each alarm on
Muster's metrics starts on a new, empty series, so one that counts faults can go back to OK only
because its count starts again.

Afterwards, the alarms that watch for silence (`archive-heartbeat`, `evidence-copy-stopped` and the
four `processing-…-heartbeat` alarms) can go to ALARM until their job has reported for long enough.
The archive and copy checks need two good clock hours out of three, so up to about three hours.
One that changes state notifies, if `alarms.topicArn` is set. While processing is paused, the
to-do, re-merge and projection heartbeats stay in ALARM, as before; the decision-archive sweep
keeps running, so its alarm does not wait for that. Otherwise, one still in ALARM after four hours is real.

**The same upgrade with a prefix other than `muster`: the log groups move**

The deploy makes new groups and writes there. The old ones, under `/muster/<env>/`, hold your
[audit records](#audit-records) up to then.

1. **Have the old groups kept.** With `removalPolicy: retain` they are. With `destroy` the deploy
   would delete them, so the deployed-state check refuses it. To keep them, first set
   `removalPolicy` to `retain` and deploy that with the version you run now (`--commit`). A `dev`
   or `test` configuration also needs `adminApi.testSignIn` off and a `deployRepository` for that,
   since it is no longer disposable. To lose
   them, add `--allow <stack>/LogGroups:rename` for each stack the refusal names.
2. **Record the old names**, before you deploy, and keep the list. Only names under `/muster/`
   move; the sign-in events' group does not, and stays in use:
   ```bash
   for s in ingestion archive processing web; do
     aws cloudformation list-stack-resources --region REGION --stack-name <prefix>-<env>-$s --output text \
       --query 'StackResourceSummaries[?ResourceType==`AWS::Logs::LogGroup` && starts_with(PhysicalResourceId, `/muster/`)].[PhysicalResourceId]'
   done > ~/old-log-groups.txt
   ```
3. **Deploy at a quiet time**, with [configuration paused](#pausing-ingestion-and-configuration)
   and no export running. Each function's permission moves to its new group a moment before the
   function does, so a line written in between can be lost.
4. **Check that new lines arrive** under `/muster/<prefix>/<env>/`.
5. **Export the old groups, then delete them.** CloudWatch can take 12 hours to make a line
   exportable, so wait at least 12 hours after the last line before
   `aws logs create-export-task`, and check the export. Delete only names on your list, each only
   once no stack holds it (the command below). They keep
   their retention if you leave them, but the default-prefix installation for that environment
   could not then be deployed, nor this one put back to its earlier version.

Whether a stack still holds a group: this must answer that it does not exist.

```bash
aws cloudformation describe-stack-resources --region REGION --physical-resource-id <group name>
```

If the deploy fails and rolls back, a stack can leave its new groups behind, and the next try stops
because they exist. Another stack may have finished, and its groups are in use. So delete a new
group only when no stack holds it and its `aws:cloudformation:stack-id` tag
(`aws logs list-tags-log-group`) is one of this installation's stacks. It may hold lines written
before the rollback: if it holds any, wait and export it as in step 5 first.

## First-time setup after deploy

With the web interface hosted, an administrator can do all of this in the browser: Schema →
Activate a new version, Sources → Add a source, and Collectors → Register a collector. The steps
below do the same through the IAM-signed administration routes under `/iam/v1/...`
(`adminApi.iamRoutes`, on unless you turn it off).

`curl` signs these calls with your AWS credentials. Set up two shell variables and a small
function once per shell. The function hands curl the credentials through a pipe, so they never
appear on a command line. It prints the response, and the HTTP status on the terminal:

```bash
REGION=us-east-1
API_URL=$(aws cloudformation describe-stacks --region "$REGION" --stack-name muster-prod-ingestion \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)
API_URL=${API_URL%/}                          # the output ends in a slash
admin_creds() {
  aws configure export-credentials --format process | jq -r \
    '"user = \"\(.AccessKeyId):\(.SecretAccessKey)\"", (.SessionToken // empty | "header = \"x-amz-security-token: \(.)\"")'
}
admin() { # admin METHOD PATH [curl options]
  curl -sS --proto =https -K <(admin_creds) --aws-sigv4 "aws:amz:$REGION:execute-api" \
    -H 'Content-Type: application/json' -w '\n%{stderr}%{http_code}\n' -X "$1" "$API_URL/iam$2" "${@:3}"
}
```

Use your stack's name in place of `muster-prod-ingestion` (`<prefix>-<env>-ingestion`).

1. **Activate a schema.** Start from the example and edit it outside the repository.
   ```bash
   cp config/example-schema.yaml ~/my-schema.yaml
   pnpm muster-config validate ~/my-schema.yaml
   admin PUT /v1/schema --data "$(pnpm -s muster-config json ~/my-schema.yaml)"
   ```
   `pnpm muster-config json-schema` prints a JSON Schema for editor support, if your editor
   uses one. A 201 answer carries the new schema `version`.
2. **Register a source.** The fields are `SourceInput` in `docs/api/openapi.yaml`; these two are
   required.
   ```bash
   admin PUT /v1/sources/example-cmdb \
     --data '{"displayName":"Example CMDB","defaultObservationMode":"snapshot","expectedUpdateFrequencyHours":24}'
   ```
3. **Register a collector.** The answer holds its credentials, which are never shown again, so
   write it straight to a file only you can read:
   ```bash
   rm -f ~/example-collector.json    # a file that already exists would keep its old permissions
   (umask 077; admin POST /v1/collectors \
     --data '{"collectorId":"example-collector","displayName":"Example collector","sourceIds":["example-cmdb"]}' \
     > ~/example-collector.json)
   ```
   The credentials are `credentials.clientId` and `credentials.clientSecret` in that file. Delete
   the file once the collector holds them.
4. Hand the collector its client id, secret, `TokenUrl`, `ApiUrl`, and scope (`IngestScope`). See
   `docs/collectors/guide.md`, which shows how it gets a token and submits reports.

To stop a collector, `admin PUT /v1/collectors/<id> --data '{"enabled": false}'` (its next
request is refused, apart from one already in progress, even with a token still within its
15-minute life), then `admin DELETE /v1/collectors/<id>` to remove its credentials.

## People sign-in

People sign in to a separate Cognito user pool, `<prefix>-<env>-people` (ADR-0016). It never
holds collectors, and the collector pool never holds people.

- **What protects it.** Administrators create every account; there is no self sign-up.
  - Passwords are at least 16 characters with every character class.
  - Every sign-in needs a code from an authenticator app (TOTP). There is no SMS.
  - Cognito blocks sign-in with a password known to have leaked (threat protection, Plus plan).
  - Access tokens last 15 minutes, and a sign-in session at most 12 hours.
- **Roles are groups.** The stack creates `muster-administrator`, `muster-steward`,
  `muster-operator`, `muster-auditor`, and `muster-reader`. A user's roles are their groups; a
  user in no group can do nothing. The permission table is in
  `backend/src/admin/access.ts` and in ADR-0016.
- **Configuration.**
  - `web.allowedOrigins`: the web interface's origins, such as `https://muster.example.com`.
    Browsers on any other origin cannot call the API. Empty (the default) means none can.
  - `web.callbackUrls` and `web.logoutUrls`: where managed login returns after sign-in and
    sign-out. They must match exactly. Sign-in through managed login is off until
    `callbackUrls` is set. HTTPS only, except `http://localhost` for local development.
  - `adminApi.iamRoutes`: keep the IAM-signed `/iam/v1/...` routes. Defaults to on. Turn it off
    with `"adminApi": {"iamRoutes": false}`; turning it on again over a deployment without the
    routes needs `--allow ingestion/IamRoutes:enable` on that deploy. For a new
    production installation turn it off unless automation or recovery needs it: it bypasses
    MFA, groups, and threat protection, and any principal allowed `execute-api:Invoke` on those
    routes is an administrator. The `/iam` copies cover administration, inventory reads, change
    history, the review queue and CSV export (each operation's `x-muster-iam` in
    `docs/api/openapi.yaml`), with the administrator's field clearance. Grant exact routes only,
    one method and path each, never `/iam/*`. For automation that only uploads the schema:

    ```json
    {
      "Effect": "Allow",
      "Action": "execute-api:Invoke",
      "Resource": "arn:<partition>:execute-api:<region>:<account>:<api-id>/$default/PUT/iam/v1/schema"
    }
    ```

    That is still administrator authority over the schema. The wildcard deny under
    [Read alarms](#read-alarms) stays the way to stop a caller on every `/iam` route.
  - `adminApi.testSignIn`: creates the client the smoke test signs in with. Allowed only for
    environment `dev` or `test` with `removalPolicy: destroy`.
- **Cost.** Plus is $0.02 per monthly active person, with no free tier. Each smoke run signs in
  six temporary users, about 12 cents.

### Managing people

The web interface has no user screen yet, so use the Cognito console or the AWS CLI. Creating a
user who chooses their own password at first sign-in:

```bash
POOL=$(aws cloudformation describe-stacks --stack-name <prefix>-<env>-ingestion \
  --query "Stacks[0].Outputs[?OutputKey=='PeopleUserPoolId'].OutputValue" --output text)
aws cognito-idp admin-create-user --user-pool-id "$POOL" --username pat \
  --user-attributes Name=email,Value=pat@example.com Name=email_verified,Value=true \
  --desired-delivery-mediums EMAIL
aws cognito-idp admin-add-user-to-group --user-pool-id "$POOL" --username pat \
  --group-name muster-operator
```

Cognito emails a temporary password, valid for three days. It sends from its own default address,
which is limited to a few dozen emails a day; for more, configure Amazon SES. Mark the address
verified only after you have checked it belongs to the person. At first sign-in the person sets a
password and enrolls an authenticator app.

To remove access: `admin-disable-user`, or `admin-remove-user-from-group` for one role, then
`admin-user-global-sign-out`. **An access token already issued stays valid until it expires, at
most 15 minutes later.** That is the reason for the short lifetime.

### Field clearance

Each schema field has a sensitivity: `internal` (the default), `confidential` or `restricted`.
Each role has a **ceiling**, the highest sensitivity it may read (ADR-0012). The API masks
anything above the caller's ceiling: the value and its source never reach the browser, history
shows only that the field changed, and a search, sort or export column on it is refused with
`403`. The screens show such a field as masked, or disabled, with the reason. The defaults:

| Role | Ceiling | Sees |
|---|---|---|
| administrator | `restricted` | everything |
| auditor | `restricted` | everything |
| steward | `confidential` | internal and confidential fields |
| operator | `internal` | internal fields only |
| reader | `internal` | internal fields only |

A person in several roles gets the highest of their ceilings. The IAM routes (`/iam/v1`) get the
administrator's, so any IAM principal allowed `execute-api:Invoke` on `/iam/*` can read and export
every value the administrator can: grant that only to the automation and break-glass roles meant
to hold administrator authority, or turn `adminApi.iamRoutes` off. To change a ceiling, set it in
the deployment configuration and deploy; roles you leave out keep their default:

```json
"clearance": { "reader": "confidential", "operator": "confidential" }
```

An unknown role or level fails the deploy before anything changes. The setting reaches only the
admin, read and export functions (environment variable `MUSTER_CLEARANCE`), and each refuses to
start without a valid one: every request then gets a `500` and nothing is shown unmasked. Raising
a ceiling takes effect at the next request after the deploy. Lowering one cannot take back what
was already seen or exported; each export's audit lines record the ceiling and roles it ran under.

**The administrator's ceiling is not a barrier against administrators.** They control the schema,
so one could relabel a field `internal` and every role would then read it, history included (the
activation is audited as `schema.activate`). Lower the administrator's ceiling to keep sensitive
values off their screens by default, not to keep them from an administrator who sets out to read
them.

`GET /v1/schema` returns the caller's `clearance`. For a field above it, the schema shows only
what the field is (name, label, description, type, where it applies, its sensitivity and its
display, export, search and sort flags), not its default, allowed values or validation, since a
default becomes a real value. If you lower the administrator's ceiling below a field's
sensitivity, the schema screen's comparison before activation shows that field as changed: keep
the schema file in your own version control and upload it from there.

### Lost authenticator

1. Verify the person out of band: in person, or by a call to a number you already hold. Never
   on the strength of the request alone.
2. Remove their authenticator and end their sessions:
   ```bash
   aws cognito-idp admin-delete-software-token --user-pool-id "$POOL" --username pat
   aws cognito-idp admin-user-global-sign-out --user-pool-id "$POOL" --username pat
   ```
   Because MFA is required, the person must enroll a new authenticator at their next sign-in.
   The smoke test checks this on every run.
3. Record who asked, who verified them, how, and when, in your change log. CloudTrail records
   the API calls and who made them.

### Sign-in events

Cognito writes sign-in and risk events to `/aws/vendedlogs/<prefix>/<env>/people-auth-events`.
API calls appear in the API access log (`/muster/<env>/api-access`): one JSON line per request with
the caller's address, who made it (`personId` or `iamCaller`; see
[What Muster records about people](#what-muster-records-about-people)), the route (`routeKey`, the
route's template, such as `GET /v1/assets/{assetId}`), the status, Lambda's own status
(`integrationStatus`: 429 when Lambda refused to run the function, `-` when the gateway answered
without calling it), and the installation's prefix and environment. It records no query string. What each call changed
appears in the admin function's log as `audit` lines naming the actor: `user:<sub>` with the
username for a person, where `<sub>` is the access log's `personId`, or the IAM ARN for the
`/iam/v1` routes.

### What Muster records about people

The API access log names who made each request, so that when the [read alarms](#read-alarms) fire
you can find who is behind heavy reading. The requirements also ask for authentication and
administrative activity to be recorded.

- **What is kept, for each request:** the time, the address, the route (its template, never an
  asset id or the query string), the status, and who made it:
  - `personId`: a person's Cognito id (`sub`). No name or email is taken from their token. To find
    the person:
    ```bash
    aws cognito-idp list-users --user-pool-id "$POOL" --filter 'sub = "<personId>"'
    ```
  - `iamCaller`: an IAM caller's principal id, as CloudTrail records it in
    `userIdentity.principalId`: `AROA…:<session name>` for a role, `AIDA…` for an IAM user,
    `<account>:<name>` for a federated user (from `GetFederationToken`), or the account id alone
    for the root user. **The session name can be a username or an email address**, for example with
    IAM Identity Center.
  - A collector's request, and a request turned away before a caller was established, has `-` in
    both.
- **How long:** the longer of `logging.retentionDays` and `retention.auditHotDays`, as for every
  log group holding [audit records](#audit-records), rounded up to the next period CloudWatch Logs
  offers: 90 stays 90, and 91 becomes 120. The example configuration keeps it 400 days. CloudWatch Logs deletes lines after they expire, usually within 72 hours
  and occasionally later. To see the deployed value:
  ```bash
  aws logs describe-log-groups --log-group-name-prefix /muster/<env>/api-access \
    --query 'logGroups[?logGroupName==`/muster/<env>/api-access`].retentionInDays'
  ```
- **Who can read it:** anyone with CloudWatch Logs read access to `/muster/<env>/api-access` in the
  account.
- **Removing a person does not remove their past lines.** CloudWatch Logs cannot delete single
  lines; they age out with the retention. Once a person is deleted from Cognito, their id can no
  longer be looked up there. The admin function's `audit` lines still name the username for any
  change they made.

### Upgrading from IAM-only administration

**Breaking change.** The unprefixed `/v1/sources`, `/v1/collectors`, and `/v1/schema` routes now
require a people sign-in token. Scripts that sign requests with IAM must change both:

- the URL, from `$API_URL/v1/...` to `$API_URL/iam/v1/...`, and
- the resources in their IAM policies, from `arn:...:execute-api:...:<api-id>/<stage>/<METHOD>/v1/...`
  to `.../<METHOD>/iam/v1/...`.

Leave `adminApi.iamRoutes` unset or `true` through the upgrade. Collector routes are unchanged.

## Audit records

Muster's audit records are log lines in CloudWatch Logs:

| What | Log group ([with a prefix other than `muster`](#log-group-names-and-sharing-an-account), `/muster/<prefix>/<env>/…`) |
|---|---|
| What each administration call changed: `audit` lines naming the actor | `/muster/<env>/admin` |
| Every CSV export that passed sign-in and role checks, started, finished or refused: `audit` lines | `/muster/<env>/export` (and `/muster/<env>/read`, which runs the same code) |
| Who called which route, for every request, those turned away before the function included | `/muster/<env>/api-access` |
| People's sign-ins and risk events | `/aws/vendedlogs/<prefix>/<env>/people-auth-events` |

- **How long:** these groups keep their lines for the longer of `logging.retentionDays` and
  `retention.auditHotDays`, rounded up to the next period CloudWatch Logs offers. The example
  configuration keeps them 400 days. Every other log group Muster creates keeps
  `logging.retentionDays`. A value above 3,653 days, the longest period CloudWatch Logs offers
  short of keeping lines forever, is refused rather than cut.
- **Not in the evidence.** They are not in the evidence bucket, so they are not in the evidence
  copy, and no restore brings them back.
- **Not tamper-proof.** Anyone who can delete a log group, or shorten its retention, in this
  account can remove them. To keep them out of the account's reach, send them on to storage you
  control, with a CloudWatch Logs subscription filter or export.
- **Removing the deployment:** with `removalPolicy: destroy` the stacks delete these groups. Under
  `retain` they stay; [Remove](#remove) lists what is left.
- **Cost:** keeping them 400 days instead of 90 costs a few cents a month at about 2,000 assets.

A store of audit events of Muster's own, in the control table and the evidence bucket, is planned
(`docs/design/data-model.md`, 6.3).

## Verify

Run the smoke test after every deploy, from the repository root (not `infrastructure/`):

```bash
make smoke                                                  # uses infrastructure/config/dev.json
MUSTER_CONFIG=infrastructure/config/prod.json make smoke    # or name another deployment configuration
```

`make smoke` is `make smoke-quick` followed, when processing is on, by the rebuild cycle described
under [Rebuilding the inventory](#rebuilding-the-inventory). That cycle pauses processing for
about 30 minutes and deploys twice. In a deployment people rely on, run `make smoke-quick` after
each deploy and the full `make smoke` only when a pause is acceptable. The rebuild cycle deploys, so
`make smoke` runs it through `scripts/deploy.sh` (see [Deploy](#deploy)): for any configuration but
a disposable one, the commit checked out must be on `main`, and the cycle runs from a fresh copy
of it.

It needs the same AWS credentials as the deploy, plus `curl` 7.75 or later, `jq`, and `pnpm`. Before it
changes anything, it checks four things and stops if any fails:

- The configuration's environment is `dev` or `test`. For any other environment, set
  `SMOKE_CONFIRM=<environment>`, since the run writes permanent observations. The rebuild cycle
  also runs the live permission checks, which ask separately: set `VERIFY_CONFIRM=<environment>`
  as well. Outside dev and test, those checks skip the probes that would write to the live
  inventory or the review queue, and `make smoke` skips the checks that need the test sign-in
  client (temporary people in each role, per-role field clearance, the reader's identity in the
  access log) and the forced alarm publication. Each skip prints a line.
- Your credentials are for the configuration's account.
- The active schema accepts and rejects the test's own observations as expected. The repository's
  validator checks this, so run it from a checkout after `make install`. The example schema
  passes.
- Any existing `smoke-test-*` source was created by the smoke test.

It then drives the public API the way an administrator, people in each role, and a collector
would, and checks about 110 results:

- Admin routes refuse requests without a token or signature, and return the schema, sources,
  and collectors.
- The three [read alarms](#read-alarms) exist and watch the read function, the gateway's
  refusals in this environment, and the live inventory table.
- [Alarm notifications](#alarm-notifications): every Muster alarm sends its ALARM and OK changes
  to `alarms.topicArn` and nowhere else, or has no action when the setting is off. With it on,
  the topic must be encrypted with a customer managed key. In dev and test, the run then forces
  one read alarm that is in OK into ALARM and checks that CloudWatch published the change to the
  topic, so the topic's subscribers get an ALARM message and usually an OK one. Your credentials
  need `cloudwatch:SetAlarmState`, `cloudwatch:DescribeAlarmHistory`, `sns:GetTopicAttributes` and
  `kms:DescribeKey` for this.
- People sign-in (dev and test): one temporary user per role, plus one in no group, enrolls in
  TOTP and signs in. Every administration route is called as every one of them and must answer
  as the permission table says. An ID token, a tampered token, a collector token, and a people
  token on the IAM routes are all refused. The users are deleted on exit.
- Registering a collector issues credentials. A duplicate is refused (409), the list never shows
  secrets, and Cognito issues the collector a token.
- An observation is accepted (202). Its DynamoDB item, raw request, and archived copy are checked
  right away, before anything could repair them. The archiver must then confirm it (it gains
  `archivedAt` and leaves the pending index) within two minutes (`SMOKE_ARCHIVE_SECONDS`), with an
  expiry counted from its receipt time. A resubmission is a duplicate, invalid values
  are rejected field by field (400), a mixed batch is partly accepted, and an oversized batch is
  refused (413).
- Requests without a token, or with a token whose signature has been altered, are refused.
- Re-scoping, disabling, and re-enabling take effect. Each refusal is checked for its reason: out
  of scope, source disabled, or collector disabled.
- After deletion, the collector is gone from the list, Cognito no longer issues it tokens, and its
  existing token is refused.
- The API access log names who made each request: the reader's list request carries their Cognito
  id, and an IAM-signed request carries the script's own principal id. Each line is found by its
  request id, waiting up to two minutes for log delivery. Only "named", "missing" or "wrong" is
  printed, never the id.

Checks that follow a change retry for up to 20 seconds (`SMOKE_SETTLE_SECONDS`), because those
reads are eventually consistent.

Exit code 0 means every check passed and cleanup finished. Exit 1 means a check or cleanup failed.
Exit 2 means a setup or safety refusal, and nothing was changed. A failed check prints what it
got, what it expected, and the response body with any secret-looking values redacted. Secrets
never appear on a command line.

**The to-do sweep's live test.** `make smoke-todo-sweep` runs the same smoke test plus one more
check, in dev and test only, and takes about 20 minutes longer. It switches off the processing
worker's stream delivery (it disables the worker's event source mapping, outside CloudFormation),
waits a minute, because Lambda can go on delivering for a few seconds after the mapping reports
Disabled, submits one report, and waits until the report is older than the to-do sweep's
15-minute cutoff. If the stream still took the report, it tries once more after a longer wait.
It then runs the sweep once and checks that the sweep decided the report, the to-do is gone, the
asset reads back, and the sweep logged it. Finally it switches delivery back on and checks that
the stream's late copy of the report was handled and changed nothing. The script always switches
delivery back on, also on failure and Ctrl-C; if it cannot, the run fails and prints the
`aws lambda update-event-source-mapping ... --enabled` command to run. Your credentials need
`lambda:UpdateEventSourceMapping`, `lambda:InvokeFunction` and `logs:FilterLogEvents` for it.

**The decision-archive and projection sweeps' live test.** `make smoke-unfinished` runs the same
smoke test plus one more check, in dev and test only, and takes about 20 minutes longer. It
creates work the stream leaves half done, then shows each sweep finishing its half:
1. It submits a report for a new asset and waits until the asset reads back.
2. It attaches a deny to the stream consumer's role and the to-do sweep's role (an inline IAM
   policy, outside CloudFormation) that refuses only copying decisions into the evidence bucket's
   `decisions/auto/`. It waits 90 seconds for IAM to apply it.
3. It submits a second report for the same asset with a changed value. The stream decides it but
   cannot copy the decision, so it never gets as far as updating the asset.
4. Once the report is past the decision-archive sweep's 5-minute cutoff, it runs that sweep and
   checks the decision was copied and marked archived, and the asset still shows the old value.
5. Once the asset is past the projection sweep's 15-minute cutoff, it runs that sweep and checks
   the sweep merged it (its log says `merged`) and the asset shows the new value.
6. It removes the denies, replays the report's stream record through the stream consumer, and
   checks the consumer handled it and changed nothing.

The script always removes the denies, also on failure and Ctrl-C. If it cannot, the run fails and
prints the `aws iam delete-role-policy` command for each role; until then the decision-archive
sweep copies what the stream cannot, so nothing is lost. Your credentials need
`iam:PutRolePolicy` and `iam:DeleteRolePolicy` on those two roles, `lambda:InvokeFunction` and
`logs:FilterLogEvents`.

**The saturation test.** `make smoke-saturation` runs the same smoke test plus one more check, in
dev and test only, and takes 90 to 120 minutes longer. It shows that a stream consumer working
flat out cannot starve the to-do sweep (ADR-0017 section 12).
- **The load.** It sends ordinary reports, through the batch route as a collector would, for 2,000
  synthetic assets, round after round. It keeps the backlog about 20 minutes deep, so the worker
  stays at its reserved concurrency while the sweep's 15-minute cutoff keeps finding work.
- **The checks.** It watches the backlog, the worker's metrics and the sweep's log and
  checkpoint. It passes only if the first two scheduled sweep runs that started inside the backlog,
  each with work past its cutoff, both completed and advanced the checkpoint, and the sweep
  committed decisions for the load while the backlog lasted. Once the backlog drains, sampled
  reports and assets must be fully processed, and the corruption and validation counters must be
  zero.
- **What it costs.** It sends tens of thousands of reports, up to 150,000, and costs $5 to $12 a
  run. `scripts/smoke-saturation.sh` lists the pass conditions and the settings.

The reports stay in the deployment as evidence, and every later rebuild and restore test there
would replay them, so run it in a temporary deployment, environment `test`. It refuses a `dev`
deployment unless `SMOKE_SATURATION_CONFIRM=<prefix>-dev` names it, and skips every other
environment.

1. Copy your configuration to `infrastructure/config/sat.json` (ignored by git). Set
   `environment` to `test`, `namePrefix` to a prefix nothing else in the account uses,
   `removalPolicy` to `destroy`, `adminApi` to `{"iamRoutes": true, "testSignIn": true}`, and
   `processing` to `{"enabled": true}`. Leave out `web`, `alarms` and `evidenceCopy`.
2. Deploy it: `scripts/deploy.sh infrastructure/config/sat.json deploy --all`. Then activate the example
   schema, as in [First-time setup after deploy](#first-time-setup-after-deploy).
3. Run `MUSTER_CONFIG=infrastructure/config/sat.json make smoke-saturation`.
4. [Remove](#remove) it: `scripts/deploy.sh infrastructure/config/sat.json destroy --all`. With
   `removalPolicy` `destroy` it removes everything: the stacks, tables, buckets (emptied first,
   which takes a few minutes after a run), user pools, functions, alarms and the function log
   groups `/muster/<prefix>/test/...`.

The script always deletes its collector. If cleanup can't finish, the run fails and says what to
delete by hand. It leaves two disabled sources (`smoke-test-a`, `smoke-test-b`; there is no source
delete route) and a few immutable observations, which age out of the table
`retention.observationHotDays` after receipt, once the archiver has confirmed their S3 copy. Run
one copy at a time per environment.

Two responses are not exercised live, and unit tests cover them instead. "Source not
registered" (404) can't be reached, because collectors can only be scoped to registered sources.
"No active schema" (503) would mean deactivating the environment's schema.

Also check that the function log groups `/muster/<env>/ingest` and `/muster/<env>/admin` show
one JSON line per request with the request id.

After a deploy that changes the archiver's permissions, prove them against the real services:

```bash
scripts/verify-archiver-iam.sh               # uses infrastructure/config/dev.json
```

It copies the deployed archiver role's policies onto a temporary role, checks that the one
housekeeping update is allowed and every other kind of write is refused, and deletes the role.
It does the same for the ingest, admin, read, export, worker, to-do sweep, re-merge and (when
deployed) rebuild roles, each on a temporary role of its own, so no answer can come from a role
probed earlier.
IAM takes a while to settle after a policy is copied, so a probe refused where it should be
allowed is retried for up to a minute before it counts as a failure; its line then says how long
it waited. A probe allowed where it should be refused fails at once, and every refusal is asked
twice, so one out-of-date answer cannot make a grant look refused.
No probe writes a to-do the processing worker could read, because the worker would find it gone
after cleanup and count corruption. The ingest role's observation-and-to-do transaction, and the
restore runner's to-do put, are proven with a condition that only an item under a new synthetic key
would meet, and there is none. The rebuild runner's claim of its table, whose key can exist, is
proven with a condition that contradicts itself. IAM is checked before
any condition, so a refusal by the condition alone means the grant is there, and nothing is
written. Outside dev and test (with `VERIFY_CONFIRM`), the processing roles' probes that commit
a synthetic item to the live inventory or review queue are skipped, each with a `skip` line: they
would briefly show a fake asset or review item, and delete a change-log entry (#132 is to prove
them without writing).

## Alarm notifications

Muster has 20 alarms: four for the [archiver](#the-archiver), thirteen for the
[processing pipeline](#the-processing-pipeline), and three [read alarms](#read-alarms). On their
own they only change state in the CloudWatch console. Set `alarms.topicArn` to an SNS topic and
every one of them sends its ALARM and OK changes to it. Subscribe email addresses to the topic, or
anything else SNS can deliver to, such as a paging service's HTTPS endpoint or Slack through AWS
Chatbot. Alarms added in later versions are covered automatically.

The topic is yours, not Muster's. Muster needs it to be:

- **In the deployment's region.** CloudWatch refuses another region's topic: in dev, a test alarm
  pointing at one failed with "Invalid region us-west-2 specified. Only us-east-1 is supported."
  The configuration must name its `region` when `alarms.topicArn` is set, and the two must match.
- **Encrypted with a customer managed KMS key** whose policy lets CloudWatch use it. Muster keeps
  data encrypted at rest (INV-S4), and CloudWatch can't publish to a topic encrypted with the AWS
  managed SNS key.
- **A standard topic, for email.** A FIFO topic is accepted, for alarms sent on to an SQS queue,
  but it can't deliver email, and Lambda can't subscribe to one directly.

**In dev and test, use a test topic, not your production pager.** Every `make smoke` run there
forces a read alarm into ALARM to prove the topic works, so a real pager would be paged on every
deploy, and people learn to ignore Muster's alarms.

### Setting it up

Replace `<partition>` (`aws`, or `aws-us-gov` in GovCloud), `<region>`, `<account>`, and
`<prefix>-<env>` (your `namePrefix` and `environment`, such as `muster-prod`).

1. Save this key policy as `alarm-key-policy.json`. The first statement keeps the key manageable
   by the account, as a new key's default policy does. The second lets CloudWatch use the key, but
   only for this account's Muster alarms.

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "AccountAdministration",
         "Effect": "Allow",
         "Principal": { "AWS": "arn:<partition>:iam::<account>:root" },
         "Action": "kms:*",
         "Resource": "*"
       },
       {
         "Sid": "MusterAlarmsPublish",
         "Effect": "Allow",
         "Principal": { "Service": "cloudwatch.amazonaws.com" },
         "Action": ["kms:GenerateDataKey*", "kms:Decrypt"],
         "Resource": "*",
         "Condition": {
           "StringEquals": { "aws:SourceAccount": "<account>" },
           "ArnLike": { "aws:SourceArn": "arn:<partition>:cloudwatch:<region>:<account>:alarm:<prefix>-<env>-*" }
         }
       }
     ]
   }
   ```

2. Create the key, the topic, and an email subscription:

   ```bash
   KEY=$(aws kms create-key --region <region> --description "Muster <prefix>-<env> alarm topic" \
     --policy file://alarm-key-policy.json --query KeyMetadata.Arn --output text)
   aws kms create-alias --region <region> --alias-name alias/<prefix>-<env>-alarms --target-key-id "$KEY"
   TOPIC=$(aws sns create-topic --region <region> --name <prefix>-<env>-alarms \
     --attributes KmsMasterKeyId="$KEY" --query TopicArn --output text)
   aws sns subscribe --region <region> --topic-arn "$TOPIC" --protocol email \
     --notification-endpoint ops@example.com
   echo "$TOPIC"
   ```

3. Turn on yearly key rotation, as Muster's own key has:

   ```bash
   aws kms enable-key-rotation --region <region> --key-id "$KEY"
   ```

4. Open the email from AWS Notifications and confirm the subscription. Until then nothing is
   delivered to that address.

5. Add the topic to the deployment configuration and deploy:

   ```json
   "alarms": { "topicArn": "arn:<partition>:sns:<region>:<account>:<prefix>-<env>-alarms" }
   ```

   On a deployment that already exists, the deploy only adds the topic to each alarm. It doesn't
   change any alarm's state, so it sends nothing by itself. On a **first deploy**, or one that
   adds alarms, each new alarm sends one message as it settles into its first state: expect about
   20 emails within ten minutes, five of them ALARM, followed by an OK for each of those five over
   the next two hours (see [What to expect](#what-to-expect)).

6. Test it (below).

The topic's default access policy is enough for a topic in the same account: dev's topic kept it.
An existing topic and key of your own work just as well, if they meet the three requirements
above.

**A topic in another account.** The alarm messages then leave Muster's account. Here
`<muster-account>` is the account Muster runs in and `<topic-account>` the one that owns the topic.

- Add this statement to the topic's access policy, or alarms from any account could publish to it:

  ```json
  {
    "Sid": "MusterAlarmsPublish",
    "Effect": "Allow",
    "Principal": { "Service": "cloudwatch.amazonaws.com" },
    "Action": "SNS:Publish",
    "Resource": "arn:<partition>:sns:<region>:<topic-account>:<topic-name>",
    "Condition": {
      "StringEquals": { "aws:SourceAccount": "<muster-account>" },
      "ArnLike": { "aws:SourceArn": "arn:<partition>:cloudwatch:<region>:<muster-account>:alarm:<prefix>-<env>-*" }
    }
  }
  ```

- The topic's key stays administered by its own account: in the key policy above,
  `AccountAdministration` names `<topic-account>`, and only `MusterAlarmsPublish` names
  `<muster-account>`.
- `make smoke` reads the topic's attributes and its key in every environment, to check the
  encryption. Grant the role you run it as `sns:GetTopicAttributes` on the topic and
  `kms:DescribeKey` on the key, naming that role's ARN, not the whole account. Without them the
  smoke fails, by design; don't widen the policies further to make it pass.

### Testing it

Pick an alarm that is in OK, so the test doesn't hide a real one, and force it into ALARM:

```bash
aws cloudwatch set-alarm-state --region <region> --alarm-name <prefix>-<env>-read-throttles \
  --state-value ALARM --state-reason "testing notifications"
```

An ALARM email should arrive within a minute or so. The alarm goes back to OK at its next
evaluation (44 seconds later in dev), which sends an OK email. If nothing arrives:

```bash
aws cloudwatch describe-alarm-history --region <region> --alarm-name <prefix>-<env>-read-throttles \
  --history-item-type Action --max-items 4
aws sns list-subscriptions-by-topic --region <region> --topic-arn "$TOPIC"
```

The history says whether CloudWatch published. "Successfully executed action" means it did, so
check the subscription: `PendingConfirmation` means the email was never confirmed. "Failed to
execute action" gives CloudWatch's reason, such as a key policy that refuses CloudWatch.

`make smoke` runs the same test in dev and test, and checks the wiring and the key
(see [Verify](#verify)). It proves CloudWatch can publish to the topic, not that anyone receives
the message. **The alarms reach a person only once a subscription is confirmed and a test message
has arrived.** Until then, treat them as silent.

### What to expect

- **A new deployment:** a new alarm starts in INSUFFICIENT_DATA and settles into OK or ALARM when
  first evaluated, which sends that change. The five heartbeat alarms (the archive sweep's, and,
  with processing on, the to-do, projection, decision-archive and re-merge sweeps') treat silence
  as breaching, so they start in ALARM and clear only after their scheduled runs succeed and are
  evaluated. In a fresh production install on 2026-11-28 they cleared after about 5 minutes
  (decision archive), 15 minutes (to-do and projection), an hour (re-merge) and two hours and
  twenty minutes (archive, which needs runs in two of its last three clock hours). Over three
  hours means a run is failing.
- **Turning the evidence copy on** sets off `evidence-copy-stopped` straight away. It clears one to
  three hours later (see [The two alarms](#the-two-alarms)).
- **Pausing processing** for three hours sets off `processing-remerge-heartbeat`. That is expected
  during a pause, a rebuild or a restore.
- **A processing stack left deployed** after `processing.enabled` was turned off is no longer part
  of a deploy, so its alarms keep their old settings. Destroy it, as
  [Turning it off](#the-processing-pipeline) says; `make smoke` fails while such alarms lack the
  topic.
- **What a message carries:** the alarm's name, ARN and description; the old and new state and
  the reason, which includes the datapoint values; the metric's namespace, name and dimensions,
  which for the read alarms name the read function and the live inventory table; the threshold;
  the action's topic ARN; and the account ID and region. Never inventory data. So resource names
  leave the account with every message, and email leaves AWS as ordinary email.

### Cost

CloudWatch doesn't charge for alarm actions; the alarms themselves are already in
[What it costs](#what-it-costs). At us-east-1 list prices (AWS Pricing API, 2026-10-30):

- **SNS:** the first 1,000 email deliveries and the first million publishes each month are free,
  shared with anything else in the account. After that, $2 per 100,000 emails and $0.50 per
  million publishes. Each subscriber is a separate delivery; SMS and other endpoints are priced
  differently.
- **The key:** $1 a month if you create one for this, $0 if you reuse one. Yearly rotation adds
  $1 a month at each of the first two rotations, so $3 a month from the third year. KMS requests
  are $0.03 per 10,000 after KMS's monthly free allowance; each message needs a request or two.
- **In a normal month** the alarms change state a few times, so this costs the key's $1 to $3 and
  nothing else, at 2,000 assets or 10,000: the number of alarms doesn't grow with the inventory.
- **A bad month, as an example:** an alarm flipping between ALARM and OK every five minutes all
  month sends about 8,600 emails to each subscriber. For one subscriber that is about $0.15 once
  the free 1,000 are used, plus about 5 cents of KMS requests.
- **Each `make smoke` run** sends up to two messages.

## The archiver

The archiver (ADR-0011) lets an observation expire from DynamoDB only after its S3 copy is
confirmed. It runs from the observations table's stream and from an hourly sweep, in its own stack
(`<prefix>-<env>-archive`). Four alarms watch it, all in the `Muster/Archive` metric namespace:

| Alarm | Fires when |
|---|---|
| `<prefix>-<env>-archive-content-mismatch` | An archive differs from its item, or an item predates ADR-0017 (no `hotUntil`). That item will not expire until a human resolves it. |
| `<prefix>-<env>-archive-backlog-age` | The oldest unconfirmed observation is over 24 hours old. |
| `<prefix>-<env>-archive-heartbeat` | The sweep has not finished a run in two of the last three clock hours. It fires at the top of the second empty clock hour, so between about 2 and 3 hours after the last run. Measured in dev on 2026-10-02: last run 20:33 UTC, schedule stopped 21:01, alarm 23:00 (2 h 27 min after the last run). |
| `<prefix>-<env>-archive-incomplete-pass` | A sweep run finished fewer than all 16 shards. |

On a brand-new deployment the heartbeat alarm starts in ALARM, because it has no history yet. It
clears once the sweep has reported in two of the last three clock hours, about two hours after the
first deploy. To have the alarms tell someone, see [Alarm notifications](#alarm-notifications). The sweep's
interval and budgets are in the optional `archive` section of the deployment configuration (see
`config/dev.example.json`).

**Upgrades.** A deployment created before ADR-0017 (the processing pipeline) cannot be upgraded:
destroy it and deploy fresh. Its observations lack the occurrence fields, the processing to-dos,
and the version-2 archive objects the pipeline needs. ADR-0011's one-time conversion was removed
for that reason. From ADR-0017 on, every change ships a real upgrade path.

## The processing pipeline

The processing pipeline (ADR-0017) turns observations into assets. It is off by default. To
switch it on, in any environment, set `"processing": {"enabled": true}` in the deployment
configuration and deploy as usual (`scripts/deploy.sh <config> deploy --all`). It was allowed only in `dev`
until its safety nets (the three sweeps, the change log, the evidence copy and field clearance)
were built. For a deployment that will hold real data, set up
[alarm notifications](#alarm-notifications) as well, so the alarms below reach a person.

What it does, for each accepted observation:

1. **Decides** which asset the observation describes. It uses the schema's correlation rules and
   identifiers: a strong identifier (a VM ID, a serial within its vendor) is conclusive; weak ones
   (hostname, IP) count only in combination, as the rules say. The outcome is a new asset, a
   match to one existing asset, or **parked** for a person when the evidence points at more than
   one asset or is otherwise unsafe. Muster never merges two existing assets on its own.
2. **Records** that decision permanently, in the same transaction as every identity change, and
   archives it to S3 under `decisions/auto/`.
3. **Builds** the asset's record: each source's latest report per field, then the schema's merge
   rules across sources, with the source and observation of every value.

Every stored observation the worker uses is checked again against the schema revision and source
registration it was accepted under, including ingestion's identifier checks. When an observation
is no longer in DynamoDB (it expired, or a later report with the same observation id replaced
it), the worker reads its archived copy from S3 instead (ADR-0018 section 6), with the same
checks.

The inventory pages of the web interface and `GET /v1/assets` read the result. Fields above the
caller's clearance are masked ([Field clearance](#field-clearance)). `GET /v1/assets`
also searches: `where=field:equals:value` or `where=field:startsWith:text` (up to four, all of
which must match) and `sort=field&order=asc|desc`, on fields the schema marks searchable or
sortable (`docs/api/openapi.yaml`). A search or sort on a field above the caller's clearance is
refused. A search reads at most
500 records a request; one that stops on that bound says `partial` and gives a cursor to continue.

With each record, the worker also keeps the **field index**: a sorted entry for every
searchable or sortable field (data-model 6.5), which search and sort read. A record built
before the index existed (merge engine `merge-1`) gets its entries on its next merge: when its
asset next reports, or from the re-merge pass within the hour. Upgrading needs nothing else; the
deploy that brings the index is ordinary.

**The re-merge pass** (ADR-0017 section 7) keeps every record under the active rules, including
records of assets that have stopped reporting. Activating a schema, editing a source, or a
deploy that changes the merge code changes the rules. An asset that reports picks the change up
on its next report; once an hour, the pass rebuilds the record of every other asset still
computed under older rules. It runs as its own function, `<prefix>-<env>-remerge`, one run at a
time, and checkpoints, so a large catch-up continues on the next run. To run it now rather than
wait for the hour:

```bash
scripts/remerge-now.sh               # uses infrastructure/config/dev.json; waits up to 15 minutes
```

It prints the run's report and says whether the run found every asset current. It refuses
credentials for another account than the configuration's. Each schema activation or source edit
recomputes every asset once: about $0.04 at 2,000 assets and $0.20 at 10,000.

**Rolling back a merge engine.** The pass never merges a record back under an older merge
engine than the one that published it, so after rolling back a deploy that changed the merge
engine (`MERGE_ENGINE_VERSION`), records the newer engine merged stay as it left them. The run's
report counts them (`newerEngine`), the pass stays incomplete, and `remerge-incomplete` fires
after a day. Run a repair rebuild (below) after such a rollback.

**Upgrading to the re-merge pass.** The deploy that brings it adds the `byHead` index to the
inventory table, and DynamoDB builds it in the background after CloudFormation reports the
deploy finished: under 15 minutes for 57,000 items in dev. Until it is built, each run logs
`Cannot read from backfilling global secondary index` for every shard and tries again the next
hour. `make smoke` waits for it. Check with `aws dynamodb describe-table --table-name
<prefix>-<env>-inventory-g<N> --query "Table.GlobalSecondaryIndexes[?IndexName=='byHead'].IndexStatus"`.

A report the worker could not match to one asset is held back, not merged, and waits in the
review queue (`GET /v1/review`, and the Review queue screen for administrators, stewards and
auditors). Deciding where it belongs is not built yet, so for now the queue only shows each
report, why it is there, and the assets it might belong to.

Alarms (`<prefix>-<env>-processing-*`), each meaning a person should look:

| Alarm | Meaning |
|---|---|
| `corruption` | A decision, to-do or review is in a state only corruption explains. Work on it stopped. |
| `missing-markers` | An asset is missing a pending marker; repair it with a rebuild (below). |
| `validation-failures` | A stored observation or decision failed validation; work on it stopped. |
| `archive-mismatches` | A decision's S3 copy differs from it; the decision will not expire. |
| `failures` | Processing failed and waits for a retry. Before the decision commits, the stream retries it, and the to-do sweep tries it again every 15 minutes. After it commits, a failed copy to S3 or a failed projection is retried by the stream, then by the decision-archive sweep (every 5 minutes) and the projection sweep (every 15). The function's log names the item and the error. |
| `remerge-heartbeat` | The re-merge pass has not completed a run in three hours: its schedule stopped, the pipeline is paused, or it is failing (see the log group `/muster/<env>/remerge`). |
| `remerge-incomplete` | No re-merge pass has found every asset current for over a day: an asset keeps failing to merge. Its log names the asset and the error. |
| `todo-heartbeat` | The to-do sweep has completed no run in three 15-minute intervals, so roughly 45 to 60 minutes: its schedule stopped, the pipeline is paused, or it is failing (see the log group `/muster/<env>/todosweep`). Reports the stream drops are not being decided meanwhile. On a brand-new deployment it may go to ALARM at once, before its first run, and back to OK after it. |
| `todo-age` | A report has waited more than an hour to be decided. Either the stream and the sweep are both failing on it (see `failures` and the logs), it is stopped for an operator (see `corruption` and `validation-failures`), or a large backlog is being worked through, as after a long pause. |
| `decision-archive-heartbeat` | The decision-archive sweep has completed no run in three 5-minute intervals, so roughly 15 to 20 minutes: its schedule stopped, an evidence restore is in progress (it stops the sweep on purpose), or it is failing (see the log group `/muster/<env>/decisionarchive`). Decisions the stream did not copy to S3 are not being copied meanwhile. On a brand-new deployment it may go to ALARM at once, before its first run. |
| `decision-archive-age` | A decision committed more than 10 minutes ago is still not copied to S3, so the 15-minute recovery point (ADR-0017 section 10) is at risk. The copy keeps failing (see `failures` and the sweep's log), the existing copy differs (see `archive-mismatches`), or the decision is stopped for an operator (see `corruption` and `validation-failures`). The age counts from when the decision was made, not when the report arrived, so a backlog of old reports does not set it off. |
| `projection-heartbeat` | The projection sweep has completed no run in three 15-minute intervals: its schedule stopped, the pipeline is paused, or it is failing (see the log group `/muster/<env>/projectionsweep`). Assets the stream did not update stay out of date meanwhile. |
| `projection-age` | An asset has been out of date for more than an hour after a decision about it: its projection keeps failing (see `failures`), it is stopped for an operator (see `missing-markers` and `validation-failures`), or a large backlog is being worked through. |

**The to-do sweep** (ADR-0017 section 12) is the guarantee that every report is decided; the
stream is only the fast path. Every 15 minutes it looks for to-dos received more than 15 minutes
before the run started, which the stream has not decided: a record the stream lost, one older
than the stream's 24 hours, or one whose retries ran out. Each goes through exactly the code the
stream uses, so a dropped report is decided within about 15 to 30 minutes. A report the stream
and the sweep both reach is still decided once. A report that fails before its decision is tried
again by the next run. A run starts no new work after 7 minutes, and from 10 minutes its new
requests to AWS are refused (one already in flight still finishes, within about 35 seconds), so
it normally ends with minutes to spare to record where it got to. If AWS stops answering
altogether, a run can still reach Lambda's 15-minute limit and record nothing; the next run then
redoes its work, and the `todo-heartbeat` alarm counts the missed run. Each run logs one
`to-do handled` line per report.

**The decision-archive sweep** (ADR-0017 sections 10 and 12) finishes the first half of what the
stream can leave undone after a decision: the copy to S3. The stream copies each decision right
after making it; if that keeps failing until the stream gives up, the decision exists only in
DynamoDB, with no evidence copy, and never expires. Every 5 minutes the sweep looks for decisions
whose report arrived more than 5 minutes before the run and that are still not copied, and
copies each one exactly as the stream would have, then marks it archived. A copy that already
exists and differs is never overwritten: `archive-mismatches` fires and the decision stays
uncopied until a person looks. It runs as its own function, `<prefix>-<env>-decisionarchive`, one
run at a time, and normally finishes in a second or two. **It keeps running while processing is
paused**, so a rebuild or a restore can wait for it to copy everything first; only an evidence
restore stops it, from its observations stage until the switch. Each run logs one `decision
handled` line per decision.

**The projection sweep** (ADR-0017 section 12) finishes the second half: updating the asset's
record. If the stream gives up after making a decision but before updating the asset, the
asset's head stays marked as waiting (`projectPendingAt`, the time it first went out of date;
later reports do not move it). Every 15 minutes the sweep looks for assets waiting since more
than 15 minutes before the run and updates each one, exactly as the stream would have. It runs as
`<prefix>-<env>-projectionsweep`, with the to-do sweep's time limits, and pauses with the
pipeline. Each run logs one `asset projected` line per asset, with the result (`merged`,
`blocked`, `current` or `newer`).

**Upgrading to these sweeps.** The deploy adds the `byProjectPending` index to the inventory table.
Asset heads already carry what it indexes, so DynamoDB fills it from the assets waiting now;
until it is built, the projection sweep's runs fail and `projection-heartbeat` may fire. Check with
`aws dynamodb describe-table --table-name <prefix>-<env>-inventory-g<N> --query
"Table.GlobalSecondaryIndexes[?IndexName=='byProjectPending'].IndexStatus"`.

**Change history.** Each asset keeps a history of what Muster believed about it and when: the
**Change history** card on the asset's page, and `GET /v1/assets/{assetId}/changes` (newest first,
cursor-paged). Each line is one merge that changed a value, or the reason for one (a different
source won, a different rule chose it, or the schema default took over), or a source starting or
stopping. It names the report and rule behind each new value. A report that repeats the same values
adds no line, though the record still updates its "last observed" time. Everyone who can open an
asset can read its history (maintainer decision, 2026-11-03); fields above the reader's clearance
show only that they changed. Entries are written in the same transaction as the record and are never
edited or deleted: no role in Muster may update or delete one. Assets that existed before this
version have no history until their next change. Cost: under $0.25 a month after a year at 2,000
assets reported daily, about $1 at 10,000.

**Pausing it.** `"processing": {"enabled": true, "paused": true}` keeps the pipeline deployed but
quiet: the worker's stream mapping is disabled and its reserved concurrency set to zero, and so
are the schedules and concurrency of the to-do sweep, the projection sweep and the re-merge pass.
Their heartbeat alarms fire after roughly 45 to 60 minutes paused (`todo-heartbeat`,
`projection-heartbeat`) and three hours (`remerge-heartbeat`); these are expected during a pause,
a rebuild or a restore, and they are what shows a long pause. The age alarms (`todo-age`,
`projection-age`) cannot fire during a pause: a paused sweep reports no ages, so they are measured
again when it resumes. The decision-archive sweep is not paused, on purpose, so decisions keep
reaching S3. Ingestion and the archiver keep running, and to-dos wait. Stream records
are kept for 24 hours; a to-do paused longer than that is decided by the to-do sweep once the
pause ends.

**Turning it off.** Delete the stack first, while your configuration still has
`processing.enabled` true: CDK can only delete a stack the configuration still names, and setting
the option to false does not delete one that is already deployed. In this order:

1. `scripts/deploy.sh <config> destroy <prefix>-<env>-processing`, and check it says the stack was
   destroyed.
2. Set `processing.enabled` to false in the configuration, so the next `deploy --all` does not make
   the stack again.

## Read alarms

Three alarms watch the read side: the list, search, asset and review pages. Those pages share the
read function's 5 slots, and each of their routes has a gateway allowance of 10 requests a second
(burst 20) shared by everyone, so one person running searches in a loop can slow them for everyone. They reach a
person only through [Alarm notifications](#alarm-notifications).

| Alarm | Fires when |
|---|---|
| `<prefix>-<env>-read-throttles` | Lambda refused to run the read function for a request, at least once in 5 minutes. Either all 5 slots were busy, or requests came faster than Lambda's per-function rate limit. The person got a 503, and the search screen said the inventory was answering slowly. |
| `<prefix>-<env>-read-gateway-refusals` | The API gateway refused a read request without running the read function, at least once in 5 minutes: usually at the route's allowance (10 a second, burst 20, shared by everyone), possibly at the account's own API Gateway limit. `read-throttles` stays quiet for these. The person got a 429. Counted from the access log into the `Muster/Read` metric `GatewayRefusals`. The gateway applies its allowance loosely: in dev, 150 requests to one route over 5 seconds saw 6 refused by the gateway and 106 by Lambda, so `read-throttles` usually fires first. |
| `<prefix>-<env>-read-inventory-units` | The live inventory table used more read units in the last 60 minutes than `alarms.inventoryReadUnitsPerHour` (default 500,000, about 6 cents of reads). It is checked every minute, so it fires within minutes of the line being crossed. |

**Cost.** $0.10 a month for each alarm, so $0.30. The gateway-refusals count adds up to $0.30 a
month, charged by the hour only while it has data, which is only when the gateway refuses a read
request. So $0.30 to $0.60 a month in all.

**Setting the line.** 500,000 read units an hour is far above normal use: dev's busiest hour in two
weeks used about 346,000, during restore work, and an hour with a smoke run about 50,000. A search
run in a loop by one person reads about 1,250 to 2,500 units a second and crosses it in 3 to 7
minutes. If every hour sat just under the line, reads would cost about $45 a month; lower the line
if that is too much to go unnoticed, or raise it if your normal use is heavier. It counts the table's
own reads, not its indexes'. A rebuild or an evidence restore may cross it while it runs. Set it in
the deployment configuration (10,000 to 1,000,000,000):

```json
"alarms": { "inventoryReadUnitsPerHour": 500000 }
```

**When `read-throttles` or `read-gateway-refusals` fires:**

1. For `read-throttles`, look at the read function's `ConcurrentExecutions` metric (function
   `<prefix>-<env>-read`), statistic **Maximum**, at a 1-minute period over the alarm's window. At
   5, the slots were full; below 5, requests came too fast.
2. In CloudWatch Logs Insights, on the log group `/muster/<env>/api-access`, over the alarm's
   window, find the refused requests. `integrationStatus` 429 means Lambda refused; `-` means the
   gateway did.

   ```
   filter (status = "429" or integrationStatus = "429")
     and routeKey in ["GET /v1/assets", "GET /v1/assets/{assetId}", "GET /v1/assets/{assetId}/changes",
                      "GET /v1/review", "GET /v1/review/{itemId}",
                      "GET /iam/v1/assets", "GET /iam/v1/assets/{assetId}", "GET /iam/v1/assets/{assetId}/changes",
                      "GET /iam/v1/review", "GET /iam/v1/review/{itemId}"]
   | stats count(*) as refused by personId, iamCaller, ip, routeKey, integrationStatus
   | sort refused desc
   ```

   Then the busiest callers of the list and search route:

   ```
   filter routeKey in ["GET /v1/assets", "GET /iam/v1/assets"]
   | stats count(*) as requests by personId, iamCaller, ip
   | sort requests desc
   | limit 20
   ```

   A signed-in person in no group still uses up the gateway allowance: each of their requests is
   refused with a 403, quickly, and they are named in the second query.
3. Who it was:
   - `personId` is a person. Find them as in
     [What Muster records about people](#what-muster-records-about-people).
   - `iamCaller` is an IAM caller. `AROA…:<session name>` is a role, with the session after the
     colon; `AIDA…` is an IAM user. Their names:
     ```bash
     aws iam list-roles --query "Roles[?RoleId=='AROA…'].RoleName"   # the part before the colon
     aws iam list-users --query "Users[?UserId=='AIDA…'].UserName"
     ```
     `<account>:<name>` is a federated user, created with `GetFederationToken` by an IAM user or by
     the root user; CloudTrail's `GetFederationToken` event names which. The account id alone is
     the root user.
   - `-` in both: the request was turned away before a caller was established: a missing or bad
     token or signature, or a people token sent to an `/iam` route. For these lines only the
     address is known, and many people can share one address (a NAT gateway or a proxy). Act on an
     address only when something else ties it to a person, such as your own network or VPN records.

   Refusals for load still name the caller. In a dev test on 2026-10-29, one person's 150 searches
   over 5 seconds saw 43 refused by the gateway and 81 by Lambda, and every line carried their
   `personId`. AWS does not document the order of the gateway's checks, so take this as what dev
   showed, not a promise.

   Heavy reading can be legitimate work. Unless it is slowing everyone else, talk to the person
   first.
4. To stop them:
   - **A person:** see [Managing people](#managing-people). Their access token keeps working for up
     to 15 minutes afterwards.
   - **An IAM caller:** Cognito cannot stop them, and removing their access alone can leave
     credentials already issued working for hours.
     1. Stop them now with an explicit Deny for that caller. Do not overwrite a policy already
        there:
        - **A role or an IAM user** (for a federated user, the IAM user that created it; if the
          root user created it, treat it as the root user, below): add it as a new inline policy
          with a name of its own. `put-role-policy` and `put-user-policy`
          replace any policy of the same name.
        - **IAM Identity Center:** add the statement to the permission set's existing inline
          policy and keep the statements already in it; saving replaces the whole document. Then
          provision the permission set to the account and wait for that to finish.

        IAM checks it on every request, so it applies to credentials already issued, after a short
        propagation delay. `<api-id>` is the first part of the API's address (the ingestion
        stack's `ApiUrl` output), and `<iamCaller>` is the value from the log, whole:
        ```json
        {
          "Version": "2012-10-17",
          "Statement": [
            {
              "Effect": "Deny",
              "Action": "execute-api:Invoke",
              "Resource": "arn:<partition>:execute-api:<region>:<account>:<api-id>/*/*/iam/*",
              "Condition": { "StringEquals": { "aws:userid": "<iamCaller>" } }
            }
          ]
        }
        ```
     2. Then close the way back. The Deny matches that session name only, and a caller who can
        assume the role again under another name gets back in. Remove their permission to assume
        the role (or the role's trust in them), the IAM user's policy, or the Identity Center
        assignment. Deactivate an IAM user's access keys.
     3. Keep the Deny until every credential issued before step 2 has expired (a role session
        lasts at most 12 hours, a federated user's at most 36), or leave it in place.

     A caller who can change IAM can remove a Deny from their own role or user: for them, use a
     service control policy from AWS Organizations, or the switch below. The same goes for the root
     user: no identity policy can be attached to it, but a service control policy applies to the
     root user of a member account. As a last resort for the whole deployment, set
     `adminApi.iamRoutes` to false and deploy.
5. If the load is legitimate and growing, raise it as an issue: the 5 slots and the route
   allowances are fixed in code.

**When `read-inventory-units` fires:**

1. Check whether a rebuild, an evidence restore, or a run of CSV exports was going on. Exports are
   logged as `audit` lines in `/muster/<env>/export`: `inventory.export.started` once the caller
   is authorized, then `inventory.export.finished` with the status and a reason code. A started
   line with no finished line for the same request id means the function was stopped before it
   answered (out of memory, or its own timeout). A request the gateway refused (its limits) has
   no audit line; it is only in the API access log.
2. If not, look at the API access log as above: the second query names the busiest callers.
3. If the reading is normal for your deployment, raise `alarms.inventoryReadUnitsPerHour`.

## Pausing ingestion and configuration

Two switches put parts of the API into maintenance (ADR-0018 section 5). An evidence restore
uses them; you can also use them for any planned work that must not race new data or
configuration changes.

```json
"maintenance": { "ingestion": true, "configuration": true }
```

- `maintenance.ingestion` makes `POST /v1/observations` and `/v1/observations/batch` answer
  `503` with `Retry-After: 300` before reading or writing anything. Collectors retry, as they do
  for any `503`. Nothing is lost: nothing was acknowledged.
- `maintenance.configuration` makes every administration write (`PUT` and `POST` on sources,
  collectors and the schema, and collector `DELETE`) answer the same way, after the usual sign-in
  and role checks. Reads keep working, on both switches.

Both are off by default. Each takes effect when its deploy finishes; a request already running
when the deploy finishes may still complete (a function runs for at most its timeout).

## Table generations

Like the inventory table, the observations and control tables have **generations**
(`observations.tableGeneration`, `control.tableGeneration`, each with `retainedGenerations`).
Generation 1 keeps the original names, `<prefix>-<env>-observations` and `<prefix>-<env>-control`;
a later one is `<prefix>-<env>-observations-g<N>` or `<prefix>-<env>-control-g<N>`. Only an
evidence restore ([Restoring from the evidence](#restoring-from-the-evidence)) fills a fresh
generation, and only `scripts/restore.sh` switches to one: `deploy.sh` refuses it. **Do not
change these by hand:** a fresh generation is empty, so switching to one loses every hot
observation and to-do, or every source, schema and collector. Dropping a retained generation
from the configuration needs `--allow storage/<logical ID>:remove`, which the refusal prints:
with `removalPolicy: destroy` it **deletes** the table, including observations not yet copied to
S3. With `removalPolicy: retain` (anything real), every table has deletion protection and a
generation left out is only detached from the stack, never deleted; delete it yourself once you
are sure. Each observations generation publishes its stream's ARN
in the SSM parameter `/<prefix>/<env>/observations/g<N>/stream-arn`, which the archiver and the
processing worker read at deploy time.

**Upgrading a deployment from before this version.** The ingestion, archive and processing
stacks used to import the observations and control tables through CloudFormation exports; they
now find them by name, and the stream ARN through SSM. The archiver's and the worker's stream
connections (event source mappings) must be recreated for this, and Lambda refuses a second
connection between one function and one stream, which an in-place update would need for a
moment. So remove the two stacks that hold them, which keep no data, and deploy everything:

1. Make sure no rebuild is in progress and your configuration has `rebuild.enabled` false (or
   absent), so the processing stack has no rebuild runner. Check the archiver's dead-letter
   queue is empty (stack output `ArchiverDeadLetterQueueUrl`;
   `aws sqs get-queue-attributes --attribute-names ApproximateNumberOfMessages`). Its messages
   only point at observations the sweep confirms anyway, but look at any before they go.
2. `scripts/deploy.sh <config> destroy <prefix>-<env>-processing <prefix>-<env>-archive`
3. Only with `removalPolicy: retain`: the destroy keeps the two functions' log groups, and a log
   group name can exist only once, so the redeploy would fail on them. Export what you want to
   keep (`aws logs create-export-task`), then delete `/muster/<env>/archiver` and
   `/muster/<env>/processworker` (`aws logs delete-log-group --log-group-name ...`). With
   `destroy` they are already gone.
4. `scripts/deploy.sh <config> deploy --all`

The storage stack keeps the old exports while generation 1 exists, so the ingestion stack moves
off them in place. The new stream connections start from the oldest record the stream still
holds (24 hours), so to-dos and observations that arrived in between are picked up; the
archiver's sweep confirms anything else. A to-do older than the stream's 24 hours when the worker
reconnects is decided by the to-do sweep.

## Rebuilding the inventory

A **repair rebuild** (ADR-0017 section 13) regenerates every inventory projection (asset records,
source views, identifier claims, type listings) into a fresh table, from the recorded decisions
and the observations they were decided from. Use it when the alarms say an asset needs repair, or
after a fix to how assets are assembled. The observations and control tables are never changed,
and the live inventory table is never written: the rebuild fills a new *generation*, and you
switch to it only after checking it. (Recovery after losing tables is a different procedure:
see [Restoring from the evidence](#restoring-from-the-evidence).)

The rebuild runs as a Lambda function that exists only while `rebuild.enabled` is set. Its role
trusts only Lambda acting for that one function, and nothing in Muster may invoke it: only your
own deployment credentials can start a rebuild. Deploying with `rebuild.enabled` false removes
the function and its role. What its runs logged stays: the log group `/muster/<env>/rebuildruns`
belongs to the processing stack, whether or not the runner is there.

**One run owns a target table.** Two runs filling one table would mix their results without either
noticing. So before a run exists, `scripts/rebuild.sh` makes a random token, reads the target
table's own id (DynamoDB gives every table a new one, even under an old name), and saves both in a
private **receipt**: `~/.muster-rebuild/<prefix>-<env>-<run id>/claim.json` (`MUSTER_REBUILD_STATE`
names another place for these folders, `--state` one run's own folder). Starting the run
writes them into the run's record and into the target table in one step, only if neither is there
yet, and every invocation checks both again before it works. A second run into the same table, a
second person using the same run ID, and a table that was deleted and made again are all refused.
One moment stays open: DynamoDB cannot tie a write to a table's id. So a table made again while the
claim is being written can receive the run's owner item. That usually takes milliseconds, and longer
when AWS slows the write down and it is tried again. The run then stops before it writes anything
else; start a new run into a fresh generation.
It also means that **only the machine and user that started a run can resume it**. If the receipt
is lost, start a new run into a fresh generation. The token is not a password: it opens nothing in
AWS, and holding it without your deployment credentials is of no use.

The rebuild runs as **shards**: `rebuild.shards` copies of the runner at once (default 32, at
most 256; ADR-0018 section 8). Each takes its own share of the work: a part of the observations
table, the evidence of some days and sources, some of the assets. The runner reserves that much
Lambda concurrency while it exists, and AWS keeps at least 100 of the account's concurrency
unreserved, so an account with the default limit of 1,000 can run 32 shards comfortably; a new
account with a lower limit needs fewer (`aws lambda get-account-settings` shows the limit). The
reservation also leaves less for the API's own functions while the runner exists, so check the
limit before going above about 100. `scripts/rebuild.sh` starts at most 32 invocations at a time
from your machine, and refuses to run unless your configuration's `rebuild.shards` matches the
deployed runner's (and, when resuming, the run's).

1. **Pause and enable.** Deploy with the pipeline paused and a fresh target generation (one no
   table has, live or retained):
   ```json
   "processing": { "enabled": true, "paused": true },
   "rebuild":    { "enabled": true, "targetGeneration": 2 }
   ```
2. **Run it,** from the repository's top folder, with the configuration you deployed in step 1:
   `bash scripts/rebuild.sh infrastructure/config/dev.json --run-id my-run`. It checks that the
   processing and storage stacks are this installation's (by their tags) and that the pipeline is
   quiet, waits until 15 minutes have passed since the pause (the Lambda maximum, so no worker
   run started before it can still be running) and until 16 minutes have passed since the pause
   changed the to-do sweep, the projection sweep and the re-merge pass (each runs for up to 15
   minutes; the time comes from their CloudFormation resources, because their concurrency metric
   arrives late). It then waits, up to 30 minutes (`MUSTER_REBUILD_DRAIN_SECONDS`), until every
   decision is in S3: the decision-archive sweep, which a pause does not stop, copies any the
   stream did not. If some stay uncopied, it refuses and points at the sweep's log and the
   `archive-mismatches` alarm, rather than start a run that would stop on them. It checks
   the target is empty, and prints a cost
   estimate (about $3.50 per million decisions; above `rebuild.confirmAboveUsd`, default $100, it
   needs `--confirm`). It then starts the run and invokes every shard at once, round after round,
   until the run is done; each round's line shows the phase and how many shards have finished
   their part of it. A shard whose invocation fails is retried in the next round; four failures
   in a row end the script, and re-running with the same `--run-id` resumes the run.
   **Finish or give up a run before you update Muster.** The script works only with a runner of its
   own version, and the deploy that would replace a runner by another version's is refused until you
   name it. A run that another version started is refused: finish it from the checkout that started
   it, while that version is still deployed, or give it up by discarding its target (step 4) and
   start again. **For a restore the deadline is earlier: finish it before you update the `main` of
   your `deployRepository`.** `deploy.sh` runs only the recovery scripts that main's latest commit
   accepts, so from that moment the older scripts no longer run, although their runner is still
   deployed, and the unfinished restore cannot be finished at all.
   Export what you want to keep of its log group first: the deploy of this version removes
   that group, and says so (see [the deployed-state check](#the-deployed-state-check)).
   - A **stop** needs you: a decision that differs from its S3 copy, evidence that does not match
     its decision, a decision whose occurrence archive is missing (the count of decision archives
     differs from the decisions found through their occurrences), two decisions claiming one
     identifier, missing configuration. Nothing is ever guessed. A stop on any shard stops the
     run. Fix the cause and start a new run into a fresh generation.
   - A **report** does not stop the run: a review whose decision is missing or not parked, a
     parked decision without its review, a to-do that already has a decision. Look at each.
   - **Stop reasons and reports name storage keys by reference.** A key holds source and
     observation ids, and an identifier claim's key holds the identifier's value and namespace,
     so the run never logs or saves one. It names the key as `ref ` and 16 hex digits instead:
     the start of the SHA-256 of the key's text. An S3 key is hashed as it is. A table key is
     hashed as a JSON array of its two parts, `["<pk>","<sk>"]` with no spaces, so two different
     keys never share a text. To check whether a key you suspect is the one meant, compute its
     reference and compare: `printf '%s' '["SRC#cmdb","OBS#obs-1"]' | sha256sum | cut -c1-16`.
     (A part that holds `"` or `\` needs a `\` before it, as in any JSON string.) A review is
     named by its review id when its key is exactly the one its occurrence gives it, and
     otherwise by reference. An asset id is named as it is once it has been checked to be one
     (a type listing entry that does not hold one is named by reference). A stored value or
     identifier is never named: a piece of evidence that fails its checks is named by its field
     or identifier type and the check it failed.
     `unchecked-reviews` appears only on a run that had passed its review check before you
     upgraded to a version that also checks the month before the first schema activation; start
     a new run if you want that month checked.
3. **The proof** is the last part of the same command. Once the run is done, the script sets the
   runner's reserved concurrency to zero, so that nothing can start, and waits 16 minutes for
   anything still running to end. Every attempt waits the whole 16 minutes: that the runner is
   stopped now does not show that nobody set it going in between. Then it checks two things, and
   exits with 0 only if both hold:
   - *The table is what this run should have left.* The run's record says it finished; the table
     and its owner are the run's own; it holds as many assets and ledger entries as the run made,
     each published by the run under the rules it froze at its start and listed under its type;
     nothing in it belongs to an asset that is not there; and the search entries are exactly the
     ones the records give, none missing, extra or left over. This holds whatever the live table
     looks like. What the runner reads and writes later is checked too: each record's version stamps,
     type and shape, that a type listing holds the asset's id and nothing more, and that a history
     entry sits under its own key.
   - *It equals the live table,* apart from housekeeping counters. An asset last merged under older
     rules (an earlier schema revision or registry version) is compared without those version
     stamps, and counted. Every change-history entry must be copied unchanged (`history.copied`),
     and each asset must have exactly one new rebuild entry (`history.runItems`).

   The full answer is in `compare.json`, beside the receipt, and says which run and table it is
   about. It names items by reference, as above. The comparison reads both tables whole, more than
   fits in memory, so it keeps them in temporary files in the same folder: allow free disk space of
   about the size of the two tables. The files are encrypted with a key that is never saved, and
   removed at the end; a killed script can leave a `work.*` folder behind, which nobody can read and
   you can delete. If the script says `NOT PROVEN`, do not
   switch. Run it again with the same `--run-id` if the check itself could not finish: it does not
   repeat the rebuild, only the wait and the check. Anything unexpected the check printed is in
   `compare.err` in that folder and not on the screen, because it can hold inventory values. If it found differences, look at them, and
   discard the table. The runner stays stopped afterwards: the switch removes it, and a new run
   sets it going again.
4. **Switch, or discard.** To switch, deploy with `inventory.tableGeneration` set to the new
   generation, the old one in `inventory.retainedGenerations`, `rebuild.enabled` false and
   processing **still paused**, naming the switch and the run that filled the new table:
   ```bash
   scripts/deploy.sh <config> deploy --all --switch inventory:1:2 --rebuild-run my-run
   ```
   The [deployed-state check](#the-deployed-state-check) refuses it unless the run finished
   without a stop and filled that table, the table was not made again after the run started,
   processing has stayed paused since before the run, and the old generation stays retained. An
   accepted switch prints the two generations and the run. If the deploy stops part way, run the
   same command again: it is accepted while a stack still uses the old generation, the sign of a
   switch that stopped, and refused once none does or once the processing stack has been made
   again since the run started. Then set `processing.paused` false and
   deploy again, without `--switch`: that deploy is refused until every stack that uses the
   inventory table uses the new one. Remove the old generation from `retainedGenerations` once
   you are satisfied, with the `--allow storage/<logical ID>:remove` its refusal prints (with
   `removalPolicy: destroy` that deletes its table). To discard instead, deploy your original
   configuration, with the `--allow ...:remove` its refusal prints for the target table: the
   target table and the runner are removed.

`make smoke` runs this whole cycle in dev or test after the quick smoke test
(`scripts/smoke-rebuild.sh`): it pauses, proves the rebuild role's permissions live, rebuilds into
a fresh generation with 4 shards (unless your configuration names `rebuild.shards`), proves the
result, and deploys your configuration again, checking that the runner, its role and the target table are
gone and the pipeline is running. It takes about 45 minutes and never edits your configuration
file. `make smoke-quick` skips it. `make smoke` runs the cycle as
`scripts/deploy.sh <config> run smoke-rebuild.sh`, which for a configuration other than a
disposable one runs it from a fresh copy of the checked-out commit, on `main` (see [Deploy](#deploy)).

Under `removalPolicy: retain`, discarding a rebuild (by hand or by `make smoke`) removes the
runner and its role, but leaves the target table for you to delete. The rebuild cycle refuses to
start while it exists, because it would create it again.

The quick smoke test runs first. Then, before the rebuild cycle changes anything, it checks that
every stack is this installation's, by its tags, and settled, and that these are what your
configuration gives: the table generations (observations, control and inventory), which ones are
live and which ones each stack's functions use, no pause of ingestion, administration or
processing, and no rebuild runner. It refuses if one differs. So an out-of-date configuration file
can never make it redeploy without a live table, or point at the live table as a leftover. At the
end it puts your configuration back only over its own work: if one of those things was changed
meanwhile, or the stacks were deleted and made again, it stops and says so. **It compares nothing
else.** Another deploy that changed only an alarm or a retention period in the meantime is not
noticed, and your configuration goes over it. Run
`scripts/deploy.sh <config> run smoke-rebuild.sh --preflight` to see those checks on their own; it
changes nothing.

`make smoke` calls a table a leftover only on proof that an earlier rebuild of this deployment made
it. A rebuild's target table carries two tags, `muster:rebuild-target` (its generation, `gN`) and
`muster:stack-id` (the storage stack that made it). A same-named table without matching tags is not
one, and the refusal says so: find out what it is, and do not delete it.

Delete the leftover once you no longer need it. `gN` is the generation named in
`make smoke`'s refusal. Check the proof yourself first. Both commands must succeed, and the two
lines they print must be identical:

```bash
aws cloudformation describe-stacks --region REGION --stack-name <prefix>-<env>-storage \
  --query 'Stacks[0].StackId' --output text
ARN=$(aws dynamodb describe-table --region REGION --table-name <prefix>-<env>-inventory-gN --query Table.TableArn --output text) &&
  aws dynamodb list-tags-of-resource --region REGION --resource-arn "$ARN" \
    --query "Tags[?Key=='muster:rebuild-target' && Value=='gN'] && Tags[?Key=='muster:stack-id'].Value | [0]" --output text
```

If the second prints `None`, nothing, or another stack's id, stop: that table is not a leftover of
this deployment's rebuild. Otherwise delete the table:

```bash
aws dynamodb update-table --region REGION --table-name <prefix>-<env>-inventory-gN --no-deletion-protection-enabled
aws dynamodb delete-table --region REGION --table-name <prefix>-<env>-inventory-gN
```

An earlier version of Muster gave each runner a log group of its own, `/muster/<env>/rebuild` (with
a prefix other than `muster`, `/muster/<prefix>/<env>/rebuild`). Under `retain` one may still be
there. Nothing uses it or minds it any more, so keep it for as long as its lines are of use.

Not rebuilt yet, because they do not exist yet: steward decisions, findings.

**Change history is copied, not rebuilt**, because it records beliefs that later reports corrected
and so cannot be worked out from the evidence. The rebuild copies every entry from the live table,
then adds one "rebuild" line per asset showing anything the rebuild changed in the record. For that
it reads the live table's history and current records, and nothing else there.
Identifier guards (housekeeping counters) are not copied; the worker treats a missing guard as new.

**Upgrading a deployment from before this version.** The ingestion and processing stacks used to
read the inventory table's name through a CloudFormation export; they now use its name directly,
so a switch can never be blocked by an export still in use. Deploy those two stacks first, then
everything: `scripts/deploy.sh <config> deploy <prefix>-<env>-ingestion <prefix>-<env>-processing --exclusively`,
then `scripts/deploy.sh <config> deploy --all`.

## Evidence copy

The evidence bucket is Muster's permanent record. Its versioning keeps a deleted or replaced
file for 30 days. That does not cover losing the bucket, the region or the account, or someone
who can delete versions.

The **evidence copy** (ADR-0020) closes that gap:
- S3 replication copies every new evidence file to a second bucket, usually within minutes.
- Deletions are never copied.
- The copy keeps every version, forever.
- S3 Object Lock can lock each copy for a set number of days.

Turn it on in the configuration:

```json
"evidenceCopy": {
  "enabled": true,
  "region": "us-west-2",
  "lockDays": 2555,
  "lockMode": "governance"
}
```

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | off | Build the copy. `check-config` warns a deployment with `removalPolicy: retain` that has none. |
| `account` | the deployment's | The copy bucket's account. Another account protects against losing this one, and against anyone who can delete everything in it: in the deployment's own account, its administrators can delete the copy too. |
| `region` | the deployment's | The copy bucket's region. Another region protects against losing this one. |
| `bucketName` | `<namePrefix>-<environment>-evidence-copy-<account>-<region>` | Required when that default is longer than 63 characters. |
| `lockDays` | no lock | Lock each copy with S3 Object Lock for this many days, counted from when the copy is made (1 to 36,500). Refused unless `removalPolicy` is `retain`: dev and test never lock files. The lock covers only copies made after it was set: copies made before, by the backfill or by replication, stay deletable until you lock them by hand, with an S3 Batch Operations job that sets Object Lock retention on them. Set the lock before the backfill to avoid that. |
| `lockMode` | `governance` | With `governance`, someone holding `s3:BypassGovernanceRetention` can still delete a locked copy. Every administrator of the copy's account holds it, so in the deployment's own account governance stops mistakes but not an administrator. With `compliance`, nobody can delete it, not even the account's root user, until the days run out. Only closing the AWS account removes it sooner. Choose `compliance` only when you mean it: everything written to the evidence bucket, junk included, then stays in the copy, and is paid for, for `lockDays`. |
| `restoreReaders` | none | IAM role ARNs that may list and read the copy, for copying back from another account (below). Give each role's full ARN, exactly, never a wildcard. For a role you sign in to through IAM Identity Center, that is the `AWSReservedSSO_…` role's ARN, path included (`role/aws-reserved/sso.amazonaws.com/…`), as `aws iam get-role` shows it; not the session ARN `aws sts get-caller-identity` prints. That ARN changes if the permission set is removed from the account and assigned again; update `restoreReaders` and redeploy the copy then. S3 does not check that a listed role exists, so prove each one: as that role, list the copy, naming the copy's account as its owner: `aws s3api list-objects-v2 --region COPY-REGION --bucket COPY-BUCKET --expected-bucket-owner COPY-ACCOUNT --max-items 1`. (`--verify-only` compares both buckets, so it runs as the deployment's account; a reader in another account cannot run it yet, #166.) |

For production, keep the copy in another account and region. `check-config` warns a deployment
with `removalPolicy: retain` whose copy shares its account or its region, or has no lock.

The configuration refuses `evidenceCopy` together with `encryption.customerManagedKey` for now. A
copy under your own KMS key needs key policies across accounts and regions that are not built
yet (ADR-0020); a follow-up adds them (#162). Copies are kept forever, like the evidence; there is
no expiry setting.

**What the copy holds:** every file encrypted with S3's own keys. Without the customer-managed
key, the evidence bucket refuses an upload that names any other encryption, so that is every
upload started since. Not in the copy: a file uploaded with KMS encryption before that rule
existed, including a multipart upload started before and finished after. A file someone later
switches to KMS with `s3:UpdateObjectEncryption` (no Muster role holds it, #167) keeps the copy
already made, but S3 does not copy the change, and a later backfill cannot copy it again.

To find such files after upgrading, as the deployment's account:
1. List unfinished multipart uploads, and let each finish or abort it:
   `aws s3api list-multipart-uploads --region REGION --bucket EVIDENCE-BUCKET --expected-bucket-owner ACCOUNT`.
2. Run `scripts/evidence-copy-backfill.sh <config> --verify-only`. It counts every evidence file
   missing from the copy, or there at another size, and names the first ten. It compares names and sizes only, so it does
   not see a change of encryption on a file the copy already holds.

### What it costs

Daily reporting, us-east-1 list prices:

| Deployment | A month |
|---|---|
| 2,000 assets, 2 sources each | about $3.00, plus $0.06 for each year of evidence kept |
| 10,000 assets, 3 sources each | about $11.60, plus $0.50 for each year of evidence kept |

The fixed part, about $1.70, is replication metrics ($1.20), the checker's metric and two alarms.
Each file copied adds $0.005 per thousand, so hourly reporting multiplies that part by 24.
Storage stays in S3 Standard, the cheapest class for files under 128 KB. A copy in another
region adds $0.02 per GB transferred, a few cents a month.

One-off costs:
- **Backfill:** about $6.30 per million files.
- **Copy-back:** about $10.40 per million files, plus $0.02/GB when the copy is in another region.

AWS Backup is not used: it bills every file under 128 KB as 128 KB, about $138 a month at 10,000
assets after one year, growing every year.

### Setting it up

Run the commands below from the top of the repository, as in [Deploy](#deploy).

**A copy in this account** (any region). The copy is part of the main deployment:

1. If the copy's region differs from the deployment's, bootstrap it for CDK once:
   `scripts/deploy.sh --copy infrastructure/config/prod.json bootstrap` (with `--copy`, it
   bootstraps the copy's region).
2. Deploy as usual: `scripts/deploy.sh <config> deploy --all` creates the copy stack, `<prefix>-<env>-evidence-copy`,
   before the storage stack.

**A copy in another account.** It is deployed on its own, with that account's credentials, so
the deployment's account never gets access there. Set `evidenceCopy.account` to the copy
account first. If two installations keep their copies in one backup account and region, give
them different prefixes or environments: the copy stack is named from those two alone, so two
installations that share both would deploy over each other's copy.

1. With the copy account's credentials, bootstrap the copy's region for CDK once, without
   `--trust`:

   ```bash
   scripts/deploy.sh --copy infrastructure/config/prod.json bootstrap
   ```

   With `bootstrap`, `--copy` changes only the target: the copy's account and region. As for any
   bootstrap, the main app is built and synthesized first. `deploy.sh` never passes `--trust`. Trusting the deployment's account would give it administrator access to the copy account, and
   defeat the point of a second account.
2. With the copy account's credentials:
   `scripts/deploy.sh --copy infrastructure/config/prod.json deploy`.
   It takes under a minute. The copy bucket's policy lets only the deployment's replication role
   (`<prefix>-<env>-evidence-copy`) write copies, and nothing delete them.
3. With the deployment's credentials, deploy as usual. The main app never touches the copy
   account.

**Then, once, copy what already exists.** Replication copies only files written after it is
switched on. Wait a few minutes after the deploy for S3 to apply the new configuration, then run,
from the top of the repository:

```bash
cd ..                                # back from infrastructure/
scripts/evidence-copy-backfill.sh infrastructure/config/prod.json --verify
```

The backfill runs an S3 Batch Replication job over the files S3 has never copied, and over any
whose copy failed. It writes no manifest or report files.
- It shows the estimated cost and asks first. S3 counts a bucket's files once a day, so on a new
  deployment it says "S3 has not counted" the bucket yet and gives the price per million files.
  At a few hundred files the job costs about $0.25.
- It waits for the job, and fails unless every file was copied.
- When nothing is left to copy, it says so and succeeds. (S3 itself marks that job failed, with
  "no keys matching the filter criteria".)
- `--verify` then lists both buckets and reports any evidence file missing from the copy, or at a
  different size there.

Your credentials need `s3:CreateJob`, `s3:DescribeJob`, and `iam:PassRole` on the backfill role
(stack output `EvidenceBackfillRoleArn`). For `--verify` they also need `s3:ListBucket` on both
buckets; for a copy in another account, add your role to `restoreReaders`.

### The two alarms

Both go to the [alarm topic](#alarm-notifications) like every other alarm.

**`<prefix>-<env>-evidence-copy-failed`**: S3 failed to copy one or more files in the last hour.
1. Look at the copy bucket's policy and the replication role. A changed policy, a deleted bucket,
   or a lock setting that conflicts are the usual causes.
2. Once the cause is fixed, run `scripts/evidence-copy-backfill.sh` to retry the failed files.

**`<prefix>-<env>-evidence-copy-stopped`**: the hourly checker found a problem in two of the last
three clock hours, or did not run. Its log, `/muster/<env>/evidencecopycheck`, says which:
- copying switched off, narrowed, or pointed at another bucket: deploy again;
- occurrence archives not copied: failed, never tried, or still pending after 6 hours. The
  checker reads the 10 newest archives under 6 hours old and 10 at random from those 6 to 26
  hours old. Act as for the failure alarm;
- a day's folder too big to list in full (over two million archives): the check cannot vouch for
  it;
- the checker could not run.

The checker reads only the replication configuration and archive headers.

Expect this alarm, and its email, as soon as the copy is first deployed. The hours before the
checker existed count as failures, and the older files it samples are not copied until the
backfill has run. Run the backfill straight away. The alarm then clears on its own at the end of
the second clock hour with a clean check: one to three hours after the deploy (an hour and forty
minutes in the 2026 install test).

Switching copying off fires the alarm one to three hours later, at the end of the second clock
hour in which the checker found it off (tested in dev). Once it is back on, the alarm clears after
two clean clock hours.

### Moving the copy

To move the copy to another region or account:
1. Change `evidenceCopy` and deploy (for another account, deploy the copy there first). The
   deploy that points replication at the new copy needs `--allow storage/EvidenceCopy:redirect`.
   The old copy bucket stays, with every version, until you retire it. A new bucket name in the
   same account and region is refused: the copy stack would replace its bucket, and the copy
   would start without the old versions.
2. Run `scripts/evidence-copy-backfill.sh <config> --all --verify`, with the configuration you
   deployed in step 1. `--all` re-sends files already copied
   to the old copy.
3. Retire the old copy only after `--verify` passes, and after its lock has run out.

### Restoring the evidence bucket from its copy

Use this when evidence files are lost or damaged: deleted versions, a lost bucket, or a lost
region. When only the tables are lost, the evidence restore below is all you need.

1. **Pause ingestion.** Set `maintenance.ingestion` (see
   [Pausing ingestion and configuration](#pausing-ingestion-and-configuration)) and deploy.
   - **Files lost or damaged in an existing bucket:** that is all.
   - **The bucket, the region or the deployment is gone:** deploy a fresh deployment and copy back
     into its empty evidence bucket.
     - Set its `evidenceCopy` to a **new** copy (another `bucketName`, or no copy for now), never to
       the surviving one: the copy stack would try to create that bucket again.
     - The replication and backfill roles have fixed names, and IAM names cover the whole account.
       In the same account, delete the old `<prefix>-<env>-evidence-copy` and
       `<prefix>-<env>-evidence-backfill` roles first, or use another `environment` name.
     - Name the surviving copy with `--from`, `--from-region` and `--from-account` in step 2.
     - Once the restore is done, run the backfill with `--all --verify` to fill the new copy.
2. **Copy back:**

   ```bash
   scripts/evidence-copy-back.sh infrastructure/config/prod.json
   ```

   It copies each file's **first** version from the copy into the evidence bucket.
   - Evidence is written once, so a later version in the copy is either an earlier restore's
     duplicate or tampering. It lists any later version whose content differs.
   - It writes with `If-None-Match`, so it never overwrites a file already in the bucket. It
     compares such a file and lists it if it differs, so it is safe on a bucket that is only
     partly lost.
   - It restores only files shaped like evidence, and lists anything else. It leaves out the IAM
     probe's deliberately invalid test files (data-model section 6), never writes to the copy, and
     checks every file is in place afterwards.
   - It reads the copy only as its owner's bucket, `evidenceCopy.account` unless `--from-account`
     says otherwise. A bucket of the same name owned by anyone else is refused.
   - It shows the estimated cost and asks first.
   - It is not fast. In dev it copied about 200 files a second from one machine, across two
     regions, and 44,455 files took under 4 minutes. At that rate, each year of evidence takes
     about 4 hours at 2,000 assets reporting daily, and about 30 hours at 10,000. Run it near the
     buckets, on a machine that will stay up. It can be stopped and run again: files already
     copied are skipped.

   With a copy in another account, run it with a role listed in `restoreReaders` that can also
   write to the evidence bucket. Remove the role from `restoreReaders` afterwards.
3. **Look at what it lists.** It exits 1 when anything needs a person. Run it again after fixing
   a failure; files already copied are skipped.
4. **Resume ingestion.** If the tables were lost too, run the
   [evidence restore](#restoring-from-the-evidence) next, which reads the refilled bucket exactly
   as it read the original.

S3 copies the restored files to the copy again, as identical second versions: a one-off cost. A
later copy-back still takes the first version.

To **practise** without touching the live evidence, copy back into an empty scratch bucket in the
deployment's account, compare it with the evidence bucket, then delete it. Use the same role as
for a real copy-back:

```bash
REGION=us-east-1
ACCOUNT=$(jq -er .account infrastructure/config/prod.json)  # the evidence bucket's owner
SCRATCH=muster-prod-drill-$(date +%Y%m%d%H%M%S)  # a new name, never a bucket you already have
CREATED=
# Only a name no bucket has. Outside us-east-1, add to create-bucket:
#   --create-bucket-configuration LocationConstraint="$REGION"
aws s3api head-bucket --bucket "$SCRATCH" 2>&1 | grep -q '(404)' &&
  aws s3api create-bucket --region "$REGION" --bucket "$SCRATCH" >/dev/null && CREATED=$SCRATCH &&
  scripts/evidence-copy-back.sh infrastructure/config/prod.json --into "$CREATED" --into-region "$REGION"

EVIDENCE=$(aws cloudformation describe-stacks --region "$REGION" --stack-name muster-prod-storage \
  --query "Stacks[0].Outputs[?OutputKey=='EvidenceBucketName'].OutputValue" --output text)
list() {  # each bucket only as the deployment account's: never a look-alike of the same name
  aws s3api list-objects-v2 --bucket "$1" --expected-bucket-owner "$ACCOUNT" \
    --query 'Contents[].[Key,Size]' --output text > "$2" && sort -o "$2" "$2"
}
(  # in a subshell, so its temporary folder goes with it
  LISTS=$(mktemp -d) || exit 1
  trap 'rm -rf "$LISTS"' EXIT
  list "$EVIDENCE" "$LISTS/evidence" && list "$CREATED" "$LISTS/copied" &&
    diff "$LISTS/evidence" "$LISTS/copied" && echo "MATCH: every file, at the same size"
)
```

Only after `MATCH`, delete the scratch bucket and its files:

```bash
[[ -n $CREATED ]] && aws s3 rb "s3://$CREATED" --force
```

Lines from `diff` starting with `<` are files only in the evidence bucket: usually evidence
written after the copy-back started. The IAM probe's test files never show: the probe deletes
them from the evidence bucket afterwards, and the copy-back leaves out the copies that remain. In the 2026 install test,
111 files took five seconds and matched exactly, and a byte-for-byte check of every file agreed.

## Restoring from the evidence

An **evidence restore** (ADR-0018) rebuilds all three tables (observations, control and
inventory) into fresh generations from the evidence bucket, after a table was lost or damaged.
The evidence bucket holds every occurrence and every decision, so nothing the pipeline decided is
lost; open reviews come from a point-in-time recovery of the control table.

**Change history is not carried over by a restore.** It is not evidence, so each asset's history
starts again at the restore, with one line saying earlier history was not carried over. Copying it
from a point-in-time recovery of the inventory table is planned (#102). If the old inventory table
still exists, keep it retained until you have what you need from it. The restore proves
its new inventory table on its own, since the original may be lost: the first of the two checks in
[Rebuilding the inventory](#rebuilding-the-inventory), step 3. Without the original it cannot tell
whether a source's view of an asset, or an identifier's claim, went missing after the run wrote it.

**Not for an installation whose data matters yet.** Batch 4a of #138 is still being built: it adds a
supported way forward for a restore that stops after ingestion has reopened (see
[If a restore does not finish](#if-a-restore-does-not-finish)), and the full drills run at its end.

Run it with your deployment configuration as it is now (processing on, no rebuild, no maintenance
pause; lift a pause first, since the restore reopens ingestion and administration at the switch):

```bash
scripts/deploy.sh infrastructure/config/prod.json run restore.sh --run-id restore-2026-10-20
```

`deploy.sh` runs the script from a fresh copy of a commit on `main`, like a deploy (see
[Deploy](#deploy)); the restore refuses to start any other way, except with a disposable
configuration, where `bash scripts/restore.sh <config> --run-id …` also works.

**The file must be what is deployed.** Before it changes anything, the script compares your
configuration with the deployed stacks, and refuses unless every stack carries this installation's
tags and has no deploy under way, no stack the file needs is missing, the storage stack holds
exactly the table generations the file names with the same ones live, the functions of every other
stack use those live tables, the evidence is copied to the bucket, region and account the file says
(or nowhere), ingestion, administration and processing are running, and no rebuild runner is
deployed. A file from before an
earlier restore's switch would otherwise put the old tables back in service and drop the live ones,
and one that lost its `evidenceCopy` would stop the copying. If it refuses, nothing was changed:
bring the file up to date (after a restore, that is its `switch.json`), or finish the work under
way. A stack deployed before Muster tagged its stacks gets the tags from its next ordinary deploy.

**Use an up-to-date `deploy.sh`.** With `--commit`, it runs an older commit's recovery scripts only
if `main`'s latest commit lists those very scripts (`scripts/recovery-accepted.txt`). A checkout
from before that list existed (2026-12-24) starts them without asking. So update your checkout to
`main`'s latest commit before any `run`.

The script builds every stage's configuration itself; you never edit one by hand. Before freezing
anything it checks every stage's configuration with the deployment's own validator, and that the
control table has point-in-time recovery. Before each deploy it shows the change preview and asks;
after your answer it reads the deployed stacks again, and stops if the tables, the runner or a pause
are no longer as the run left them, or a stack was deleted and made again.
Its steps, each skipped once done, so re-running with the same `--run-id` resumes:

1. **Freeze.** Pauses ingestion (collectors get `503` and retry), administration, the worker,
   the to-do sweep, the projection sweep and the re-merge pass, and waits out their timeouts. For
   the three sweeps and passes that is until 16 minutes after the freeze changed each one (from
   its CloudFormation resource), then until its concurrency metric is quiet. If the observations
   table survived, it waits up to 30 minutes for the archiver to confirm the observations (their
   copies are already in the bucket) and for the decision-archive sweep, which the freeze does not
   stop, to copy every decision the stream did not. It then counts any decisions still not
   copied: the restore decides those occurrences again, and the result may differ (ADR-0018
   section 4).
2. **Fresh tables.** Prints the estimate (about $11.40 per million occurrences, from ADR-0018
   section 8, plus any pre-warming you asked for; above `rebuild.confirmAboveUsd` it needs
   `--confirm`) and deploys fresh generations of all three tables with the runner in its
   observations stage. A fresh generation takes the first number no table has, so a table an
   earlier run left is passed over, never filled. When its estimate says a new
   table's 4,000 writes a second would add more than an hour, it prints what pre-warming the
   fresh observations table would cost (about $94, once) and how many hours it would save. It
   pre-warms only if you passed `--prewarm`; to change your mind, answer no at the deploy prompt
   and re-run with the same `--run-id`. Once this step is done, a resumed run keeps its choice.
   This deploy also stops the decision-archive sweep until the switch, so no decision copy lands
   while the runner reads the evidence; the script waits 6 minutes (its timeout and a minute),
   then until its concurrency metric is quiet. Its `decision-archive-heartbeat` alarm fires during
   the restore, as expected.
3. **Control copy.** A point-in-time recovery of the control table, to a second after the
   freeze, into a scratch table `<prefix>-<env>-control-pitr-<random>` (tagged with the run),
   copied into the fresh control table. No stack owns the scratch table: it holds a full copy of
   the control data until you delete it, and the script reminds you whenever it stops with it
   still there. The script uses, tags and deletes that table only while its table id is the one AWS
   gave for this run's own request, in an answer that named the source and the second asked for.
   When that answer was lost, it cannot prove the table is its own: it leaves that one alone, names
   it, and makes another. Find out what a table it names is before you delete it yourself. If the control
   table itself was lost, recover it yourself (from a backup or a
   deleted table's recovery point) and pass `--control-source <that table>`.
4. **Observations stage.** The runner puts every hot observation, still-hot decision and to-do
   back from the evidence (`scripts/rebuild.sh`, which waits out the 15-minute quiesce first).
5. **Inventory stage.** Deployed only once the run shows the observations stage finished. The
   fresh observations and control tables go live and ingestion resumes; configuration stays
   frozen. The original tables are kept as retained generations, so no deploy can delete them.
6. **Inventory phases.** The runner rebuilds the inventory and verifies that every occurrence
   ended with exactly one decision or one to-do.
7. **Switch.** The fresh inventory goes live and everything resumes, the decision-archive sweep
   included. The script leaves the
   switched configuration in its state folder and asks before writing it over your file (it never
   does under `--yes`). Keep the switched file with your private configuration, never in a public
   repository: it names your account, region and ARNs (INV-S2). Then it offers to delete the scratch
   table. It never deletes a table you gave it with `--control-source`.

Afterwards, check the inventory, then remove the original generations from `retainedGenerations`
(under `removalPolicy: destroy` that deletes those tables). The state folder is
`~/.muster-restore/<prefix>-<env>-<run id>/` (or `$MUSTER_RESTORE_STATE`); keep it until the
restore is finished, because it holds the only proof of what the run made. With `fipsEndpoints`
set, every AWS call the script and the control copy make uses the FIPS endpoints.

### If a restore does not finish

There are two cases, and the script says which one you have.

**It was interrupted**: a deploy failed, credentials ran out, a connection dropped, or you answered
no. The script says to run it again with the same `--run-id`. Fix the cause and do that. It goes on
from its last finished step, once it has checked that the deployment is still where the run left it.

**The run stopped**: the script says `STOPPED in its observations stage` or `STOPPED in its
inventory stage`, and why, for example that an archived file does not match its digest. The runner
refused to guess. A stopped run stays stopped: running it again with the same `--run-id` returns
the same answer, even after you have fixed the cause. Do not delete a table, a log group or any
evidence. What you can do depends on where it stopped:

- **In the observations stage** (step 4), ingestion, administration and processing are all still
  paused, and your original tables are still the live ones, unchanged. If they are sound, you can go
  back to them, in two deploys:
  1. `scripts/deploy.sh <state folder>/freeze.json deploy --all` removes the fresh tables and the
     runner, with everything still paused. The [deployed-state check](#the-deployed-state-check)
     refuses it first, and prints the `--allow storage/<logical ID>:remove` for each fresh table.
     Check that they name only the fresh generations, then run it with them. Under
     `removalPolicy: retain` the fresh tables leave the stack but are not deleted; a later restore
     passes over their numbers. What the
     runner logged, which says why the run stopped, stays in `/muster/<env>/rebuildruns`.
  2. `scripts/deploy.sh <config> deploy --all`, with the configuration you started from, reopens
     everything. It is refused if you skip the first one.

  Collectors retry what was refused during the pause. Then delete the scratch table, a full copy of
  the control data, as [below](#deleting-a-scratch-table-yourself). Fix the cause, and start a new
  restore with a new `--run-id`. If the original tables were lost or damaged, there is nothing to go
  back to: leave everything as it is.
- **In the inventory stage** (step 6), ingestion has already reopened, and new reports are going
  into the fresh tables. **Do not go back to the original configuration:** the original tables do
  not have those reports. There is no supported way forward from here yet. Leave everything as it
  is, keep the state folder, and do not remove any generation from the configuration.

**The switch is done, but not everything after it**: the script says so and exits 1. The restored
tables are live and everything is running. Do what it lists: put `switch.json` over your
configuration file before your next deploy, or delete the scratch table. Running it again with the
same `--run-id` tries what is left once more.

**An older version of the script started the run**: it says so, and changes nothing. A run started
before 2026-12-24 did not record what this version needs to go on safely. Do not judge from its
state folder how far it came: that version wrote a step down only after the step, so its last deploy
can have gone further than the folder says, and reports can be in the fresh tables already. Look at
what is deployed instead:

```bash
aws cloudformation describe-stacks --region REGION --stack-name PREFIX-ENV-storage \
  --query "Stacks[0].[StackStatus, Outputs[?OutputKey=='ObservationsTableName'].OutputValue | [0]]" --output text
aws cloudformation describe-stack-events --region REGION --stack-name PREFIX-ENV-ingestion \
  --query "StackEvents[?ResourceType=='AWS::CloudFormation::Stack'].[Timestamp, ResourceStatus]" --output text
```

You can go back as above only when all of this holds: the storage stack is `UPDATE_COMPLETE` and
names your original observations table, not a fresh one; the ingestion stack has had no update since
the freeze; and you know of no other deploy or restore since then. In any other case, or if you are
not sure, leave every table and the configuration as they are.

#### Deleting a scratch table yourself

A name is not proof: after a lost answer and a second attempt the script can name two tables, and
only one of them is proven to be this run's. The proof is the table id in the run's own record.
Read the record, then the table under the name in it, and its tags:

```bash
jq '{name, run, tableId}' <state folder>/scratch.json
ARN=$(aws dynamodb describe-table --region REGION --table-name NAME --query Table.TableArn --output text) &&
  aws dynamodb describe-table --region REGION --table-name NAME --query Table.TableId --output text &&
  aws dynamodb list-tags-of-resource --region REGION --resource-arn "$ARN" --query 'Tags[].[Key, Value]' --output text
```

All three must hold: the record has a `tableId`, the table's id is exactly that one, and its tags
say `muster:restore-run` with this run's id and `muster:prefix` and `muster:environment` with your
prefix and environment. Then, and only then:

```bash
aws dynamodb delete-table --region REGION --table-name NAME
```

A name the script says it cannot prove, or one in `<state folder>/scratch-unproven`, is not covered
by this. Find out what that table is first: who made it and when is in CloudTrail, under
`RestoreTableToPointInTime`.

**`make smoke-restore`** runs the whole cycle in dev or test and throws it away
(`scripts/smoke-restore.sh`): the restore up to the end of its inventory stage, with ingestion kept
paused throughout (so nothing lands in tables it discards), a comparison of the restored
observations and inventory with the live ones, the measured rate per shard, and then your
configuration deployed again, checking the runner is gone and the fresh tables and the scratch table
are deleted, or being deleted.
It never makes the switch. It cleans up only what its own run did: when the restore refuses before
its first deploy, nothing is deployed or deleted; your configuration goes back only over what the
run's own last deploy left; and the scratch table is deleted only on the proof above. If the
clean-up cannot finish, it says so, keeps the run's state and logs in a folder it names, and prints
the command that finishes it once the cause is fixed: the drill again, with `--clean-up` and that
folder. That makes every check again. Do not deploy your configuration by hand instead: a plain
deploy makes none of them.

From its inventory stage on, the drill's fresh tables are the ones ingestion and administration
use, and only the two pauses keep anything out of them. So before the clean-up deletes them,
whatever stage is deployed by then, it looks inside: for reports received since the freeze, and for
a source, collector or schema changed since then. If it finds any (`FAIL nothing came into the fresh
tables since the freeze`), someone reopened one of the two during the drill, and no other table has
what came in. It then deploys and deletes nothing, however often you run it again. Leave the
deployment and the drill's folder as they are: there is no supported way back from here yet, whether
or not you can do without what came in. `scripts/deploy.sh <config> deploy` refuses to put your
configuration back, and no `--allow` changes that, because the live observations and control tables
would change. Until there is a way, ingestion and processing may stay paused.

The drill takes one to two hours and pauses dev's ingestion for that long, so it is separate from
`make smoke`. It goes through `scripts/deploy.sh`, like the rebuild cycle, so elsewhere set
`MUSTER_CONFIG` and `SMOKE_CONFIRM` and run it from a commit on `main`. It prints the runner's own
working time by phase, the sum over the shards and the slowest one, apart from the waits between
invocations, and each phase's requests by kind: how many, how long each took, and how many were in
flight on average. The latest runs measured about 160 occurrences a second per shard in the evidence
pass while working (ADR-0018 section 8), and `restore.sh` estimates from 150. More than 32 shards
add no speed, since `rebuild.sh` invokes at most 32 at once. Afterwards the worker and the archiver
read the live stream again from its oldest record (up to 24 hours back); they treat what they
already handled as repeats.

**Synthetic data.** `make seed-dev` (`scripts/seed-dev.sh`) loads the permanent dev data set:
16 sources (`seed-01` to `seed-16`) reporting about 2,500 invented assets of all six example asset
types, four rounds each, about 21,000 observations, through the real ingest API with a temporary
collector it deletes again. Running it again changes nothing: the observation ids are fixed, so
they come back as duplicates. It needs the example schema active and ingestion open.

## Partition notes

Cognito hosted domains, threat protection, and some log features differ between the commercial
and GovCloud partitions. Before deploying to GovCloud, confirm the user pool feature plan and
hosted domain are available in the target region, and set `region` accordingly; nothing in the
code assumes a partition.

## Remove

Removing a deployment deletes its inventory and its evidence. Export what you want to keep first.

With `removalPolicy: destroy` (development), `cdk destroy` is all it takes. It deletes the tables
and empties and removes the buckets, the evidence copy among them (nothing in a destroyable
deployment is ever locked):

```bash
scripts/deploy.sh infrastructure/config/prod.json destroy --all   # asks first; --force does not
```

It took seven minutes in the 2026 install test. Before CDK asks, `deploy.sh` lists every table,
bucket and log group the destroy deletes. With `retain`, it refuses a destroy that would delete
something the configuration keeps (see [The deployed-state check](#the-deployed-state-check)).

**With `retain`, the data stores survive**, by design, and you delete them by hand:
- the tables: observations, control and every inventory generation, each with deletion
  protection on;
- both Cognito user pools, collectors and people, with deletion protection on, and everyone in
  them;
- the evidence bucket and its access-log bucket and, with web hosting, the site bucket and its
  log bucket. They are versioned, so every version and delete marker must go. Until the log
  bucket is gone, its policy still admits CloudFront's log delivery for the deleted stack's
  delivery source (statement `WebAccessLogDelivery`). That source's name was unique to the
  deleted stack, so only someone who deliberately made a source of that name in this account
  could write there; if you keep the bucket, remove that statement from its policy;
- the log groups under `/muster/<env>/` (with a prefix other than `muster`,
  `/muster/<prefix>/<env>/`), and `/aws/vendedlogs/<prefix>/<env>/people-auth-events`;
- with `encryption.customerManagedKey`, the data key.

So that nothing else is deleted, record their exact names **before** `cdk destroy`, and delete
only those. Run these from the top of the repository. The first lines read the names from your
configuration file:

```bash
CONFIG=infrastructure/config/prod.json
REGION=$(jq -er .region "$CONFIG") && ENV=$(jq -er .environment "$CONFIG") &&
  ACCOUNT=$(jq -er .account "$CONFIG") &&
  P=$(jq -er '.namePrefix + "-" + .environment' "$CONFIG") && echo "removing $P in $REGION"
RECORD=~/$P-retained.txt   # keep it until the removal is finished

# 1. Record what the stacks keep. Only this installation's: another's can have the same stack
#    names, and its tags tell them apart. STACKS keeps their IDs. record takes a region too, for a
#    copy. A stack is recorded whole or not at all.
STACKS=~/$P-stacks.txt
record() {
  local region=${2:-$REGION} out id rows
  if ! out=$(aws cloudformation describe-stacks --region "$region" --stack-name "$1" --output json 2>&1); then
    [[ $out == *"Stack with id $1 does not exist"* ]] && { echo "$1: not deployed"; return 0; }
    echo "$1: cannot be read: $out" >&2; return 1
  fi
  id=$(jq -er --slurpfile c "$CONFIG" '.Stacks[0] | select(([.Tags[] | {(.Key): .Value}] | add
      | .["muster:prefix"] == $c[0].namePrefix and .["muster:environment"] == $c[0].environment)) | .StackId' <<<"$out") ||
    { echo "$1: not this installation's" >&2; return 1; }
  rows=$(aws cloudformation list-stack-resources --region "$region" --stack-name "$id" --output text \
    --query 'StackResourceSummaries[?contains([`AWS::DynamoDB::Table`, `AWS::Cognito::UserPool`, `AWS::S3::Bucket`, `AWS::Logs::LogGroup`, `AWS::KMS::Key`], ResourceType)].[ResourceType, PhysicalResourceId]') ||
    { echo "$1: its resources cannot be listed" >&2; return 1; }
  [[ -z $rows ]] || echo "$rows" >> "$RECORD"
  echo "$region $id" >> "$STACKS"
}
RECORDED=yes
if [[ -s $STACKS ]]; then
  echo "using the record made earlier: $STACKS, $RECORD"
else
  : > "$RECORD"
  for s in storage ingestion archive processing web; do record "$P-$s" || RECORDED=no; done
fi
[[ $RECORDED == yes ]] || { rm -f "$STACKS" "$RECORD"; echo "not everything was recorded: go no further" >&2; }
cat "$RECORD"

# 2. Delete the stacks.
[[ $RECORDED == yes ]] && scripts/deploy.sh "$CONFIG" destroy --all

# Every recorded stack must be deleted, by its ID (answering no to CDK is not an error), and no
# stack may have its name now: a later deployment uses the same names for its own tables and logs.
# CloudFormation forgets a deleted stack after 90 days, so $STACKS.gone keeps the first answer.
all_gone() {
  local region id name out
  [[ -s $STACKS ]] || { echo "no stack was recorded" >&2; return 1; }
  while read -r region id <&4; do
    name=${id#*:stack/} name=${name%%/*}
    out=$(aws cloudformation describe-stacks --region "$region" --stack-name "$name" --output json 2>&1) &&
      { echo "a stack named $name exists" >&2; return 1; }
    [[ $out == *"Stack with id $name does not exist"* ]] || { echo "$name cannot be read: $out" >&2; return 1; }
    cmp -s "$STACKS" "$STACKS.gone" && continue
    out=$(aws cloudformation describe-stacks --region "$region" --stack-name "$id" \
      --query 'Stacks[0].StackStatus' --output text)
    [[ $out == DELETE_COMPLETE ]] || { echo "$id is ${out:-unreadable}, not deleted" >&2; return 1; }
  done 4< "$STACKS"
  cp "$STACKS" "$STACKS.gone"
}

# 3. Delete what the record names, only once every stack is gone. Each line printed says what was
#    deleted.
delete_table() {
  aws dynamodb update-table --region "$REGION" --table-name "$1" --no-deletion-protection-enabled >/dev/null &&
    aws dynamodb delete-table --region "$REGION" --table-name "$1" >/dev/null && echo "deleted table $1"
}
delete_pool() {  # changing a pool's settings resets the ones not named, which no longer matters
  aws cognito-idp update-user-pool --region "$REGION" --user-pool-id "$1" --deletion-protection INACTIVE &&
    aws cognito-idp delete-user-pool --region "$REGION" --user-pool-id "$1" && echo "deleted user pool $1"
}
delete_bucket() {  # every version and delete marker, 1,000 per request, then the bucket
  # Only a bucket of the account named (the deployment's unless a second argument names another).
  local page count errors own=(--expected-bucket-owner "${2:-$ACCOUNT}")
  while :; do
    page=$(aws s3api list-object-versions --bucket "$1" "${own[@]}" --no-paginate --max-keys 1000 --output json \
      --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}}') || return 1
    count=$(jq '.Objects | length' <<<"$page")
    [[ $count -gt 0 ]] || break
    errors=$(aws s3api delete-objects --bucket "$1" "${own[@]}" --delete "$page" \
      --query 'length(Errors || `[]`)' --output text) || return 1
    [[ $errors == 0 ]] || { echo "could not delete every file in $1" >&2; return 1; }
  done
  aws s3api delete-bucket --bucket "$1" "${own[@]}" && echo "deleted bucket $1"
}
delete_logs() {
  aws logs delete-log-group --region "$REGION" --log-group-name "$1" && echo "deleted log group $1"
}
delete_recorded() {
  all_gone || { echo "nothing deleted" >&2; return 1; }
  while read -r type id <&3; do
    case $type in
      AWS::DynamoDB::Table) delete_table "$id" ;;
      AWS::Cognito::UserPool) delete_pool "$id" ;;
      AWS::S3::Bucket) delete_bucket "$id" ;;
      AWS::Logs::LogGroup) delete_logs "$id" ;;
      AWS::KMS::Key) echo "kept data key $id (see below)" ;;
    esac
  done 3< "$RECORD"
}
delete_recorded

# 4. List what no stack held at the end: inventory generations retired from the configuration,
#    a discarded rebuild's table, an earlier version's runner's log group, and log groups Lambda made itself (the web
#    deployment helper's). These only list; delete each one that is this deployment's by its
#    exact name, with the functions above.
aws dynamodb list-tables --region "$REGION" --query "TableNames[?starts_with(@, '$P-')]" --output text
LOGS=$(jq -er 'if .namePrefix == "muster" then "/muster/\(.environment)/"
  else "/muster/\(.namePrefix)/\(.environment)/" end' "$CONFIG")
for prefix in "$LOGS" "/aws/lambda/$P-"; do   # a deeper name is another installation's: left out
  aws logs describe-log-groups --region "$REGION" --log-group-name-prefix "$prefix" --output json |
    jq -r --arg p "$prefix" '.logGroups[].logGroupName | select(ltrimstr($p) | contains("/") | not)'
done
```

Step 4 matches names by prefix, so it can also list another deployment's resources: one whose
`<prefix>-<env>` starts the same way (`muster-prod` and `muster-prod-test`), or, under
`/muster/<env>/`, one with another prefix whose groups [moved](#log-group-names-and-sharing-an-account).
That is why it only lists. Before you delete a log group it shows, see which stack made it: the
answer must be a stack ID in `$STACKS`. A name is not enough, since names are used again.

```bash
aws logs list-tags-log-group --region "$REGION" --log-group-name NAME \
  --query 'tags."aws:cloudformation:stack-id"' --output text
```

A group Lambda made itself (`/aws/lambda/…`) has no such tag. If this deployment's own groups moved
in an upgrade and you kept the old ones, they are on the list you made then, not in this one.

**A copy in this account** is part of the stacks above, in the copy's region: before step 2, also
run `record "$P-evidence-copy" COPY-REGION`, and go on only if it reports no error. Step 3 then
covers it; `delete_bucket` works in any
region.

**A copy in another account** is removed from that account, with that account's credentials, in a
shell of its own. Under `retain` its stack leaves the copy bucket and its access-log bucket. Set
the same variables, with `RECORD` and `STACKS` naming new files, and define the functions above.
Then:

1. `record "$P-evidence-copy" COPY-REGION`, going on only if it reports no error;
2. `scripts/deploy.sh --copy infrastructure/config/prod.json destroy`;
3. `all_gone`, now and again before any later attempt, and only if it reports nothing, delete the two recorded buckets with
   `delete_bucket BUCKET "$(jq -er .evidenceCopy.account infrastructure/config/prod.json)"`, which
   names the copy's account as their owner.

A locked copy
cannot be emptied until its lock runs out.

**A kept copy is emptied by hand, or kept.** Muster never makes a retained copy bucket deletable:
the deployed-state check refuses it, so changing the configuration to `destroy` first does not
empty it. Empty and delete it with `delete_bucket` as above, or leave it as an archive and keep
paying for its storage. A kept copy keeps its bucket policy too, and that still lets the roles in
`evidenceCopy.restoreReaders` list and read it: before removing the copy's stack, empty
`restoreReaders` and deploy the copy once more, or edit the kept policy afterwards.

**What stays:**
- With `backups.pointInTimeRecovery` on, DynamoDB keeps a system backup of each deleted table for
  35 days, at no charge, and then deletes it. `aws dynamodb list-backups --region "$REGION" --backup-type SYSTEM` lists them.
- The data key, with `encryption.customerManagedKey`. Those backups, and anything else encrypted
  with it, cannot be read without it. Once nothing needs it, delete its alias
  (`alias/<prefix>-<env>-data`) if it is still there, and schedule its deletion:
  `aws kms schedule-key-deletion --region "$REGION" --key-id KEY-ID --pending-window-in-days 7`.
  It costs $1 a month until then.
- What you made yourself:
  - the alarm topic: delete it. If `aws sns list-subscriptions` still shows its email
    subscription, remove that with `aws sns unsubscribe`;
  - the topic's key: delete its alias, and schedule the key's deletion with the 7-day minimum wait;
  - the CDK bootstrap stack. Other CDK apps in the account and region use it too. Delete it only
    when none do, then its staging bucket, which the stack keeps (`delete_bucket` removes it).
