/**
 * The live evidence bucket, with the account that must own it. Every S3 call on it passes that
 * account as ExpectedBucketOwner, so if the bucket were ever deleted and another account took its
 * name, the call fails with 403 instead of writing evidence there or reading from it. Every grant
 * on it carries the same account (`aws:ResourceAccount`), so IAM refuses such a call as well.
 */
export interface EvidenceBucket {
  readonly name: string;
  /** The 12-digit account that owns the bucket: the deployment's own. */
  readonly owner: string;
}

const ACCOUNT = /^[0-9]{12}$/;

/** The bucket, checked: a name, and an owner that is an account ID. Throws otherwise. */
export function evidenceBucket(name: string, owner: string): EvidenceBucket {
  if (!name) throw new Error('the evidence bucket has no name');
  if (!ACCOUNT.test(owner))
    throw new Error('the evidence bucket owner must be a 12-digit account ID');
  return { name, owner };
}

/** The parameters every S3 call on the evidence bucket starts from. */
export function at(bucket: EvidenceBucket): { Bucket: string; ExpectedBucketOwner: string } {
  return { Bucket: bucket.name, ExpectedBucketOwner: bucket.owner };
}
