# shellcheck shell=bash
# The saturated stream consumer's live test (ADR-0017 section 12; make smoke-saturation). Sourced
# by scripts/smoke-dev.sh, whose helpers (check, expect, curl_secrets, token_for, sweep_last_run,
# todo_state, instance_of, decision_of, admin, probe_allowed, output) and variables it uses.
#
# With SMOKE_SATURATION=1, in dev and test only, the run holds a stream backlog deep enough that
# the processing worker stays busy at its reserved concurrency, long enough for the to-do sweep to
# take over part of it, and shows the sweep's scheduled runs still completing, advancing their
# checkpoint and deciding reports throughout. Nothing outside CloudFormation is changed: the load
# is ordinary reports, sent through POST /v1/observations/batch as a collector sends them.
#
# The load is tens of thousands of reports, which stay in the deployment as evidence, and which
# every later rebuild and restore test there replays. Run it in a temporary deployment (see
# docs/operations/deployment.md, "The saturation test"), environment test. A dev deployment is
# refused unless SMOKE_SATURATION_CONFIRM names it (<namePrefix>-dev); every other environment is
# skipped, whatever SMOKE_CONFIRM says.
#
# The load. Reports go to a fixed set of synthetic assets (SMOKE_LOAD_ASSETS, default 2,000:
# vm-id vm-smoke-load-0000 and up), one round at a time, one report per asset per round, with
# deviceName naming the round. Batches of 100, at most 4 requests in flight. Every response must
# account for its whole batch (accepted, or a duplicate from this run's own retry). Once a minute
# the run counts the outstanding to-dos (the T shards of byArchivePending), measures how fast
# they drain, and sends more rounds to keep the backlog SMOKE_LOAD_DEPTH_MINUTES (default 20)
# deep, so the oldest outstanding report passes the sweep's 15-minute cutoff and stays past it.
# It stops sending once two qualifying sweep runs have completed, or at SMOKE_LOAD_MAX_REPORTS
# (default 150,000), or after SMOKE_SATURATION_MINUTES (default 75); the last two fail the test.
#
# It passes only when all of these hold (see sat_verdict):
#   1. A sustained backlog: from the first sweep run that started after the oldest outstanding
#      load to-do passed the cutoff until the second such run completed, every minute's count of
#      outstanding to-dos is above zero (samples at most 150 seconds apart), and the worker's
#      IteratorAge (1-minute maximum) is above 60 seconds in every minute. Its
#      ConcurrentExecutions reaches its reserved concurrency in that interval.
#   2. Two distinct scheduled sweep runs completed: each its own invocation (START RequestId),
#      each with a "to-do sweep finished" line, completed true, a TodoSweepRuns heartbeat in the
#      minute it finished, and a checkpoint (SWEEP#process-todo lastRunAt) read after it finished
#      that falls inside that run. No sweep run that started in the interval may fail to complete.
#   3. The sweep did real work: a "decided" line (a newly committed decision) for a load report,
#      inside the interval, from a sweep run that completed.
#   4. Nothing went wrong: once the backlog drains, a random sample of 50 load reports each has a
#      decision and no to-do, a sample of load assets reads back with the last round's value, and
#      Corruption, ValidationFailures, ArchiveMismatches and MissingMarkers sum to zero over the
#      run. Failures and Retries are reported only: the stream and the sweep racing for the same
#      to-do is expected and retried by design.
# Metrics are read only for completed periods, after SMOKE_METRIC_SETTLE_SECONDS (default 300);
# a failed read fails the test, an expected datapoint is waited for until then and fails if it
# never arrives, and a missing datapoint of a sparse error counter reads as zero.
#
# About 90 to 120 minutes, and $5 to $12 at list prices (ADR-0019's ~63 write units a report).
# Your credentials need lambda:GetFunctionConcurrency, lambda:ListEventSourceMappings,
# dynamodb:DescribeStream on the stream, dynamodb:Query on byArchivePending, logs:FilterLogEvents
# and cloudwatch:GetMetricStatistics, besides what the rest of the smoke test needs.

SAT_BATCH=100
SAT_INFLIGHT=4
SAT_CUTOFF_SECONDS=900 # the to-do sweep's cutoff (ADR-0017 section 12)
SAT_MAX_GAP_SECONDS=150
SAT_TODO_SHARDS=(T00 T01 T02 T03 T04 T05 T06 T07 T08 T09 T10 T11 T12 T13 T14 T15)
SAT_INTEGRITY=(Corruption ValidationFailures ArchiveMismatches MissingMarkers)
SAT_REPORTED=(Failures Retries)

# sat_unavailable: asked for by name (make smoke-saturation) where there is no processing stack,
# the test is a failure, not a quiet pass.
sat_unavailable() {
  [[ "${SMOKE_SATURATION:-}" == 1 ]] || return 0
  check "the saturation test (SMOKE_SATURATION=1) has a processing stack to test" deployed "not deployed"
}

