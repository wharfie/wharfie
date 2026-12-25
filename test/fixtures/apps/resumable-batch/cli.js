// eslint-disable-next-line import/no-unresolved -- resolved through the package self-reference or isolated-fixture bridge.
import { invokeActivity } from '@wharfie/wharfie/app';

export async function main() {
  const result = await invokeActivity('advance');
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
