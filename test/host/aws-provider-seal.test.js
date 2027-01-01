/* eslint-env jest */

import * as providerNamespace from '@wharfie/aws';
import { describe, expect, it, jest } from '@jest/globals';

const BOUNDARY_IMPORT = '../../src/host/aws-provider-module.js';
const NOT_EMBEDDED_MESSAGE =
  "AWS deployment support was not embedded. Install matching '@wharfie/aws@0.0.21' beside '@wharfie/wharfie@0.0.21' in the builder, rebuild the application, and retry.";

describe('AWS provider discovery', () => {
  it('loads the unsealed companion on demand and shares its bindings', async () => {
    jest.resetModules();
    const boundary = await import(`${BOUNDARY_IMPORT}?unsealed`);
    expect(() => boundary.getRegisteredAwsProviderBindings()).toThrow(
      expect.objectContaining({ reason: 'missing' }),
    );
    const pending = boundary.loadAwsProviderBindings();
    expect(boundary.loadAwsProviderBindings()).toBe(pending);
    const bindings = await pending;
    expect(boundary.getRegisteredAwsProviderBindings()).toBe(bindings);
    expect(typeof bindings.clientEC2.EC2Client).toBe('function');
  });
});

describe('sealed provider-free AWS boundary', () => {
  it('cannot discover or register a companion after sealing', async () => {
    jest.resetModules();
    const boundary = await import(`${BOUNDARY_IMPORT}?sealed-provider-free`);

    expect(boundary.sealAwsProviderUnavailable()).toBeUndefined();
    expect(boundary.sealAwsProviderUnavailable()).toBeUndefined();
    await expect(boundary.loadAwsProviderBindings()).rejects.toMatchObject({
      code: 'WHARFIE_AWS_PROVIDER_NOT_EMBEDDED',
      reason: 'not-embedded',
      message: NOT_EMBEDDED_MESSAGE,
    });
    expect(() => boundary.registerAwsProviderModule(providerNamespace)).toThrow(
      expect.objectContaining({
        code: 'WHARFIE_AWS_PROVIDER_NOT_EMBEDDED',
        reason: 'not-embedded',
        message: NOT_EMBEDDED_MESSAGE,
      }),
    );
  });

  it('does not allow a registered provider to become unavailable', async () => {
    jest.resetModules();
    const boundary = await import(`${BOUNDARY_IMPORT}?registered-provider`);

    boundary.registerAwsProviderModule(providerNamespace);
    expect(() => boundary.sealAwsProviderUnavailable()).toThrow(
      expect.objectContaining({
        code: 'WHARFIE_AWS_PROVIDER_INCOMPATIBLE',
        reason: 'incompatible',
      }),
    );
  });
});
