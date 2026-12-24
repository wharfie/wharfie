/* eslint-env jest */
/* eslint-disable jsdoc/require-jsdoc */

import { macOSLoginSessionId } from '../../../src/core/runtime/services/macos-login-session.js';

function observation(uid = 501, asid = 101) {
  const security = `\tsecurity context = {\n\t\tuid = ${uid}\n\t\tasid = ${asid}\n\t}`;
  return {
    uid,
    boot: '01234567-89ab-cdef-0123-456789abcdef',
    processDomain: `pid/123 = {\n\ttype = pid\n${security}\n}`,
    guiDomain: `gui/${uid} = {\n\ttype = login\n\tsession = Aqua\n${security}\n}`,
  };
}

describe('macOS login identity', () => {
  it('survives worker replacement but changes with user, boot or audit session', () => {
    const scope = observation();
    const id = macOSLoginSessionId(scope);
    expect(id).toMatch(/^wls1_[a-zA-Z0-9_-]{43}$/);
    expect(
      macOSLoginSessionId({
        ...scope,
        processDomain: scope.processDomain.replace('pid/123', 'pid/789'),
        boot: scope.boot.toUpperCase(),
      }),
    ).toBe(id);
    for (const changed of [
      observation(502),
      observation(501, 102),
      { ...scope, boot: '12345678-89ab-cdef-0123-456789abcdef' },
    ])
      expect(macOSLoginSessionId(changed)).not.toBe(id);
  });

  it('rejects ambiguous or unrelated domains without quoting private reports', () => {
    const scope = observation();
    for (const invalid of [
      observation(0),
      observation(501, 0),
      observation(501, 0xffffffff),
      { ...scope, boot: '00000000-0000-0000-0000-000000000000' },
      { ...scope, boot: 'bad' },
      { ...scope, uid: 502 },
      { ...scope, processDomain: observation(501, 102).processDomain },
      { ...scope, guiDomain: observation(502).guiDomain },
      { ...scope, guiDomain: scope.guiDomain.replace('Aqua', 'Background') },
      {
        ...scope,
        guiDomain: scope.guiDomain.replace('type = login', 'type = user'),
      },
      { ...scope, processDomain: scope.guiDomain },
      { ...scope, guiDomain: `${scope.guiDomain}\n${scope.guiDomain}` },
      { ...scope, processDomain: '\ttype = pid' },
    ]) {
      const read = () =>
        macOSLoginSessionId({
          ...invalid,
          guiDomain: `${invalid.guiDomain}\nprivate-sentinel`,
        });
      expect(read).toThrow(/login|session/);
      expect(read).not.toThrow(/private-sentinel/);
    }
  });
});
