import type { IAspect } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import type { IConstruct } from 'constructs';

/**
 * Sends every Muster alarm's ALARM and OK changes to the deployment's alarm topic (#93).
 *
 * Added to the whole app, so an alarm a later change adds is covered without anyone listing it.
 * It goes through each alarm's own action methods, so CDK's deferred action lists are never read
 * or spliced. The topic is every alarm's only target (the infrastructure tests require exactly
 * that), and it is added once per alarm, however often CDK runs the aspect (a forced second
 * synthesis runs it again). An alarm made from the low-level resource alone would escape this, so
 * synth refuses one.
 */
export class AlarmNotifications implements IAspect {
  private readonly action: cloudwatch.IAlarmAction;
  private readonly done = new WeakSet<IConstruct>();

  constructor(topicArn: string) {
    this.action = { bind: () => ({ alarmActionArn: topicArn }) };
  }

  visit(node: IConstruct): void {
    if (node instanceof cloudwatch.Alarm || node instanceof cloudwatch.CompositeAlarm) {
      if (this.done.has(node)) return;
      this.done.add(node);
      node.addAlarmAction(this.action);
      node.addOkAction(this.action);
    } else if (
      (node instanceof cloudwatch.CfnAlarm && !(node.node.scope instanceof cloudwatch.Alarm)) ||
      (node instanceof cloudwatch.CfnCompositeAlarm &&
        !(node.node.scope instanceof cloudwatch.CompositeAlarm))
    ) {
      throw new Error(
        `${node.node.path}: build alarms with cloudwatch.Alarm or cloudwatch.CompositeAlarm, so alarms.topicArn reaches them (#93)`,
      );
    }
  }
}
