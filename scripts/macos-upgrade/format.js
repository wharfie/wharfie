/**
 * @param {string[]} words - Literal launcher arguments.
 * @returns {string} - Reviewable command. Every word is an ID, flag or number.
 */
function command(words) {
  return `launch.sh ${words.join(' ')}`;
}

/**
 * @param {Record<string, any>} report - Redacted preflight report.
 * @returns {string} - Human summary with the same facts.
 */
export function formatPreflight(report) {
  const { changes, installed, candidate, startup } = report;
  const lines = [
    `${report.step}: ${report.cleared ? 'cleared' : 'blocked'} · ${report.preflightId}`,
  ];
  if (installed && candidate)
    lines.push(
      `Revision: ${installed.revisionId} -> ${candidate.revisionId}`,
      `Executable: ${installed.artifactId} -> ${candidate.artifactId}`,
    );
  if (changes)
    lines.push(
      `Changed inputs: ${changes.inputs.join(', ') || 'none'} · toolchain: ${changes.toolchain.join(', ') || 'none'}`,
      `Signing: ${installed.signing} -> ${candidate.signing} · designated requirement ${changes.designatedRequirement} · entitlements ${changes.entitlements.join(', ') || 'unchanged'}`,
    );
  for (const row of report.helpers ?? [])
    lines.push(
      `Helper ${row.name} (${row.source}): ${row.change}${row.signature === 'changed' ? ', signature changed' : ''}`,
    );
  if (report.calendars && !report.calendars.changes.length)
    lines.push('Calendars: unchanged');
  for (const row of report.calendars?.changes ?? [])
    lines.push(
      `Calendar ${row.scheduleId}: ${row.change}${row.fields.length ? ` (${row.fields.join(', ')})` : ''}${row.reset ? ' · needs a new boundary' : ' · keeps its horizon'}`,
    );
  lines.push(
    `Other jobs: ${report.otherJobs.length} listed, ${report.otherJobs.filter((/** @type {Record<string, any>} */ row) => row.conflict !== false).length} unresolved. Unlisted jobs were not checked.`,
  );
  for (const row of report.permissions)
    lines.push(
      `Permission ${row.name}: ${row.installed.status} -> ${row.candidate.status}${row.recheck ? ' · recheck from the login job' : ''}${row.changed.length ? ` · changed: ${row.changed.join(', ')}` : ''}`,
    );
  if (typeof startup?.startupMs === 'number')
    lines.push(`Worker startup: ${startup.startupMs} ms`);
  for (const row of report.issues)
    lines.push(
      `Blocked by ${row.code} (${row.subject}): ${row.message}`,
      `  Next: ${row.nextStep}`,
    );
  for (const row of report.nextActions)
    lines.push(
      `Next: ${row.message}${row.argv ? `\n  ${command(row.argv)}` : ''}`,
    );
  if (report.validUntil)
    lines.push(`Valid until ${new Date(report.validUntil).toISOString()}`);
  return lines.join('\n');
}
