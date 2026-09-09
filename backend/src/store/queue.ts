/** SQS-backed QueuePublisher for the processing pipeline. */
import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { ProcessingMessage, QueuePublisher } from './types.js';

export class SqsQueuePublisher implements QueuePublisher {
  constructor(
    private readonly sqs: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async publish(messages: ProcessingMessage[]): Promise<void> {
    for (let i = 0; i < messages.length; i += 10) {
      const chunk = messages.slice(i, i + 10);
      const r = await this.sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: chunk.map((m, j) => ({ Id: String(j), MessageBody: JSON.stringify(m) })),
        }),
      );
      if (r.Failed?.length)
        throw new Error(`failed to enqueue ${r.Failed.length} message(s): ${r.Failed[0]?.Message}`);
    }
  }
}