# sat_number NAME VALUE DEFAULT: VALUE if it is a whole number (no sign, no leading zero), else
# DEFAULT; never evaluated as an expression.
sat_number() {
  if [[ -z "$2" ]]; then echo "$3"; elif [[ "$2" =~ ^[1-9][0-9]{0,8}$ ]]; then echo "$2"; else
    echo "smoke: $1 must be a whole number, not '$2'" >&2
    return 1
  fi
}

# sat_open_shards STREAM-ARN: how many of the stream's shards are open; fails when unreadable.
sat_open_shards() {
  local start="" n=0 page add
  while :; do
    page=$(aws dynamodbstreams describe-stream --region "$REGION" --stream-arn "$1" \
      ${start:+--exclusive-start-shard-id "$start"} --output json 2>/dev/null) || return 1
    add=$(jq -er '[.StreamDescription.Shards[] | select(.SequenceNumberRange.EndingSequenceNumber == null)] | length' \
      <<<"$page" 2>/dev/null) || return 1
    n=$((n + add))
    start=$(jq -r '.StreamDescription.LastEvaluatedShardId // empty' <<<"$page")
    [[ -z "$start" ]] && break
  done
  echo "$n"
}

# sat_todos: "COUNT OLDEST" over every to-do (T) shard of byArchivePending: how many to-dos are
# outstanding, and the oldest one's receivedAt in epoch seconds (0 when there are none). Fails on
# any read error, so a failed read is never taken for an empty backlog.
sat_todos() {
  local s total=0 oldest=0 c o r
  for s in "${SAT_TODO_SHARDS[@]}"; do
    # The CLI follows every page and adds up their counts.
    c=$(aws dynamodb query --region "$REGION" --table-name "$OBS_TABLE" --index-name byArchivePending \
      --key-condition-expression 'archivePending = :s' \
      --expression-attribute-values "{\":s\":{\"S\":\"$s\"}}" --select COUNT --output json 2>/dev/null |
      jq -er '.Count | numbers') || return 1
    total=$((total + c))
    ((c > 0)) || continue
    r=$(aws dynamodb query --region "$REGION" --table-name "$OBS_TABLE" --index-name byArchivePending \
      --key-condition-expression 'archivePending = :s' \
      --expression-attribute-values "{\":s\":{\"S\":\"$s\"}}" --limit 1 --no-paginate --output json 2>/dev/null |
      jq -er '.Items[0].receivedAt.S // empty') || return 1
    o=$(date -u -d "$r" +%s 2>/dev/null) || return 1
    ((oldest == 0 || o < oldest)) && oldest=$o
  done
  echo "$total $oldest"
}

# sat_epoch ISO: epoch seconds, or nothing.
sat_epoch() { [[ -n "$1" ]] && date -u -d "$1" +%s 2>/dev/null; }

# sat_round ROUND: send one report for every load asset, SAT_INFLIGHT batches at a time; prints
# "SENT TAKEN" (TAKEN: accepted, or a duplicate from a retry of this run's own batch). A batch
# answered with anything but 200, or a rejection, makes TAKEN smaller than SENT.
sat_round() {
  local r=$1 dir="$TMP/sat-r$1" i=0 line pids=() sent=0 taken=0 f c a d x
  mkdir -p "$dir" || return 1
  jq -cn --arg s "$SRC_A" --arg run "$RUN" --argjson r "$r" --argjson n "$SAT_ASSETS" \
    --argjson b "$SAT_BATCH" --arg t "$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)" --arg e "$SMOKE_EMAIL" '
    def pad: tostring | ("0000" + .)[-4:];
    [range(0; $n) | (pad) as $p | {
      sourceId: $s, observationId: "smoke-\($run)-load-r\($r)-\($p)", observedAt: $t,
      assetType: "virtual-system",
      identifiers: {"vm-id": "vm-smoke-load-\($p)", hostname: "smoke-load-\($p).example.com"},
      attributes: {deviceName: "smoke-load-\($run)-r\($r)", hypervisor: "example-hv", cpuCount: 2,
                   memoryGiB: 4, environment: "test", pointOfContactEmail: $e}}]
    | range(0; length; $b) as $i | .[$i:$i + $b]' > "$dir/batches" || return 1
  while IFS= read -r line; do
    i=$((i + 1))
    printf '%s\n' "$line" > "$dir/b$i.json"
    sat_batch "$dir/b$i.json" > "$dir/b$i.res" &
    pids+=("$!")
    if ((${#pids[@]} >= SAT_INFLIGHT)); then
      wait "${pids[0]}"
      pids=("${pids[@]:1}")
    fi
  done < "$dir/batches"
  wait
  for f in "$dir"/b*.json; do
    sent=$((sent + $(jq 'length' "$f")))
    read -r c a d x < "${f%.json}.res" || continue
    [[ "$c" == 200 && "$x" == 0 && "$a" =~ ^[0-9]{1,6}$ && "$d" =~ ^[0-9]{1,6}$ ]] && taken=$((taken + a + d))
  done
  echo "$sent $taken"
}

# sat_batch FILE: POST one batch; prints "CODE ACCEPTED DUPLICATE REJECTED". Retried on 429,
# 5xx and transport errors; a retry's duplicates are this run's own reports, already taken.
sat_batch() {
  local code tries
  # No token, no request: never send a batch without its bearer token (see curl_secrets).
  [[ -n "${TOKEN:-}" ]] || { echo "no-token 0 0 0"; return 0; }
  for tries in 1 2 3 4 5; do
    code=$(curl -K <(curl_secrets bearer "$TOKEN") -sS --proto =https -o "$1.out" -w '%{http_code}' \
      -X POST "$API/v1/observations/batch" -H 'Content-Type: application/json' \
      --data-binary "@$1" 2>/dev/null) || code=transport-error
    case "$code" in
      200)
        # The body is untrusted: only whole numbers leave here, since the caller adds them up.
        jq -er 'def n: (. // 0) | if type == "number" and . >= 0 and . == floor then tostring else error end;
          "200 \(.accepted | n) \(.duplicate | n) \(.rejected | n)"' "$1.out" 2>/dev/null ||
          echo "200 0 0 unreadable"
        return 0
        ;;
      429 | 5?? | transport-error) sleep $((tries * 3)) ;;
      *) break ;;
    esac
  done
  echo "$code 0 0 0"
}

