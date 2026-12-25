// eslint-disable-next-line import/no-unresolved -- resolved through the package self-reference or isolated-fixture bridge.
import { defineApp } from '@wharfie/wharfie/app';

export default defineApp({
  id: 'batch-example',
  main: './cli.js',
  activities: { advance: { path: './activity.js' } },
});
