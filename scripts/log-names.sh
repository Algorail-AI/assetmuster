# shellcheck shell=bash
# Sourced by the scripts that read or name Muster's log groups; not run by itself.
#
# log_group SUFFIX: this installation's log group, from PREFIX and ENVIRONMENT. The same rule as
# logGroupName in infrastructure/lib/config.ts: the default prefix's groups leave the prefix out.
log_group() {
  : "${PREFIX:?log_group needs PREFIX}" "${ENVIRONMENT:?log_group needs ENVIRONMENT}"
  if [[ "$PREFIX" == muster ]]; then
    echo "/muster/$ENVIRONMENT/$1"
  else
    echo "/muster/$PREFIX/$ENVIRONMENT/$1"
  fi
}