# sat_sweep_events SINCE-MS FILE: the to-do sweep's START, finished and decided lines since then,
# as [{t, stream, message}], written to FILE (a run's log is far larger than one command-line
# argument may be); fails, leaving FILE as "null", when the log cannot be read.
sat_sweep_events() {
  aws logs filter-log-events --region "$REGION" --log-group-name "$(log_group todosweep)" \
    --start-time "$1" --filter-pattern '?START ?finished ?decided' --output json 2>/dev/null |
    jq -ce '[.events[]? | {t: .timestamp, stream: .logStreamName, message}]' > "$2" && return 0
  echo null > "$2"
  return 1
}

# sat_metric NAMESPACE METRIC DIMENSIONS STAT FROM TO: one-minute datapoints as [{t, v}], t the
# minute's start in epoch seconds; fails when the read fails. DIMENSIONS is every dimension of the
# series, separated by spaces: CloudWatch answers a partial set with no data, not an error.
sat_metric() {
  local dims
  read -ra dims <<<"$3"
  aws cloudwatch get-metric-statistics --region "$REGION" --namespace "$1" --metric-name "$2" \
    --dimensions "${dims[@]}" --statistics "$4" --period 60 \
    --start-time "$(date -u -d "@$5" +%Y-%m-%dT%H:%M:%SZ)" --end-time "$(date -u -d "@$6" +%Y-%m-%dT%H:%M:%SZ)" \
    --output json 2>/dev/null |
    jq -ce --arg s "$4" '[.Datapoints[]? | {t: (.Timestamp | sub("\\.[0-9]+"; "") | sub("\\+00:00$"; "Z") | fromdateiso8601), v: .[$s]}] | sort_by(.t)'
}

# sat_metric_until NAMESPACE METRIC DIMENSIONS STAT FROM TO FIRST-MINUTE LAST-MINUTE DEADLINE:
# sat_metric, read again every 30 seconds until it has a datapoint for every minute from
# FIRST-MINUTE to LAST-MINUTE or the deadline passes (a metric can be published minutes late).
# Prints the last read; fails only when a read fails.
sat_metric_until() {
  local got
  while :; do
    got=$(sat_metric "$1" "$2" "$3" "$4" "$5" "$6") || return 1
    jq -e --argjson a "$7" --argjson b "$8" '([.[].t] | map({key: tostring, value: true}) | from_entries) as $have
      | all(range($a; $b + 1; 60); $have[tostring] == true)' <<<"$got" >/dev/null && break
    (($(date +%s) >= $9)) && break
    sleep 30
  done
  echo "$got"
}

# sat_dims: the dimensions of this installation's own metrics (metricDimensions in
# infrastructure/lib/config.ts).
sat_dims() { echo "Name=Prefix,Value=$PREFIX Name=Environment,Value=$ENVIRONMENT"; }

# sat_counters FROM TO HEARTBEATS: {NAME: sum} of the integrity counters over the run. A counter
# is published only when something goes wrong, so one with no datapoint reads as zero, but only
# once HEARTBEATS (sat_metric's list for TodoSweepRuns, read with the same dimensions) holds a
# positive datapoint: a wrong dimension also reads as no data. Fails without one, or on a failed read.
sat_counters() {
  jq -e 'type == "array" and any(.[]; .v > 0)' <<<"${3:-null}" >/dev/null 2>&1 || return 1
  local name out counters="{}"
  for name in "${SAT_INTEGRITY[@]}"; do
    out=$(sat_metric Muster/Processing "$name" "$(sat_dims)" Sum "$1" "$2") || return 1
    counters=$(jq -ce --arg n "$name" --argjson d "$out" '. + {($n): ([$d[].v] | add // 0)}' <<<"$counters") || return 1
  done
  echo "$counters"
}

