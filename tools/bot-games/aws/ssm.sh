#!/usr/bin/env bash
# Runs a shell command on a stack's instance with SSM and prints its output.
#   aws/ssm.sh <stack> <command>
# The region is $AWS_REGION, ap-southeast-2 unless set.
set -euo pipefail
export AWS_REGION=${AWS_REGION:-ap-southeast-2}
STACK=$1 COMMAND=$2

instance=$(aws cloudformation describe-stacks --stack-name "$STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='InstanceId'].OutputValue" --output text)
id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "$(jq -n --arg c "$COMMAND" '{commands: [$c]}')" --query Command.CommandId --output text)
while
  out=$(aws ssm get-command-invocation --command-id "$id" --instance-id "$instance" --output json 2>/dev/null || true)
  [[ "$(jq -r '.Status // "Pending"' <<<"${out:-null}")" =~ ^(Pending|InProgress|Delayed)$ ]]
do sleep 2; done
jq -r '.StandardOutputContent, .StandardErrorContent | select(. != "")' <<<"$out"