# sat_verdict < INPUT-JSON: the pass conditions, from what the run recorded. INPUT is
#   {reserved, cutoff, maxGap, prefix, samples: [{t, count, oldest, lastRunAt}] (count null when
#    the read failed), events: sat_sweep_events, iteratorAge, concurrency, throttles, heartbeats:
#    sat_metric lists (or null when the read failed), counters: {NAME: sum} (or null)}
# and the verdict is {pass, failures: [text], eligibleAt, interval: {from, to}, runs, ...}. Pure:
# no AWS calls, so scripts/test-smoke-dev.sh drives it with made-up input.
sat_verdict() {
  jq -c '
    def minute: (. / 60 | floor) * 60;
    . as $in
    | ($in.samples // []) as $samples
    # Eligible: a sample whose oldest outstanding to-do had passed the cutoff.
    | ([$samples[] | select(.count != null and .count > 0 and .oldest != null and .oldest > 0
          and .oldest <= .t - $in.cutoff) | .t] | min) as $eligible
    # Invocations: each START line, and every other line in its log stream after it.
    | ([($in.events // [])[] | (.message | capture("^START RequestId: (?<id>[^ \t]+)")) as $m
          | {id: $m.id, stream, start: (.t / 1000)}] | sort_by(.start)) as $starts
    | ([($in.events // [])[] | . as $e | ($e.message | fromjson? // null) | objects
          | . as $j
          | ([$starts[] | select(.stream == $e.stream and .start <= $e.t / 1000)] | last) as $run
          | select($run != null) | {id: $run.id, t: ($e.t / 1000), j: $j}]) as $lines
    | ([$starts[] | . as $s
          | ([$lines[] | select(.id == $s.id and .j.message == "to-do sweep finished"
                and .j.completed == true) | .t] | min) as $fin
          | ([$lines[] | select(.id == $s.id and .j.message == "decided"
                and ((.j.observationId // "") | startswith($in.prefix))) | .t]) as $dec
          | $s + {finish: $fin, decided: ($dec | length), decidedAt: $dec}]) as $runs
    # The qualifying runs: the first two that started with a load to-do past their own cutoff (the
    # last sample before the start, at most maxGap earlier, had one), whether or not they
    # completed, so a run that crashed cannot drop out of the interval.
    | ([$runs[] | . as $r
          | ([$samples[] | select(.t <= $r.start and .t >= $r.start - $in.maxGap)] | last) as $b
          | select($b != null and $b.count != null and $b.count > 0 and $b.oldest != null
              and $b.oldest > 0 and $b.oldest <= $r.start - $in.cutoff)] | .[0:2]) as $q
    | (if ($q | length) == 2 and $q[1].finish != null then {from: $q[0].start, to: $q[1].finish} else null end) as $iv
    | [
        (if $eligible == null then "the backlog never reached the sweep'"'"'s cutoff: no sample had an outstanding to-do older than \($in.cutoff) seconds" else empty end),
        (if $eligible != null and ($q | length) < 2 then "fewer than two sweep runs started with a load to-do past their cutoff (\($q | length))" else empty end),
        ($q[] | select(.finish == null) | "sweep run \(.id), one of the two qualifying runs, did not complete"),
        (if $iv != null then
          ([$runs[] | select(.start >= $iv.from and .start <= $iv.to and .finish == null) | .id] as $bad
            | if ($bad | length) > 0 then "a sweep run in the interval did not complete: \($bad | join(", "))" else empty end),
          ([$samples[] | select(.t >= $iv.from and .t <= $iv.to)] as $in_iv
            | ([$iv.from] + [$in_iv[].t] + [$iv.to]) as $ts
            | (if any($in_iv[]; .count == null) then "a backlog count in the interval could not be read" else empty end),
              (if any($in_iv[]; .count != null and .count <= 0) then "the backlog emptied inside the interval" else empty end),
              (if ([range(1; $ts | length) | $ts[.] - $ts[. - 1]] | max) > $in.maxGap then "the backlog evidence has a gap longer than \($in.maxGap) seconds" else empty end)),
          (if $in.iteratorAge == null then "the worker'"'"'s IteratorAge could not be read" else
            ([range($iv.from | minute; ($iv.to | minute) + 1; 60)] as $mins
              | ($in.iteratorAge | map({key: (.t | tostring), value: .v}) | from_entries) as $ia
              | ([$mins[] | select($ia[tostring] == null)] | length) as $missing
              | ([$mins[] | select($ia[tostring] != null and $ia[tostring] <= 60000)] | length) as $low
              | (if $missing > 0 then "IteratorAge is missing for \($missing) of \($mins | length) minutes in the interval" else empty end),
                (if $low > 0 then "IteratorAge was 60 seconds or less in \($low) minutes of the interval" else empty end)) end),
          (if $in.concurrency == null then "the worker'"'"'s ConcurrentExecutions could not be read" else
            ([$in.concurrency[] | select(.t >= ($iv.from | minute) and .t <= $iv.to) | .v] | max // 0) as $c
            | if $c < $in.reserved then "the worker never reached its reserved concurrency (\($in.reserved)) in the interval; at most \($c)" else empty end end),
          (if $in.heartbeats == null then "the sweep'"'"'s TodoSweepRuns could not be read" else
            ($q[] | select(.finish != null) | . as $r | ($r.finish | minute) as $m
              | if any($in.heartbeats[]; (.t == $m or .t == $m + 60) and .v >= 1) then empty
                else "sweep run \($r.id) has no TodoSweepRuns heartbeat for the minute it finished" end) end),
          # A run that did not complete is reported above; it has no finish to read after.
          ($q | to_entries[] | select(.value.finish != null) | .key as $k | .value as $r
            | ([$samples[] | select(.t > $r.finish)] | first) as $after
            | if $after == null or $after.lastRunAt == null then "no checkpoint was read after sweep run \($r.id) finished"
              elif $after.lastRunAt < ($r.start - 1) or $after.lastRunAt > ($r.finish + 5) then "the checkpoint read after sweep run \($r.id) finished does not fall inside that run"
              elif $k == 1 and $after.lastRunAt <= $q[0].finish then "the checkpoint did not advance past the first run"
              else empty end),
          ([$runs[] | select(.finish != null) | .decidedAt[] | select(. >= $iv.from and . <= $iv.to)] | length) as $d
            | if $d < 1 then "the sweep committed no decision for a load report inside the interval" else empty end
        else empty end),
        (if $in.counters == null then "the integrity counters could not be read" else
          ($in.counters | to_entries[] | select(.value != 0) | "\(.key) summed to \(.value) over the run") end)
      ] as $failures
    | {pass: ($failures | length == 0), failures: $failures, eligibleAt: $eligible, interval: $iv,
       qualifying: [$q[] | {id, start, finish}],
       runs: [$runs[] | {id, start, finish, decided}],
       maxConcurrency: (if $iv != null and $in.concurrency != null then ([$in.concurrency[] | select(.t >= ($iv.from | minute) and .t <= $iv.to) | .v] | max) else null end),
       throttles: (if $iv != null and $in.throttles != null then ([$in.throttles[] | select(.t >= ($iv.from | minute) and .t <= $iv.to) | .v] | add // 0) else null end)}'
}

# sat_sample: read the backlog and the checkpoint once, append the sample to $SAT_SAMPLES, and set
# SAT_COUNT and SAT_OLDEST (both "null" when the backlog read failed).
sat_sample() {
  local todos last
  if todos=$(sat_todos); then read -r SAT_COUNT SAT_OLDEST <<<"$todos"; else SAT_COUNT=null SAT_OLDEST=null; fi
  last=$(sat_epoch "$(sweep_last_run)") || last=""
  jq -cn --argjson t "$(date +%s)" --argjson c "$SAT_COUNT" --argjson o "$SAT_OLDEST" --argjson l "${last:-null}" \
    '{t: $t, count: $c, oldest: $o, lastRunAt: $l}' >> "$SAT_SAMPLES"
}

# sat_input EVENTS-FILE IA CONC THR HB COUNTERS: sat_verdict's input, from $SAT_SAMPLES, the
# events file (sat_sweep_events) and the metric reads.
sat_input() {
  jq -n --slurpfile s "$SAT_SAMPLES" --slurpfile ef "$1" --argjson r "$SAT_RESERVED" \
    --argjson c "$SAT_CUTOFF_SECONDS" --argjson g "$SAT_MAX_GAP_SECONDS" --arg p "$SAT_PREFIX" \
    --argjson ia "$2" --argjson conc "$3" --argjson thr "$4" --argjson hb "$5" --argjson k "$6" \
    '{reserved: $r, cutoff: $c, maxGap: $g, prefix: $p, samples: $s, events: ($ef[0] // []),
      iteratorAge: $ia, concurrency: $conc, throttles: $thr, heartbeats: $hb, counters: $k}'
}

# saturation_check: the whole test. About 90 to 120 minutes.
saturation_check() {
  local sweep paused mappings uuid state reserved arn shards todos now
  local round=0 sent=0 taken=0 rate target deficit n t0 prev_count prev_t prev_sent
  local deadline stop="" events v out verdict from to name i r a oid inst d bad assets code
  echo "--- a saturated stream consumer does not stop the to-do sweep (ADR-0017 section 12)"
  if ! probe_allowed "$ENVIRONMENT"; then
    echo "SKIPPED: the saturation test loads the pipeline for over an hour, so it runs only in dev or test"
    return 0
  fi
  # Its reports stay as evidence that every later rebuild and restore replays, so it is meant for
  # a temporary deployment (environment test). Anywhere else it must be named.
  if [[ "$ENVIRONMENT" != test && "${SMOKE_SATURATION_CONFIRM:-}" != "$PREFIX-$ENVIRONMENT" ]]; then
    false
    expect $? "the saturation test runs in a temporary deployment (environment test)" \
      "$PREFIX-$ENVIRONMENT is not one; set SMOKE_SATURATION_CONFIRM=$PREFIX-$ENVIRONMENT if you mean it"
    return 0
  fi
  SAT_ASSETS=$(sat_number SMOKE_LOAD_ASSETS "${SMOKE_LOAD_ASSETS:-}" 2000) || { check "the load settings are whole numbers" ok invalid; return 0; }
  SAT_MAX_REPORTS=$(sat_number SMOKE_LOAD_MAX_REPORTS "${SMOKE_LOAD_MAX_REPORTS:-}" 150000) || { check "the load settings are whole numbers" ok invalid; return 0; }
  SAT_DEPTH_MINUTES=$(sat_number SMOKE_LOAD_DEPTH_MINUTES "${SMOKE_LOAD_DEPTH_MINUTES:-}" 20) || { check "the load settings are whole numbers" ok invalid; return 0; }
  SAT_MINUTES=$(sat_number SMOKE_SATURATION_MINUTES "${SMOKE_SATURATION_MINUTES:-}" 75) || { check "the load settings are whole numbers" ok invalid; return 0; }
  SAT_DRAIN_SECONDS=$(sat_number SMOKE_DRAIN_SECONDS "${SMOKE_DRAIN_SECONDS:-}" 2700) || { check "the load settings are whole numbers" ok invalid; return 0; }
  SAT_SETTLE=$(sat_number SMOKE_METRIC_SETTLE_SECONDS "${SMOKE_METRIC_SETTLE_SECONDS:-}" 300) || { check "the load settings are whole numbers" ok invalid; return 0; }
  ((SAT_ASSETS <= 9999)) || { check "SMOKE_LOAD_ASSETS is at most 9,999" ok "$SAT_ASSETS"; return 0; }

  # ---- Preconditions: each one missing is a failure, never a quiet pass.
  sweep=$(output processing TodoSweepFunctionName 2>/dev/null || true)
  paused=$(output processing Paused 2>/dev/null || true)
  mappings=$(aws lambda list-event-source-mappings --region "$REGION" --function-name "$PROCESSING" \
    --query 'EventSourceMappings[].[UUID, State, EventSourceArn]' --output text 2>/dev/null) || mappings=""
  read -r uuid state arn <<<"$mappings"
  if [[ -z "$sweep" || "$sweep" == None || "$paused" != false || $(grep -c . <<<"$mappings") -ne 1 || "$state" != Enabled ]]; then
    check "the to-do sweep is deployed, the pipeline is not paused, and the worker's one mapping is enabled" \
      "sweep, paused false, one Enabled mapping" \
      "sweep ${sweep:-none}, paused ${paused:-unknown}, mappings [$(cut -f1,2 <<<"$mappings" | tr '\t' ' ' | paste -sd ';' -)]"
    return 0
  fi
  reserved=$(aws lambda get-function-concurrency --region "$REGION" --function-name "$PROCESSING" \
    --query ReservedConcurrentExecutions --output text 2>/dev/null) || reserved=""
  if ! [[ "$reserved" =~ ^[1-9][0-9]*$ ]]; then
    # expect, not check: check would split a wanted phrase into words, each one a match.
    false
    expect $? "the worker has a reserved concurrency" "got ${reserved:-unreadable}"
    return 0
  fi
  shards=$(sat_open_shards "$arn") || shards=""
  if ! [[ "$shards" =~ ^[0-9]+$ ]] || ((shards <= reserved)); then
    false
    expect $? "the stream has more open shards than the worker's reserved concurrency ($reserved)" \
      "got ${shards:-unreadable}"
    return 0
  fi
  if ! todos=$(sat_todos) || [[ "${todos%% *}" != 0 ]]; then
    check "no to-dos are outstanding before the load" 0 "${todos%% *}"
    return 0
  fi
  echo "     worker: reserved concurrency $reserved, $shards open stream shards; load: $SAT_ASSETS assets, at most $SAT_MAX_REPORTS reports"

  # ---- The load, with a sample once a minute.
  SAT_RESERVED=$reserved
  SAT_PREFIX="smoke-$RUN-load-"
  SAT_SAMPLES="$TMP/sat-samples.jsonl"
  : > "$SAT_SAMPLES"
  t0=$(date +%s)
  deadline=$((t0 + SAT_MINUTES * 60))
  # A fresh collector token: the one the smoke test holds may be most of its 15 minutes old.
  TOKEN=$(token_for "${CLIENT_ID:-}" "${CLIENT_SECRET:-}")
  if [[ -z "$TOKEN" ]]; then
    false
    expect $? "a fresh collector token for the load" "none was issued"
    return 0
  fi
  local token_at=$(date +%s) next_look=$t0 qualified=0 second_finish=0 cap_hit="" last_round=0 send_failed="" backlog
  prev_count=0 prev_t=$t0 prev_sent=0 rate=0
  while :; do
    now=$(date +%s)
    sat_sample
    # The drain rate of the worker and the sweep together, in reports a second, smoothed.
    if [[ "$SAT_COUNT" != null ]] && ((now > prev_t)); then
      v=$(((prev_count + sent - prev_sent - SAT_COUNT) / (now - prev_t)))
      ((v > 0)) && rate=$((rate == 0 ? v : (rate * 2 + v) / 3))
      prev_count=$SAT_COUNT prev_t=$now prev_sent=$sent
    fi
    # Every 5 minutes: progress, and whether two qualifying runs have completed.
    if ((now >= next_look)); then
      next_look=$((next_look + 300))
      if sat_sweep_events $(((t0 - 60) * 1000)) "$TMP/sat-events.json"; then
        read -r qualified second_finish < <(sat_input "$TMP/sat-events.json" '[]' '[]' '[]' '[]' '{}' | sat_verdict |
          jq -r '.qualifying | [.[] | select(.finish != null)] as $done
            | "\($done | length) \(if ($done | length) == 2 then (.[1].finish | floor) else 0 end)"')
      fi
      echo "     $(date -u +%H:%M) backlog $SAT_COUNT to-dos, drain ~${rate}/s, $sent sent, ${qualified:-0} of 2 qualifying sweep runs done"
    fi
    if ((${qualified:-0} >= 2 && now > second_finish + 60)); then
      stop=passed
      break
    fi
    ((now >= deadline)) && { stop=timeout; break; }
    # Keep the backlog SAT_DEPTH_MINUTES deep at the measured rate; two rounds to start with.
    backlog=$([[ "$SAT_COUNT" == null ]] && echo -1 || echo "$SAT_COUNT")
    target=$((rate > 0 ? rate * SAT_DEPTH_MINUTES * 60 : 2 * SAT_ASSETS))
    deficit=$((backlog < 0 ? 0 : target - backlog))
    n=0
    while ((deficit > 0 && n < 3)); do
      if ((sent + SAT_ASSETS > SAT_MAX_REPORTS)); then cap_hit=1; break; fi
      if (($(date +%s) - token_at > 600)); then
        TOKEN=$(token_for "${CLIENT_ID:-}" "${CLIENT_SECRET:-}")
        token_at=$(date +%s)
        [[ -n "$TOKEN" ]] || { send_failed="the collector token could not be renewed"; break; }
      fi
      round=$((round + 1))
      read -r a r < <(sat_round "$round") || { a=0 r=0; }
      sent=$((sent + a)) taken=$((taken + r)) last_round=$round
      if ((a != SAT_ASSETS || r != a)); then send_failed="round $round: $r of $a taken"; break; fi
      deficit=$((deficit - a)) n=$((n + 1))
    done
    [[ -n "$send_failed" ]] && { stop=send-failed; break; }
    # Capped, and the backlog is gone: nothing more can happen.
    [[ -n "$cap_hit" ]] && ((backlog == 0)) && { stop=cap; break; }
    sleep $((60 - ($(date +%s) - now) > 1 ? 60 - ($(date +%s) - now) : 1))
  done
  check "every load batch was taken whole" ok "${send_failed:-ok}"
  [[ -z "$cap_hit" || "$stop" == passed ]]
  expect $? "the load stayed under SMOKE_LOAD_MAX_REPORTS ($SAT_MAX_REPORTS)" "the cap was reached at $sent reports"
  [[ "$stop" == passed ]]
  expect $? "two qualifying sweep runs completed within $SAT_MINUTES minutes" "stopped: $stop"
  echo "     load: $sent reports in $round rounds over $((($(date +%s) - t0) / 60)) minutes; drain ~${rate}/s"

  # ---- Drain, then settle, then read everything once.
  local drained="" drain_deadline=$(($(date +%s) + SAT_DRAIN_SECONDS)) zeros=0
  while (($(date +%s) < drain_deadline)); do
    sat_sample
    if [[ "$SAT_COUNT" == 0 ]]; then zeros=$((zeros + 1)); else zeros=0; fi
    ((zeros >= 2)) && { drained=$(date +%s); break; }
    sleep 60
  done
  [[ -n "$drained" ]]
  expect $? "the backlog drained within $((SAT_DRAIN_SECONDS / 60)) minutes" "$SAT_COUNT to-dos still outstanding"
  to=${drained:-$(date +%s)}
  echo "     waiting ${SAT_SETTLE}s for the metrics to settle"
  sleep "$SAT_SETTLE"

  from=$((t0 - 60))
  local fn_dim="Name=FunctionName,Value=$PROCESSING" own_dims counters
  local ia conc thr hb settle_deadline=$(($(date +%s) + SAT_SETTLE)) minutes
  own_dims=$(sat_dims)
  events=ok
  sat_sweep_events $((from * 1000)) "$TMP/sat-events.json" || events=null
  # Every minute of the load is read, and the verdict picks the interval's minutes out of it. All
  # of the interval's minutes are waited for: the worker is busy then, so each must have a
  # datapoint.
  minutes=$(sat_input "$TMP/sat-events.json" '[]' '[]' '[]' '[]' '{}' | sat_verdict |
    jq -r 'if .interval then "\((.interval.from / 60 | floor) * 60) \((.interval.to / 60 | floor) * 60)" else "0 0" end')
  ia=$(sat_metric_until AWS/Lambda IteratorAge "$fn_dim" Maximum "$from" "$to" ${minutes:-0 0} "$settle_deadline") || ia=null
  conc=$(sat_metric AWS/Lambda ConcurrentExecutions "$fn_dim" Maximum "$from" "$to") || conc=null
  thr=$(sat_metric AWS/Lambda Throttles "$fn_dim" Sum "$from" "$to") || thr=null
  hb=$(sat_metric Muster/Processing TodoSweepRuns "$own_dims" Sum "$from" "$to") || hb=null
  counters=$(sat_counters "$from" "$to" "$hb") || counters=null
  for name in "${SAT_REPORTED[@]}"; do
    out=$(sat_metric Muster/Processing "$name" "$own_dims" Sum "$from" "$to")
    expect $? "$name can be read" && echo "     $name over the run: $(jq '[.[].v] | add // 0' <<<"$out")"
  done
  verdict=$(sat_input "$TMP/sat-events.json" "$ia" "$conc" "$thr" "$hb" "$counters" | sat_verdict) ||
    verdict='{"pass":false,"failures":["the verdict could not be computed"]}'
  [[ "$thr" != null ]]
  expect $? "the worker's Throttles can be read"
  [[ "$events" != null ]]
  expect $? "the to-do sweep's log can be read"
  jq -r '.failures[] | "     - " + .' <<<"$verdict"
  jq -r 'if .interval then "     interval: \(.interval.to - .interval.from | floor) s; worker concurrency up to \(.maxConcurrency), \(.throttles) throttles" else empty end,
    (.runs[] | "     sweep run \(.id): \(.start | todate) to \(if .finish then (.finish | todate) else "not completed" end), \(.decided) load reports decided")' <<<"$verdict"
  jq -e '.pass' <<<"$verdict" >/dev/null
  expect $? "the sweep kept working through a sustained backlog (conditions 1 to 3, and the integrity counters)" \
    "$(jq -r '.failures | join("; ")' <<<"$verdict" | head -c 500)"

  # ---- Condition 4: a sample of reports and assets.
  bad=0 assets=()
  for i in $(seq 1 50); do
    ((last_round > 0)) || break
    r=$((RANDOM % last_round + 1)) a=$(printf '%04d' $((RANDOM % SAT_ASSETS)))
    oid="smoke-$RUN-load-r$r-$a"
    inst=$(instance_of "$SRC_A" "$oid")
    d=$([[ -n "$inst" ]] && SMOKE_PROCESS_SECONDS=0 decision_of "$SRC_A" "$oid" "$inst")
    if [[ -z "$d" || "$(todo_state "$SRC_A" "$oid" "$inst")" != absent ]]; then
      bad=$((bad + 1))
      echo "     sampled report $oid: instance ${inst:-none}, decision ${d:+found}${d:-none}"
    elif ((${#assets[@]} < 10)); then
      assets+=("$(jq -r '.assetId // empty' <<<"$d")")
    fi
  done
  ((last_round > 0 && bad == 0))
  expect $? "50 sampled load reports each have a decision and no to-do" "$bad of 50 did not"
  bad=0
  for a in "${assets[@]}"; do
    code=$(SMOKE_PROCESS_SECONDS=0 asset_where "$a" ".asset.attributes.deviceName.value == \"smoke-load-$RUN-r$last_round\"")
    [[ "$code" == ok ]] || bad=$((bad + 1))
  done
  ((${#assets[@]} > 0 && bad == 0))
  expect $? "sampled load assets read back with the last round's value" "$bad of ${#assets[@]} did not"
  echo "     result: $(jq -c '{interval, runs: [.runs[] | {id, decided}], maxConcurrency, throttles}' <<<"$verdict")"
}
